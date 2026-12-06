"""路径与运行模式。只用标准库。"""
import json
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent          # demo/
DATA = ROOT / "data"
SAMPLES = DATA / "samples"
PUBLIC = DATA / "public"          # 开放表（真实）
SIMULATED = DATA / "simulated"    # 受限表（按真实字段造的模拟数据）
DOCS = DATA / "docs"              # 公开文件原文
PILOT = DATA / "pilot"            # 中试回填（S4；目前只有示例数据）
LLM_CACHE = DATA / "llm_cache"
WEB = ROOT / "web"
ANALYSIS = ROOT.parent / "黑客松分析"

RULE_VERSION = "v0.2"   # RULES.md

PILOT_SCENARIO = "S4_PILOT_MEASURED"   # 中试实测回填（RULES.md 5.1）

SOURCE_CATEGORIES = ("检测单实测", "公开文件", "公共数据推断", "模拟数据", "假设", "情景预测", "中试实测")
# 来源类别写进给用户看的文字时的说法（PROFILE.md"术语与表述"）；枚举值本身不改（用户 12/6 确认）
CATEGORY_TEXT = {"公共数据推断": "公共资源数据推断"}


def load_dotenv(path: Path = ROOT / ".env") -> None:
    """极简 .env 读取，不覆盖已有环境变量。"""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


load_dotenv()

# replay：只读缓存，未命中报错（路演默认）
# record：联网调用并写缓存
# live：联网调用，不写缓存
LLM_MODE = os.environ.get("LLM_MODE", "replay")
# 产品内 AI 走通用大模型接口（Messages 协议）。实际模型名只从 .env 读取，不写进代码，也不展示给用户（页面和接口统一称"通用大模型"）。
# 没有 .env 时用 general-llm：与公开发布的回放缓存（export_static.publish_llm_cache）对应，断网回放仍可用
LLM_BASE_URL = os.environ.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com")
LLM_API_KEY = os.environ.get("ANTHROPIC_API_KEY", "")
def default_replay_model(cache_dir: Path) -> str:
    models = {json.loads(path.read_text(encoding="utf-8"))["model"]
              for path in (cache_dir / "extract_sheet").glob("*.json")}
    return models.pop() if len(models) == 1 else "general-llm"


LLM_MODEL = os.environ.get("LLM_MODEL") or (
    default_replay_model(LLM_CACHE) if LLM_MODE == "replay" else "general-llm"
)
LLM_MAX_TOKENS = int(os.environ.get("LLM_MAX_TOKENS", "4096"))
LLM_AUTH_STYLE = os.environ.get("ANTHROPIC_AUTH_STYLE", "x-api-key")   # x-api-key | bearer | both
PORT = int(os.environ.get("PORT", "8765"))
