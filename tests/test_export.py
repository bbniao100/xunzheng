"""M7 的准备：静态导出（app/export_static.py）。断网读回放缓存。"""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from app import config, export_static, llm
from tests.test_cuj import _NoNetwork

SID = "FY-2023-03-17"


def _digest(root: Path) -> dict:
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(root.rglob("*.json"))}


class TestReleaseScan(unittest.TestCase):
    @unittest.skipUnless((config.ROOT / "scripts/build_dist.py").exists(), "开发仓库发布检查")
    def test_mask_class_does_not_hide_a_key_on_the_same_line(self):
        from scripts.build_dist import scan
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "bundle.js"
            css = '"mask-image-linear-from-color"'
            path.write_text(css)
            self.assertEqual(scan(root), [])
            path.write_text(css + ', "' + "sk-" + "test" * 7 + '"')
            self.assertEqual([hit[2] for hit in scan(root)], ["密钥"])


class TestExportStatic(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        root = Path(cls.tmp.name)
        cls.a, cls.b = root / "a", root / "b"
        with _NoNetwork():
            cls.files = export_static.export(cls.a)
            export_static.export(cls.b)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_all_combos_exported(self):
        evals = [f for f in self.files if f.startswith("evaluate/")]
        self.assertEqual(len(evals), 1 + 24)   # M10：S1–S5 的子集 32 种去掉 S3、S5 同选的 8 种
        self.assertIn(f"evaluate/{SID}__with_public__S4_PILOT_MEASURED+S5_NO_WASTE_HEAT.json", evals)
        self.assertNotIn(f"evaluate/{SID}__with_public__S3_WASTE_HEAT_CONFIRMED+S5_NO_WASTE_HEAT.json", evals)
        self.assertIn(f"evaluate/{SID}__sheet_only__none.json", evals)
        self.assertIn(f"evaluate/{SID}__with_public__none.json", evals)
        self.assertIn(f"evaluate/{SID}__with_public__S2_BUYER_LHV_MIN+S4_PILOT_MEASURED.json", evals)
        for f in ("sources.json", "params/carbon.json", f"samples/{SID}.json", f"pilot/{SID}.json"):
            self.assertIn(f, self.files)

    def test_name_matches_web_static_path(self):
        """文件名规则与 web/common.js 的 staticPath 一致（页面按 S1–S5 的固定顺序用 + 连接）。"""
        js = (config.WEB / "common.js").read_text(encoding="utf-8")
        self.assertIn("static_api/evaluate/${body.sample_id}__${body.stage}__${sc}.json", js)
        self.assertIn('body.scenarios.join("+") : "none"', js)
        for f in self.files:
            if f.startswith("evaluate/"):
                body = json.loads((self.a / f).read_text(encoding="utf-8"))
                self.assertEqual(f, export_static.evaluate_name(SID, body["stage"], body["scenarios"]))

    def test_same_output_twice(self):
        self.assertEqual(_digest(self.a), _digest(self.b))

    def test_static_files_equal_api(self):
        carbon = json.loads((config.DATA / "params" / "carbon.json").read_text(encoding="utf-8"))
        self.assertEqual(json.loads((self.a / "params/carbon.json").read_text(encoding="utf-8")), carbon)
        pilot = json.loads((config.PILOT / f"{SID}.json").read_text(encoding="utf-8"))
        self.assertEqual(json.loads((self.a / f"pilot/{SID}.json").read_text(encoding="utf-8")), pilot)

    def test_no_model_name_in_export(self):
        text = "".join(p.read_text(encoding="utf-8") for p in self.a.rglob("*.json")).lower()
        for word in ("claude", "sonnet", "anthropic", config.LLM_MODEL.lower()):
            self.assertNotIn(word, text)

    def test_publish_llm_cache_hides_model(self):
        with tempfile.TemporaryDirectory() as d:
            n = export_static.publish_llm_cache(Path(d))
            files = list(Path(d).glob("*/*.json"))
            self.assertEqual(n, len(files))
            self.assertEqual(n, len(list(config.LLM_CACHE.glob("*/*.json"))))
            for p in files:
                obj = json.loads(p.read_text(encoding="utf-8"))
                self.assertEqual(obj["model"], "general-llm")
                # 发布目录没有 .env，按 general-llm 算缓存键，文件名必须与之一致，否则断网回放全部未命中
                self.assertEqual(p.stem, llm._key(obj["task"], "general-llm", obj["messages"], obj["temperature"],
                                                  obj["system"]))
        local = [json.loads(p.read_text(encoding="utf-8"))["model"] for p in config.LLM_CACHE.glob("*/*.json")]
        self.assertTrue(all(m == config.LLM_MODEL for m in local), "本地缓存不能改，否则回放失效")


if __name__ == "__main__":
    unittest.main()
