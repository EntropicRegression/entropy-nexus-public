#!/usr/bin/env bash
# 驗收:後台插件(2.0 白板 #249)。
#   bash tests/backend-plugin.sh          假資料模式(不啟動真正的 CLI):設定畫面新增、修改、移除自訂後台,用它建立節點並送一句
#   bash tests/backend-plugin.sh real     真正的 CLI:把本機已裝好的 agy 用「自訂 ACP 後台」的方式接上,跑一個回合(會用到一點額度)
#                                         結束後先備份再刪掉這次測試節點在 agy 資料夾裡的對話檔
# 用法:先 npm run build,再在 app 資料夾執行。資料都放在系統暫存區這次專用的新資料夾,連接埠隨機。
set -u
cd "$(dirname "$0")/.."
MODE="${1:-fake}"
W="$(cygpath -u "${TEMP:-/tmp}")/nexus-backend-plugin-$$-$RANDOM"
mkdir -p "$W/shots" "$W/work" "$W/profile/backends" "$W/backup"
PROFILE_W="$(cygpath -w "$W/profile")"
PORT=$((40000 + RANDOM % 9000))
for v in $(env | grep -oE '^(CLAUDE|ANTHROPIC)[A-Z_0-9]*'); do unset "$v"; done
export NEXUS_NO_SEED=1 NEXUS_REMOTE_PORT=$PORT NEXUS_HOOKS_PORT=$((PORT + 1)) NEXUS_INTEROP_PORT=$((PORT + 2)) \
  NEXUS_DATA_DIR="$PROFILE_W" NEXUS_TEST_DIR="$(cygpath -w "$W/shots")" \
  NEXUS_TEST_SCRIPT="$(pwd -W)/tests/backend-plugin.e2e.js" NEXUS_TEST_CWD="$(cygpath -w "$W/work")"

if [ "$MODE" = real ]; then
  AGY="$(cygpath -w "$HOME/.gemini/bin/agy.exe")"
  [ -f "$HOME/.gemini/bin/agy.exe" ] || AGY="$(cygpath -w "${LOCALAPPDATA:-}/agy/bin/agy.exe")"
  CODE="ACP-$RANDOM-$RANDOM"
  node -e 'const [f,bin]=process.argv.slice(1);require("fs").writeFileSync(f,JSON.stringify({format:"nexus.backend/1",id:"agy-acp",label:"agy(ACP 插件)",color:"#ffd166",bin,args:["acp"],modes:{ask:"default",auto:"auto"}},null,2))' "$W/profile/backends/agy-acp.json" "$AGY"
  export NEXUS_TEST_IMAGE="real,$CODE"
  T=600
else
  node -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({format:"nexus.backend/1",id:"preseed-acp",label:"預先放好",color:"#a0e86c",bin:"node",args:["acp.js"]}))' "$W/profile/backends/preseed-acp.json"
  # 壞掉的描述檔:略過,不影響啟動
  printf '{ broken' > "$W/profile/backends/broken.json"
  export NEXUS_FAKE=1 NEXUS_FAKE_NO_ERRORS=1 NEXUS_TEST_IMAGE=fake
  T=180
fi

LOG="$W/run.log"
timeout $T ./node_modules/electron/dist/electron.exe . > "$LOG" 2>&1
grep -E '^\[test\]' "$LOG" | grep -v '^\[test\] RESULT' | cut -c1-700 | tee "$W/result.txt"

ok() { echo "[test] 通過 $1" | tee -a "$W/result.txt"; }
no() { echo "[test] 不符 $1" | tee -a "$W/result.txt"; }

if [ "$MODE" = real ]; then
  SID="$(grep -E '^\[test\] RESULT ' "$LOG" | head -1 | sed 's/^\[test\] RESULT //' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).sessionId??'')}catch{console.log('')}})")"
  if [ -n "$SID" ]; then node --no-warnings tests/savepoint-real-files.mjs cleanup "$PROFILE_W" antigravity "$SID" "$(cygpath -w "$W/backup")" || echo "[test] 不符 清理 agy 對話檔(暫存資料夾保留)"; fi
else
  grep -q '略過 broken.json' "$LOG" && ok "壞掉的描述檔略過並記錄原因" || no "壞掉的描述檔略過並記錄原因"
  ls "$W/profile/backends/已移除/"test-acp-*.json > /dev/null 2>&1 && ok "移除的後台留底在「已移除」資料夾" || no "移除的後台留底在「已移除」資料夾"
  [ ! -f "$W/profile/backends/test-acp.json" ] && ok "移除後設定檔不在資料夾" || no "移除後設定檔不在資料夾"
fi

if grep -q '不符' "$W/result.txt" || ! grep -q '全部通過' "$W/result.txt"; then
  echo "[test] 有項目不符(紀錄保留在 $W)"
  exit 1
fi
rm -rf "$W"
echo "[test] 後台插件 $MODE:通過"
