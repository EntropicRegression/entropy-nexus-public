#!/usr/bin/env bash
# 畫面風格參考截圖(假資料模式,不會啟動真正的 CLI)。用法:先 npm run build,再執行
#   bash tests/ui-shots.sh <截圖輸出資料夾>
# 會把立繪資料夾裡各角色的圖片(不含聲音)複製到這次專用的暫存設定裡,讓節點顯示頭像;資料放在系統暫存區,結束時刪掉。
set -u
cd "$(dirname "$0")/.."
OUT="${1:?截圖輸出資料夾}"
W="$(cygpath -u "${TEMP:-/tmp}")/nexus-uishots-$$-$RANDOM"
mkdir -p "$W/shots" "$W/profile/portraits" "$W/work" "$OUT"
SRC="$(cygpath -u "$APPDATA")/entropy-nexus/portraits"
if [ -d "$SRC" ]; then
  for d in "$SRC"/*/; do
    n="$(basename "$d")"; mkdir -p "$W/profile/portraits/$n"
    find "$d" -maxdepth 1 -type f \( -iname '*.png' -o -iname '*.webp' -o -iname '*.jpg' -o -name 'persona.md' \) -exec cp {} "$W/profile/portraits/$n/" \;
  done
fi
PORT=$((40000 + RANDOM % 9000))
for v in $(env | grep -oE '^(CLAUDE|ANTHROPIC)[A-Z_0-9]*'); do unset "$v"; done
export NEXUS_FAKE=1 NEXUS_FAKE_NO_ERRORS=1 NEXUS_NO_SEED=1 \
  NEXUS_REMOTE_PORT=$PORT NEXUS_HOOKS_PORT=$((PORT + 1)) NEXUS_INTEROP_PORT=$((PORT + 2)) \
  NEXUS_DATA_DIR="$(cygpath -w "$W/profile")" NEXUS_TEST_DIR="$(cygpath -w "$W/shots")" \
  NEXUS_TEST_SCRIPT="$(pwd -W)/tests/ui-shots.e2e.js" NEXUS_TEST_CWD="$(cygpath -w "$W/work")"
timeout 180 ./node_modules/electron/dist/electron.exe . 2>&1 | grep -E '^\[test\]' | cut -c1-300
cp "$W"/shots/*.png "$OUT"/ 2>/dev/null
rm -rf "$W"
