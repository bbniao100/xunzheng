#!/bin/bash
# 双击即可启动（macOS）。默认离线回放模式。
cd "$(dirname "$0")" || exit 1
PORT="${PORT:-8765}"
( sleep 1; open "http://127.0.0.1:${PORT}" ) >/dev/null 2>&1 &
exec python3 -m app.server --port "${PORT}"
