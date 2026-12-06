"""把检测单、公开文件、公共资源数据工具、中试回填、计算引擎、LLM 解释串起来。

evaluate() 的返回结构见 AGENTS.md 的"API 契约"。它是 CUJ 测试和 /api/evaluate 的唯一入口。
这里只做 IO 和组装：数值、档位、评级都来自 app/engine/。
"""
from __future__ import annotations

import hashlib
import itertools
import json

from app import ai, config, tools
from app.engine import assess, carbon as C, physics as P, rating as R

STAGES = ("sheet_only", "with_public")
PILOT = config.PILOT_SCENARIO
NO_HEAT = "S5_NO_WASTE_HEAT"
SCENARIOS = ("S1_BASELINE_CONFIRMED", "S2_BUYER_LHV_MIN", "S3_WASTE_HEAT_CONFIRMED", PILOT, NO_HEAT)  # 见 RULES.md 第 5 节
SENSITIVITY = ("S2_BUYER_LHV_MIN", NO_HEAT)   # 与 S4 同选时覆盖中试中的对应确认（RULES.md 5.2 终评后的敏感性分析）
EXCLUSIVE = (("S3_WASTE_HEAT_CONFIRMED", NO_HEAT),)   # 余热确认与余热不可用不能同选
M_PRESSED, M_DRIED = C.M_PRESSED, C.M_DRIED
UNIT_CARBON = "tCO2e/t湿泥"
CHOICE_LABELS = {"heat_source": "热源", "displaced_fuel": "被替代燃料"}


def combos():
    """页面和静态导出会用到的全部组合：只有检测单 1 种 + 调用公共资源数据后情景的合法子集（去掉互斥的）。"""
    yield "sheet_only", []
    for n in range(len(SCENARIOS) + 1):
        for sc in itertools.combinations(SCENARIOS, n):
            if not any(set(pair) <= set(sc) for pair in EXCLUSIVE):
                yield "with_public", list(sc)


def has_explain(scenarios: list | tuple) -> bool:
    """敏感性组合不生成 AI 解释（RULES.md 5.2）：S2 或 S5 与 S4 同选；S5 单独使用时也不生成（页面只在 S4 之后显示 S5）。"""
    return NO_HEAT not in scenarios and not (PILOT in scenarios and "S2_BUYER_LHV_MIN" in scenarios)


def load_sample(sample_id: str) -> dict:
    path = config.SAMPLES / f"{sample_id}.json"
    if not path.exists():
        raise KeyError(f"样品不存在：{sample_id}")
    return json.loads(path.read_text(encoding="utf-8"))


def load_pilot(sample_id: str) -> dict:
    """中试回填数据（S4）。目前只有示例数据。"""
    path = config.PILOT / f"{sample_id}.json"
    if not path.exists():
        raise KeyError(f"没有中试回填数据：{sample_id}")
    return json.loads(path.read_text(encoding="utf-8"))


def _params(name: str) -> dict:
    return json.loads((config.DATA / "params" / f"{name}.json").read_text(encoding="utf-8"))


def _run_id(sample: dict, stage: str, scenarios: list, params: dict) -> str:
    raw = json.dumps({"sample": sample, "stage": stage, "scenarios": scenarios, "rule": config.RULE_VERSION,
                      "params": params}, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]


class _Out:
    """收集 values 和 evidence，保证每个数字都带来源。"""

    def __init__(self):
        self.values, self.evidence = [], []

    def value(self, vid, label, value, unit, category, ref, evidence_ids=(), is_example=False):
        assert category in config.SOURCE_CATEGORIES, category
        v = {"id": vid, "label": label, "value": _r(value), "unit": unit,
             "source": {"category": category, "ref": ref, "evidence_ids": list(evidence_ids)}}
        if is_example:
            v["is_example"] = True
        self.values.append(v)

    def ev(self, eid, category, ref, quote, **extra):
        assert category in config.SOURCE_CATEGORIES, category
        if not any(e["id"] == eid for e in self.evidence):
            self.evidence.append({"id": eid, "category": category, "ref": ref, "quote": quote, **extra})
        return eid


def _ets_quote(r: dict) -> str:
    emis = (f"，{r['permit_year']} 年 SO2 {r['so2_t']} 吨、NOx {r['nox_t']} 吨（{r['emission_basis']}）"
            if r.get("permit_year") else "")
    return f"{r['name']}：{r['ets_sector']}（{r['ets_basis']}）{emis}"


def _r(x):
    return None if x is None else round(x, 4)


def evaluate(sample_id: str, stage: str = "sheet_only", scenarios: list | tuple = ()) -> dict:
    """引擎结果 + ai 字段（AI 读取检测单和环评、工具编排、解释；只作展示，不改任何数字和评级）。"""
    res = _evaluate_core(sample_id, stage, scenarios)
    if not has_explain(res["scenarios"]):
        res["ai"] = ai.annotate(res, None, load_sample(sample_id), with_explain=False)
        return res
    # 解释"相对上一步变了什么"：调用公共资源数据对比只有检测单；情景或中试回填对比无情景；
    # 中试回填之上再加情景（敏感性分析）对比只有中试回填
    prev = None
    if res["stage"] == "with_public":
        if not res["scenarios"]:
            prev = _evaluate_core(sample_id, "sheet_only")
        elif PILOT in res["scenarios"] and res["scenarios"] != [PILOT]:
            prev = _evaluate_core(sample_id, "with_public", [PILOT])
        else:
            prev = _evaluate_core(sample_id, "with_public", [])
    res["ai"] = ai.annotate(res, prev, load_sample(sample_id))
    return res


def _evaluate_core(sample_id: str, stage: str = "sheet_only", scenarios: list | tuple = ()) -> dict:
    if stage not in STAGES:
        raise ValueError(f"stage 只能是 {STAGES}")
    for s in scenarios:
        if s not in SCENARIOS:
            raise ValueError(f"未知情景 {s}")
    scenarios = [s for s in SCENARIOS if s in scenarios]   # 去重并固定顺序，保证同输入同输出
    if scenarios and stage != "with_public":
        raise ValueError("情景需要在调用公共资源数据之后使用")
    for pair in EXCLUSIVE:
        if set(pair) <= set(scenarios):
            raise ValueError(f"情景 {pair[0]} 与 {pair[1]} 不能同时选")

    sample = load_sample(sample_id)
    carbon_params, screening, scen_params = _params("carbon"), _params("screening"), _params("scenarios")
    thresholds = screening["params"]
    target_max = screening["fuel_user_targets_max"]["value"]
    out = _Out()

    # ---------- 中试回填（S4）：以实测确认为准，S1、S3 的效果已包含在内；
    # S2、S5 与之同选时是终评后的敏感性分析，覆盖中试中的买方确认、余热确认（RULES.md 5.2） ----------
    pilot = load_pilot(sample_id) if PILOT in scenarios else None
    notices = []
    if pilot:
        sp = scen_params["scenarios"][PILOT]
        texts = {**sp["conflicts"], **sp["overrides"]}
        notices = [{"code": f"{s}_WITH_PILOT", "message": texts[s]} for s in scenarios if s in texts]
    effective = [s for s in scenarios if s != PILOT and (not pilot or s in SENSITIVITY)]   # 真正起作用的假设情景
    scen = {s: scen_params["scenarios"][s] for s in effective}
    is_scenario = bool(effective)
    pilot_items = {it["key"]: it for it in pilot["items"]} if pilot else {}
    confirmed = {it["confirms"]: it for it in pilot_items.values() if it.get("confirms")}

    # ---------- 检测单 ----------
    m_in = sample["moisture_pct"] / 100
    hhv_d, h_d = sample["hhv_dry_MJkg"], sample["H_pct"]
    sheet_ref = f"{sample['lab']} {sample['date']} 检测；{sample['citation']}"
    sheet = [out.ev(assess.SHEET_EVIDENCE, "检测单实测", sheet_ref,
                    f"含水率 {sample['moisture_pct']}%，灰分 {sample['ash_pct']}%，pH {sample['pH']}，"
                    f"干基高位热值 {hhv_d} MJ/kg，湿基低位热值 {sample['lhv_wet_kJkg']} kJ/kg。{sample['basis_note']}")]
    lhv_wet = P.lhv_at_moisture(hhv_d, h_d, m_in)
    out.value("moisture_pct", "含水率", sample["moisture_pct"], "%", "检测单实测", sheet_ref, sheet)
    out.value("ash_pct", "灰分", sample["ash_pct"], "%", "检测单实测", sheet_ref, sheet)
    out.value("ph", "pH", sample["pH"], "-", "检测单实测", sheet_ref, sheet)
    out.value("lhv_wet_est_MJkg", "原样低位热值（估算）", lhv_wet, "MJ/kg", "检测单实测",
              "由检测单干基高位热值、氢含量、含水率按 00 文档 3.2 式估算", sheet)
    out.value("dry_solids_kg", "干固", P.dry_solids(m_in) * 1000, "kg/t湿泥", "检测单实测", "1 − 含水率", sheet)
    flags, suggestions = assess.screen(sample, lhv_wet, thresholds)
    pilot_ev = {key: out.ev(f"E-PILOT-{key}", pilot["source_category"], f"{it['label']}：{it['source']}",
                            f"{it['value']}{(' ' + it['unit']) if it['unit'] not in ('', '-') else ''}",
                            note=pilot["note"], is_example=it["is_example"])
                for key, it in pilot_items.items()}

    # ---------- 公共资源数据 ----------
    tool_calls, results = [], {}
    if stage == "with_public":
        # 调用哪些工具、什么顺序由 AI 任务 plan_tools 决定（只能从 tools.TOOLS 中选，校验在 app/ai.py）
        for step in ai.plan_tools(sample, sample["region"])["steps"]:
            res = tools.TOOLS[step["tool"]](**step["args"])
            results[step["tool"]] = res
            tool_calls.append({"tool": res["tool"], "args": res["args"], "dataset": res["dataset"],
                               "source_category": res["source_category"], "record_count": len(res["records"]),
                               "result_summary": res["result_summary"], "reason": step["reason"]})

    eia = tools.eia_facts()
    facts, doc = eia["facts"], eia["doc"]

    def eia_ev(fid):
        f = facts[fid]
        extra = {"note": f["note"]} if f.get("note") else {}
        return out.ev(f"E-{fid}", "公开文件", f"{doc['title']}，PDF 第 {f['page']} 页", f["quote"], **extra)

    # ---------- 现状基准 ----------
    outlets = results.get("查协同处置出路", {}).get("records", [])
    if outlets:
        receiver = outlets[0]
        ev_ids = [eia_ev(fid) for fid in receiver["eia_fact_ids"]]
        eia_ev("EIA_INCONSISTENT_60")
        eia_ev("EIA_INCONSISTENT_IW_LHV")
        baseline_state = "eia"
        if "S1_BASELINE_CONFIRMED" in scen:
            ev_ids.append(out.ev("E-S1", "情景预测", "情景 S1：现状基准确认", scen["S1_BASELINE_CONFIRMED"]["override"]))
            baseline_state = "confirmed"
        if "baseline" in confirmed:
            ev_ids.append(pilot_ev["baseline"])
            baseline_state = "confirmed"
        baseline = {"route_id": "A", "name": f"压滤到 {receiver['receive_moisture']:.0%}，送{receiver['short_name']}焚烧厂掺烧",
                    "receiver": receiver["name"], "evidence_ids": ev_ids}
    else:
        baseline_state = "unknown"
        baseline = {"route_id": None, "name": "现状处置路径未知（只有检测单）", "receiver": None, "evidence_ids": []}

    # ---------- 物理量（路线 A/B 共用压滤到 55%） ----------
    p55, p10 = P.product_mass(m_in, M_PRESSED), P.product_mass(m_in, M_DRIED)
    lhv55, lhv10 = P.lhv_at_moisture(hhv_d, h_d, M_PRESSED), P.lhv_at_moisture(hhv_d, h_d, M_DRIED)
    evap = p55 - p10
    product_heat = p10 * lhv10
    if outlets:
        rec_ref = f"检测单 + 环评接收含水率 55%（PDF 第 {facts['EIA_RECEIVE_MOISTURE']['page']} 页），按 00 文档 3.2 式计算"
        rec_ev = sheet + [eia_ev("EIA_RECEIVE_MOISTURE")]
        out.value("dewater_to_55_kg", "压滤到 55% 的脱水量", P.cumulative_water_removed(m_in, M_PRESSED) * 1000,
                  "kg/t湿泥", "公开文件", rec_ref, rec_ev)
        out.value("product_55_kg", "压滤泥质量（55%）", p55 * 1000, "kg/t湿泥", "公开文件", rec_ref, rec_ev)
        out.value("lhv_55_MJkg", "压滤泥低位热值（估算）", lhv55, "MJ/kg", "公开文件", rec_ref, rec_ev)
        out.value("extra_evaporation_kg", "路线 B 热干化需再蒸发的水", evap * 1000, "kg/t湿泥", "公开文件",
                  rec_ref + "；路线 B 干化终点 10%", rec_ev)
        out.value("product_10_kg", "路线 B 产品质量（10%）", p10 * 1000, "kg/t湿泥", "检测单实测", "路线 B 定义：干化到 10%",
                  sheet)
        out.value("lhv_10_MJkg", "路线 B 产品低位热值（估算）", lhv10, "MJ/kg", "检测单实测", "按 00 文档 3.2 式估算", sheet)
        out.value("product_heat_GJ", "路线 B 产品热量", product_heat, "GJ/t湿泥", "检测单实测", "产品质量 × 低位热值", sheet)
        out.value("drying_heat_share_min", "干化需热占产品热量（理论下限 k=1）",
                  P.thermal_drying_heat_gj(evap, k=1.0) / product_heat, "-", "公开文件",
                  "只计汽化潜热 2.26 GJ/t 水，效率 100%", rec_ev)
        k = carbon_params["params"]["drying_k"]
        out.value("drying_heat_share_k", f"干化需热占产品热量（k={k['value']}）",
                  P.thermal_drying_heat_gj(evap, k=k["value"]) / product_heat, "-", "假设", k["source"])

    # ---------- 中试实测的参数点值 ----------
    measured = {it["param"]: it["value"] for it in pilot_items.values() if it.get("param")}
    for key, it in pilot_items.items():
        if it.get("param"):
            out.value(f"pilot_{key}", it["label"], it["value"], it["unit"], pilot["source_category"],
                      f"{it['source']}；{pilot['note']}", [pilot_ev[key]], is_example=it["is_example"])
    calc_params = C.with_measured(carbon_params, measured) if measured else carbon_params

    # ---------- 路线 B：碳减排 ----------
    heat_rec = results.get("查余热源", {}).get("records")
    fuel_rec = results.get("查燃料用户", {}).get("records")
    fixed = {"heat_source": scen.get("S3_WASTE_HEAT_CONFIRMED", {}).get("heat_source"), "displaced_fuel": None}
    for it in pilot_items.values():
        for choice in fixed:
            if it.get(choice):
                fixed[choice] = it[choice]
    # S5 余热不可用：热源只在天然气、燃煤中取（覆盖中试的余热确认），不作为待核实的未知项排序
    heat_options = scen.get(NO_HEAT, {}).get("heat_source_options")
    if heat_options:
        fixed["heat_source"] = None
    calc_fixed = dict(fixed, heat_source=fixed["heat_source"] or heat_options)
    choices = carbon_params["choices"]
    unknowns = {k: list(choices[k]["options"]) for k, v in calc_fixed.items() if v is None}
    if baseline_state == "unknown":
        interval, annual, ranked = None, None, []
    else:
        interval = C.delta_e_interval(sample, calc_params, calc_fixed["heat_source"], calc_fixed["displaced_fuel"])
        ranked = C.rank_unknowns(sample, calc_params, unknowns, calc_fixed)
        annual = None
        if C.classify_value(interval) == R.POS:
            scale = carbon_params["regional_scale"]
            annual = C.annualize(interval, scale["value_t_per_day"])
    value_class = C.classify_value(interval)
    # 只有固定了碳参数选项的情景才影响碳区间；中试回填时碳区间由实测值算出（示例数据）
    if heat_options:
        carbon_cat = "情景预测"
    else:
        carbon_cat = pilot["source_category"] if pilot else ("情景预测" if any(fixed.values()) else "假设")
    carbon_ev = list(baseline["evidence_ids"]) + (["E-S3"] if "S3_WASTE_HEAT_CONFIRMED" in scen else []) + \
        [pilot_ev[k] for k, it in pilot_items.items()
         if it.get("param") or (it.get("heat_source") and not heat_options) or it.get("displaced_fuel")] + \
        ([out.ev("E-S5", "情景预测", "情景 S5：余热不可用", scen[NO_HEAT]["override"])] if heat_options else [])
    heat_text = f"；热源按情景 S5（余热不可用）在{'、'.join(heat_options)}中取，工况系数 k 按范围取" if heat_options else ""
    if interval is not None:
        if pilot:
            confirmed_text = ("热源、被替代燃料取中试确认（" + "、".join(v for v in fixed.values() if v) + "）") if not heat_options \
                else f"被替代燃料取中试确认（{fixed['displaced_fuel']}）{heat_text}"
            cref = ("RULES.md 4.1 公式；" + "、".join(f"{it['label']} {it['value']}" for it in pilot_items.values() if it.get("param"))
                    + "取中试实测；" + confirmed_text + "；其余参数见 data/params/carbon.json。" + pilot["note"])
        else:
            cref = ("RULES.md 4.1 公式；参数见 data/params/carbon.json（k、干化电耗、焚烧厂发电效率为假设范围，待专家校准）；"
                    f"未固定项：{'、'.join(CHOICE_LABELS[u] for u in unknowns) or '无'}{heat_text}")
        out.value("carbon_lo", "碳减排区间下限（B 相对现状 A）", interval[0], UNIT_CARBON, carbon_cat, cref, carbon_ev,
                  is_example=bool(pilot))
        out.value("carbon_hi", "碳减排区间上限（B 相对现状 A）", interval[1], UNIT_CARBON, carbon_cat, cref, carbon_ev,
                  is_example=bool(pilot))
    if annual is not None:
        scale = carbon_params["regional_scale"]
        aref = f"区间 × {scale['value_t_per_day']} 吨/日 × 365 天；{scale['source']}（{scale['status']}）"
        annual_ev = carbon_ev + [eia_ev("EIA_DEMAND")]
        out.value("carbon_annual_lo", "年化碳减排下限", annual[0], "tCO2e/年", "情景预测", aref, annual_ev,
                  is_example=bool(pilot))
        out.value("carbon_annual_hi", "年化碳减排上限", annual[1], "tCO2e/年", "情景预测", aref, annual_ev,
                  is_example=bool(pilot))
    for key, gain in ranked:
        out.value(f"spiral_gain_{key}", f"固定{CHOICE_LABELS[key]}后区间可缩小",
                  gain, UNIT_CARBON, carbon_cat, "RULES.md 3.5 按对结论的影响排序：当前宽度 − 固定后最坏宽度")

    channels, channel_evidence = [], {}
    ets_users = [r for r in fuel_rec or [] if r.get("ets_sector") in carbon_params["ets_sectors"]]
    if ets_users:
        channels.append("控排企业燃料替代")
        channel_evidence["控排企业燃料替代"] = [out.ev(
            "E-ETS", results["查燃料用户"]["source_category"], results["查燃料用户"]["dataset"],
            "；".join(_ets_quote(r) for r in ets_users) + f"。{results['查燃料用户']['ets_status']}")]
    channels += ["绿色金融披露", "CCER：暂无适用方法学"]

    # ---------- 路线 B：门槛、价值、潜力、证据、任务 ----------
    buyer_min = scen.get("S2_BUYER_LHV_MIN", {}).get("buyer_lhv_min_MJkg")
    gate_confirmed = {g: f"中试实测（示例）：{it['value']}" for g, it in confirmed.items() if g in R.GATE_KEYS}
    if buyer_min is not None:   # 敏感性：S2 换一个买方，覆盖中试中的买方确认（G2 按 S2 判）
        gate_confirmed.pop("G2", None)
    if heat_options and "G3" in gate_confirmed:   # 敏感性：余热不可用，改用燃料热源，G3 仍满足
        gate_confirmed["G3"] = scen[NO_HEAT]["g3_with_pilot"]
    heat_names = None if heat_rec is None else [
        f"{r['short_name']}（{config.CATEGORY_TEXT.get(r['source_category'], r['source_category'])}）" for r in heat_rec]
    items = assess.gate_items_b({
        "ph": sample.get("pH"), "product_lhv": lhv10, "buyer_lhv_min": buyer_min,
        "fuel_users": None if fuel_rec is None else [r["name"] for r in fuel_rec],
        "fuel_users_category": config.CATEGORY_TEXT.get(results["查燃料用户"]["source_category"], results["查燃料用户"]["source_category"])
        if fuel_rec is not None else None,
        "heat_sources": heat_names,
        "heat_confirmed": fixed["heat_source"] == "余热" and "S3_WASTE_HEAT_CONFIRMED" in scen,
        "confirmed": gate_confirmed,
    }, thresholds)
    gate_result = R.gate(items)
    kinds = assess.evidence_kinds_b({
        "baseline": baseline_state, "ph": sample.get("pH"),
        "fuel_users_category": results["查燃料用户"]["source_category"] if fuel_rec else None,
        # 可供量的证据类别看第一个候选（焚烧厂）；水泥窑余热锅炉只说明设备存在，不提高证据类别
        "heat_sources_category": heat_rec[0]["source_category"] if heat_rec else None,
        "confirmed": [g for g in confirmed if g in R.GATE_KEYS],
    })
    first_task, next_tasks = assess.tasks_b({
        "baseline_known": baseline_state != "unknown", "gate_items": items, "carbon_ranked": ranked,
        "heat_targets": [r["name"] for r in heat_rec or []], "fuel_targets": [r["name"] for r in fuel_rec or []],
        "sample_source": sample.get("source"), "target_max": target_max,
    })

    if buyer_min is not None:
        out.ev("E-S2", "情景预测", f"情景 S2（{scen['S2_BUYER_LHV_MIN']['label']}）：{scen['S2_BUYER_LHV_MIN']['source']}",
               f"买方要求低位热值 ≥ {buyer_min} MJ/kg")
        out.value("buyer_lhv_min_MJkg", "买方热值要求（示例）", buyer_min, "MJ/kg", "情景预测",
                  scen["S2_BUYER_LHV_MIN"]["source"], ["E-S2"])
        if items["G2"]["status"] == R.VIOLATED:
            iw = facts["EIA_IW_LHV"]
            bp_ev = [eia_ev("EIA_IW_LHV"), eia_ev("EIA_INCONSISTENT_IW_LHV")]
            frac = P.blend_fraction(buyer_min, lhv55, iw["value"])
            if frac is not None:
                out.value("bprime_blend_fraction", "B′ 需掺入的一般工业固废比例（质量比）", frac, "-", "情景预测",
                          f"线性掺配：(目标 − 压滤泥 {lhv55:.2f}) ÷ (工业固废 {iw['value']} − 压滤泥)；"
                          f"工业固废热值取{iw['field']}，环评 PDF 第 {iw['page']} 页（{iw['note']}）",
                          sheet + bp_ev + ["E-S2"])
            suggestions.append(dict(assess.bprime_suggestion(frac, buyer_min, iw["value"]), evidence_ids=bp_ev))
    if "S3_WASTE_HEAT_CONFIRMED" in scen:
        out.ev("E-S3", "情景预测", "情景 S3：余热接入确认", scen["S3_WASTE_HEAT_CONFIRMED"]["override"])
    if heat_rec:
        heat = results["查余热源"]
        sim = [r for r in heat_rec if r["source_category"] == heat["source_category"]]
        if sim:
            out.ev("E-HEAT", heat["source_category"], heat["dataset"].split("；")[0],
                   "候选余热源：" + "、".join(f"{r['name']}（{r['type']}，{r['note']}）" for r in sim))
        kilns = [r for r in heat_rec if r["source_category"] != heat["source_category"]]
        if kilns:
            out.ev("E-HEAT-KILN", kilns[0]["source_category"], heat["kiln_dataset"],
                   "；".join(f"{r['name']}登记{r['type']} {r['boiler_count']} 台（"
                            + "、".join(f"{k} {n} 台" for k, n in r["equipment"].items()) + f"）。{r['note']}"
                            for r in kilns))
    if fuel_rec:
        out.ev("E-FUEL", results["查燃料用户"]["source_category"], results["查燃料用户"]["dataset"],
               results["查燃料用户"]["result_summary"])
        kilns = [r["name"] for r in fuel_rec if r.get("ets_sector") in screening["building_material_sectors"]["value"]]
        if kilns:
            suggestions = [dict(assess.building_material_suggestion(kilns, sample, target_max), evidence_ids=["E-FUEL"])
                           if sg["code"] == "EXPLORE_BUILDING_MATERIAL" else sg for sg in suggestions]

    route_b = {
        "id": "B", "name": "压滤到 55%，热干化到 10%，作燃料外售",
        "gate": {"result": gate_result, "items": items, "evidence_kinds": kinds},
        "carbon": {"interval": None if interval is None else [_r(interval[0]), _r(interval[1])],
                   "unit": UNIT_CARBON, "value_class": value_class,
                   "annual_t": None if annual is None else [_r(annual[0]), _r(annual[1])],
                   "channels": channels, "channel_evidence_ids": channel_evidence, "fixed": fixed,
                   "note": None if interval is not None else "无法计算：现状基准未知"},
        "potential": R.potential(gate_result, value_class),
        "evidence_level": R.evidence_level(kinds),
        "is_scenario_prediction": is_scenario,
        "first_task": first_task,
        "next_tasks": next_tasks,
    }
    baseline["evidence_kind"] = kinds["baseline"]

    return {
        "run_id": _run_id(sample, stage, scenarios, {"carbon": carbon_params, "screening": screening,
                                                     "scenarios": scen_params, "pilot": pilot}),
        "rule_version": config.RULE_VERSION,
        "sample_id": sample_id,
        "stage": stage, "scenarios": scenarios,
        "report_status": R.report_status(pilot is not None, route_b["evidence_level"]),
        "notices": notices,
        "flags": flags,
        "baseline": baseline,
        "routes": [route_b],
        "suggestions": suggestions,
        "disclaimers": [carbon_params["disclaimer"], "本评估不含价格，不替代检测结论和商业报价。"],
        "values": out.values,
        "evidence": out.evidence,
        "tool_calls": tool_calls,
    }
