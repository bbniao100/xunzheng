"""路线 B 的判定输入：红标、门槛项、证据类别、核实任务（RULES.md 第 3 节）。纯函数，无 IO。

pipeline 负责读数据、调工具，把事实整理成 dict 传进来；这里只做判定。
"""
from __future__ import annotations

from app.engine import rating as R

SHEET_EVIDENCE = "E-SHEET"


# ---------- 第 1 幕：检测单红标与建议 ----------

def screen(sample: dict, lhv_wet_est: float, thresholds: dict) -> tuple[list, list]:
    """返回 (flags, suggestions)。thresholds 为 data/params/screening.json 的 params。"""
    ash_high = thresholds["ash_high_pct"]["value"]
    ph_limit = thresholds["ph_corrosive_limit"]["value"]
    ph_margin = thresholds["ph_near_margin"]["value"]
    flags, suggestions = [], []

    measured = sample.get("lhv_wet_kJkg")
    lhv_negative = measured < 0 if measured is not None else lhv_wet_est < 0
    if lhv_negative:
        shown = f"检测单 {measured:.2f} J/g；" if measured is not None else ""
        flags.append({"code": "LHV_WET_NEGATIVE",
                      "message": f"湿基低位热值为负（{shown}按公式估算约 {lhv_wet_est * 1000:.0f} J/g）：直接燃烧不放热",
                      "evidence_ids": [SHEET_EVIDENCE]})

    ash = sample.get("ash_pct")
    is_ash_high = ash is not None and ash >= ash_high
    if is_ash_high:
        flags.append({"code": "ASH_HIGH", "message": f"灰分 {ash}%（≥ {ash_high}%）：燃料价值被稀释",
                      "evidence_ids": [SHEET_EVIDENCE]})

    ph = sample.get("pH")
    ph_high = ph is not None and ph >= ph_limit - ph_margin
    if ph_high:
        if ph >= ph_limit:
            flags.append({"code": "PH_CORROSIVE", "message": f"pH {ph}，达到危废腐蚀性鉴别限值 {ph_limit}（限值待核实）",
                          "evidence_ids": [SHEET_EVIDENCE]})
        else:
            flags.append({"code": "PH_NEAR_CORROSIVE",
                          "message": f"pH {ph}，接近危废腐蚀性鉴别限值 {ph_limit}（限值待核实）；疑似加碱调理",
                          "evidence_ids": [SHEET_EVIDENCE]})

    if ph_high and is_ash_high:
        suggestions.append({"code": "CHECK_CONDITIONING",
                            "text": "高 pH、高灰分同时出现，提示可能投加了石灰类调理剂：建议核查调理工艺",
                            "is_scenario_prediction": False})
    if is_ash_high:
        suggestions.append({"code": "EXPLORE_BUILDING_MATERIAL",
                            "text": "灰分高对燃料不利、对建材有利：值得探索建材利用或水泥窑协同（路线 C，本次不计算）",
                            "is_scenario_prediction": False})
    return flags, suggestions


def targets(names: list, max_n: int, fallback: str) -> dict:
    """任务和建议的对象：target 最多写前 max_n 家，多出的写"等 N 家"；另给 target_list（前 max_n 家）和 target_count。"""
    if not names:
        return {"target": fallback, "target_list": [], "target_count": 0}
    head = list(names[:max_n])
    text = "、".join(head) + (f" 等 {len(names)} 家" if len(names) > max_n else "")
    return {"target": text, "target_list": head, "target_count": len(names)}


def building_material_suggestion(kiln_users: list, sample: dict, max_n: int) -> dict:
    """公共资源数据里找到水泥窑企业时，把 EXPLORE_BUILDING_MATERIAL 写成具体对象。路线 C 仍不评级。"""
    tg = targets(kiln_users, max_n, "水泥窑企业")
    names = tg["target"]
    cl = sample.get("Cl_pct")
    cl_text = f"检测单氯含量 {cl}%（水泥窑对氯敏感，需一并核实）" if cl is not None else "氯含量未知（水泥窑对氯敏感）"
    return {"code": "EXPLORE_BUILDING_MATERIAL",
            "text": (f"灰分高对燃料不利、对建材有利：富阳有水泥窑企业{names}（公共资源数据推断），"
                     "值得探索水泥窑协同处置（路线 C，本次不计算）。"
                     f"需先核实灰分成分（CaO、SiO2、Al2O3、Fe2O3 能否作熟料原料）；{cl_text}"),
            **tg, "is_scenario_prediction": False}


def ets_sector(industry_code: str | None, permit_industry: str | None, name: str, rules: list) -> tuple:
    """按 data/params/screening.json 的 ets_sectors.rules 判断是否属于全国碳市场覆盖行业。

    返回 (sector, basis)；不属于或无法判断时返回 (None, None)。
    """
    code = industry_code or ""
    via_permit = False
    if code[:1].isalpha() and permit_industry and permit_industry.isdigit():
        candidate = code[:1] + permit_industry
        if len(candidate) > len(code) and candidate.startswith(code):
            code, via_permit = candidate, True
    if len(code) < 2:
        return None, None
    src = (f"国民经济行业 {industry_code} + 排污许可行业 {permit_industry} → {code}" if via_permit
           else f"国民经济行业 {code}")
    for rule in rules:
        for prefix in rule["industry_prefixes"]:
            if code.startswith(prefix):
                return rule["sector"], f"{src}，属于 {prefix} {rule['label']}"
            hit = next((k for k in rule.get("name_keywords", []) if k in name), None)
            if prefix.startswith(code) and hit:
                return rule["sector"], f"{src}（与 {prefix} {rule['label']}同组），企业名称含“{hit}”"
    return None, None


def bprime_suggestion(blend_fraction: float | None, target_lhv: float, waste_lhv: float) -> dict:
    if blend_fraction is None or not 0 < blend_fraction < 1:
        text = f"按线性掺配，无法用热值 {waste_lhv} MJ/kg 的一般工业固废达到 {target_lhv} MJ/kg：需另找出路"
    else:
        text = (f"B′ 掺配试验：压滤到 55% 后掺入约 {blend_fraction:.0%}（质量比）的一般工业固废"
                f"（环评热值 {waste_lhv} MJ/kg），线性估算可达 {target_lhv} MJ/kg")
    return {"code": "B_PRIME_BLEND", "text": text, "is_scenario_prediction": True}


# ---------- 门槛项与证据 ----------

def gate_items_b(f: dict, thresholds: dict) -> dict:
    """路线 B 的 G1、G2、G3。

    f 的键：
      ph                检测单 pH（None 表示未知）
      product_lhv       B 产品（10%）低位热值估算，MJ/kg
      buyer_lhv_min     买方热值下限；None 表示未知（S2 时给定）
      fuel_users        候选燃料用户列表；None 表示还没查
      fuel_users_category  候选燃料用户的来源类别（写进理由）
      heat_sources      候选余热源列表，每项是带来源说明的名称；None 表示还没查
      heat_confirmed    热源是否已确认为余热（S3）
      confirmed         中试实测确认的门槛项 {"G1": 理由, ...}（S4）；这些项判"满足"，优先于其他输入
    """
    ph_limit = thresholds["ph_corrosive_limit"]["value"]
    ph_margin = thresholds["ph_near_margin"]["value"]
    items = {}

    ph = f.get("ph")
    if ph is None:
        items["G1"] = _item(R.TO_VERIFY, "pH 未知")
    elif ph >= ph_limit:
        items["G1"] = _item(R.VIOLATED, f"pH {ph} 达到危废腐蚀性鉴别限值 {ph_limit}（限值待核实）")
    elif ph >= ph_limit - ph_margin:
        items["G1"] = _item(R.TO_VERIFY, f"pH {ph}，接近危废腐蚀性鉴别限值 {ph_limit}（限值待核实）")
    else:
        items["G1"] = _item(R.MET, f"pH {ph}，低于危废腐蚀性鉴别限值 {ph_limit}")

    buyer_min, product_lhv = f.get("buyer_lhv_min"), f.get("product_lhv")
    users = f.get("fuel_users")
    if buyer_min is not None and product_lhv is not None and product_lhv < buyer_min:
        items["G2"] = _item(R.VIOLATED, f"买方要求低位热值 ≥ {buyer_min} MJ/kg（示例），"
                                        f"B 产品约 {product_lhv:.2f} MJ/kg，不满足")
    elif users is None:
        items["G2"] = _item(R.TO_VERIFY, "尚无产品接收方信息")
    elif users:
        items["G2"] = _item(R.TO_VERIFY, f"找到 {len(users)} 家候选燃料用户（{f.get('fuel_users_category') or '来源未知'}），"
                                         "燃料规格和合法使用前置条件（按产品还是按固废管理）未知")
    else:
        items["G2"] = _item(R.TO_VERIFY, "未找到候选燃料用户")

    heat = f.get("heat_sources")
    if f.get("heat_confirmed"):
        items["G3"] = _item(R.MET, "情景：余热接入已确认")
    elif heat is None:
        items["G3"] = _item(R.TO_VERIFY, "尚无外部热源信息")
    elif heat:
        items["G3"] = _item(R.TO_VERIFY, "找到候选余热源：" + "、".join(heat) + "，可供量未确认")
    else:
        items["G3"] = _item(R.TO_VERIFY, "未找到候选余热源")
    for key, reason in (f.get("confirmed") or {}).items():
        items[key] = _item(R.MET, reason)
    return items


def _item(status: str, reason: str) -> dict:
    # B 没有能把"不满足"变成可行的处理步骤；B′ 是另一条路线，只作建议
    return {"status": status, "feasible_step": False, "reason": reason}


def evidence_kinds_b(f: dict) -> dict:
    """RULES.md 3.4：现状基准、G1、G2、G3 各自的证据类别。

    f 的键：baseline（"unknown" | "eia" | "confirmed"），ph，fuel_users_category，heat_sources_category
    （None 表示没查到；"模拟数据" → 假设；其他公共资源数据 → 可定位），
    confirmed（中试实测确认的门槛项集合，这些项为"现行匹配"）。
    """
    baseline = {"unknown": R.EV_NONE_ITEM, "eia": R.EV_LOCATABLE, "confirmed": R.EV_CURRENT}[f["baseline"]]
    # 检测单是 2023 年样品：有出处，但不是现行样品
    g1 = R.EV_LOCATABLE if f.get("ph") is not None else R.EV_NONE_ITEM
    kinds = {"baseline": baseline, "G1": g1,
             "G2": _kind_of(f.get("fuel_users_category")), "G3": _kind_of(f.get("heat_sources_category"))}
    for key in f.get("confirmed") or ():
        kinds[key] = R.EV_CURRENT
    return kinds


def _kind_of(category: str | None) -> str:
    if category is None:
        return R.EV_NONE_ITEM
    return R.EV_ASSUMED if category in ("模拟数据", "假设") else R.EV_LOCATABLE


# ---------- 核实任务（RULES.md 3.5 风险螺旋：按对结论的影响排序） ----------

def tasks_b(f: dict) -> tuple[dict | None, list]:
    """返回 (first_task, next_tasks)。

    f 的键：
      baseline_known    现状基准是否已知
      gate_items        gate_items_b 的结果
      carbon_ranked     carbon.rank_unknowns 的结果 [(键名, 缩小量)]
      heat_targets      候选余热源名称列表（按核实顺序）
      fuel_targets      候选燃料用户名称列表（全部，按排序）
      sample_source     检测单的污泥来源
      target_max        对象最多点名几家
    """
    items = f["gate_items"]
    max_n = f.get("target_max", 3)
    heat = targets(f.get("heat_targets") or [], max_n, "候选余热源")
    fuel = targets(f.get("fuel_targets") or [], max_n, "候选燃料用户")
    source = f.get("sample_source") or "污泥产生单位"
    one = lambda name: {"target": name, "target_list": [name], "target_count": 1}

    carbon_tasks = {
        "heat_source": {"code": "VERIFY_HEAT_SOURCE", "text": f"向{heat['target']}核实余热可供量和接入条件", **heat},
        "displaced_fuel": {"code": "VERIFY_DISPLACED_FUEL", "text": "核实候选燃料用户现用燃料（锅炉或窑炉；煤或天然气）",
                           **fuel},
    }
    gate_tasks = {
        "G1": {"code": "VERIFY_PH_HAZARD", "text": "做危废腐蚀性鉴别，核实 pH 是否稳定低于限值，并核查调理工艺",
               **one(source)},
        "G2": {"code": "VERIFY_OUTLET", "text": "核实买方燃料规格，以及按产品还是按固废管理（买方能否合法使用）",
               **fuel},
        "G3": {"code": "VERIFY_HEAT_SOURCE", "text": f"向{heat['target']}核实余热可供量和接入条件", **heat},
    }

    ordered = []
    if any(it["status"] == R.VIOLATED for it in items.values()):
        violated = [k for k in R.GATE_KEYS if items[k]["status"] == R.VIOLATED]
        if "G2" in violated:
            ordered.append({"code": "TRIAL_B_PRIME_BLEND", "text": "做 B′ 掺配试验：压滤泥掺配高热值一般工业固废，测热值",
                            **one("中试基地")})
    if not f["baseline_known"]:
        ordered.append({"code": "FIND_BASELINE", "text": "调用公共资源数据，确定现状处置路径（现状基准）",
                        **one("公共资源数据：协同处置出路、规模")})
    else:
        ordered += [carbon_tasks[key] for key, _ in f.get("carbon_ranked", [])]
    for key in R.GATE_KEYS:
        if items[key]["status"] == R.TO_VERIFY:
            ordered.append(gate_tasks[key])

    seen, unique = set(), []
    for t in ordered:
        if t["code"] not in seen:
            seen.add(t["code"])
            unique.append(t)
    return (unique[0] if unique else None), unique[1:]
