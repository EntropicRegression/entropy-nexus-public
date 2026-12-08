#!/usr/bin/env bash
# 驗收:閒置自動休眠(假資料模式,不會啟動真正的 CLI),由 tests/idle-sleep.e2e.js 檢查。門檻用 NEXUS_IDLE_SLEEP_MS 縮成 4 秒(只在測試模式有效)。
# 用法:先 npm run build,再在 app 資料夾執行 bash tests/idle-sleep.sh。資料都放在系統暫存區這次專用的新資料夾,連接埠隨機。
set -u
cd "$(dirname "$0")/.."
W="$(cygpath -u "${TEMP:-/tmp}")/nexus-idle-$$-$RANDOM"

mkdir -p "$W/shots" "$W/profile" "$W/work/a"
PORT=$((40000 + RANDOM % 9000))
for v in $(env | grep -oE '^(CLAUDE|ANTHROPIC)[A-Z_0-9]*'); do unset "$v"; done
export NEXUS_IDLE_SLEEP_MS=4000 NEXUS_FAKE=1 NEXUS_FAKE_NO_ERRORS=1 NEXUS_NO_SEED=1 \
  NEXUS_REMOTE_PORT=$PORT NEXUS_HOOKS_PORT=$((PORT + 1)) NEXUS_INTEROP_PORT=$((PORT + 2)) \
  NEXUS_DATA_DIR="$(cygpath -w "$W/profile")" NEXUS_TEST_DIR="$(cygpath -w "$W/shots")" \
  NEXUS_TEST_SCRIPT="$(pwd -W)/tests/idle-sleep.e2e.js" NEXUS_TEST_CWD="$(cygpath -w "$W/work")"
timeout 240 ./node_modules/electron/dist/electron.exe . 2>&1 | grep -E '^\[test\]' | cut -c1-600
rm -rf "$W"
