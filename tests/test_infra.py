"""基础设施冒烟测试：服务能起、静态页能取、回放层行为正确。M0 起就应通过。"""
import json
import shutil
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from app import config, llm
from app.server import make_server


class TestServer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = make_server(port=0)
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    # 本机若开了代理（Clash 等），urllib 会把 127.0.0.1 也转给代理，返回 502。测试本机服务时必须绕过代理。
    _opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def get(self, path):
        with self._opener.open(f"http://127.0.0.1:{self.port}{path}", timeout=5) as r:
            return r.status, r.read()

    def test_health(self):
        status, body = self.get("/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["ok"])

    def test_index(self):
        status, body = self.get("/")
        self.assertEqual(status, 200)
        self.assertIn("循证".encode("utf-8"), body)   # 产品已更名；index.html 现在是跳转页

    def test_workbench_and_docs_entrypoints(self):
        status, entry = self.get("/")
        self.assertEqual(status, 200)
        self.assertIn(b"assets/workbench/main.js", entry)
        status, docs = self.get("/api-docs/")
        self.assertEqual(status, 200)
        self.assertIn(b'<base href="../"', docs)

    def test_sample(self):
        status, body = self.get("/api/samples/FY-2023-03-17")
        self.assertEqual(json.loads(body)["moisture_pct"], 70.24)

    def test_params_carbon(self):
        # 评级方法公开页的参数表：必须原样返回 carbon.json，页面不另存参数
        status, body = self.get("/api/params/carbon")
        self.assertEqual(status, 200)
        expected = json.loads((config.DATA / "params" / "carbon.json").read_text(encoding="utf-8"))
        self.assertEqual(json.loads(body), expected)

    def test_pilot(self):
        # 中试回填示例数据：只读接口，内容与 data/pilot 下的文件相同（页面不再另存一份）
        status, body = self.get("/api/pilot/FY-2023-03-17")
        self.assertEqual(status, 200)
        expected = json.loads((config.PILOT / "FY-2023-03-17.json").read_text(encoding="utf-8"))
        self.assertEqual(json.loads(body), expected)

    def test_health_has_no_model_name(self):
        _, body = self.get("/api/health")
        self.assertNotIn("model", json.loads(body))
        self.assertNotIn(config.LLM_MODEL.encode("utf-8"), body)

    def test_no_path_traversal(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.get("/../AGENTS.md")
        self.assertIn(ctx.exception.code, (403, 404))  # 防止被代理的 502 误判为通过

    def test_factory_3d_resources_local(self):
        """M11 中试基地三维（独立页面 factory.html）：three.js 走本地 vendor（断网可用），importmap 和各模块 import 的文件都能取到，
        模型和海报图都在；不再引用团队旧三维页的文件。"""
        import re
        _, html = self.get("/factory.html")
        imports = json.loads(re.search(rb'<script type="importmap">(.*?)</script>', html, re.S).group(1))["imports"]
        self.assertFalse([v for v in imports.values() if "//" in v], "importmap 不能指向网络地址")
        self.assertEqual(self.get("/" + imports["three"].lstrip("./"))[0], 200)
        addons = imports["three/addons/"].lstrip("./")
        _, scene = self.get("/factory3d.js")
        for spec in re.findall(rb'from "([^"]+)"', scene):
            spec = spec.decode()
            path = imports[spec] if spec in imports else spec.replace("three/addons/", addons)
            self.assertEqual(self.get("/" + path.lstrip("./"))[0], 200, spec)
        for path in ("/assets/pilot-factory.glb", "/assets/site-poster.jpg", "/factory.js", "/factory.css", "/common.js"):
            self.assertEqual(self.get(path)[0], 200, path)
        self.assertIn("返回项目工作台".encode("utf-8"), html)
        self.assertNotRegex(html, rb"studio\.(js|css)|fuyang\.glb")
        _, entry = self.get("/index.html")
        self.assertIn(b'location.replace("factory.html#factory")', entry)   # index.html#factory 仍跳到本页
        # 首页入口：没选过角色先进登录页（团队工作台合并后曾直接进工作台，登录页成了孤页）
        self.assertIn(b'location.replace("login.html")', entry)
        _, login = self.get("/login.html")
        for view in (b"assessor", b"expert", b"client"):
            self.assertIn(b"index.html?view=" + view, login)


class TestReplay(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self._orig = config.LLM_CACHE
        config.LLM_CACHE = self.tmp

    def tearDown(self):
        config.LLM_CACHE = self._orig
        shutil.rmtree(self.tmp)

    def test_replay_miss_raises(self):
        with self.assertRaises(llm.ReplayMiss):
            llm.chat("t", [{"role": "user", "content": "x"}], mode="replay")

    def test_replay_hit(self):
        msgs = [{"role": "user", "content": "x"}]
        key = llm._key("t", config.LLM_MODEL, msgs, 0.0)
        p = self.tmp / "t" / f"{key}.json"
        p.parent.mkdir(parents=True)
        p.write_text(json.dumps({"content": "ok"}), encoding="utf-8")
        self.assertEqual(llm.chat("t", msgs, mode="replay"), "ok")


if __name__ == "__main__":
    unittest.main()
