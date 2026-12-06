"""数据与契约一致性：公开文件引文可在原文定位、工具按地区筛选、证据编号都能找到。"""
import json
import re
import unittest

from app import config, tools
from app.pipeline import SCENARIOS, _evaluate_core, evaluate

S1_TO_S4 = [s for s in SCENARIOS if s != "S5_NO_WASTE_HEAT"]   # S3 与 S5 互斥，"全选"指 S1–S4

SID = "FY-2023-03-17"


def _pages(text):
    """按"==== PDF第N页 ===="切分原文，返回 {页码: 去空白文本}。"""
    parts = re.split(r"==== PDF第(\d+)页 ====", text)
    return {int(parts[i]): re.sub(r"\s+", "", parts[i + 1]) for i in range(1, len(parts), 2)}


class TestEiaFacts(unittest.TestCase):
    def test_quotes_found_on_stated_page(self):
        doc = json.loads((config.DOCS / "fy_eia_facts.json").read_text(encoding="utf-8"))
        pages = _pages((config.DATA / doc["text_file"]).read_text(encoding="utf-8"))
        for f in doc["facts"]:
            with self.subTest(fact=f["id"]):
                self.assertIn(re.sub(r"\s+", "", f["quote"]), pages[f["page"]])


class TestTools(unittest.TestCase):
    def test_both_region_codes(self):
        codes = {r["region_code"] for r in tools.query_fuel_users("富阳")["records"]}
        self.assertEqual(codes, set(tools.FUYANG_CODES))

    def test_unknown_region_raises(self):
        for fn in tools.TOOLS.values():
            with self.subTest(tool=fn.__name__), self.assertRaises(KeyError):
                fn("不存在的地区")

    def test_tool_result_shape(self):
        for name, fn in tools.TOOLS.items():
            res = fn("富阳")
            with self.subTest(tool=name):
                self.assertEqual(res["tool"], name)
                self.assertIn(res["source_category"], config.SOURCE_CATEGORIES)
                self.assertTrue(res["dataset"] and res["result_summary"])


class TestPublicData(unittest.TestCase):
    """M2.5：开放表富阳子集（scripts/build_public.py 生成）。"""
    FILES = ("fy_pollution_sources.json", "fy_permits.json", "fy_boilers.json")

    def test_headers(self):
        for name in self.FILES:
            doc = json.loads((config.PUBLIC / name).read_text(encoding="utf-8"))
            with self.subTest(file=name):
                for key in ("dataset_code", "source", "collected", "filter", "row_count"):
                    self.assertTrue(doc.get(key), key)
                self.assertEqual(doc["source_category"], "公共数据推断")
                self.assertEqual(doc["row_count"], len(doc["records"]))

    def test_fuyang_row_counts(self):
        counts = {n: json.loads((config.PUBLIC / n).read_text(encoding="utf-8"))["row_count"] for n in self.FILES}
        self.assertEqual(counts, {"fy_pollution_sources.json": 128, "fy_permits.json": 518, "fy_boilers.json": 391})

    def test_shanya_cement_is_real_ets_user(self):
        res = tools.query_fuel_users("富阳")
        self.assertEqual(res["source_category"], "公共数据推断")
        shanya = next(r for r in res["records"] if r["name"] == "杭州山亚南方水泥有限公司")
        self.assertEqual(shanya["ets_sector"], "水泥")
        self.assertIs(res["records"][0], shanya, "SO2+NOx 合计最大的覆盖行业企业排第一")

    def test_emissions_labelled_as_permit(self):
        for r in tools.query_fuel_users("富阳")["records"]:
            if r["so2_t"] is not None or r["nox_t"] is not None:
                with self.subTest(name=r["name"]):
                    self.assertEqual(r["emission_basis"], "许可量口径，非实测排放")

    def test_no_simulated_fuel_users(self):
        res = evaluate(SID, "with_public")
        self.assertNotIn("模拟", json.dumps(tools.query_fuel_users("富阳")["records"], ensure_ascii=False))
        self.assertNotIn("模拟数据", res["routes"][0]["gate"]["items"]["G2"]["reason"])

    def test_ets_channel_backed_by_real_record(self):
        res = evaluate(SID, "with_public")
        carbon = res["routes"][0]["carbon"]
        self.assertIn("控排企业燃料替代", carbon["channels"])
        ev = {e["id"]: e for e in res["evidence"]}
        for eid in carbon["channel_evidence_ids"]["控排企业燃料替代"]:
            self.assertEqual(ev[eid]["category"], "公共数据推断")
            self.assertIn("杭州山亚南方水泥有限公司", ev[eid]["quote"])

    def test_building_material_names_kiln_after_public_data(self):
        text = lambda res: next(s for s in res["suggestions"] if s["code"] == "EXPLORE_BUILDING_MATERIAL")["text"]
        self.assertNotIn("山亚", text(evaluate(SID, "sheet_only")), "只有检测单时还不知道水泥窑")
        t = text(evaluate(SID, "with_public"))
        self.assertIn("杭州山亚南方水泥", t)
        self.assertIn("灰分成分", t)
        self.assertEqual({r["id"] for r in evaluate(SID, "with_public")["routes"]}, {"B"}, "路线 C 只作建议")


class TestIndustrialWasteLhv(unittest.TestCase):
    """用户 12/6 确认：工业固废热值用表 4.2-4 湿基低位 13.32 MJ/kg；正文 18837 kJ/kg 与表不一致，作为证据展示。"""

    def test_table_value_used_for_bprime(self):
        f = tools.eia_facts()["facts"]["EIA_IW_LHV"]
        self.assertEqual((f["value"], f["page"]), (13.32, 138))
        self.assertIn("18837", f["note"])
        res = evaluate(SID, "with_public", ["S2_BUYER_LHV_MIN"])
        frac = next(v for v in res["values"] if v["id"] == "bprime_blend_fraction")
        self.assertAlmostEqual(frac["value"], 0.77, delta=0.005)
        bp = next(s for s in res["suggestions"] if s["code"] == "B_PRIME_BLEND")
        self.assertIn("E-EIA_INCONSISTENT_IW_LHV", bp["evidence_ids"])

    def test_inconsistency_shown_as_evidence_after_public_data(self):
        ev = {e["id"]: e for e in evaluate(SID, "with_public")["evidence"]}
        self.assertIn("18837", ev["E-EIA_INCONSISTENT_IW_LHV"]["quote"])
        self.assertIn("13320", ev["E-EIA_INCONSISTENT_IW_LHV"]["note"])
        self.assertNotIn("E-EIA_INCONSISTENT_IW_LHV", {e["id"] for e in evaluate(SID, "sheet_only")["evidence"]})


class TestEvaluateContract(unittest.TestCase):
    def test_scenarios_need_public_stage(self):
        with self.assertRaises(ValueError):
            evaluate(SID, "sheet_only", ["S3_WASTE_HEAT_CONFIRMED"])

    def test_scenario_order_does_not_change_run(self):
        a = evaluate(SID, "with_public", ["S2_BUYER_LHV_MIN", "S3_WASTE_HEAT_CONFIRMED"])
        b = evaluate(SID, "with_public", ["S3_WASTE_HEAT_CONFIRMED", "S2_BUYER_LHV_MIN"])
        self.assertEqual(a, b)

    def test_evidence_ids_resolve(self):
        for stage, sc in (("sheet_only", []), ("with_public", []), ("with_public", S1_TO_S4)):
            res = evaluate(SID, stage, sc)
            ids = {e["id"] for e in res["evidence"]}
            refs = list(res["baseline"]["evidence_ids"]) + [i for f in res["flags"] for i in f["evidence_ids"]]
            refs += [i for s in res["suggestions"] for i in s.get("evidence_ids", [])]
            refs += [i for r in res["routes"] for ids in r["carbon"]["channel_evidence_ids"].values() for i in ids]
            with self.subTest(stage=stage, scenarios=sc):
                self.assertEqual(len(ids), len(res["evidence"]), "证据编号重复")
                self.assertTrue(set(refs) <= ids, set(refs) - ids)

    def test_unknown_is_not_zero(self):
        b = evaluate(SID, "sheet_only")["routes"][0]
        self.assertIsNone(b["carbon"]["interval"])
        self.assertIsNone(b["carbon"]["annual_t"])
        self.assertNotIn("carbon_lo", {v["id"] for v in evaluate(SID, "sheet_only")["values"]})

    def test_carbon_label_only_scenario_when_carbon_input_fixed(self):
        cat = lambda res: next(v for v in res["values"] if v["id"] == "carbon_lo")["source"]["category"]
        self.assertEqual(cat(evaluate(SID, "with_public", ["S2_BUYER_LHV_MIN"])), "假设")
        self.assertEqual(cat(evaluate(SID, "with_public", ["S3_WASTE_HEAT_CONFIRMED"])), "情景预测")

    def test_s5_excludes_s3(self):
        with self.assertRaisesRegex(ValueError, "不能同时选"):
            _evaluate_core(SID, "with_public", ["S3_WASTE_HEAT_CONFIRMED", "S5_NO_WASTE_HEAT"])

    def test_s5_restricts_heat_source_and_keeps_pilot_measurements(self):
        """RULES.md 5.2：S5 时热源只取天然气、燃煤；与 S4 同选时保留中试实测的电耗、发电效率和被替代燃料。"""
        cat = lambda res: next(v for v in res["values"] if v["id"] == "carbon_lo")["source"]["category"]
        r = _evaluate_core(SID, "with_public", ["S4_PILOT_MEASURED", "S5_NO_WASTE_HEAT"])
        b = r["routes"][0]
        self.assertEqual(b["carbon"]["fixed"], {"heat_source": None, "displaced_fuel": "煤"})
        self.assertEqual(cat(r), "情景预测")
        self.assertIn("E-S5", {e["id"] for e in r["evidence"]})
        self.assertNotIn("VERIFY_HEAT_SOURCE", {t["code"] for t in [b["first_task"], *b["next_tasks"]] if t})
        vals = {v["id"] for v in r["values"]}
        self.assertTrue({"pilot_drying_power", "pilot_eta_e"} <= vals)
        alone = _evaluate_core(SID, "with_public", ["S5_NO_WASTE_HEAT"])
        self.assertEqual(cat(alone), "情景预测")
        self.assertEqual(alone["routes"][0]["gate"], _evaluate_core(SID, "with_public")["routes"][0]["gate"])



def _user_texts(obj, key=None):
    """结果里给用户看的文字。来源类别是枚举值（"公共数据推断"保持不变，用户 12/6 确认），不算。"""
    if key in ("category", "source_category"):
        return []
    if isinstance(obj, str):
        return [obj]
    if isinstance(obj, dict):
        return [t for k, v in obj.items() for t in _user_texts(v, k)]
    if isinstance(obj, list):
        return [t for v in obj for t in _user_texts(v, key)]
    return []


class TestM9(unittest.TestCase):
    """tasks/M9 第二、三节的收尾项。"""
    KILN = "杭州山亚南方水泥有限公司"

    def test_kiln_waste_heat_is_second_candidate(self):
        res = tools.query_waste_heat_sources("富阳")
        self.assertEqual([r["short_name"] for r in res["records"]], ["光大富阳", "山亚南方水泥"])
        kiln = res["records"][1]
        self.assertEqual(kiln["source_category"], "公共数据推断")
        self.assertEqual(kiln["boiler_count"], 4)
        self.assertIn("可供外部干化的余量未核实", kiln["note"])

    def test_kiln_does_not_change_g3_or_ratings(self):
        r = evaluate(SID, "with_public")
        b = r["routes"][0]
        self.assertEqual(b["gate"]["items"]["G3"]["status"], "待核")
        self.assertEqual(b["gate"]["evidence_kinds"]["G3"], "假设")
        self.assertEqual((b["potential"], b["evidence_level"]), ("待判", "部分"))
        self.assertEqual(b["first_task"]["code"], "VERIFY_HEAT_SOURCE")
        self.assertEqual(b["first_task"]["target_list"], ["光大环境能源（杭州富阳）有限公司", self.KILN])
        ev = {e["id"]: e for e in r["evidence"]}
        self.assertEqual(ev["E-HEAT-KILN"]["category"], "公共数据推断")
        self.assertIn("可供外部干化的余量未核实", ev["E-HEAT-KILN"]["quote"])
        self.assertEqual(ev["E-HEAT"]["category"], "模拟数据")

    def test_chp_in_power_rule(self):
        rules = json.loads((config.DATA / "params" / "screening.json").read_text(encoding="utf-8"))["ets_sectors"]["rules"]
        power = next(r for r in rules if r["sector"] == "发电")
        self.assertIn("D4412", power["industry_prefixes"])
        from app.engine import assess
        self.assertEqual(assess.ets_sector("D4412", None, "某热电公司", rules)[0], "发电")

    def test_targets_capped_with_list_and_count(self):
        for stage, sc in (("sheet_only", []), ("with_public", []), ("with_public", ["S3_WASTE_HEAT_CONFIRMED"])):
            r = _evaluate_core(SID, stage, sc)
            b = r["routes"][0]
            items = [t for t in [b["first_task"], *b["next_tasks"]] if t] + [x for x in r["suggestions"] if "target" in x]
            for t in items:
                with self.subTest(stage=stage, sc=sc, code=t["code"]):
                    self.assertLessEqual(len(t["target_list"]), 3)
                    self.assertGreaterEqual(t["target_count"], len(t["target_list"]))
                    if t["target_count"] > 3:
                        self.assertTrue(t["target"].endswith(f"等 {t['target_count']} 家"), t["target"])
                    self.assertLessEqual(t["target"].count("、"), 2)
        fuel = next(t for t in _evaluate_core(SID, "with_public", ["S3_WASTE_HEAT_CONFIRMED"])["routes"][0]["next_tasks"]
                    if t["code"] == "VERIFY_OUTLET")
        self.assertEqual(fuel["target_count"], len(tools.query_fuel_users("富阳")["records"]))
        self.assertEqual(fuel["target_list"][0], self.KILN)

    def test_value_sources_have_resolvable_evidence_ids(self):
        for stage, sc in (("sheet_only", []), ("with_public", []), ("with_public", S1_TO_S4),
                          ("with_public", ["S2_BUYER_LHV_MIN"]), ("with_public", ["S4_PILOT_MEASURED"])):
            r = _evaluate_core(SID, stage, sc)
            ids = {e["id"] for e in r["evidence"]}
            for v in r["values"]:
                with self.subTest(stage=stage, sc=sc, value=v["id"]):
                    self.assertIsInstance(v["source"]["evidence_ids"], list)
                    self.assertTrue(set(v["source"]["evidence_ids"]) <= ids, set(v["source"]["evidence_ids"]) - ids)
            sheet_vals = [v for v in r["values"] if v["source"]["category"] == "检测单实测"]
            self.assertTrue(all("E-SHEET" in v["source"]["evidence_ids"] for v in sheet_vals))

    def test_wording_and_no_model_name(self):
        """给用户看的文字：说"公共资源数据"，不说"公共数据""公开数据""风险螺旋"；不出现具体模型或厂商名。"""
        for stage, sc in (("sheet_only", []), ("with_public", []), ("with_public", S1_TO_S4),
                          ("with_public", ["S2_BUYER_LHV_MIN"]), ("with_public", ["S4_PILOT_MEASURED"])):
            r = evaluate(SID, stage, sc)
            texts = _user_texts(r)
            with self.subTest(stage=stage, sc=sc):
                for word in ("公共数据", "公开数据", "风险螺旋"):
                    self.assertFalse([t for t in texts if word in t], word)
                dump = json.dumps(r, ensure_ascii=False).lower()
                for word in ("claude", "sonnet", "opus", "anthropic", config.LLM_MODEL.lower()):
                    self.assertNotIn(word, dump)
        first = _evaluate_core(SID, "sheet_only")["routes"][0]["first_task"]
        self.assertEqual(first["text"], "调用公共资源数据，确定现状处置路径（现状基准）")

    def test_scenario_error_wording(self):
        with self.assertRaisesRegex(ValueError, "公共资源数据"):
            _evaluate_core(SID, "sheet_only", ["S4_PILOT_MEASURED"])

    def test_pilot_file_is_marked_example(self):
        doc = json.loads((config.PILOT / f"{SID}.json").read_text(encoding="utf-8"))
        self.assertEqual(doc["note"], "示例数据：用于演示回填流程，不是真实中试结果")
        self.assertEqual(len(doc["items"]), 6)
        for it in doc["items"]:
            with self.subTest(item=it["key"]):
                self.assertIs(it["is_example"], True)
                self.assertTrue(it["source"] and it["label"])


if __name__ == "__main__":
    unittest.main()
