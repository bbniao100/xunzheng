"""M3：四个 AI 任务。全部经 app/llm.py 调用；模型输出 JSON，在这里校验结构，校验失败抛 AIOutputError，不做修正。

    extract_sheet  检测单文本 → 字段、数值、单位、口径、原文行号和引文（不推算、不换算）
    extract_eia    环评相关页 → 现状处置路径、接收含水率、规模、工业固废热值、内部不一致（每条带页码、行号、引文）
    plan_tools     样品和地区 → 要调用的工具和顺序（只能从 app/tools.TOOLS 中选）
    explain        evaluate 的结果 → 人话解释和下一步（不得出现结果里没有的数字，不得改评级）

AI 结果只用于展示（"AI 读取"）和编排工具顺序；数值、档位、评级仍由 app/engine/ 产生，环评事实仍以人工摘录为准。
行号指 data/docs/fy_eia_pages.txt 的物理行号（从 1 起）。
"""
from __future__ import annotations

import difflib
import json
import re
import sys
import time
import urllib.error

from app import config, llm, tools

EIA_TEXT = config.DOCS / "fy_eia_pages.txt"
SHEET_START, SHEET_END = "本次报告根据杭州富阳水务有限公司", "注：ND表示未检出"   # 表 4.2-5 所在段落
QUOTE_SPAN = 6   # 一条引文最多跨越的后续行数
AI_LABEL = "AI 读取"
MODEL_LABEL = "通用大模型"   # 对外不出现具体模型名（PROFILE.md"模型策略"）；缓存键仍用 config.LLM_MODEL
# 给用户看的文字里不说这些（PROFILE.md"术语与表述"；"风险螺旋"统一说"按对结论的影响排序"）
BANNED_WORDS = ("公共数据", "公开数据", "风险螺旋")


class AIOutputError(ValueError):
    """模型输出不符合约定：不是 JSON、缺字段、引文找不到、数字不在原文或结果里、工具不在白名单。"""


# ---------------------------------------------------------------- 原文与定位

def load_doc(path=EIA_TEXT) -> dict:
    """{行号: (页码, 文本)}。页码取自"==== PDF第N页 ===="标记，标记之前的行页码为 None。"""
    lines, page = {}, None
    for n, text in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        m = re.fullmatch(r"==== PDF第(\d+)页 ====", text.strip())
        if m:
            page = int(m.group(1))
        lines[n] = (page, text)
    return lines


def sheet_lines(doc: dict) -> dict:
    """检测单（表 4.2-5）所在的行。"""
    start = next((n for n, (_, t) in doc.items() if SHEET_START in t), None)
    end = next((n for n, (_, t) in doc.items() if SHEET_END in t), None)
    if start is None or end is None or end < start:
        raise ValueError("原文中找不到检测单（表 4.2-5）")
    return {n: doc[n] for n in range(start, end + 1)}


def numbered(lines: dict) -> str:
    return "\n".join(f"L{n}｜{t}" for n, (_, t) in lines.items())


def _norm(s: str) -> str:
    return re.sub(r"\s+", "", s)


def quote_lines(doc: dict, line: int, quote: str, span: int = QUOTE_SPAN) -> list | None:
    """引文（去空白后）在原文中的出现位置必须覆盖第 line 行；返回覆盖的行号，找不到返回 None。

    模型给的行号常常是引文中间的某一行（引文从上一行行尾开始），所以按"覆盖"判断，而不是要求恰好是起始行。
    """
    q = _norm(quote)
    if not q or line not in doc:
        return None
    nums = [n for n in range(line - span, line + span + 1) if n in doc]
    starts, joined = [], ""
    for n in nums:
        starts.append(len(joined))
        joined += _norm(doc[n][1])
    ends = starts[1:] + [len(joined)]
    i = joined.find(q)
    while i != -1:
        covered = [n for n, s0, s1 in zip(nums, starts, ends) if s0 < i + len(q) and s1 > i]
        if line in covered:
            return covered
        i = joined.find(q, i + 1)
    return None


def locate_on_page(doc: dict, page: int, quote: str) -> list | None:
    """引文（去空白后）在第 page 页的位置，返回覆盖的行号；找不到返回 None。行号由代码查找，不由模型给出。"""
    q = _norm(quote)
    nums = [n for n, (p, _) in doc.items() if p == page]
    if not q or not nums:
        return None
    starts, joined = [], ""
    for n in nums:
        starts.append(len(joined))
        joined += _norm(doc[n][1])
    i = joined.find(q)
    if i == -1:
        return None
    ends = starts[1:] + [len(joined)]
    return [n for n, s0, s1 in zip(nums, starts, ends) if s0 < i + len(q) and s1 > i]


def quote_found(doc: dict, line: int, quote: str) -> bool:
    return quote_lines(doc, line, quote) is not None


_NUM = re.compile(r"[-−]?\d+(?:\.\d+)?")


def numbers_in(text: str) -> list:
    return [float(x.replace("−", "-")) for x in _NUM.findall(text)]


def _same(a: float, b: float) -> bool:
    return abs(a - b) < 1e-9


# ---------------------------------------------------------------- 调用与结构校验

_MEMO: dict = {}   # 同一进程内同一请求只调一次（record 模式下 llm.chat 每次都会联网并覆盖缓存）
MAX_TOKENS = 16000   # 模型默认先思考（实测 EIA 抽取思考约 2.7k token），4096 会截断
TIMEOUT = 120   # 单个请求的超时（秒）
RETRY_STATUS, RETRY_WAITS = (429, 500, 502, 503, 504, 529), (5,)   # 中转站偶发 503 或超时：同一请求重发一次，不降级
RESUME = False   # record 模式下已录且校验通过的条目直接复用（scripts/record_llm.py 默认开启）


def _chat(task: str, messages: list, system: str) -> str:
    if RESUME and config.LLM_MODE == "record":
        try:
            return llm.chat(task, messages, system=system, mode="replay")
        except llm.ReplayMiss:
            pass
    for wait in (*RETRY_WAITS, None):
        try:
            return llm.chat(task, messages, system=system, max_tokens=MAX_TOKENS, timeout=TIMEOUT)
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as e:
            retryable = not isinstance(e, urllib.error.HTTPError) or e.code in RETRY_STATUS
            if not retryable or wait is None:
                raise
            print(f"[ai] {task}：{e!r}，{wait} 秒后重试一次", file=sys.stderr, flush=True)
            time.sleep(wait)


def _ask(task: str, system: str, user: str, validate) -> tuple:
    """调用、解析、校验。record 模式下校验失败的输出会从缓存删除，不留作回放依据。"""
    messages = [{"role": "user", "content": user}]
    key = llm._key(task, config.LLM_MODEL, messages, 0.0, system)
    if key not in _MEMO:
        _MEMO[key] = _chat(task, messages, system)
    try:
        obj = validate(parse_json(_MEMO[key], task))
    except AIOutputError:
        _MEMO.pop(key, None)
        if config.LLM_MODE == "record":
            llm._cache_path(task, key).unlink(missing_ok=True)
        raise
    return obj, {"task": task, "model": MODEL_LABEL, "cache_key": key}


def parse_json(text: str, task: str) -> dict:
    """只接受一个 JSON 对象；允许外面包一层 ```json 代码块（格式，不是内容修正）。"""
    s = text.strip()
    m = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", s, re.S)
    if m:
        s = m.group(1)
    try:
        obj = json.loads(s)
    except json.JSONDecodeError as e:
        raise AIOutputError(f"{task}：输出不是 JSON（{e}）：{text[:200]}") from None
    if not isinstance(obj, dict):
        raise AIOutputError(f"{task}：输出必须是 JSON 对象")
    return obj


_NUMBER, _TEXT, _INT, _SCALAR = "number", "text", "int", "number_or_text"


def _check(obj, spec: dict, where: str) -> dict:
    """spec = {字段: (类型, 可否为 null)}；多余字段、缺字段、类型不符都报错。"""
    if not isinstance(obj, dict):
        raise AIOutputError(f"{where}：必须是对象")
    extra, missing = set(obj) - set(spec), set(spec) - set(obj)
    if extra or missing:
        raise AIOutputError(f"{where}：多余字段 {sorted(extra)}，缺字段 {sorted(missing)}")
    for k, (kind, nullable) in spec.items():
        v = obj[k]
        if v is None:
            if not nullable:
                raise AIOutputError(f"{where}.{k}：不能为 null")
            continue
        ok = {_NUMBER: isinstance(v, (int, float)) and not isinstance(v, bool),
              _INT: isinstance(v, int) and not isinstance(v, bool),
              _TEXT: isinstance(v, str) and v.strip() != "",
              _SCALAR: (isinstance(v, (int, float)) and not isinstance(v, bool)) or (isinstance(v, str) and v.strip() != ""),
              list: isinstance(v, list), dict: isinstance(v, dict)}[kind]
        if not ok:
            raise AIOutputError(f"{where}.{k}：类型应为 {kind}，实际 {v!r}")
    return obj


def _check_cite(doc: dict, item: dict, where: str) -> None:
    """检测单：模型给行号，引文必须覆盖该行。"""
    line = item["line"]
    if line not in doc:
        raise AIOutputError(f"{where}：行号 {line} 不在原文范围内")
    if not quote_found(doc, line, item["quote"]):
        raise AIOutputError(f"{where}：引文不在第 {line} 行：{item['quote']}")


def _check_page_cite(doc: dict, item: dict, where: str) -> list:
    """环评：模型给页码，引文必须在该页逐字找到；返回代码查到的行号（模型数长文档的行号会差一两行）。"""
    lines = locate_on_page(doc, item["page"], item["quote"])
    if lines is None:
        raise AIOutputError(f"{where}：引文不在 PDF 第 {item['page']} 页：{item['quote']}")
    return lines


def _check_value_in_quote(value, quote: str, where: str) -> None:
    """不推算：数值必须原样出现在引文里；文字值里的数字也必须出现在引文里。"""
    nums = numbers_in(quote)
    wanted = [value] if isinstance(value, (int, float)) and not isinstance(value, bool) else numbers_in(str(value))
    for x in wanted:
        if not any(_same(x, n) for n in nums):
            raise AIOutputError(f"{where}：数值 {x} 不在引文中（不得推算或换算）：{quote}")


# ---------------------------------------------------------------- extract_sheet

# 字段键 → (表内名称, 样品 JSON 中的路径, 期望单位)。pipeline 仍以 data/samples/ 为准，这里只用于比对。
SHEET_FIELDS = {
    "fixed_carbon_pct": ("固定碳", ("fixed_carbon_pct",), "%"),
    "volatile_pct": ("挥发分", ("volatile_pct",), "%"),
    "S_pct": ("全硫", ("S_pct",), "%"),
    "hhv_dry": ("干基高位热值", ("hhv_dry_MJkg",), "MJ/kg"),
    "hhv_wet": ("湿基高位热值", ("hhv_wet_MJkg",), "MJ/kg"),
    "lhv_wet": ("湿基低位热值", ("lhv_wet_kJkg",), "kJ/kg"),
    "ash_pct": ("灰分", ("ash_pct",), "%"),
    "H_pct": ("氢", ("H_pct",), "%"),
    "O_pct": ("氧", ("O_pct",), "%"),
    "N_pct": ("氮", ("N_pct",), "%"),
    "Cl_pct": ("氯", ("Cl_pct",), "%"),
    "C_pct": ("碳", ("C_pct",), "%"),
    "moisture_pct": ("含水率", ("moisture_pct",), "%"),
    "pH": ("腐蚀性 pH 值", ("pH",), "无量纲"),
    "F_gkg": ("毒性物质含量：氟", ("F_gkg",), "g/kg"),
    **{f"leach_{el}": (f"浸出毒性：{name}", ("leach_mgL", el), "mg/L")
       for el, name in (("Hg", "汞"), ("Cr6", "六价铬"), ("Fe", "铁"), ("Cr", "铬"), ("Cu", "铜"),
                        ("Pb", "铅"), ("Zn", "锌"), ("As", "砷"), ("Cd", "镉"), ("Ni", "镍"))},
}
SHEET_META = {"entrusted_by": "委托单位", "lab": "检测机构", "date": "委托（检测）日期"}
BASES = ("干基", "湿基", "收到基", "未注明")
HEAT_TYPES = ("高位", "低位", "不适用")

SHEET_SYSTEM = ("你是检测报告字段抽取器。只从给定原文逐字读取：不推算、不换算单位、不补全原文没有写明的口径。"
                "只输出一个 JSON 对象，不要输出任何其他文字；字符串里需要引号时用中文引号“”，不要用英文双引号。")


def _sheet_prompt(lines: dict) -> str:
    keys = "\n".join(f"- {k}：{v[0]}" for k, v in SHEET_FIELDS.items())
    meta = "\n".join(f"- {k}：{v}" for k, v in SHEET_META.items())
    return f"""下面是一份污泥检测单的原文，每行前面的"L数字｜"是行号（不属于原文）。

任务：抽取检测结果表中的每个检测项目，以及委托单位、检测机构、日期。

输出 JSON 结构：
{{"meta": {{"entrusted_by": 引用, "lab": 引用, "date": 引用}},
  "fields": [{{"key": 字段键, "label": 原文中的项目名称, "value": 数值 | "ND" | null, "unit": 原文单位 | null,
              "basis": "干基" | "湿基" | "收到基" | "未注明", "heat_value_type": "高位" | "低位" | "不适用",
              "line": 行号, "quote": 原文引文}}]}}
其中"引用"= {{"value": 原文文字, "line": 行号, "quote": 原文引文}}。

规则：
1. value 填原文写的数字，写成 JSON 数字（不加引号），数值原样照抄（包括负号和小数位），不要换算单位；原文写 ND（未检出）就填字符串 "ND"；原文没有数值填 null。
2. unit 照抄原文单位（例如原文写 KJ/kg 就填 KJ/kg）。
3. basis：只有引文里写了"干基""湿基""收到基"才填对应值，否则填"未注明"。heat_value_type：只有引文里写了"高位""低位"才填，否则填"不适用"。
4. line 是该项目所在行的行号；quote 从该行逐字复制（可以只复制一部分，标点、大小写都必须与原文一致）。label 必须出现在 quote 里。
5. meta 的 value 必须逐字出现在 quote 里，quote 可以跨行（line 填起始行）。
6. 字段键只能从下表选，每个最多出现一次：
{keys}
meta 字段：
{meta}

原文：
{numbered(lines)}"""


def validate_sheet(obj: dict, doc: dict) -> dict:
    _check(obj, {"meta": (dict, False), "fields": (list, False)}, "extract_sheet")
    _check(obj["meta"], {k: (dict, False) for k in SHEET_META}, "extract_sheet.meta")
    for k in SHEET_META:
        m = _check(obj["meta"][k], {"value": (_TEXT, False), "line": (_INT, False), "quote": (_TEXT, False)},
                   f"extract_sheet.meta.{k}")
        _check_cite(doc, m, f"extract_sheet.meta.{k}")
        if _norm(m["value"]) not in _norm(m["quote"]):
            raise AIOutputError(f"extract_sheet.meta.{k}：value 不在引文中")
    if not obj["fields"]:
        raise AIOutputError("extract_sheet.fields：为空")
    seen = set()
    for i, f in enumerate(obj["fields"]):
        where = f"extract_sheet.fields[{i}]"
        _check(f, {"key": (_TEXT, False), "label": (_TEXT, False), "value": (_SCALAR, True), "unit": (_TEXT, True),
                   "basis": (_TEXT, False), "heat_value_type": (_TEXT, False), "line": (_INT, False),
                   "quote": (_TEXT, False)}, where)
        if f["key"] not in SHEET_FIELDS:
            raise AIOutputError(f"{where}：未知字段键 {f['key']}")
        if f["key"] in seen:
            raise AIOutputError(f"{where}：字段键重复 {f['key']}")
        seen.add(f["key"])
        if f["basis"] not in BASES or f["heat_value_type"] not in HEAT_TYPES:
            raise AIOutputError(f"{where}：口径取值非法 {f['basis']} / {f['heat_value_type']}")
        _check_cite(doc, f, where)
        q = _norm(f["quote"])
        if _norm(f["label"]) not in q:
            raise AIOutputError(f"{where}：label 不在引文中")
        if f["basis"] != "未注明" and f["basis"] not in q:
            raise AIOutputError(f"{where}：引文没有写明 {f['basis']}，应填未注明（不推算口径）")
        if f["heat_value_type"] != "不适用" and f["heat_value_type"] not in q:
            raise AIOutputError(f"{where}：引文没有写明 {f['heat_value_type']}（不推算口径）")
        if isinstance(f["value"], str):
            if f["value"] != "ND" or "ND" not in f["quote"]:
                raise AIOutputError(f"{where}：文字值只能是原文中的 ND")
        elif f["value"] is not None:
            _check_value_in_quote(f["value"], f["quote"], where)
        if f["unit"] is not None and _norm(f["unit"]).lower() not in q.lower():
            raise AIOutputError(f"{where}：单位 {f['unit']} 不在引文中（不换算单位）")
    return obj


def _sample_value(sample: dict, path: tuple):
    v = sample
    for p in path:
        if not isinstance(v, dict) or p not in v:
            return None
        v = v[p]
    return v


def compare_sheet(reading: dict, sample: dict) -> list:
    """AI 读取的检测单 vs data/samples/ 中的人工录入。"""
    got = {f["key"]: f for f in reading["fields"]}
    rows = []
    for key, (label, path, unit) in SHEET_FIELDS.items():
        manual, f = _sample_value(sample, path), got.get(key)
        if f is None:
            status = "AI 未抽到"
        else:
            same_value = (f["value"] == manual if isinstance(manual, str) or isinstance(f["value"], str)
                          else f["value"] is not None and manual is not None and _same(f["value"], manual))
            same_unit = f["unit"] is not None and f["unit"].lower() == unit.lower()
            status = "一致" if same_value and same_unit else "不一致"
        rows.append({"key": key, "label": label, "manual_value": manual, "manual_unit": unit,
                     "ai_value": None if f is None else f["value"], "ai_unit": None if f is None else f["unit"],
                     "line": None if f is None else f["line"], "status": status})
    for k, mk in (("lab", "lab"), ("entrusted_by", "entrusted_by")):
        v = reading["meta"][k]["value"]
        rows.append({"key": k, "label": SHEET_META[k], "manual_value": sample.get(mk), "manual_unit": None,
                     "ai_value": v, "ai_unit": None, "line": reading["meta"][k]["line"],
                     "status": "一致" if v == sample.get(mk) else "不一致"})
    return rows


def extract_sheet(sample: dict | None = None) -> dict:
    doc = load_doc()
    lines = sheet_lines(doc)
    obj, meta = _ask("extract_sheet", SHEET_SYSTEM, _sheet_prompt(lines), lambda o: validate_sheet(o, lines))
    out = {"label": AI_LABEL, **meta, "source": f"{EIA_TEXT.name} 第 {min(lines)}–{max(lines)} 行（PDF 第 "
                                                f"{lines[min(lines)][0]} 页，表 4.2-5）", **obj}
    if sample is not None:
        out["comparison"] = compare_sheet(obj, sample)
    return out


# ---------------------------------------------------------------- extract_eia

EIA_FIELDS = {
    "receive_path": "现状处置路径：富阳的市政污泥在哪里、处理到什么程度、送到哪里处置（文字）",
    "receive_moisture": "焚烧厂接收市政污泥的含水率（数值）",
    "demand": "富阳区市政污泥需要焚烧的量（数值）",
    "planned_capacity": "本次技改规划的市政污泥处理规模（数值）",
    "iw_lhv": "富阳区一般工业固废的热值（数值）",
}
EIA_NUMERIC = ("receive_moisture", "demand", "planned_capacity", "iw_lhv")
# AI 字段 → 人工摘录 fact id
EIA_FACT_MAP = {"receive_path": "EIA_RECEIVE_PATH", "receive_moisture": "EIA_RECEIVE_MOISTURE",
                "demand": "EIA_DEMAND", "planned_capacity": "EIA_PLANNED_CAPACITY", "iw_lhv": "EIA_IW_LHV"}
EIA_INCONSISTENCY_FACTS = ("EIA_INCONSISTENT_60", "EIA_INCONSISTENT_IW_LHV")   # 人工摘录中的"内部不一致"

EIA_SYSTEM = ("你是环评报告事实抽取器。只依据给定原文作答，每条事实都必须附原文引文、页码、行号；"
              "不推算、不换算单位、不把规划值说成现状。只输出一个 JSON 对象，不要输出任何其他文字；字符串里需要引号时用中文引号“”，不要用英文双引号。")


def _eia_prompt(doc: dict) -> str:
    fields = "\n".join(f"- {k}：{v}" for k, v in EIA_FIELDS.items())
    return f"""下面是一份环评报告书（报批稿）中与市政污泥、一般工业固废有关的页面。
"==== PDF第N页 ===="标记之后的行属于 PDF 第 N 页。

任务：抽取下列事实，并找出报告内部前后不一致的地方。
{fields}

输出 JSON 结构：
{{"facts": {{"receive_path": 事实 | null, "receive_moisture": 事实 | null, "demand": 事实 | null,
            "planned_capacity": 事实 | null, "iw_lhv": 事实 | null}},
  "inconsistencies": [{{"topic": 主题, "description": 一句话说明哪里不一致,
                        "citations": [{{"page": 页码, "quote": 原文引文, "value": JSON 数字 | null}}, ...]}}]}}
其中"事实"= {{"value": 数值或文字, "unit": 原文单位 | null, "page": 页码, "quote": 原文引文,
             "caveat": 需要提醒读者的限定（例如是规划值、口径待核、时间点）| null}}。

规则：
1. 数值事实的 value 填原文写的数字，写成 JSON 数字（不加引号），原样照抄，不换算（原文写 55% 就填 55，unit 填 "%"；原文写 18837kJ/kg 就填 18837，unit 填 "kJ/kg"）。
2. receive_path 的 value 用一句话概括，其中出现的数字必须在 quote 里。
3. quote 从原文逐字复制，标点（包括中文引号、全角符号）必须与原文一致；可以跨行，但不能跨页；page 填引文所在页。
   quote 里不要加换行符。
4. 原文找不到的事实填 null，不要猜。
5. 每条不一致至少给 2 条 citations，分别指向互相矛盾的原文。description 中出现的数字必须原样出现在它的 citations 的引文里或是其页码；
   不要自己计算倍数、差值、比例。
   没有发现不一致就给空数组。

原文：
{chr(10).join(t for _, t in doc.values())}"""


_CITE = {"page": (_INT, False), "quote": (_TEXT, False)}
_REF = re.compile(r"[表图]\s*\d+(?:\.\d+)*(?:-\d+)?|第\s*\d+\s*页")   # 表号、图号、页码不是数值


def validate_eia(obj: dict, doc: dict) -> dict:
    _check(obj, {"facts": (dict, False), "inconsistencies": (list, False)}, "extract_eia")
    _check(obj["facts"], {k: (dict, True) for k in EIA_FIELDS}, "extract_eia.facts")
    for k, f in obj["facts"].items():
        if f is None:
            continue
        where = f"extract_eia.facts.{k}"
        kind = _NUMBER if k in EIA_NUMERIC else _TEXT
        _check(f, {"value": (kind, False), "unit": (_TEXT, True), "caveat": (_TEXT, True), **_CITE}, where)
        f["lines"] = _check_page_cite(doc, f, where)
        _check_value_in_quote(f["value"], f["quote"], where)
    for i, inc in enumerate(obj["inconsistencies"]):
        where = f"extract_eia.inconsistencies[{i}]"
        _check(inc, {"topic": (_TEXT, False), "description": (_TEXT, False), "citations": (list, False)}, where)
        if len(inc["citations"]) < 2:
            raise AIOutputError(f"{where}：至少需要 2 条引文")
        allowed = []
        for j, c in enumerate(inc["citations"]):
            _check(c, {"value": (_NUMBER, True), **_CITE}, f"{where}.citations[{j}]")
            c["lines"] = _check_page_cite(doc, c, f"{where}.citations[{j}]")
            if c["value"] is not None:
                _check_value_in_quote(c["value"], c["quote"], f"{where}.citations[{j}]")
            allowed += numbers_in(c["quote"]) + [c["page"]]
        for x in numbers_in(_REF.sub("", inc["description"])):
            if not any(_same(abs(x), abs(a)) for a in allowed):
                raise AIOutputError(f"{where}：说明中的数字 {x} 不在引文中")
    return obj


_UNITS = {"%": "%", "含水率（小数）": "fraction", "t/d": "t/d", "吨/天": "t/d", "吨/日": "t/d", "t/天": "t/d",
          "kj/kg": "kJ/kg", "mj/kg": "MJ/kg"}
_FACTORS = {("%", "fraction"): 0.01, ("kJ/kg", "MJ/kg"): 0.001, ("MJ/kg", "kJ/kg"): 1000.0}


def _convert(value, unit_from, unit_to):
    """把 AI 读到的原文数值换算到人工摘录的单位，换不了返回 None。只用于比对，不进入评估。"""
    f, t = _UNITS.get((unit_from or "").strip().lower()), _UNITS.get((unit_to or "").strip().lower())
    if f is None or t is None:
        return None
    return value if f == t else (value * _FACTORS[(f, t)] if (f, t) in _FACTORS else None)


def _overlap(a: str, b: str) -> bool:
    a, b = _norm(a), _norm(b)
    m = difflib.SequenceMatcher(None, a, b, autojunk=False).find_longest_match(0, len(a), 0, len(b))
    return m.size >= min(12, len(a), len(b))


def compare_eia(reading: dict, facts_doc: dict) -> dict:
    """AI 抽取 vs data/docs/fy_eia_facts.json 的人工摘录，逐条比对。"""
    facts = {f["id"]: f for f in facts_doc["facts"]}
    rows = []
    for key, fid in EIA_FACT_MAP.items():
        manual, ai_f = facts[fid], reading["facts"].get(key)
        row = {"fact_id": fid, "field": manual["field"], "manual": {"value": manual["value"], "unit": manual.get("unit"),
                                                                     "page": manual["page"], "quote": manual["quote"],
                                                                     "note": manual.get("note")},
               "ai": ai_f, "value_match": None, "page_match": None, "quote_match": None}
        if ai_f is None:
            row["status"], row["note"] = "AI 未抽到", ""
            rows.append(row)
            continue
        row["page_match"] = ai_f["page"] == manual["page"]
        row["quote_match"] = _overlap(ai_f["quote"], manual["quote"])
        if key in EIA_NUMERIC:
            conv = _convert(ai_f["value"], ai_f["unit"], manual.get("unit"))
            row["value_match"] = conv is not None and _same(conv, manual["value"])
        notes = []
        if row["value_match"] is False:
            notes.append(f"数值不同：AI {ai_f['value']} {ai_f['unit'] or ''}，人工 {manual['value']} {manual.get('unit', '')}")
        if not row["page_match"]:
            notes.append(f"引用页不同：AI 第 {ai_f['page']} 页，人工第 {manual['page']} 页")
        elif not row["quote_match"]:
            notes.append("同页但引文不同")
        if row["value_match"] is False:
            row["status"] = "不一致"
        elif row["page_match"] and row["quote_match"]:
            row["status"] = "一致"
        else:
            row["status"] = "数值一致，出处不同" if row["value_match"] else "出处不同"
        row["note"] = "；".join(notes)
        rows.append(row)

    used = set()
    for fid in EIA_INCONSISTENCY_FACTS:
        manual = facts[fid]
        matched = next((inc for i, inc in enumerate(reading["inconsistencies"]) if i not in used and any(
            c["page"] == manual["page"] and _overlap(c["quote"], manual["quote"]) for c in inc["citations"])), None)
        if matched is not None:
            used.add(reading["inconsistencies"].index(matched))
        rows.append({"fact_id": fid, "field": manual["field"],
                     "manual": {"value": manual["value"], "unit": manual.get("unit"), "page": manual["page"],
                                "quote": manual["quote"], "note": manual.get("note")},
                     "ai": matched, "value_match": None, "page_match": matched is not None,
                     "quote_match": matched is not None, "status": "一致" if matched else "AI 未抽到",
                     "note": "" if matched else "AI 没有指出这一处不一致"})
    extra = [inc for i, inc in enumerate(reading["inconsistencies"]) if i not in used]
    return {"rows": rows, "ai_extra_inconsistencies": extra,
            "summary": {s: sum(1 for r in rows if r["status"] == s) for s in
                        ("一致", "数值一致，出处不同", "出处不同", "不一致", "AI 未抽到")}}


def extract_eia() -> dict:
    doc = load_doc()
    obj, meta = _ask("extract_eia", EIA_SYSTEM, _eia_prompt(doc), lambda o: validate_eia(o, doc))
    facts_doc = tools.eia_facts()["doc"]
    return {"label": AI_LABEL, **meta, "source": facts_doc["title"],
            "note": "AI 抽取结果仅作展示；评估仍以人工摘录（data/docs/fy_eia_facts.json）为准",
            **obj, "comparison": compare_eia(obj, facts_doc)}


# ---------------------------------------------------------------- plan_tools

PLAN_SYSTEM = ("你是数据调用编排器。只能从给定的工具清单中选择工具，不能编造工具或参数。"
               "只输出一个 JSON 对象，不要输出任何其他文字；字符串里需要引号时用中文引号“”，不要用英文双引号。")


def _tool_doc(fn) -> str:
    return ((fn.__doc__ or "").strip().splitlines() or [""])[0]


def _plan_prompt(sample: dict, region: str) -> str:
    tool_list = "\n".join(f"- {name}：{_tool_doc(fn)}（参数：region）" for name, fn in tools.TOOLS.items())
    return f"""一份污泥检测单已经读完，现在要调用本地的公共资源数据，回答三个问题：
1. 这批污泥现在怎么处置（现状基准）、区域规模多大；
2. 路线 B（压滤后热干化到含水率 10%，作燃料外售）有没有可用的热源（余热）；
3. 有没有可能接收污泥燃料的燃料用户。

样品：{sample['sample_id']}，来自{sample['source']}，地区：{region}。

可用工具（只能从这里选，名称必须一字不差）：
{tool_list}

输出 JSON 结构：
{{"steps": [{{"tool": 工具名, "args": {{"region": "{region}"}}, "reason": 一句话说明为什么调用、回答哪个问题}}]}}
steps 的顺序就是调用顺序；先调用的结果是后面判断的前提。同一工具不要重复调用。
reason 是给用户看的：数据统称"公共资源数据"，不要写"公共数据""公开数据"。"""


def validate_plan(obj: dict, region: str) -> dict:
    _check(obj, {"steps": (list, False)}, "plan_tools")
    if not obj["steps"]:
        raise AIOutputError("plan_tools.steps：为空")
    seen = set()
    for i, s in enumerate(obj["steps"]):
        where = f"plan_tools.steps[{i}]"
        _check(s, {"tool": (_TEXT, False), "args": (dict, False), "reason": (_TEXT, False)}, where)
        if s["tool"] not in tools.TOOLS:
            raise AIOutputError(f"{where}：工具 {s['tool']!r} 不在 app/tools.TOOLS 中")
        if s["tool"] in seen:
            raise AIOutputError(f"{where}：工具 {s['tool']} 重复")
        seen.add(s["tool"])
        if s["args"] != {"region": region}:
            raise AIOutputError(f"{where}：参数只能是 {{'region': {region!r}}}，实际 {s['args']}")
        _check_wording(s["reason"], where)
    return obj


def _check_wording(text: str, where: str) -> None:
    bad = next((w for w in BANNED_WORDS if w in text), None)
    if bad:
        raise AIOutputError(f"{where}：给用户看的文字里不能出现“{bad}”：{text}")


def plan_tools(sample: dict, region: str) -> dict:
    obj, meta = _ask("plan_tools", PLAN_SYSTEM, _plan_prompt(sample, region), lambda o: validate_plan(o, region))
    return {"label": AI_LABEL, **meta, **obj}


# ---------------------------------------------------------------- explain

POTENTIALS = ("较有利", "条件性", "待判", "受限")
EXPLAIN_SYSTEM = ("你是评估结果讲解员，把系统算好的评估结果讲给不懂污泥的评委听。"
                  "你不计算、不改动任何数字和评级：数字只能原样照抄输入里出现过的，评级词只能用输入里的。"
                  "不提任何金额或价格。只输出一个 JSON 对象，不要输出任何其他文字；字符串里需要引号时用中文引号“”，不要用英文双引号。")
_DIFF_PATHS = (("baseline", "evidence_kind", "现状基准证据"), ("baseline", "name", "现状基准"),
               ("B", "potential", "路线 B 经济潜力"), ("B", "evidence_level", "路线 B 证据充分度"),
               ("B", "gate", "路线 B 门槛"), ("B", "G1", "G1 状态"), ("B", "G2", "G2 状态"), ("B", "G3", "G3 状态"),
               ("B", "value_class", "碳减排价值"), ("B", "interval", "碳减排区间（tCO2e/t湿泥）"),
               ("B", "annual_t", "年化碳减排（tCO2e/年）"), ("B", "first_task", "首项任务"))


STAGE_NAMES = {"sheet_only": "只有检测单", "with_public": "调用了公共资源数据"}


def _scenarios() -> dict:
    return json.loads((config.DATA / "params" / "scenarios.json").read_text(encoding="utf-8"))["scenarios"]


def _scenario_names(ids: list) -> list:
    scen = _scenarios()
    return [scen[s]["name"] for s in ids]


def _scenario_desc(ids: list) -> str:
    scen = _scenarios()
    return "；".join(f"{scen[s]['name']}（假设：{scen[s]['override']}）" for s in ids)


def brief(res: dict) -> dict:
    """喂给模型的结果摘要（不含工具明细和证据原文，数字与 evaluate 结果一致；情景用中文名，不用代码）。"""
    return {
        "stage": STAGE_NAMES[res["stage"]], "scenarios": _scenario_names(res["scenarios"]),
        "report_status": res.get("report_status"), "notices": [n["message"] for n in res.get("notices", [])],
        "flags": [{"code": f["code"], "message": f["message"]} for f in res["flags"]],
        "baseline": {k: res["baseline"].get(k) for k in ("route_id", "name", "evidence_kind")},
        "routes": [{
            "id": r["id"], "name": r["name"], "potential": r["potential"], "evidence_level": r["evidence_level"],
            "is_scenario_prediction": r["is_scenario_prediction"],
            "gate": {"result": r["gate"]["result"],
                     "items": {k: {"status": v["status"], "reason": v.get("reason")} for k, v in r["gate"]["items"].items()}},
            "carbon": {k: r["carbon"].get(k) for k in ("interval", "unit", "value_class", "annual_t", "channels", "note")},
            "first_task": r["first_task"], "next_tasks": r["next_tasks"],
        } for r in res["routes"]],
        "suggestions": [{"code": s["code"], "text": s["text"], "is_scenario_prediction": s.get("is_scenario_prediction", False)}
                        for s in res["suggestions"]],
        "values": [{"label": v["label"], "value": v["value"], "unit": v["unit"],
                    "source_category": config.CATEGORY_TEXT.get(v["source"]["category"], v["source"]["category"]),
                    **({"is_example": True} if v.get("is_example") else {})}
                   for v in res["values"]],
        "disclaimers": res["disclaimers"],
    }


def _pick(res: dict, part: str, key: str):
    if part == "baseline":
        return res["baseline"].get(key)
    b = next(r for r in res["routes"] if r["id"] == "B")
    if key in ("G1", "G2", "G3"):
        return b["gate"]["items"][key]["status"]
    return {"potential": b["potential"], "evidence_level": b["evidence_level"], "gate": b["gate"]["result"],
            "value_class": b["carbon"]["value_class"], "interval": b["carbon"]["interval"],
            "annual_t": b["carbon"]["annual_t"], "first_task": (b["first_task"] or {}).get("text")}[key]


def diff(prev: dict | None, cur: dict) -> list:
    """上一步 → 这一步变了什么（代码比较，不经模型）。"""
    if prev is None:
        return []
    return [{"field": label, "from": _pick(prev, p, k), "to": _pick(cur, p, k)}
            for p, k, label in _DIFF_PATHS if _pick(prev, p, k) != _pick(cur, p, k)]


def _explain_prompt(cur: dict, prev: dict | None, changes: list) -> str:
    step = {"sheet_only": "第 1 步：", "with_public": "第 2 步："}[cur["stage"]] + STAGE_NAMES[cur["stage"]]
    others = [s for s in cur["scenarios"] if s != config.PILOT_SCENARIO]
    if config.PILOT_SCENARIO in cur["scenarios"]:
        step = "第 4 步：基地完成中试，录入了中试实测结果（示例数据，不是真实中试结果）"
        if others:
            step += "；在此基础上另选了情景：" + _scenario_desc(others)
    elif others:
        step = "第 3 步：在公共资源数据基础上假设情景：" + _scenario_desc(others)
    pilot_rule = ("""
   中试实测回填用的是示例数据：讲到中试结果时要写明"示例数据"，不要说成真实的、实地的中试结果。
   结果里若有"已按中试实测处理""不再单独起作用"之类的提示，说明对应情景没有起作用，照实讲（不要写出字段名）。
   中试结果不是查到的记录：不要写"找到""查到"；现状基准证据变为"现行匹配"时，要写"中试示例数据确认了现行接收规格"这样的说法。"""
                  if config.PILOT_SCENARIO in cur["scenarios"] else "")
    if _s1_effective(cur):   # 只在 S1 真正起作用的组合里加，其余组合的提示词（和缓存键）不变
        pilot_rule += """
   现状基准证据变为"现行匹配"来自假设情景"现状基准确认"：要写"假设接收方确认现行规格为 55% 且有余量"，不要写成接收方已经确认。"""
    before = ("（这是第一步，没有上一步）" if prev is None else
              json.dumps(changes, ensure_ascii=False, indent=1))
    return f"""当前是{step}。下面是系统算好的评估结果（JSON）和相对上一步的变化（由代码比较得出）。

评估结果：
{json.dumps(brief(cur), ensure_ascii=False, sort_keys=True, indent=1)}

相对上一步的变化：
{before}

字段含义（评级词各属一项，不要张冠李戴）：
- routes[].potential：经济潜力，取值 较有利/条件性/待判/受限
- routes[].gate.result：门槛结果，取值 通过/待核/不通过；gate.items 的 G1 是 pH 与危废鉴别，G2 是买方燃料规格与合法使用，G3 是热源
- routes[].evidence_level：证据充分度，取值 充分/部分/不足
- routes[].carbon.value_class：碳减排价值，取值 正/不确定/负/未知；carbon.interval 是碳减排区间，annual_t 是年化值
- baseline.evidence_kind：现状基准证据，取值 现行匹配/可定位/假设/无

请把它讲成人话，输出 JSON 结构：
{{"headline": 一句话结论（30 字以内）,
  "changes": [每条一句话，说明哪个结论变了、为什么变；第一步时说明为什么现在还判断不了],
  "carbon": 两三句话讲碳减排区间是什么意思、为什么是这个范围（区间为空时说明为什么算不出来），并提醒不是经核证的减排量,
  "next_steps": [{{"code": 任务代码, "text": 一句人话}}]}}

规则：
1. 出现的每个数字都必须从上面的 JSON 原样照抄（包括小数位和正负号），不要四舍五入、不要换算成百分比、不要自己相加或相减。
2. 评级词（较有利、条件性、待判、受限）只用来描述评级，并且只能用结果或变化里出现的那个；不要用"受限"等词描述别的事情。
3. next_steps 的 code 只能照抄 first_task.code、next_tasks[].code、suggestions[].code 的值（例如 VERIFY_HEAT_SOURCE），
   不要写成 "first_task" 这几个字；第一条的 code 必须等于 first_task.code（first_task 为 null 时不受此限），顺序跟随 first_task、next_tasks。
4. 情景（scenarios）是假设，不是核实结果：要说"如果……""在这个假设下"，不要说"肯定""已确认""已对照资料确认"；
   情景也不是从公共资源数据里查到的，不要说"在数据里找到了"。{pilot_rule}
   评级词前面写明它属于哪一项（例如"经济潜力待判""碳减排价值未知"）。
5. 不提任何金额、价格、成本、收益。
6. 面向不懂污泥的评委：不要出现字段名或任务代码（如 annual_t、FIND_BASELINE），用中文说法。
7. 用中文引号“”括起来的评级、状态、任务必须逐字照抄结果里的原文，不要改写后再加引号。
8. "固定××后区间可缩小"的数是缩小的量，要说"可缩小 X"，不要说成"缩小到 X"。照抄的数字前不要加"约"。
9. 一次写对，不要在文字里自我更正。
10. 数据统称"公共资源数据"，不要写"公共数据""公开数据"；排序依据说"按对结论的影响排序"，不要写"风险螺旋"。"""


def _s1_effective(cur: dict) -> bool:
    """S1 只在没有中试回填时起作用（S4 已包含 S1 的效果）。"""
    return "S1_BASELINE_CONFIRMED" in cur["scenarios"] and config.PILOT_SCENARIO not in cur["scenarios"]


_S1_AS_FACT = re.compile(r"(?<!假设)(?<!如果)接收方已?确认")   # 12/6 实录："是因为接收方确认了现行压滤规格为55%"


def numbers_of(obj) -> list:
    """结构里出现的所有数字（数值字段 + 文字里的数字）。"""
    out = []
    if isinstance(obj, bool) or obj is None:
        return out
    if isinstance(obj, (int, float)):
        return [float(obj)]
    if isinstance(obj, str):
        return numbers_in(obj)
    items = obj.values() if isinstance(obj, dict) else obj
    for v in items:
        out += numbers_of(v)
    return out


def strings_of(obj) -> list:
    if isinstance(obj, str):
        return [obj]
    if isinstance(obj, dict):
        return [t for v in obj.values() for t in strings_of(v)]
    if isinstance(obj, list):
        return [t for v in obj for t in strings_of(v)]
    return []


def number_supported(x: float, allowed: list) -> bool:
    """按绝对值比较（文字里的"-"可能是连接号）；只允许原样照抄，不认四舍五入。"""
    return any(_same(abs(x), abs(a)) for a in allowed)


_IDENT = re.compile(r"[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+")   # annual_t、FIND_BASELINE 之类不该出现在人话里
# "从“待核”变为“满足”"这类转变里引号中的值必须是结果里的原词（12/6 实录出现过"变为“不通不过”——不是，应为…"）
_TRANSITION = re.compile(r"(?:从|变为|变成了?|改为|改成|提升为|提升到|转为|降为)\s*“([^”]+)”")
_CARBON_AS_POTENTIAL = re.compile(r"碳减排[^，。；：]{0,6}“?(较有利|条件性|待判|受限)")   # 12/6 实录："碳减排“待判”"
_GARBLED = re.compile(r"\ufffd|[A-Za-z]{5,}")   # 12/6 实录出现过"门�ingLogic"；人话里不会有 5 个以上连续英文字母


def explain_texts(obj: dict) -> list:
    return [obj["headline"], *obj["changes"], obj["carbon"], *(s["text"] for s in obj["next_steps"])]


def validate_explain(obj: dict, cur: dict, prev: dict | None, changes: list) -> dict:
    _check(obj, {"headline": (_TEXT, False), "changes": (list, False), "carbon": (_TEXT, False),
                 "next_steps": (list, False)}, "explain")
    for i, c in enumerate(obj["changes"]):
        if not isinstance(c, str) or not c.strip():
            raise AIOutputError(f"explain.changes[{i}]：必须是非空文字")
    b = next(r for r in cur["routes"] if r["id"] == "B")
    order = ([b["first_task"]["code"]] if b["first_task"] else []) + [t["code"] for t in b["next_tasks"]]
    codes = set(order) | {s["code"] for s in cur["suggestions"]}
    for i, s in enumerate(obj["next_steps"]):
        _check(s, {"code": (_TEXT, False), "text": (_TEXT, False)}, f"explain.next_steps[{i}]")
        if s["code"] not in codes:
            raise AIOutputError(f"explain.next_steps[{i}]：任务代码 {s['code']} 不在评估结果里")
    if order and (not obj["next_steps"] or obj["next_steps"][0]["code"] != order[0]):
        raise AIOutputError(f"explain.next_steps：第一条必须是首项任务 {order[0]}")
    task_seq = [s["code"] for s in obj["next_steps"] if s["code"] in order]
    if task_seq != sorted(task_seq, key=order.index):
        raise AIOutputError("explain.next_steps：任务顺序与评估结果不一致")
    for text in explain_texts(obj):
        bad = _IDENT.search(text) or _GARBLED.search(text)
        if bad:
            raise AIOutputError(f"explain：文字里出现了字段名、代码或乱码 {bad.group()!r}：{text}")
        _check_wording(text, "explain")
    if config.PILOT_SCENARIO in cur["scenarios"]:
        if not any("示例" in t for t in explain_texts(obj)):
            raise AIOutputError("explain：中试回填用的是示例数据，解释里必须写明“示例”")
        bad = next((t for t in explain_texts(obj) if "实地" in t), None)
        if bad:
            raise AIOutputError(f"explain：中试回填是示例数据，不能说成实地结果：{bad}")
        # 12/6 实录："现在找到了与现状完全对应的现行记录"：中试示例数据是确认，不是查到的记录
        bad = next((t for t in explain_texts(obj) if "找到" in t or "查到" in t), None)
        if bad:
            raise AIOutputError(f"explain：中试回填不是查到的记录，不能写“找到”“查到”：{bad}")
        if any(c["field"] == "现状基准证据" for c in changes) and \
                not any("中试示例数据确认" in t for t in explain_texts(obj)):
            raise AIOutputError("explain：现状基准证据的变化要写成“中试示例数据确认了……”")
    if _s1_effective(cur):
        if not any("假设接收方确认" in t for t in explain_texts(obj)):
            raise AIOutputError("explain：S1 是假设情景，要写明“假设接收方确认……”")
        bad = next((t for t in explain_texts(obj) if _S1_AS_FACT.search(t)), None)
        if bad:
            raise AIOutputError(f"explain：S1 是假设情景，不能写成接收方已经确认：{bad}")
    strings = [_norm(t) for t in strings_of(cur) + strings_of(changes)]
    for text in explain_texts(obj):
        for quoted in _TRANSITION.findall(text):
            if not any(_norm(quoted) in t for t in strings):
                raise AIOutputError(f"explain：引号里的“{quoted}”不是评估结果里的值：{text}")
    allowed = numbers_of(cur) + numbers_of(changes)
    potentials = {b["potential"]} | ({next(r for r in prev["routes"] if r["id"] == "B")["potential"]} if prev else set())
    for text in explain_texts(obj):
        for x in numbers_in(text):
            if not number_supported(x, allowed):
                raise AIOutputError(f"explain：数字 {x} 不在评估结果里：{text}")
        for word in POTENTIALS:
            if word in text and word not in potentials:
                raise AIOutputError(f"explain：评级词 {word} 不是本次或上一步的评级：{text}")
        m = _CARBON_AS_POTENTIAL.search(text)
        if m:
            raise AIOutputError(f"explain：把经济潜力的评级词 {m.group(1)} 安到了碳减排上：{text}")
    return obj


def explain(cur: dict, prev: dict | None = None) -> dict:
    changes = diff(prev, cur)
    obj, meta = _ask("explain", EXPLAIN_SYSTEM, _explain_prompt(cur, prev, changes),
                     lambda o: validate_explain(o, cur, prev, changes))
    return {"label": "AI 解释", **meta, "diff": changes, **obj}


# ---------------------------------------------------------------- 汇总

def annotate(res: dict, prev: dict | None, sample: dict, with_explain: bool = True) -> dict:
    """evaluate 结果的 ai 字段：AI 读取检测单（和环评）、工具编排、解释。
    with_explain=False 时（敏感性组合，RULES.md 5.2）不生成解释，ai.explain 为 None。"""
    out = {"sheet": extract_sheet(sample)}
    if res["stage"] == "with_public":
        out["tool_plan"] = plan_tools(sample, sample["region"])
        out["eia"] = extract_eia()
    out["explain"] = explain(res, prev) if with_explain else None
    return out
