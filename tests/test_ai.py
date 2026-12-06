"""M3：AI 任务（extract_sheet、extract_eia、plan_tools、explain）。

TestValidators 不调用 LLM，验证校验器会拒绝不合格的输出；TestRecorded 在断网条件下读回放缓存，
验证录好的输出：引文能在原文找到、工具只来自 TOOLS、解释里的数字都在 evaluate 结果里。
缓存缺失时先运行：LLM_MODE=record python3 scripts/record_llm.py --clean
"""
import io
import json
import re
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from app import ai, config, llm, tools
from app.pipeline import _evaluate_core, combos, evaluate, has_explain, load_sample
from tests.test_cuj import _NoNetwork

SID = "FY-2023-03-17"
DOC_LINES = (config.DOCS / "fy_eia_pages.txt").read_text(encoding="utf-8").splitlines()


def _norm(s):
    return re.sub(r"\s+", "", s)


def _found_at(line, quote, span=6):
    """独立于 app/ai.py 的实现：去空白后，引文在原文中的某次出现覆盖第 line 行（1 起）。"""
    q, lo = _norm(quote), max(1, line - span)
    pieces = [_norm(t) for t in DOC_LINES[lo - 1:line + span]]
    joined = "".join(pieces)
    before = sum(len(p) for p in pieces[:line - lo])          # 第 line 行之前的字符数
    target = (before, before + len(pieces[line - lo]))
    i = joined.find(q)
    while i != -1:
        if i < target[1] and i + len(q) > target[0]:
            return True
        i = joined.find(q, i + 1)
    return False


def _pages():
    parts = re.split(r"==== PDF第(\d+)页 ====", "\n".join(DOC_LINES))
    return {int(parts[i]): _norm(parts[i + 1]) for i in range(1, len(parts), 2)}


def _nums(obj):
    if isinstance(obj, bool) or obj is None:
        return []
    if isinstance(obj, (int, float)):
        return [abs(float(obj))]
    if isinstance(obj, str):
        return [abs(float(x)) for x in re.findall(r"\d+(?:\.\d+)?", obj)]
    return [n for v in (obj.values() if isinstance(obj, dict) else obj) for n in _nums(v)]


def _combos():
    return combos()


class TestValidators(unittest.TestCase):
    """不联网、不读缓存：喂构造好的输出，校验器必须报错。"""

    @classmethod
    def setUpClass(cls):
        cls.doc = ai.load_doc()
        cls.sheet = ai.sheet_lines(cls.doc)
        cls.line = {t.strip().split(" ")[0]: n for n, (_, t) in cls.sheet.items() if t.strip()}

    def _sheet(self, **field):
        meta_line = next(n for n, (_, t) in self.sheet.items() if "苏州市华测" in t)
        meta = {"value": "杭州富阳水务有限公司", "line": meta_line, "quote": "杭州富阳水务有限公司"}
        f = {"key": "ash_pct", "label": "灰分", "value": 60.42, "unit": "%", "basis": "未注明",
             "heat_value_type": "不适用", "line": self.line["灰分"], "quote": "灰分 60.42 %"}
        f.update(field)
        return {"meta": {"entrusted_by": meta, "lab": dict(meta, value="苏州市华测检测技术有限公司",
                                                           quote="苏州市华测检测技术有限公司"),
                         "date": dict(meta, value="2023年3月17日", quote="2023年3月17日")},
                "fields": [f]}

    def test_valid_sheet_passes(self):
        ai.validate_sheet(self._sheet(), self.sheet)

    def test_parse_json_rejects_prose(self):
        with self.assertRaises(ai.AIOutputError):
            ai.parse_json("好的，结果如下：{}", "t")
        self.assertEqual(ai.parse_json('```json\n{"a": 1}\n```', "t"), {"a": 1})

    def test_sheet_quote_must_be_in_source(self):
        with self.assertRaises(ai.AIOutputError):
            ai.validate_sheet(self._sheet(quote="灰分 61.42 %", value=61.42), self.sheet)
        with self.assertRaises(ai.AIOutputError):   # 引文存在，但不在所写的行
            ai.validate_sheet(self._sheet(line=self.line["灰分"] + 1), self.sheet)

    def test_sheet_no_conversion(self):
        lhv = dict(key="lhv_wet", label="湿基低位热值", line=next(n for n, (_, t) in self.sheet.items() if "湿基低位" in t),
                   quote="湿基低位热值 -72.91 KJ/kg", basis="湿基", heat_value_type="低位")
        ai.validate_sheet(self._sheet(**lhv, value=-72.91, unit="KJ/kg"), self.sheet)
        with self.assertRaises(ai.AIOutputError):
            ai.validate_sheet(self._sheet(**lhv, value=-0.07291, unit="KJ/kg"), self.sheet)
        with self.assertRaises(ai.AIOutputError):
            ai.validate_sheet(self._sheet(**lhv, value=-72.91, unit="MJ/kg"), self.sheet)

    def test_sheet_basis_not_inferred(self):
        with self.assertRaises(ai.AIOutputError):
            ai.validate_sheet(self._sheet(basis="干基"), self.sheet)

    def test_sheet_rejects_unknown_key_and_extra_field(self):
        with self.assertRaises(ai.AIOutputError):
            ai.validate_sheet(self._sheet(key="ash"), self.sheet)
        bad = self._sheet()
        bad["fields"][0]["confidence"] = 0.9
        with self.assertRaises(ai.AIOutputError):
            ai.validate_sheet(bad, self.sheet)

    def _eia(self, **fact):
        f = {"value": 18837, "unit": "kJ/kg", "page": 139, "quote": "富阳区一般工业固体废物热值为18837kJ/kg。", "caveat": None}
        f.update(fact)
        return {"facts": {k: (f if k == "iw_lhv" else None) for k in ai.EIA_FIELDS}, "inconsistencies": []}

    def test_eia_page_and_value_checked(self):
        ok = ai.validate_eia(self._eia(), self.doc)
        line = next(n for n, (_, t) in self.doc.items() if "18837kJ/kg" in t)
        self.assertEqual(ok["facts"]["iw_lhv"]["lines"], [line], "行号由代码在该页查找")
        with self.assertRaises(ai.AIOutputError):
            ai.validate_eia(self._eia(page=140), self.doc)
        with self.assertRaises(ai.AIOutputError):     # 不能跨页拼接
            ai.validate_eia(self._eia(quote="市政污泥需焚烧50t/d。富阳区循环经济产业园", value=50), self.doc)
        with self.assertRaises(ai.AIOutputError):     # 模型不再给行号，多给字段就报错
            ai.validate_eia(self._eia(line=89), self.doc)
        with self.assertRaises(ai.AIOutputError):
            ai.validate_eia(self._eia(value=18.837, unit="MJ/kg"), self.doc)

    def test_line_must_be_covered_by_quote(self):
        q = "本项目拟处理的市政污泥由富阳污水处理厂经压滤、干化处理至含水率达到55%以下后"   # 从上一行行尾开始
        n = next(k for k, (_, t) in self.doc.items() if t.startswith("的市政污泥由富阳污水处理厂经压滤"))
        self.assertTrue(ai.quote_found(self.doc, n - 1, q) and ai.quote_found(self.doc, n, q))
        self.assertFalse(ai.quote_found(self.doc, n + 1, q))
        self.assertTrue(_found_at(n, q) and not _found_at(n + 1, q))

    def test_eia_inconsistency_needs_two_citations(self):
        obj = self._eia()
        f = obj["facts"]["iw_lhv"]
        obj["inconsistencies"] = [{"topic": "t", "description": "d",
                                   "citations": [{"page": f["page"], "quote": f["quote"], "value": None}]}]
        with self.assertRaises(ai.AIOutputError):
            ai.validate_eia(obj, self.doc)

    def test_plan_only_known_tools(self):
        ok = {"steps": [{"tool": name, "args": {"region": "富阳"}, "reason": "x"} for name in tools.TOOLS]}
        ai.validate_plan(ok, "富阳")
        for bad in ({"steps": [{"tool": "查天气", "args": {"region": "富阳"}, "reason": "x"}]},
                    {"steps": [{"tool": "查规模", "args": {"region": "杭州"}, "reason": "x"}]},
                    {"steps": [{"tool": "查规模", "args": {"region": "富阳"}, "reason": "x"}] * 2},
                    {"steps": []}):
            with self.subTest(plan=bad), self.assertRaises(ai.AIOutputError):
                ai.validate_plan(bad, "富阳")

    def test_explain_rejects_invented_numbers_and_ratings(self):
        cur = _evaluate_core(SID, "sheet_only")       # 只有检测单时不调用 LLM
        b = cur["routes"][0]
        good = {"headline": "含水率 70.24% 太高", "changes": ["灰分 60.42%"], "carbon": "现状基准未知，算不出来。",
                "next_steps": [{"code": b["first_task"]["code"], "text": "先查现状"}]}
        ai.validate_explain(good, cur, None, [])
        for bad in (dict(good, headline="含水率约 70%"),            # 四舍五入也不行
                    dict(good, carbon="大约能减 0.1 吨"),
                    dict(good, changes=["路线 B 较有利"]),           # 不是本次评级
                    dict(good, carbon="annual_t 为空"),                  # 字段名不该出现在人话里
                    dict(good, changes=["三道门\ufffdingLogic中少了一项"]),  # 乱码
                    dict(good, changes=["G1 从“待核”变为“不通不过”"]),       # 转变里的值必须是结果里的原词
                    dict(good, headline="路线B门槛待核，碳减排“待判”"),       # 潜力评级词安到了碳减排上
                    dict(good, next_steps=[{"code": "INVENTED", "text": "x"}]),
                    dict(good, next_steps=[])):
            with self.subTest(bad=bad), self.assertRaises(ai.AIOutputError):
                ai.validate_explain(bad, cur, None, [])


    def test_wording_rejected(self):
        """给用户看的文字不说"公共数据""公开数据""风险螺旋"（PROFILE.md"术语与表述"）。"""
        cur = _evaluate_core(SID, "sheet_only")
        good = {"headline": "含水率 70.24% 太高", "changes": ["灰分 60.42%"], "carbon": "现状基准未知，算不出来。",
                "next_steps": [{"code": cur["routes"][0]["first_task"]["code"], "text": "先调用公共资源数据"}]}
        ai.validate_explain(good, cur, None, [])
        for word in ("公共数据", "公开数据", "风险螺旋"):
            with self.subTest(word=word), self.assertRaises(ai.AIOutputError):
                ai.validate_explain(dict(good, carbon=f"需要{word}才能算"), cur, None, [])
        step = {"tool": "查规模", "args": {"region": "富阳"}, "reason": "查公共数据里的规模"}
        with self.assertRaises(ai.AIOutputError):
            ai.validate_plan({"steps": [step]}, "富阳")
        ai.validate_plan({"steps": [dict(step, reason="查公共资源数据里的规模")]}, "富阳")

    def test_pilot_explain_must_say_example(self):
        cur = dict(_evaluate_core(SID, "sheet_only"), scenarios=[config.PILOT_SCENARIO])   # 只看校验器，不调 LLM
        good = {"headline": "含水率 70.24% 太高", "changes": ["中试结果是示例数据"], "carbon": "现状基准未知，算不出来。",
                "next_steps": [{"code": cur["routes"][0]["first_task"]["code"], "text": "先查现状"}]}
        ai.validate_explain(good, cur, None, [])
        with self.assertRaises(ai.AIOutputError):
            ai.validate_explain(dict(good, changes=["中试已经完成"]), cur, None, [])
        with self.assertRaises(ai.AIOutputError):
            ai.validate_explain(dict(good, changes=["中试结果是示例数据", "这是实地中试数据"]), cur, None, [])

    def test_pilot_baseline_wording(self):
        """S4：现状基准证据的变化要写"中试示例数据确认了……"，不能写"找到了现行记录"。"""
        cur = dict(_evaluate_core(SID, "sheet_only"), scenarios=[config.PILOT_SCENARIO])
        changes = [{"field": "现状基准证据", "from": "可定位", "to": "现行匹配"}]
        good = {"headline": "含水率 70.24% 太高", "changes": ["中试示例数据确认了现行接收规格"], "carbon": "现状基准未知，算不出来。",
                "next_steps": [{"code": cur["routes"][0]["first_task"]["code"], "text": "先查现状"}]}
        ai.validate_explain(good, cur, None, changes)
        for bad in (dict(good, changes=["中试示例数据确认了现行接收规格", "现在找到了与现状完全对应的现行记录"]),
                    dict(good, changes=["中试（示例数据）验证了现状基准"])):   # 缺"中试示例数据确认"
            with self.subTest(bad=bad), self.assertRaises(ai.AIOutputError):
                ai.validate_explain(bad, cur, None, changes)

    def test_s1_must_say_hypothesis(self):
        """S1 是假设情景：要写"假设接收方确认……"，不能写成接收方已经确认。"""
        cur = dict(_evaluate_core(SID, "sheet_only"), scenarios=["S1_BASELINE_CONFIRMED"])
        good = {"headline": "含水率 70.24% 太高", "changes": ["假设接收方确认现行规格，基准更可靠"], "carbon": "现状基准未知，算不出来。",
                "next_steps": [{"code": cur["routes"][0]["first_task"]["code"], "text": "先查现状"}]}
        ai.validate_explain(good, cur, None, [])
        for bad in (dict(good, changes=["接收方确认了现行规格"]),
                    dict(good, changes=["假设接收方确认现行规格", "因为接收方已确认有余量"])):
            with self.subTest(bad=bad), self.assertRaises(ai.AIOutputError):
                ai.validate_explain(bad, cur, None, [])
        ai.validate_explain(dict(good, changes=["中试示例数据里接收方确认了现行规格"]),   # S4 在时 S1 不起作用，不受此限
                            dict(cur, scenarios=["S1_BASELINE_CONFIRMED", config.PILOT_SCENARIO]), None, [])

class TestTruncation(unittest.TestCase):
    """新模型默认先思考，思考占 max_tokens；被截断的输出不能录进缓存（12/6 实测 EIA 抽取在 4096 时被截断为空）。"""

    def test_truncated_output_raises_and_is_not_cached(self):
        class Resp(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        body = json.dumps({"stop_reason": "max_tokens", "content": [{"type": "text", "text": "{\"a\""}]}).encode()
        tmp, orig_cache, orig_key = Path(tempfile.mkdtemp()), config.LLM_CACHE, config.LLM_API_KEY
        config.LLM_CACHE, config.LLM_API_KEY = tmp, "test"
        try:
            with mock.patch("urllib.request.urlopen", return_value=Resp(body)), self.assertRaises(llm.Truncated):
                llm.chat("t", [{"role": "user", "content": "x"}], mode="record")
            self.assertEqual(list(tmp.rglob("*.json")), [])
        finally:
            config.LLM_CACHE, config.LLM_API_KEY = orig_cache, orig_key
            shutil.rmtree(tmp)


class TestRecorded(unittest.TestCase):
    """读回放缓存（断网）：录好的 AI 输出本身要合格。"""

    @classmethod
    def setUpClass(cls):
        with _NoNetwork():
            cls.results = {(stage, tuple(sc)): evaluate(SID, stage, sc) for stage, sc in _combos()}
        cls.r1 = cls.results[("with_public", ())]
        cls.sample = load_sample(SID)

    def test_sheet_fields_have_located_quotes(self):
        sheet = self.r1["ai"]["sheet"]
        cites = list(sheet["fields"]) + list(sheet["meta"].values())
        self.assertGreaterEqual(len(sheet["fields"]), 20)
        for c in cites:
            with self.subTest(cite=c["quote"]):
                self.assertTrue(_found_at(c["line"], c["quote"]), c)

    def test_sheet_matches_manual_entry(self):
        for row in self.r1["ai"]["sheet"]["comparison"]:
            with self.subTest(key=row["key"]):
                self.assertEqual(row["status"], "一致", row)

    def test_eia_quotes_on_stated_page_and_line(self):
        eia, pages = self.r1["ai"]["eia"], _pages()
        cites = [f for f in eia["facts"].values() if f] + [c for inc in eia["inconsistencies"] for c in inc["citations"]]
        self.assertTrue(cites)
        for c in cites:
            with self.subTest(cite=c["quote"]):
                self.assertIn(_norm(c["quote"]), pages[c["page"]])
                self.assertTrue(c["lines"] and all(_found_at(n, c["quote"]) for n in c["lines"]), c)

    def test_eia_compared_with_every_manual_fact(self):
        facts = json.loads((config.DOCS / "fy_eia_facts.json").read_text(encoding="utf-8"))["facts"]
        rows = self.r1["ai"]["eia"]["comparison"]["rows"]
        self.assertEqual([r["fact_id"] for r in rows], [f["id"] for f in facts])

    def test_pipeline_still_uses_manual_eia_facts(self):
        facts = {f"E-{f['id']}": f["quote"] for f in tools.eia_facts()["doc"]["facts"]}
        for e in self.r1["evidence"]:
            if e["id"] in facts:
                self.assertEqual(e["quote"], facts[e["id"]])

    def test_plan_tools_from_whitelist_and_drives_order(self):
        plan = self.r1["ai"]["tool_plan"]["steps"]
        self.assertTrue(plan)
        self.assertTrue({s["tool"] for s in plan} <= set(tools.TOOLS))
        self.assertEqual([c["tool"] for c in self.r1["tool_calls"]], [s["tool"] for s in plan])
        self.assertNotIn("tool_plan", self.results[("sheet_only", ())]["ai"])

    def test_explain_only_skipped_for_sensitivity(self):
        """敏感性组合（S2 或 S5 与 S4 同选、含 S5）不生成解释；其余组合都有。"""
        for (stage, sc), res in self.results.items():
            with self.subTest(combo=(stage, sc)):
                self.assertEqual(res["ai"]["explain"] is None, not has_explain(sc))
        self.assertTrue(has_explain(["S2_BUYER_LHV_MIN", "S3_WASTE_HEAT_CONFIRMED"]))
        self.assertTrue(has_explain(["S3_WASTE_HEAT_CONFIRMED", config.PILOT_SCENARIO]))

    def _explained(self):
        return {k: r for k, r in self.results.items() if r["ai"]["explain"] is not None}

    def test_explain_numbers_exist_in_result(self):
        for key, res in self._explained().items():
            ex = res["ai"]["explain"]
            core = {k: v for k, v in res.items() if k != "ai"}
            allowed = set(_nums(core)) | set(_nums(ex["diff"]))
            texts = [ex["headline"], *ex["changes"], ex["carbon"], *(s["text"] for s in ex["next_steps"])]
            for t in texts:
                for n in _nums(t):
                    with self.subTest(combo=key, number=n):
                        self.assertTrue(any(abs(n - a) < 1e-9 for a in allowed), t)

    def test_explain_keeps_first_task_and_ratings(self):
        for key, res in self._explained().items():
            b = res["routes"][0]
            ex = res["ai"]["explain"]
            with self.subTest(combo=key):
                if b["first_task"] is None:   # S4 回填后没有待核实的任务：下一步只能是建议，不能编出任务
                    self.assertTrue({s["code"] for s in ex["next_steps"]} <= {s["code"] for s in res["suggestions"]})
                else:
                    self.assertEqual(ex["next_steps"][0]["code"], b["first_task"]["code"])
                text ="".join([ex["headline"], *ex["changes"], ex["carbon"]])
                for word in ai.POTENTIALS:
                    if word in text:
                        prev = {b["potential"]} | {e[k] for e in ex["diff"] for k in ("from", "to") if isinstance(e[k], str)}
                        self.assertIn(word, prev)

    def test_explain_baseline_wording(self):
        """录好的解释：S1 起作用时写"假设接收方确认"；S4 时不写"找到""查到"，基准变化写"中试示例数据确认"。"""
        for (stage, sc), res in self._explained().items():
            ex = res["ai"]["explain"]
            texts = ai.explain_texts(ex)
            with self.subTest(combo=(stage, sc)):
                if "S1_BASELINE_CONFIRMED" in sc and config.PILOT_SCENARIO not in sc:
                    self.assertTrue(any("假设接收方确认" in t for t in texts))
                if config.PILOT_SCENARIO in sc:
                    self.assertFalse([t for t in texts if "找到" in t or "查到" in t])
                    if any(d["field"] == "现状基准证据" for d in ex["diff"]):
                        self.assertTrue(any("中试示例数据确认" in t for t in texts))

    def test_ai_does_not_change_engine_output(self):
        for (stage, sc), res in self.results.items():
            with self.subTest(stage=stage, scenarios=sc), _NoNetwork():
                self.assertEqual({k: v for k, v in res.items() if k != "ai"}, _evaluate_core(SID, stage, list(sc)))


if __name__ == "__main__":
    unittest.main()
