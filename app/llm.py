"""所有 LLM 调用的唯一入口：通用大模型接口（Messages 协议）+ 录制/回放。

用法：
    from app.llm import chat
    text = chat("extract_sheet", messages=[{"role": "user", "content": "..."}], system="...")

缓存键 = sha256(task + model + system + messages + temperature)。缓存文件存在 data/llm_cache/<task>/<key>.json，
需要提交到 git：它就是路演离线回放的依据。
"""
from __future__ import annotations

import hashlib
import json
import urllib.request

from app import config


class ReplayMiss(RuntimeError):
    """回放模式下缓存未命中。先用 LLM_MODE=record 跑一次。"""


class Truncated(RuntimeError):
    """输出被 max_tokens 截断。不写缓存；调大 max_tokens 再录。"""


def _key(task: str, model: str, messages: list, temperature: float, system: str = "") -> str:
    raw = json.dumps({"task": task, "model": model, "system": system, "messages": messages, "t": temperature},
                     ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _cache_path(task: str, key: str):
    return config.LLM_CACHE / task / f"{key}.json"


def messages_url() -> str:
    """基础地址填写时带不带 /v1 都可以，这里统一拼成 .../v1/messages。"""
    base = config.LLM_BASE_URL.rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3]
    return base + "/v1/messages"


def _headers() -> dict:
    """官方 Key 用 x-api-key；第三方中转若要求 Bearer，在 .env 设 ANTHROPIC_AUTH_STYLE=bearer（或 both）。"""
    # 不能用 Python 默认的 "Python-urllib/x.y" 作 User-Agent：
    # 很多中转站前面有 Cloudflare，会按 UA 拦截，返回 403 和 "error code: 1010"。
    h = {"Content-Type": "application/json", "anthropic-version": "2023-06-01",
         "User-Agent": "xunzheng-demo/0.2 (+python)", "Accept": "application/json"}
    style = config.LLM_AUTH_STYLE
    if style in ("x-api-key", "both"):
        h["x-api-key"] = config.LLM_API_KEY
    if style in ("bearer", "both"):
        h["Authorization"] = f"Bearer {config.LLM_API_KEY}"
    return h


def _call_api(model: str, messages: list, temperature: float, system: str, max_tokens: int | None = None,
              timeout: int = 300) -> str:
    if not config.LLM_API_KEY:
        raise RuntimeError("未配置 ANTHROPIC_API_KEY（见 .env.example）")
    # 部分新模型不再接受 temperature 参数，传了会返回 400。
    # 所以不发送；确定性由"录制一次、之后回放"保证。temperature 仍参与缓存键，保持接口不变。
    payload = {"model": model, "max_tokens": max_tokens or config.LLM_MAX_TOKENS, "messages": messages}
    if system:
        payload["system"] = system
    req = urllib.request.Request(messages_url(), data=json.dumps(payload).encode("utf-8"), headers=_headers())
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    # 新模型默认先思考，思考也占 max_tokens；被截断的输出不能当作结果录进缓存。
    if data.get("stop_reason") == "max_tokens":
        raise Truncated(f"输出被截断（max_tokens={payload['max_tokens']}，usage={data.get('usage')}）")
    return "".join(block.get("text", "") for block in data["content"] if block.get("type") == "text")


def chat(task: str, messages: list, temperature: float = 0.0, model: str | None = None,
         mode: str | None = None, system: str = "", max_tokens: int | None = None, timeout: int = 300) -> str:
    """max_tokens 只是上限，不参与缓存键（截断时直接报错，所以不影响录到的内容）。"""
    model = model or config.LLM_MODEL
    mode = mode or config.LLM_MODE
    key = _key(task, model, messages, temperature, system)
    path = _cache_path(task, key)

    if mode == "replay":
        if not path.exists():
            raise ReplayMiss(f"回放缓存未命中：{task}/{key}。先运行 LLM_MODE=record。")
        return json.loads(path.read_text(encoding="utf-8"))["content"]

    content = _call_api(model, messages, temperature, system, max_tokens, timeout)
    if mode == "record":
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"task": task, "model": model, "system": system, "messages": messages,
                                    "temperature": temperature, "content": content},
                                   ensure_ascii=False, indent=2), encoding="utf-8")
    return content
