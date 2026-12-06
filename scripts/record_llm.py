"""录制 / 核对 M3 的 LLM 回放缓存。覆盖页面和静态导出会用到的全部组合（只有检测单 + 调用公共资源数据 × 16 种情景组合，含 S4）。

    LLM_MODE=record python3 scripts/record_llm.py --out data/runtime/recorded.json   # 联网录制（已录的直接复用）
    LLM_MODE=replay python3 scripts/record_llm.py --check data/runtime/recorded.json # 断网回放，与录制结果逐字节比对

逐个组合录制，每录完一个打印进度。单个请求超时 120 秒；网络失败（超时、503 等）在 app/ai.py 里重发一次；
模型输出没通过校验时（该条缓存已被删除）整个组合再录一次。两次都失败就跳过，继续下一个，最后列出没录成的组合。
已录且校验通过的缓存不重录，全部录完后删除不再使用的旧条目；--clean 先删除四个任务的全部缓存再从头录。
数据或提示词改动后缓存键会变，回放会报 ReplayMiss，重跑本脚本即可。
"""
import argparse
import itertools
import json
import shutil
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import ai, config, llm  # noqa: E402
from app.pipeline import SCENARIOS, evaluate  # noqa: E402

TASKS = ("extract_sheet", "extract_eia", "plan_tools", "explain")
SID = "FY-2023-03-17"


def combos():
    yield "sheet_only", []
    for n in range(len(SCENARIOS) + 1):
        for sc in itertools.combinations(SCENARIOS, n):
            yield "with_public", list(sc)


def name_of(stage, sc):
    return f"{stage}__{'+'.join(sc) or 'none'}"


def cached_count() -> int:
    return sum(len(list((config.LLM_CACHE / t).glob("*.json"))) for t in TASKS)


def record_one(stage, sc) -> str | None:
    """录一个组合；返回错误信息，成功返回 None。"""
    last = None
    for attempt in (1, 2):
        try:
            evaluate(SID, stage, sc)
            return None
        except (ai.AIOutputError, llm.Truncated, OSError) as e:   # OSError 包括 URLError、HTTPError、超时
            last = f"第 {attempt} 次失败：{e!r}"[:300]
            print("   ", last, flush=True)
    return last


def prune(all_combos) -> None:
    """删掉当前组合都用不到的缓存（数据或提示词变了以后留下的旧条目）。"""
    used = set()
    for stage, sc in all_combos:
        for part in evaluate(SID, stage, sc)["ai"].values():
            used.add(f"{part['task']}/{part['cache_key']}.json")
    for t in TASKS:
        for p in (config.LLM_CACHE / t).glob("*.json"):
            if f"{t}/{p.name}" not in used:
                p.unlink()
                print("删除不再使用的缓存", f"{t}/{p.name}", flush=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--clean", action="store_true")
    ap.add_argument("--out")
    ap.add_argument("--check")
    args = ap.parse_args()
    print("LLM_MODE =", config.LLM_MODE, " model =", config.LLM_MODEL, flush=True)
    all_combos = list(combos())

    if config.LLM_MODE == "record":
        if args.clean:
            for t in TASKS:
                shutil.rmtree(config.LLM_CACHE / t, ignore_errors=True)
        ai.RESUME = True
        failed = []
        for i, (stage, sc) in enumerate(all_combos, 1):
            before, t0 = cached_count(), time.time()
            err = record_one(stage, sc)
            new = cached_count() - before
            status = "失败" if err else "完成"
            print(f"[{i}/{len(all_combos)}] {name_of(stage, sc)} {status}：新录 {new} 条，用时 {time.time() - t0:.0f} 秒",
                  flush=True)
            if err:
                failed.append(name_of(stage, sc))
        if failed:
            print("没录成：", "、".join(failed), "。重跑本脚本会只录这些。", flush=True)
            return 1
        prune(all_combos)
        print(f"全部 {len(all_combos)} 个组合已录好，缓存共 {cached_count()} 条", flush=True)

    results = {name_of(stage, sc): evaluate(SID, stage, sc) for stage, sc in all_combos}
    text = json.dumps(results, ensure_ascii=False, sort_keys=True, indent=1)
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
        print("已写入", args.out)
    if args.check:
        if Path(args.check).read_text(encoding="utf-8") != text:
            print("不一致：回放结果与录制结果不同")
            return 1
        print(f"一致：{len(results)} 个组合的回放结果与录制结果逐字节相同")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
