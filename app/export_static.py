"""静态导出（M7 的准备）：把页面要用的 API 结果写成 JSON，供没有后端的静态部署（GitHub Pages）读取。

    python3 -m app.export_static [--out web/static_api]

文件名与 web/common.js 的 staticPath 一致：
    evaluate/<样品>__<阶段>__<情景用+连接，没有情景写 none>.json   （情景按 pipeline.SCENARIOS 的固定顺序）
    sources.json、params/carbon.json、samples/<样品>.json、pilot/<样品>.json
evaluate 走 LLM 回放缓存（缓存缺失时报 ReplayMiss，不降级）。输出与时间无关，导出两次结果完全相同。

publish_llm_cache() 供 M7 生成公开发布目录时使用：复制回放缓存，把 model 字段换成 "general-llm"
（对外不出现具体模型名），文件名按新 model 重算缓存键。只改发布副本，本地缓存不动，以免回放失效。
"""
from __future__ import annotations

import argparse
import itertools
import json
import shutil
from pathlib import Path

from app import config, llm, pipeline

SAMPLE_IDS = ("FY-2023-03-17",)
PUBLIC_MODEL = "general-llm"


def combos():
    """只有检测单 1 种 + 调用公共资源数据后情景的全部子集 2^4 = 16 种。"""
    yield "sheet_only", []
    for n in range(len(pipeline.SCENARIOS) + 1):
        for sc in itertools.combinations(pipeline.SCENARIOS, n):
            yield "with_public", list(sc)


def evaluate_name(sample_id: str, stage: str, scenarios: list) -> str:
    return f"evaluate/{sample_id}__{stage}__{'+'.join(scenarios) or 'none'}.json"


def _write(root: Path, rel: str, obj) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


def _read(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def export(out: Path = config.WEB / "static_api") -> list:
    """导出全部文件，返回写入的相对路径列表。先清空 out，保证不留旧文件。"""
    if out.exists():
        shutil.rmtree(out)
    files = {"sources.json": _read(config.DATA / "sources.json"),
             "params/carbon.json": _read(config.DATA / "params" / "carbon.json")}
    for sid in SAMPLE_IDS:
        files[f"samples/{sid}.json"] = pipeline.load_sample(sid)
        files[f"pilot/{sid}.json"] = pipeline.load_pilot(sid)
        for stage, sc in combos():
            files[evaluate_name(sid, stage, sc)] = pipeline.evaluate(sid, stage, sc)
    for rel, obj in files.items():
        _write(out, rel, obj)
    return sorted(files)


def publish_llm_cache(dst: Path, src: Path = config.LLM_CACHE) -> int:
    """把回放缓存复制到发布目录，model 字段换成 general-llm，并按新 model 重算缓存键（文件名）。
    发布目录没有 .env，config.LLM_MODEL 默认就是 general-llm，所以断网回放仍能命中。返回复制的文件数。"""
    n = 0
    for path in sorted(src.glob("*/*.json")):
        obj = _read(path)
        obj["model"] = PUBLIC_MODEL
        key = llm._key(obj["task"], PUBLIC_MODEL, obj["messages"], obj["temperature"], obj["system"])
        _write(dst, f"{path.parent.name}/{key}.json", obj)
        n += 1
    return n


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(config.WEB / "static_api"))
    args = ap.parse_args()
    files = export(Path(args.out))
    print(f"已导出 {len(files)} 个文件到 {args.out}")


if __name__ == "__main__":
    main()
