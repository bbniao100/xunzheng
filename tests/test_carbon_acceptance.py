"""碳减排验收数字（RULES.md 第 4.3 节）。不要修改期望值。"""
import json
import unittest

from app import config
from app.engine import carbon as C

SAMPLE = json.loads((config.SAMPLES / "FY-2023-03-17.json").read_text(encoding="utf-8"))
PARAMS = json.loads((config.DATA / "params" / "carbon.json").read_text(encoding="utf-8"))
TOL = 0.002


class TestCarbonFuyang(unittest.TestCase):
    def assertInterval(self, iv, lo, hi):
        self.assertAlmostEqual(iv[0], lo, delta=TOL)
        self.assertAlmostEqual(iv[1], hi, delta=TOL)

    def test_all_unknown_spans_zero(self):
        iv = C.delta_e_interval(SAMPLE, PARAMS)
        self.assertInterval(iv, -0.091, 0.106)
        self.assertEqual(C.classify_value(iv), "不确定")

    def test_waste_heat_positive(self):
        iv = C.delta_e_interval(SAMPLE, PARAMS, heat_source="余热")
        self.assertInterval(iv, 0.036, 0.106)
        self.assertEqual(C.classify_value(iv), "正")

    def test_waste_heat_coal(self):
        self.assertInterval(C.delta_e_interval(SAMPLE, PARAMS, "余热", "煤"), 0.091, 0.106)

    def test_gas_gas_negative(self):
        iv = C.delta_e_interval(SAMPLE, PARAMS, "天然气", "天然气")
        self.assertInterval(iv, -0.039, -0.004)
        self.assertEqual(C.classify_value(iv), "负")

    def test_unknown_baseline(self):
        self.assertEqual(C.classify_value(None), "未知")

    def test_risk_spiral_picks_heat_source(self):
        got = C.most_informative_unknown(SAMPLE, PARAMS, {"heat_source": ["余热", "天然气", "燃煤"],
                                                          "displaced_fuel": ["煤", "天然气"]})
        self.assertEqual(got, "heat_source")

    def test_annualize(self):
        lo, hi = C.annualize((0.036, 0.106), 50)
        self.assertAlmostEqual(lo, 657, delta=1)
        self.assertAlmostEqual(hi, 1934.5, delta=1)

    def test_point_matches_interval_corner(self):
        p = PARAMS["params"]
        v = C.delta_e_point(SAMPLE["moisture_pct"] / 100, SAMPLE["hhv_dry_MJkg"], SAMPLE["H_pct"],
                            ef_grid=p["ef_grid_tco2_per_mwh"]["value"], ef_heat=0.0,
                            ef_displaced=p["ef_coal_tco2_per_gj"]["value"], k=1.8,
                            kwh_per_t_water=50, eta_e=0.20)
        self.assertAlmostEqual(v, 0.1056, delta=TOL)


    def test_pilot_point_s4(self):
        """RULES.md 5.1：余热、替代煤、干化电耗 68、发电效率 0.22 的单点值。"""
        p = PARAMS["params"]
        v = C.delta_e_point(SAMPLE["moisture_pct"] / 100, SAMPLE["hhv_dry_MJkg"], SAMPLE["H_pct"],
                            ef_grid=p["ef_grid_tco2_per_mwh"]["value"], ef_heat=0.0,
                            ef_displaced=p["ef_coal_tco2_per_gj"]["value"], k=1.8,
                            kwh_per_t_water=68, eta_e=0.22)
        self.assertAlmostEqual(v, 0.1003, delta=0.001)

    def test_measured_params_override_ranges(self):
        measured = C.with_measured(PARAMS, {"drying_kwh_per_t_water": 68, "incinerator_eta_e": 0.22})
        lo, hi = C.delta_e_interval(SAMPLE, measured, "余热", "煤")
        self.assertAlmostEqual(lo, 0.1003, delta=0.001)
        self.assertAlmostEqual(hi, 0.1003, delta=0.001)
        self.assertEqual(PARAMS["params"]["drying_kwh_per_t_water"]["range"], [50, 100], "不能改动 carbon.json 读入的参数")
        with self.assertRaises(ValueError):
            C.with_measured(PARAMS, {"no_such_param": 1})


if __name__ == "__main__":
    unittest.main()
