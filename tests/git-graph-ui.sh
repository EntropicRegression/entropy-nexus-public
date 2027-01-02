#!/usr/bin/env bash
# 驗收:git 歷史視窗的分支樹(白板 #247)。假資料模式執行 tests/git-graph-ui.e2e.js。
# 用法:先 npm run build,再在 app 資料夾執行 bash tests/git-graph-ui.sh。
# 測試版本庫、設定檔與截圖都放在系統暫存區裡這次專用的新資料夾,不會動到使用者的資料,也不消耗額度。
set -u
cd "$(dirname "$0")/.."
W="$(cygpath -u "${TEMP:-/tmp}")/nexus-git-graph-$$-$RANDOM"
mkdir -p "$W/repo" "$W/shots" "$W/profile"
echo "--- 測試資料夾:$W"
# main:c1、c2、c3;many-1…16 從 c1 各分出一個提交(線道超過畫面能畫的 14 條);long 從 c1 分出 110 個較早的提交(用來測分頁);feat 從 c2 分出 f1、f2 後合併回 main;wip 從合併提交分出 w1,沒合併
(
  cd "$W/repo"
  G() { git -c user.name=tester -c user.email=tester@example.com -c commit.gpgsign=false "$@"; }
  n=0
  C() { n=$((n + 1)); export GIT_AUTHOR_DATE="$((1700000000 + n * 60)) +0000" GIT_COMMITTER_DATE="$((1700000000 + n * 60)) +0000"; G commit -q --allow-empty -m "$1"; }
  G init -q -b main
  C c1
  for i in $(seq 1 16); do G checkout -q -b "many-$i" main; C "many $i"; done
  G checkout -q main
  G checkout -q -b long; for i in $(seq 1 110); do C "long $i"; done
  G checkout -q main; C c2
  G checkout -q -b feat; C f1; C f2
  G checkout -q main; C c3
  n=$((n + 1)); GIT_AUTHOR_DATE="$((1700000000 + n * 60)) +0000" GIT_COMMITTER_DATE="$((1700000000 + n * 60)) +0000" G merge -q --no-ff --no-edit -m "合併 feat" feat
  G checkout -q -b wip; C w1
  G checkout -q main
  echo "[wrapper] 測試版本庫:$(git rev-list --all --count) 個提交,分支 $(git for-each-ref --format='%(refname:short)' refs/heads | tr '\n' ' ')"
)

for v in $(env | grep -oE '^(CLAUDE|ANTHROPIC)[A-Z_0-9]*'); do unset "$v"; done
PORT=$((40000 + RANDOM % 9000))
export NEXUS_FAKE=1 NEXUS_NO_SEED=1 NEXUS_REMOTE_PORT=$PORT NEXUS_HOOKS_PORT=$((PORT + 1)) \
  NEXUS_DATA_DIR="$(cygpath -w "$W/profile")" NEXUS_TEST_DIR="$(cygpath -w "$W/shots")" \
  NEXUS_TEST_SCRIPT="$(pwd -W)/tests/git-graph-ui.e2e.js" NEXUS_TEST_CWD="$(cygpath -w "$W/repo")"
timeout 150 ./node_modules/electron/dist/electron.exe . 2>&1 | grep -E "^\[test\]|^\[wrapper\]" | cut -c1-600
echo "--- 截圖:$(cygpath -w "$W/shots")"; ls "$W/shots"
