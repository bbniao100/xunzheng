"""CUJ：路演 5 分钟的关键用户路径。最高优先级验收。

默认在断网条件下运行（LLM 走回放）。期望值来自 RULES.md 第 6 节和 PROFILE.md 第 5 节。
不要为了通过测试而修改期望值。
"""
import json
import os
import socket
import unittest

from app import config
from app.pipeline import evaluate

SID = "FY-2023-03-17"
OFFLINE = os.environ.get("LLM_MODE", "replay") == "replay"


class _NoNetwork:
    def __enter__(self):
        self._orig = socket.socket.connect

        def guard(sock, addr):
            host = addr[0] if isinstance(addr, tuple) else addr
            if host not in ("127.0.0.1", "localhost", "::1"):
                raise AssertionError(f"离线演示不允许联网：{addr}")
            return self._orig(sock, addr)

        socket.socket.connect = guard
        return self

    def __exit__(self, *exc):
        socket.socket.connect = self._orig


def route(res, rid):
    return next(r for r in res["routes"] if r["id"] == rid)


def codes(items):
    return {x["code"] for x in items}


class TestCUJ(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ctx = _NoNetwork() if OFFLINE else None
        if ctx:
            ctx.__enter__()
        try:
            cls.r0 = evaluate(SID, "sheet_only")
            cls.r1 = evaluate(SID, "with_public")
            cls.s1 = evaluate(SID, "with_public", ["S1_BASELINE_CONFIRMED"])
            cls.s2 = evaluate(SID, "with_public", ["S2_BUYER_LHV_MIN"])
            cls.s3 = evaluate(SID, "with_public", ["S3_WASTE_HEAT_CONFIRMED"])
            cls.r1_again = evaluate(SID, "with_public")
        finally:
            if ctx:
                ctx.__exit__(None, None, None)

    # 第 1 幕：只有检测单
    def test_1_red_flags_and_suggestions(self):
        self.assertTrue({"LHV_WET_NEGATIVE", "ASH_HIGH", "PH_NEAR_CORROSIVE"} <= codes(self.r0["flags"]))
        self.assertTrue({"CHECK_CONDITIONING", "EXPLORE_BUILDING_MATERIAL"} <= codes(self.r0["suggestions"]))

    def test_1_baseline_unknown(self):
        self.assertIsNone(self.r0["baseline"]["route_id"])
        self.assertEqual(self.r0["baseline"]["evidence_kind"], "无")
        self.assertEqual(self.r0["tool_calls"], [])

    def test_1_route_b_pending(self):
        b = route(self.r0, "B")
        self.assertEqual(b["potential"], "待判")
        self.assertEqual(b["evidence_level"], "不足")
        self.assertIsNone(b["carbon"]["interval"])
        self.assertEqual(b["carbon"]["value_class"], "未知")
        self.assertEqual({r["id"] for r in self.r0["routes"]}, {"B"})  # A 是基准，不评级；B′、C 只作建议

    # 第 2 幕：调用公共数据（最重要的一幕）
    def test_2_baseline_found(self):
        bl = self.r1["baseline"]
        self.assertEqual(bl["route_id"], "A")
        self.assertEqual(bl["evidence_kind"], "可定位")
        self.assertTrue(self.r1["tool_calls"], "必须展示 Agent 调用了哪些数据集")

    def test_2_route_b(self):
        b = route(self.r1, "B")
        self.assertEqual(b["potential"], "待判")
        self.assertEqual(b["evidence_level"], "部分")
        lo, hi = b["carbon"]["interval"]
        self.assertLess(lo, 0)
        self.assertGreater(hi, 0)
        self.assertEqual(b["carbon"]["value_class"], "不确定")
        self.assertEqual(b["first_task"]["code"], "VERIFY_HEAT_SOURCE")
        self.assertTrue(b["first_task"]["target"])

    def test_2_values(self):
        vals = {v["id"]: v for v in self.r1["values"]}
        self.assertAlmostEqual(vals["dewater_to_55_kg"]["value"], 339, delta=1)
        self.assertAlmostEqual(vals["extra_evaporation_kg"]["value"], 331, delta=1)

    # 第 3 幕：情景
    def test_3_s1_baseline_confirmed(self):
        self.assertEqual(self.s1["baseline"]["evidence_kind"], "现行匹配")
        self.assertEqual(route(self.s1, "B")["potential"], "待判")

    def test_3_s2_limited_and_bprime(self):
        b = route(self.s2, "B")
        self.assertEqual(b["potential"], "受限")
        self.assertTrue(b["is_scenario_prediction"])
        self.assertIn("B_PRIME_BLEND", codes(self.s2["suggestions"]))

    def test_3_s3_waste_heat_makes_value_positive(self):
        b = route(self.s3, "B")
        self.assertEqual(b["carbon"]["value_class"], "正")
        self.assertGreater(b["carbon"]["interval"][0], 0)
        self.assertEqual(b["potential"], "条件性")
        self.assertTrue(b["is_scenario_prediction"])
        self.assertIsNotNone(b["carbon"]["annual_t"])
        self.assertIn("绿色金融披露", b["carbon"]["channels"])

    # 贯穿全程的底线
    def test_deterministic(self):
        self.assertEqual(self.r1, self.r1_again)

    def test_every_value_has_source(self):
        for res in (self.r0, self.r1, self.s1, self.s2, self.s3):
            for v in res["values"]:
                with self.subTest(value=v["id"]):
                    self.assertIn(v["source"]["category"], config.SOURCE_CATEGORIES)
                    self.assertTrue(v["source"]["ref"])

    def test_no_money(self):
        text = json.dumps([self.r0, self.r1, self.s1, self.s2, self.s3], ensure_ascii=False)
        for word in ("元/吨", "万元", "价格为", "利润", "¥", "元/tCO2"):
            self.assertNotIn(word, text)

    def test_carbon_disclaimer(self):
        self.assertIn("不是经核证的减排量", self.s3["disclaimers"][0] + "".join(self.s3["disclaimers"]))



class TestCUJAct5Pilot(unittest.TestCase):
    """第 5 幕：中试实测回填 S4（RULES.md 5.1，示例数据）。"""

    @classmethod
    def setUpClass(cls):
        ctx = _NoNetwork() if OFFLINE else None
        if ctx:
            ctx.__enter__()
        try:
            cls.r1 = evaluate(SID, "with_public")
            cls.s4 = evaluate(SID, "with_public", ["S4_PILOT_MEASURED"])
            cls.s2s4 = evaluate(SID, "with_public", ["S2_BUYER_LHV_MIN", "S4_PILOT_MEASURED"])
        finally:
            if ctx:
                ctx.__exit__(None, None, None)

    def test_5_pilot_makes_final(self):
        b = route(self.s4, "B")
        self.assertEqual(b["potential"], "较有利")
        self.assertEqual(b["evidence_level"], "充分")
        self.assertEqual(b["gate"]["result"], "通过")
        self.assertEqual(self.s4["baseline"]["evidence_kind"], "现行匹配")
        self.assertEqual(self.s4["report_status"], "终评，可签发")
        self.assertEqual(self.r1["report_status"], "初评")

    def test_5_carbon_point(self):
        c = route(self.s4, "B")["carbon"]
        for x in c["interval"]:
            self.assertAlmostEqual(x, 0.100, delta=0.002)
        for x in c["annual_t"]:
            self.assertAlmostEqual(x, 1830, delta=5)
        self.assertEqual(c["value_class"], "正")
        self.assertEqual(c["fixed"], {"heat_source": "余热", "displaced_fuel": "煤"})

    def test_5_pilot_values_are_examples(self):
        vals = [v for v in self.s4["values"] if v["source"]["category"] == "中试实测"]
        evs = [e for e in self.s4["evidence"] if e["category"] == "中试实测"]
        self.assertTrue(vals and evs)
        self.assertEqual({v["id"] for v in vals} >= {"pilot_drying_power", "pilot_eta_e"}, True)
        for x in vals + evs:
            with self.subTest(item=x["id"]):
                self.assertIs(x.get("is_example"), True)

    def test_5_s2_conflicts_with_s4(self):
        b2, b4 = route(self.s2s4, "B"), route(self.s4, "B")
        for key in ("potential", "evidence_level", "gate", "carbon"):
            self.assertEqual(b2[key], b4[key], key)
        self.assertNotIn("B_PRIME_BLEND", codes(self.s2s4["suggestions"]))
        self.assertTrue(any("S2 与 S4 冲突，已按中试实测处理" in n["message"] for n in self.s2s4["notices"]))
        self.assertEqual(self.s4["notices"], [])

    def test_5_sources_and_no_money(self):
        for v in self.s4["values"]:
            with self.subTest(value=v["id"]):
                self.assertIn(v["source"]["category"], config.SOURCE_CATEGORIES)
                self.assertTrue(v["source"]["ref"])
        text = json.dumps([self.s4, self.s2s4], ensure_ascii=False)
        for word in ("元/吨", "万元", "价格为", "利润", "¥", "元/tCO2"):
            self.assertNotIn(word, text)
        self.assertIn("不是经核证的减排量", "".join(self.s4["disclaimers"]))


if __name__ == "__main__":
    unittest.main()
