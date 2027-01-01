#!/usr/bin/env bash
# L2D 動態立繪(白板 #252)的驗收:假資料模式執行 tests/l2d-portrait.e2e.js。
# 測試用的立繪資料夾(暫存資料夾,不碰正式資料,也不消耗額度):
#   plain       只有 neutral.png
#   broken      manifest 的模型檔名想跳出資料夾
#   badmodel    manifest 正確、模型不是 .p2lrt(有 neutral.png)
#   posteronly  manifest 正確、模型不是 .p2lrt,沒有靜態圖、只有 poster(測退回 poster)
#   anima       本機有測試用的範例模型(tests/fixtures/l2d-sample/,不進版本庫)時才放:真的模型,測動態播放
#   anima2      同上的複本,沒有 poster,測同一個對話視窗裡換角色
# 沒有範例模型時,需要真模型的檢查會印出「略過」,其他照跑。
# 用法:先 npx electron-vite build,再在 app 資料夾執行 bash tests/l2d-portrait.sh
set -u
cd "$(dirname "$0")/.."
T="$(cygpath -u "$TEMP")/nexus-l2d-$$-$RANDOM"
P="$T/profile/portraits"
mkdir -p "$T/shots" "$T/work" "$P/plain" "$P/broken/l2d" "$P/badmodel/l2d" "$P/posteronly/l2d"
for c in plain broken badmodel; do cp build/icon.png "$P/$c/neutral.png"; done
echo '{ "format": 1, "model": "../../secret.p2lrt" }' > "$P/broken/l2d/manifest.json"
echo '{ "format": 1, "runtime": "3.9.1", "model": "model.p2lrt" }' > "$P/badmodel/l2d/manifest.json"
head -c 4096 /dev/urandom > "$P/badmodel/l2d/model.p2lrt"
echo '{ "format": 1, "runtime": "3.9.1", "model": "model.p2lrt", "poster": "poster.png" }' > "$P/posteronly/l2d/manifest.json"
head -c 4096 /dev/urandom > "$P/posteronly/l2d/model.p2lrt"
cp build/icon.png "$P/posteronly/l2d/poster.png"
S="tests/fixtures/l2d-sample"
if [ -f "$S/model.p2lrt" ]; then
  mkdir -p "$P/anima/l2d" "$P/anima2/l2d"
  cp "$S/model.p2lrt" "$S/poster.png" "$P/anima/l2d/"
  # 加上狀態的動作片段與收到指令、任務完成的反應(片段用範例模型自己有的)
  node -e '
    const fs = require("fs"), m = JSON.parse(fs.readFileSync(process.argv[1], "utf8")), c = n => `modifier:m${n}:6d6f74696f6e`;
    m.states.busy = { clip: c(28) };
    m.reactions = { order: { clip: c(30), expression: null, ms: 1500 }, done: { clip: c(31), expression: null, ms: 1600 } };
    fs.writeFileSync(process.argv[2], JSON.stringify(m));
  ' "$S/manifest.json" "$P/anima/l2d/manifest.json"
  cp "$S/manifest.json" "$S/model.p2lrt" "$P/anima2/l2d/"
  echo "測試角色" > "$P/anima2/persona.md"
fi
PORT=$((40000 + RANDOM % 9000))
export NEXUS_FAKE=1 NEXUS_FAKE_NO_ERRORS=1 NEXUS_NO_SEED=1 NEXUS_REMOTE_PORT=$PORT NEXUS_HOOKS_PORT=$((PORT + 1)) NEXUS_DATA_DIR="$(cygpath -w "$T/profile")" NEXUS_TEST_DIR="$(cygpath -w "$T/shots")" \
  NEXUS_TEST_SCRIPT="$(pwd -W)/tests/l2d-portrait.e2e.js" NEXUS_TEST_CWD="$(cygpath -w "$T/work")"
timeout 180 ./node_modules/electron/dist/electron.exe . 2>&1 | grep -E '^\[test\]' | cut -c1-400
echo "截圖位置:$(cygpath -w "$T/shots")"
