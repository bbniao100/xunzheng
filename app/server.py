"""零依赖 HTTP 服务：静态页面 + JSON API。

    python3 -m app.server [--port 8765]
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

from app import config, pipeline


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # 保持终端安静
        pass

    def _json(self, status: int, obj) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _static(self, path: str) -> None:
        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        if rel == "api-docs/":
            rel = "api-docs/index.html"
        target = (config.WEB / rel).resolve()
        if config.WEB.resolve() not in target.parents and target != config.WEB.resolve() / "index.html":
            return self._json(403, {"error": "forbidden"})
        if not target.is_file():
            return self._json(404, {"error": "not found"})
        body = target.read_bytes()
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript",):
            ctype += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlparse(self.path).path
        try:
            if path == "/api/health":
                return self._json(200, {"ok": True, "llm_mode": config.LLM_MODE,
                                        "rule_version": config.RULE_VERSION})
            if path.startswith("/api/samples/"):
                return self._json(200, pipeline.load_sample(path.rsplit("/", 1)[-1]))
            if path.startswith("/api/pilot/"):  # 中试回填的示例数据（只读，S4 计算用的同一份）
                return self._json(200, pipeline.load_pilot(path.rsplit("/", 1)[-1]))
            if path == "/api/sources":
                src = config.DATA / "sources.json"
                return self._json(200, json.loads(src.read_text(encoding="utf-8")) if src.exists() else [])
            if path == "/api/params/carbon":  # 评级方法公开页的参数表：原样返回 carbon.json
                src = config.DATA / "params" / "carbon.json"
                return self._json(200, json.loads(src.read_text(encoding="utf-8")))
            if path.startswith("/api/"):
                return self._json(404, {"error": "unknown api"})
            return self._static(path)
        except KeyError as e:
            return self._json(404, {"error": str(e)})
        except NotImplementedError as e:
            return self._json(501, {"error": f"尚未实现：{e}"})
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            return self._json(500, {"error": repr(e)})

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            length = int(self.headers.get("Content-Length") or 0)
            req = json.loads(self.rfile.read(length) or b"{}")
            if path == "/api/evaluate":
                return self._json(200, pipeline.evaluate(req.get("sample_id", ""), req.get("stage", "sheet_only"),
                                                         req.get("scenarios", [])))
            return self._json(404, {"error": "unknown api"})
        except (KeyError, ValueError) as e:
            return self._json(400, {"error": str(e)})
        except NotImplementedError as e:
            return self._json(501, {"error": f"尚未实现：{e}"})
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            return self._json(500, {"error": repr(e)})


def make_server(port: int = config.PORT, host: str = "127.0.0.1") -> ThreadingHTTPServer:
    return ThreadingHTTPServer((host, port), Handler)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=config.PORT)
    args = ap.parse_args()
    # A source checkout omits generated fixtures; the compiled frontend reads the replay export.
    if config.LLM_MODE == "replay" and not (config.WEB / "static_api" / "sources.json").is_file():
        from app.export_static import export
        export()
    srv = make_server(args.port)
    print(f"循证·固废资源化评估平台：http://127.0.0.1:{args.port}  （LLM 模式：{config.LLM_MODE}）  Ctrl+C 退出")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
