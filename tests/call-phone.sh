#!/usr/bin/env bash
# 瀏覽器版完整介面的驗收:假資料模式啟動主控台(tests/call-phone.e2e.js),印出配對碼後再啟動
# tests/call-phone-browser.cjs 用手機尺寸的瀏覽器撥號給總管,走完整通電話並截圖。
# 用法:先 npm run build,再在 app 資料夾執行 bash tests/call-phone.sh。不碰正式資料,也不消耗額度。
set -u
cd "$(dirname "$0")/.."
T="$(cygpath -u "$TEMP")/nexus-callphone-$$-$RANDOM"
mkdir -p "$T/shots" "$T/profile"
PORT=$((40000 + RANDOM % 9000))
LOG="$T/run.log"
export NEXUS_FAKE=1 NEXUS_FAKE_ECHO=1 NEXUS_REMOTE_PORT=$PORT NEXUS_HOOKS_PORT=$((PORT + 1)) NEXUS_DATA_DIR="$(cygpath -w "$T/profile")" NEXUS_TEST_DIR="$(cygpath -w "$T/shots")" \
  NEXUS_TEST_SCRIPT="$(pwd -W)/tests/call-phone.e2e.js"
echo "暫存資料夾:$(cygpath -w "$T"),遠端連接埠 $PORT"
NEXUS_FAKE_NO_ERRORS=1 timeout 300 ./node_modules/electron/dist/electron.exe . > "$LOG" 2>&1 &
APP=$!
for _ in $(seq 1 240); do grep -q '\[test\] PAIR' "$LOG" && break; kill -0 $APP 2>/dev/null || break; sleep 0.5; done
set -- $(grep -o '\[test\] PAIR .*' "$LOG" | head -1)
if [ $# -ge 5 ]; then
  env -u NEXUS_TEST_SCRIPT -u NEXUS_DATA_DIR timeout 180 ./node_modules/electron/dist/electron.exe tests/call-phone-browser.cjs "$5" "$3" "$4" "$(cygpath -w "$T/shots")" "$(cygpath -w "$T")" 2>&1 | grep -E '^\[browser\]'
else
  echo "主控台沒有印出配對碼,略過瀏覽器檢查"
fi
wait $APP
grep -E '^\[test\]|rror' "$LOG" | grep -v 'PAIR' | cut -c1-400
echo "--- 截圖"; ls "$T/shots"
echo "截圖位置:$(cygpath -w "$T/shots")"
