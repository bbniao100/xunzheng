"""Package the built workbench and its local demo responses as one HTML file."""
import argparse
import json
from pathlib import Path
from urllib.parse import quote

WEB = Path(__file__).resolve().parents[1] / "web"
ASSETS = WEB / "assets" / "workbench"
SAMPLE = "FY-2023-03-17"


def json_script(name, value):
    payload = json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace("<", r"\u003c")
    return f'<script id="{name}" type="application/json">{payload}</script>'


def export(destination):
    paths = ["demo_projects.json", f"static_api/samples/{SAMPLE}.json", f"static_api/pilot/{SAMPLE}.json"]
    paths.extend(["categories.json", "static_api/sources.json", "static_api/params/carbon.json"])
    paths.extend(str(file.relative_to(WEB)) for file in sorted((WEB / "static_api/evaluate").glob(f"{SAMPLE}__*.json")))
    data = {path: json.loads((WEB / path).read_text()) for path in paths}
    notices = {file.name: file.read_text() for file in ASSETS.glob("*.txt")}
    script = (ASSETS / "main.js").read_text().replace("</script", r"<\/script")
    css = (ASSETS / "main.css").read_text()
    icon = "data:image/svg+xml," + quote((WEB / "workspace-icon.svg").read_text())
    content = f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>项目工作台 · 循证</title><link rel="icon" href="{icon}"><style>{css}</style></head>
<body><div id="root"></div><noscript>请开启 JavaScript 以查看项目工作台。</noscript>
{json_script("project-fixtures", data)}{json_script("open-source-notices", notices)}
<script type="module">{script}</script></body></html>"""
    destination.write_text(content, encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    export(parser.parse_args().output)
