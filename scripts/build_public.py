"""从浙江省数据开放平台的原始下载目录生成富阳子集（只用标准库）。

用法（在 demo/ 目录下）：
    python3 scripts/build_public.py [原始数据目录]

原始目录默认 ../../3-如锡数科/4-黑客松比赛/数据/files（可用参数或环境变量 RAW_DATA_DIR 覆盖），
目录结构和三个数据陷阱见该目录下的 README.md。原始全量 CSV 不进仓库，只提交本脚本和输出的 JSON：

    data/public/fy_pollution_sources.json   04 重点排污单位污染源基本信息，富阳
    data/public/fy_permits.json             03 排污许可，用信用代码回连 04 后属于富阳的记录
    data/public/fy_boilers.json             05 特种设备使用登记证，富阳锅炉（设备种类 1000），并按使用单位汇总
    data/simulated/incinerators.json        01、02 两张受限表的模拟数据（光大富阳），叠加环评人工摘录字段

规则：未知用 None（原表的 "/"、空串、发证日期 1900-01-01 都视为未知）；输出不含时间戳，同一输入两次结果相同。
"""
from __future__ import annotations

import csv
import json
import os
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_RAW = ROOT.parent.parent / "3-如锡数科" / "4-黑客松比赛" / "数据" / "files"
PUBLIC, SIMULATED = ROOT / "data" / "public", ROOT / "data" / "simulated"

FUYANG_CODES = ("330111", "330183")      # 富阳新旧区划码都筛
FUYANG_DISTRICT = "杭州市富阳区"          # 01 表只有"所属行政区"文字，没有区划码
COLLECTED = "2026-12-05"
PLATFORM = "浙江省数据开放平台"
BOILER_CATEGORY = "1000"                 # 05 表设备种类 1000 = 锅炉（原始目录 README 已实测确认）
EMISSION_BASIS = "许可量口径，非实测排放"
SIGNATURE_FIELDS = ("签名机构", "签名值", "时间戳", "签名公钥证书", "签名HASH值")

# 01/02 表没有的字段：来自富阳环评人工摘录（data/docs/fy_eia_facts.json），余热为模拟值
INCINERATOR_OVERLAY = {
    "光大环保能源（富阳）有限公司": {
        "name": "光大环境能源（杭州富阳）有限公司",
        "name_note": "模拟表厂名为“光大环保能源（富阳）有限公司”；04 重点排污单位表（真实）中为“光大环境能源（杭州富阳）有限公司”，展示用后者",
        "short_name": "光大富阳",
        "accepts_municipal_sludge": True,
        "sludge_planned_t_per_day": 150,
        "eia_fact_ids": ["EIA_RECEIVE_PATH", "EIA_PLANNED_CAPACITY"],
        "waste_heat": {"type": "余热锅炉蒸汽", "available": None, "note": "可供量未知，需向焚烧厂核实"},
    },
}


def _rows(path: Path) -> list[dict]:
    with path.open(encoding="utf-8-sig", newline="") as fh:
        return [{k: (v or "").strip() for k, v in r.items() if k} for r in csv.DictReader(fh)]


def _line_count(paths) -> int:
    return sum(sum(1 for _ in p.open(encoding="utf-8-sig")) - 1 for p in paths)


def _num(s: str):
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


def _str(s: str):
    return s if s and s != "/" else None


def _date(s: str):
    return None if not s or s.startswith("1900") else s


def _header(code, name, filter_desc, raw_rows, records, **extra) -> dict:
    return {"dataset_code": code, "dataset": name, "source": PLATFORM, "collected": COLLECTED,
            "filter": filter_desc, "raw_row_count": raw_rows, "row_count": len(records),
            "source_category": "公共数据推断", **extra, "records": records}


def build_pollution_sources(raw: Path) -> dict:
    rows = _rows(raw / "04_重点排污单位污染源基本信息" / "04.csv")
    recs = [{"ps_id": r["污染源id"], "name": r["污染源名称"], "region_code": r["行政区划"][:6],
             "region_code_raw": r["行政区划"], "credit_code": _str(r["社会信用代码"]),
             "industry_code": _str(r["国民经济行业"]), "permit_industry": _str(r["排污许可行业"]),
             "permit_no": _str(r["排污许可编号"]), "address": _str(r["单位地址"]),
             "build_status": _str(r["建设状态"]), "updated": _str(r["更新时间"])}
            for r in rows if r["行政区划"][:6] in FUYANG_CODES]
    recs.sort(key=lambda r: (r["name"], r["ps_id"]))
    return _header("S330000TAB0220210818000035", "重点排污单位污染源基本信息",
                   "行政区划前缀 330111 或 330183（实际全部为旧码 330183000）", len(rows), recs,
                   note="国民经济行业代码多数只到门类（如“C”），细分行业需结合排污许可行业字段")


def build_permits(raw: Path, sources: dict) -> dict:
    rows = _rows(raw / "03_纳入排污许可证重点管理工业企业排污许可信息" / "03.csv")
    by_code = {}
    for s in sources["records"]:
        if s["credit_code"]:
            by_code.setdefault(s["credit_code"], s["name"])
    recs = []
    for r in rows:
        code = r["统一社会信用代码"]
        if code not in by_code:
            continue
        recs.append({"id": r["主键"], "year": r["年份"], "credit_code": code, "name": by_code[code],
                     "name_masked": r["企业名称"], "so2_t": _num(r["二氧化硫排放量"]),
                     "nox_t": _num(r["氮氧化物排放量"])})
    recs.sort(key=lambda r: (r["name"], r["year"], r["id"]))
    return _header("S330000TAB0220200117000004", "纳入排污许可证重点管理工业企业排污许可信息",
                   "统一社会信用代码能回连 04 表富阳记录（本表无区划列，企业名称已脱敏）", len(rows), recs,
                   platform_declared_rows=48833,
                   row_note="平台标称 48,833 条，实际下载 39,888 条（少 18%，原因未知，不能承诺全量）",
                   emission_basis=EMISSION_BASIS,
                   emission_note="同一企业 2021–2025 年数值几乎不变，判断为许可量而不是实际排放量；只能作规模量级参考，不能用于测算",
                   unit="吨/年")


def build_boilers(raw: Path) -> dict:
    parts = sorted((raw / "05_特种设备使用登记证").glob("05_*.csv"))
    raw_rows, recs = 0, []
    for p in parts:
        rows = _rows(p)
        raw_rows += len(rows)
        recs += [{"id": r["主键"], "unit_name": r["使用单位名称"], "equipment_name": _str(r["设备名称"]),
                  "category_l1": r["设备种类"], "category_l2": _str(r["设备类别"]), "category_l3": _str(r["设备品种"]),
                  "region_code": r["设备登记区域"], "issue_date": _date(r["发证日期"])}
                 for r in rows if r["设备登记区域"] in FUYANG_CODES and r["设备种类"] == BOILER_CATEGORY]
    recs.sort(key=lambda r: (r["unit_name"], r["id"]))
    units = {}
    for r in recs:
        u = units.setdefault(r["unit_name"], {"name": r["unit_name"], "region_codes": set(), "equipment": Counter()})
        u["region_codes"].add(r["region_code"])
        u["equipment"][r["equipment_name"] or "（未填）"] += 1
    unit_list = [{"name": u["name"], "region_codes": sorted(u["region_codes"]),
                  "boiler_count": sum(u["equipment"].values()),
                  "equipment": dict(sorted(u["equipment"].items(), key=lambda kv: (-kv[1], kv[0])))}
                 for u in units.values()]
    unit_list.sort(key=lambda u: (-u["boiler_count"], u["name"]))
    out = _header("VRNVB/20210925142420922300", "特种设备使用登记证（杭州）",
                  f"设备登记区域为 330111 或 330183，且设备种类为 {BOILER_CATEGORY}（锅炉）", raw_rows, recs,
                  parts=len(parts), raw_line_count=_line_count(parts), platform_declared_rows=671336,
                  row_note="CSV 记录数按字段内换行合并计；按物理行计为 raw_line_count",
                  note="信用代码已脱敏，只能按使用单位名称与 04 表关联；锅炉燃料类型未登记（未知）",
                  unit_count=len(unit_list))
    out["units"] = unit_list
    return out


def build_incinerators(raw: Path) -> dict:
    base = _rows(next((raw / "01_生活垃圾焚烧厂基础信息").glob("*_模拟数据.csv")))
    ops = _rows(next((raw / "02_浙江省生活垃圾焚烧厂运行信息").glob("*_模拟数据.csv")))
    recs = []
    for r in base:
        if r["所属行政区"] != FUYANG_DISTRICT:
            continue
        overlay = INCINERATOR_OVERLAY.get(r["垃圾焚烧厂名称"])
        if overlay is None:
            raise KeyError(f"富阳焚烧厂缺少环评叠加字段：{r['垃圾焚烧厂名称']}")
        days = sorted((o for o in ops if o["垃圾焚烧厂代码"] == r["垃圾焚烧厂代码"]), key=lambda o: o["时间戳"])
        tons = [_num(o["处理量"].removesuffix("吨")) for o in days]
        recs.append({
            **{k: v for k, v in overlay.items() if k not in ("name", "name_note", "short_name")},
            "name": overlay["name"], "short_name": overlay["short_name"], "name_note": overlay["name_note"],
            "simulated_name": r["垃圾焚烧厂名称"], "plant_code": r["垃圾焚烧厂代码"],
            "region_code": FUYANG_CODES[0], "address": r["地址"],
            "design_capacity_t_per_day": _num(r["设计日处理能力"].removesuffix("吨/日")),
            "operation_start": r["运行开始日期"], "status": r["状态"],
            "operation": {"days": len(tons), "first_day": days[0]["时间戳"][:10] if days else None,
                          "last_day": days[-1]["时间戳"][:10] if days else None,
                          "min_t_per_day": min(tons) if tons else None, "max_t_per_day": max(tons) if tons else None,
                          "mean_t_per_day": round(sum(tons) / len(tons), 1) if tons else None},
            "signature": {k: r[k] for k in SIGNATURE_FIELDS if k in r},
        })
    return {"dataset": "生活垃圾焚烧厂基础信息（S330000TAB0220181029000207）+ 浙江省生活垃圾焚烧厂运行信息（S330000TAB0220181029000208）",
            "source_category": "模拟数据",
            "note": "两张均为受限表，按数据字典字段 1:1 模拟（签名字段带 SIMULATED 标记，原样保留），不可作为真实事实引用。"
                    "接收市政污泥、规划规模来自富阳环评人工摘录；余热字段为模拟值，未经确认",
            "filter": f"所属行政区 = {FUYANG_DISTRICT}；运行信息按垃圾焚烧厂代码关联",
            "raw_row_count": {"01": len(base), "02": len(ops)}, "row_count": len(recs), "records": recs}


def _write(path: Path, obj: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"{path.relative_to(ROOT)}: {obj['row_count']} 条")


def main(argv: list[str]) -> None:
    raw = Path(argv[1] if len(argv) > 1 else os.environ.get("RAW_DATA_DIR", DEFAULT_RAW))
    if not raw.is_dir():
        raise SystemExit(f"找不到原始数据目录：{raw}")
    sources = build_pollution_sources(raw)
    _write(PUBLIC / "fy_pollution_sources.json", sources)
    _write(PUBLIC / "fy_permits.json", build_permits(raw, sources))
    _write(PUBLIC / "fy_boilers.json", build_boilers(raw))
    _write(SIMULATED / "incinerators.json", build_incinerators(raw))


if __name__ == "__main__":
    main(sys.argv)
