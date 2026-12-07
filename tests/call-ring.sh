#!/usr/bin/env bash
# 來電(白板 #83)的驗收:假資料模式啟動主控台(tests/call-ring.e2e.js),印出配對碼後由
# tests/call-ring-remote.mjs 用 HTTP 扮演前景開著的 App,走響鈴、拒接、接聽。
# 用法:先 npm run build,再在 app 資料夾執行 bash tests/call-ring.sh。不碰正式資料,也不消耗額度。
set -u
cd "$(dirname "$0")/.."
T="$(cygpath -u "$TEMP")/nexus-callring-$$-$RANDOM"
mkdir -p "$T/shots" "$T/profile"
PORT=$((40000 + RANDOM % 9000))
LOG="$T/run.log"
export NEXUS_FAKE=1 NEXUS_FAKE_ECHO=1 NEXUS_FAKE_TTS=1 NEXUS_REMOTE_PORT=$PORT NEXUS_HOOKS_PORT=$((PORT + 1)) NEXUS_DATA_DIR="$(cygpath -w "$T/profile")" NEXUS_TEST_DIR="$(cygpath -w "$T/shots")" \
  NEXUS_TEST_SCRIPT="$(pwd -W)/tests/call-ring.e2e.js"
echo "暫存資料夾:$(cygpath -w "$T"),遠端連接埠 $PORT"
NEXUS_FAKE_NO_ERRORS=1 timeout 300 ./node_modules/electron/dist/electron.exe . > "$LOG" 2>&1 &
APP=$!
for _ in $(seq 1 240); do grep -q '\[test\] PAIR' "$LOG" && break; kill -0 $APP 2>/dev/null || break; sleep 0.5; done
set -- $(grep -o '\[test\] PAIR .*' "$LOG" | head -1)
if [ $# -ge 5 ]; then
  node tests/call-ring-remote.mjs "$5" "$3" "$4" 2>&1 | grep -E '^\[remote\]'
else
  echo "主控台沒有印出配對碼,略過 App 端檢查"
fi
wait $APP
grep -E '^\[test\]|rror' "$LOG" | grep -v 'PAIR' | cut -c1-400
echo "--- 截圖"; ls "$T/shots"
echo "截圖位置:$(cygpath -w "$T/shots")"
