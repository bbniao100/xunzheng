"""Agent 可调用的公共资源数据工具（00 文档第 5 节）。只查本地 data/，不联网。

每个工具返回：
    {"tool": "查协同处置出路", "args": {...}, "dataset": "数据集名（编码）",
     "source_category": "公共数据推断" | "模拟数据" | "公开文件",
     "records": [...], "result_summary": "一句话"}

富阳的行政区划码新旧两种都要筛：330111、330183。
开放表的富阳子集在 data/public/（scripts/build_public.py 生成），source_category 标"公共数据推断"；
受限表在 data/simulated/（按数据字典模拟），source_category 标"模拟数据"。
"""
from __future__ import annotations

import json
import re

from app import config
from app.engine import assess

FUYANG_CODES = ("330111", "330183")
REGION_CODES = {"富阳": FUYANG_CODES}


def _load(path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _codes(region: str) -> tuple:
    if region not in REGION_CODES:
        raise KeyError(f"未配置地区：{region}")
    return REGION_CODES[region]


def _in_region(records: list, region: str) -> list:
    codes = _codes(region)
    return [r for r in records if r.get("region_code") in codes]


def eia_facts() -> dict:
    """富阳环评摘录（公开文件），按 fact id 索引。"""
    doc = _load(config.DOCS / "fy_eia_facts.json")
    return {"doc": doc, "facts": {f["id"]: f for f in doc["facts"]}}


def query_co_disposal_outlets(region: str) -> dict:
    """查协同处置出路(地区)：焚烧厂名录 + 环评接收路径。"""
    plants = _load(config.SIMULATED / "incinerators.json")
    eia = eia_facts()["facts"]
    hits = [p for p in _in_region(plants["records"], region) if p.get("accepts_municipal_sludge")]
    path, moisture = eia["EIA_RECEIVE_PATH"], eia["EIA_RECEIVE_MOISTURE"]
    records = [{"name": p["name"], "short_name": p["short_name"], "receive_moisture": moisture["value"],
                "eia_fact_ids": [path["id"], moisture["id"]],
                "design_capacity_t_per_day": p.get("design_capacity_t_per_day"), "operation": p.get("operation"),
                "plant_source_category": plants["source_category"]} for p in hits]
    summary = (f"找到 {len(records)} 家接收市政污泥的焚烧厂：" + "、".join(r["short_name"] for r in records)
               + f"；环评写明接收含水率 {moisture['value']:.0%}（2023 报批稿，第 {moisture['page']} 页）") if records \
        else "未找到接收市政污泥的焚烧厂"
    return {"tool": "查协同处置出路", "args": {"region": region},
            "dataset": f"{plants['dataset']}；{eia_facts()['doc']['title']}",
            "source_category": "公开文件", "records": records, "result_summary": summary}


def query_waste_heat_sources(region: str) -> dict:
    """查余热源(地区)。

    两类候选，依次为：焚烧厂余热（受限表，模拟数据）；水泥窑余热锅炉（锅炉登记，公共数据推断，
    规则见 screening.json 的 kiln_waste_heat）。工具整体的来源类别取第一类：它决定余热可供量的证据类别，
    水泥窑余热锅炉只说明设备存在，可供外部干化的余量未核实。
    """
    plants = _load(config.SIMULATED / "incinerators.json")
    boilers = _load(config.PUBLIC / "fy_boilers.json")
    rule = _load(config.DATA / "params" / "screening.json")["kiln_waste_heat"]
    records = [{"name": p["name"], "short_name": p["short_name"], "source_category": plants["source_category"],
                **p["waste_heat"]}
               for p in _in_region(plants["records"], region) if p.get("waste_heat")]
    for u in query_fuel_users(region)["records"]:
        kiln = {k: n for k, n in u["boiler_equipment"].items() if rule["equipment_keyword"] in k}
        if u["ets_sector"] in rule["sectors"] and kiln:
            records.append({"name": u["name"], "short_name": _short_name(u["name"]), "source_category": rule["category"],
                            "type": rule["type"], "boiler_count": sum(kiln.values()), "equipment": kiln,
                            "available": None, "note": rule["note"]})

    def describe(r):
        if r["source_category"] == "模拟数据":
            return f"{r['short_name']}（模拟数据，可供量未确认）"
        return f"{r['short_name']}（{r['type']} {r['boiler_count']} 台，公共资源数据推断；{r['note']}）"
    summary = (f"找到 {len(records)} 个候选余热源：" + "、".join(describe(r) for r in records)) if records \
        else "未找到候选余热源"
    return {"tool": "查余热源", "args": {"region": region},
            "dataset": f"{plants['dataset']}；{boilers['dataset']}（{boilers['dataset_code']}）",
            "source_category": plants["source_category"], "records": records, "result_summary": summary,
            "kiln_dataset": f"{boilers['dataset']}（{boilers['dataset_code']}）"}


def _short_name(name: str) -> str:
    """杭州山亚南方水泥有限公司 → 山亚南方水泥。"""
    return re.sub(r"(股份)?有限(责任)?公司$", "", re.sub(r"^(浙江省?|杭州市?|富阳区?)+", "", name))


def _latest_permit(permits: list) -> dict:
    """按企业取有 SO2 或 NOx 数值的最新年份记录。"""
    latest = {}
    for r in permits:
        if r["so2_t"] is None and r["nox_t"] is None:
            continue
        if r["name"] not in latest or r["year"] > latest[r["name"]]["year"]:
            latest[r["name"]] = r
    return latest


def query_fuel_users(region: str) -> dict:
    """查燃料用户(地区)：重点排污单位 + 排污许可（SO2、NOx 许可量）+ 锅炉登记，按企业名称合并。

    候选燃料用户 = 有锅炉登记，或有 SO2/NOx 许可量，或属于全国碳市场覆盖行业；现状接收污泥的焚烧厂除外。
    """
    codes = _codes(region)
    sources = _load(config.PUBLIC / "fy_pollution_sources.json")
    permits = _load(config.PUBLIC / "fy_permits.json")
    boilers = _load(config.PUBLIC / "fy_boilers.json")
    plants = _load(config.SIMULATED / "incinerators.json")
    ets = _load(config.DATA / "params" / "screening.json")["ets_sectors"]
    excluded = {p["name"] for p in plants["records"]}
    latest = _latest_permit(permits["records"])

    merged = {}
    for s in _in_region(sources["records"], region):
        sector, basis = assess.ets_sector(s["industry_code"], s["permit_industry"], s["name"], ets["rules"])
        merged.setdefault(s["name"], {"name": s["name"], "region_code": s["region_code"], "region_codes": [s["region_code"]],
                                      "credit_code": s["credit_code"], "industry_code": s["industry_code"],
                                      "permit_industry": s["permit_industry"], "address": s["address"],
                                      "ets_sector": sector, "ets_basis": basis,
                                      "datasets": [sources["dataset_code"]]})
    for u in boilers["units"]:
        in_region = [c for c in u["region_codes"] if c in codes]
        if not in_region:
            continue
        rec = merged.setdefault(u["name"], {"name": u["name"], "region_code": in_region[0], "region_codes": [],
                                            "credit_code": None, "industry_code": None, "permit_industry": None,
                                            "address": None, "ets_sector": None, "ets_basis": None, "datasets": []})
        rec["region_codes"] = sorted(set(rec["region_codes"]) | set(in_region))
        rec["boiler_count"], rec["boiler_equipment"] = u["boiler_count"], u["equipment"]
        rec["datasets"].append(boilers["dataset_code"])

    records = []
    for name, rec in merged.items():
        p = latest.get(name)
        rec.setdefault("boiler_count", 0)
        rec.setdefault("boiler_equipment", {})
        rec.update({"permit_year": p["year"] if p else None, "so2_t": p["so2_t"] if p else None,
                    "nox_t": p["nox_t"] if p else None, "emission_basis": permits["emission_basis"] if p else None,
                    "boiler_fuel": None, "fuel_spec_lhv_min_MJkg": None, "accepts_sludge_fuel": None})
        if p:
            rec["datasets"].append(permits["dataset_code"])
        if name in excluded or not (rec["boiler_count"] or p or rec["ets_sector"]):
            continue
        records.append(rec)
    emis = lambda r: (r["so2_t"] or 0) + (r["nox_t"] or 0)
    records.sort(key=lambda r: (r["ets_sector"] is None, -emis(r), -r["boiler_count"], r["name"]))

    in_ets = [r for r in records if r["ets_sector"]]
    with_boiler = sum(1 for r in records if r["boiler_count"])
    with_permit = sum(1 for r in records if r["permit_year"])
    ets_text = "、".join(f"{r['name']}（{r['ets_sector']}）" for r in in_ets)
    summary = (f"找到 {len(records)} 家候选燃料用户（有锅炉登记 {with_boiler} 家，有 SO2/NOx 许可量 {with_permit} 家）；"
               f"按行业代码推断属于全国碳市场覆盖行业的 {len(in_ets)} 家" + (f"：{ets_text}" if ets_text else "")
               + f"。排放量为{permits['emission_basis']}；锅炉燃料类型和燃料规格未知") if records else "未找到候选燃料用户"
    dataset = "；".join(f"{d['dataset']}（{d['dataset_code']}）" for d in (sources, permits, boilers))
    return {"tool": "查燃料用户", "args": {"region": region}, "dataset": dataset,
            "source_category": "公共数据推断", "records": records, "result_summary": summary,
            "ets_status": ets["status"]}


def query_scale(region: str) -> dict:
    """查规模(地区)：区域污泥量、焚烧需求。"""
    _codes(region)
    eia = eia_facts()
    demand, planned = eia["facts"]["EIA_DEMAND"], eia["facts"]["EIA_PLANNED_CAPACITY"]
    records = [dict(demand), dict(planned)]
    summary = (f"区域市政污泥焚烧需求 {demand['value']} 吨/日（{demand['status']}）；"
               f"焚烧厂技改规划 {planned['value']} 吨/日（{planned['status']}）")
    return {"tool": "查规模", "args": {"region": region}, "dataset": eia["doc"]["title"],
            "source_category": "公开文件", "records": records, "result_summary": summary}


TOOLS = {
    "查协同处置出路": query_co_disposal_outlets,
    "查余热源": query_waste_heat_sources,
    "查燃料用户": query_fuel_users,
    "查规模": query_scale,
}
