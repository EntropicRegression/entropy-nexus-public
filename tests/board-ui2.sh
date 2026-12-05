#!/usr/bin/env bash
# 驗收:總任務白板第二階段的畫面(專案標題列的管理模式、暫停、進行上限、成員;提議卡、總管建議卡、總管派/總管驗;全域選項)(假資料模式,不會啟動真正的 CLI),由 tests/board-ui2.e2e.js 檢查。
# 用法:先 npm run build,再在 app 資料夾執行 bash tests/board-ui2.sh [截圖要複製到的資料夾]。資料都放在系統暫存區這次專用的新資料夾,連接埠隨機。
# 截圖資料夾也可以用環境變數 BOARD_SHOTS 指定。
set -u
cd "$(dirname "$0")/.."
SHOTS="${1:-${BOARD_SHOTS:-}}"
W="$(cygpath -u "${TEMP:-/tmp}")/nexus-board2-$$-$RANDOM"
# 三個資料夾:anima、nexus-ui 是專案,command 給扮演總管的節點(不屬於上面兩個專案)
mkdir -p "$W/shots" "$W/profile" "$W/work/anima" "$W/work/nexus-ui" "$W/work/command"
PORT=$((40000 + RANDOM % 9000))
for v in $(env | grep -oE '^(CLAUDE|ANTHROPIC)[A-Z_0-9]*'); do unset "$v"; done
export NEXUS_FAKE=1 NEXUS_FAKE_NO_ERRORS=1 NEXUS_NO_SEED=1 \
  NEXUS_REMOTE_PORT=$PORT NEXUS_HOOKS_PORT=$((PORT + 1)) NEXUS_INTEROP_PORT=$((PORT + 2)) \
  NEXUS_DATA_DIR="$(cygpath -w "$W/profile")" NEXUS_TEST_DIR="$(cygpath -w "$W/shots")" \
  NEXUS_TEST_SCRIPT="$(pwd -W)/tests/board-ui2.e2e.js" NEXUS_TEST_CWD="$(cygpath -w "$W/work")"
timeout 240 ./node_modules/electron/dist/electron.exe . 2>&1 | grep -E '^\[test\]' | cut -c1-600
if [ -n "$SHOTS" ]; then mkdir -p "$SHOTS" && cp "$W"/shots/*.png "$SHOTS"/ 2>/dev/null; fi
rm -rf "$W"
