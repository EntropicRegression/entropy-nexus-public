#!/usr/bin/env bash
# 驗收:打開主控台時自動接回節點與喚醒首頁秘書(假資料模式,不會啟動真正的 CLI),由 tests/startup.e2e.js 檢查。
# 同一個資料夾啟動四次;第二次啟動前把其中一個節點的工作目錄移走,第三次前放回。
# 用法:先 npm run build,再在 app 資料夾執行 bash tests/startup.sh。資料都放在系統暫存區這次專用的新資料夾,連接埠隨機。
set -u
cd "$(dirname "$0")/.."
W="$(cygpath -u "${TEMP:-/tmp}")/nexus-startup-$$-$RANDOM"
mkdir -p "$W/shots" "$W/profile" "$W/work/a" "$W/work/gone"
PORT=$((40000 + RANDOM % 9000))
for v in $(env | grep -oE '^(CLAUDE|ANTHROPIC)[A-Z_0-9]*'); do unset "$v"; done
export NEXUS_TEST_STARTUP=1 NEXUS_BOARD_NOTIFY_MS=1000 NEXUS_FAKE=1 NEXUS_FAKE_NO_ERRORS=1 NEXUS_NO_SEED=1 \
  NEXUS_REMOTE_PORT=$PORT NEXUS_HOOKS_PORT=$((PORT + 1)) NEXUS_INTEROP_PORT=$((PORT + 2)) \
  NEXUS_DATA_DIR="$(cygpath -w "$W/profile")" NEXUS_TEST_DIR="$(cygpath -w "$W/shots")" \
  NEXUS_TEST_SCRIPT="$(pwd -W)/tests/startup.e2e.js" NEXUS_TEST_CWD="$(cygpath -w "$W/work")"
run() { echo "--- 第 $1 次啟動"; timeout 120 ./node_modules/electron/dist/electron.exe . 2>&1 | grep -E '^\[test\]' | cut -c1-600; }
run 1
mv "$W/work/gone" "$W/work/moved"
run 2
mv "$W/work/moved" "$W/work/gone"
run 3
run 4
rm -rf "$W"
