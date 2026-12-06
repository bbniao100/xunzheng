#!/bin/bash
# 一键发布：推送私有开发仓库 → 重新导出静态结果 → 生成发布目录并扫描 → 推送公开仓库（GitHub Pages）
# 用法（在 demo/ 目录）：bash scripts/publish.sh "这次改了什么"
set -euo pipefail
cd "$(dirname "$0")/.."
MSG="${1:-更新在线版}"

echo "== 1/4 检查本地是否有未提交的改动"
# tasks/ 下的任务说明不会发布，先自动提交，不拦截
if [ -n "$(git status --porcelain -- tasks/)" ]; then
  git add tasks/ && git commit -q -m "任务说明" && echo "已自动提交 tasks/ 下的任务说明"
fi
if [ -n "$(git status --porcelain)" ]; then
  git status --short
  echo "有未提交的改动。请先让开发窗口提交（或确认后自行 commit），再运行本脚本。"
  exit 1
fi

echo "== 2/4 推送私有开发仓库"
git fetch origin
if [ -n "$(git log --oneline main..origin/main)" ]; then
  echo "远端有团队新提交，先不要发布。把以下提交告诉 Claude 审查后再合并："
  git log --oneline main..origin/main
  exit 1
fi
git push origin main

echo "== 3/4 导出静态结果、生成发布目录并扫描"
LLM_MODE=replay python3 -m app.export_static
python3 scripts/build_dist.py

echo "== 4/4 推送公开仓库"
cd dist
git add -A
if git diff --cached --quiet; then
  echo "公开仓库没有变化，无需推送。"
else
  git commit -q -m "$MSG"
  git push
fi
echo "完成。1～2 分钟后打开 https://bbniao100.github.io/xunzheng/ 查看。"
