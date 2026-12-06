"""评级规则 v0.2（RULES.md 第 3 节）。取代 00 文档 3.3 节。
"""
from __future__ import annotations

# 门槛项状态
MET, VIOLATED, TO_VERIFY = "满足", "不满足", "待核"
ITEM_STATUSES = (MET, VIOLATED, TO_VERIFY)
GATE_KEYS = ("G1", "G2", "G3")   # 技术约束、出路、外部条件

# 门槛结论
PASS, PENDING_GATE, FAIL = "通过", "待核", "不通过"
GATE_RESULTS = (PASS, PENDING_GATE, FAIL)

# 价值（由碳减排区间得出，见 engine.carbon.classify_value）
POS, UNCERTAIN, NEG, UNKNOWN = "正", "不确定", "负", "未知"
VALUE_CLASSES = (POS, UNCERTAIN, NEG, UNKNOWN)

# 经济潜力
GOOD, CONDITIONAL, PENDING, LIMITED = "较有利", "条件性", "待判", "受限"
POTENTIAL_VALUES = (GOOD, CONDITIONAL, PENDING, LIMITED)

# 证据
EV_CURRENT, EV_LOCATABLE, EV_ASSUMED, EV_NONE_ITEM = "现行匹配", "可定位", "假设", "无"
EVIDENCE_KINDS = (EV_CURRENT, EV_LOCATABLE, EV_ASSUMED, EV_NONE_ITEM)
EV_FULL, EV_PARTIAL, EV_NONE = "充分", "部分", "不足"

# RULES.md 3.3 的判定表（唯一真源）
POTENTIAL_TABLE = {
    PASS:         {POS: GOOD,        UNCERTAIN: CONDITIONAL, NEG: LIMITED, UNKNOWN: PENDING},
    PENDING_GATE: {POS: CONDITIONAL, UNCERTAIN: PENDING,     NEG: LIMITED, UNKNOWN: PENDING},
    FAIL:         {POS: LIMITED,     UNCERTAIN: LIMITED,     NEG: LIMITED, UNKNOWN: LIMITED},
}


def gate(items: dict) -> str:
    """items: {"G1": {"status": "待核", "feasible_step": False}, "G2": {...}, "G3": {...}}

    任一"不满足"且 feasible_step 为假 → 不通过；否则任一"待核"（或"不满足"但有可行步骤）→ 待核；否则 → 通过。
    """
    statuses = [(items[k]["status"], bool(items[k].get("feasible_step"))) for k in GATE_KEYS]
    for status, _ in statuses:
        if status not in ITEM_STATUSES:
            raise ValueError(f"未知门槛状态：{status}")
    if any(status == VIOLATED and not step for status, step in statuses):
        return FAIL
    if any(status in (TO_VERIFY, VIOLATED) for status, _ in statuses):
        return PENDING_GATE
    return PASS


def potential(gate_result: str, value_class: str) -> str:
    """查 POTENTIAL_TABLE。"""
    return POTENTIAL_TABLE[gate_result][value_class]


def evidence_level(kinds: dict) -> str:
    """kinds: {"baseline": "可定位", "G1": "可定位", "G2": "可定位", "G3": "假设"}

    baseline 为"无" → 不足；四项全"现行匹配" → 充分；至少两项为"现行匹配"或"可定位" → 部分；其他 → 不足。
    """
    values = [kinds[k] for k in ("baseline",) + GATE_KEYS]
    for v in values:
        if v not in EVIDENCE_KINDS:
            raise ValueError(f"未知证据类别：{v}")
    if kinds["baseline"] == EV_NONE_ITEM:
        return EV_NONE
    if all(v == EV_CURRENT for v in values):
        return EV_FULL
    if sum(v in (EV_CURRENT, EV_LOCATABLE) for v in values) >= 2:
        return EV_PARTIAL
    return EV_NONE


# 报告状态（RULES.md 5.1）
REPORT_INITIAL, REPORT_FINAL = "初评", "终评，可签发"


def report_status(pilot_measured: bool, level: str) -> str:
    """录入中试实测结果且证据充分 → 终评，可签发；否则 → 初评。"""
    return REPORT_FINAL if pilot_measured and level == EV_FULL else REPORT_INITIAL
