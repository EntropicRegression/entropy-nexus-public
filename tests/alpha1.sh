#!/usr/bin/env bash
# 驗收:2.0 α1(假資料模式，不會啟動真正的 CLI)。
# - #239 啟動時舊版側寫遷移(nodes/<名稱>.md → nodes/<名稱>-<ID前8碼>.md,先備份;熱度跟著搬)
# - #240 延續這個角色、#241 原地換新對話(由 tests/alpha1.e2e.js 操作)
# - #238 統計檔 v2:格式版本、經歷(封存後延續、換對話附交接摘要)
# 用法：先 npm run build,再在 app 資料夾執行 bash tests/alpha1.sh。資料都放在系統暫存區這次專用的新資料夾，連接埠隨機。
set -u
cd "$(dirname "$0")/.."
W="$(cygpath -u "${TEMP:-/tmp}")/nexus-alpha1-$$-$RANDOM"
V="$W/profile/memory-vault"
mkdir -p "$W/shots" "$W/plain" "$V/nodes"
echo "--- 測試資料夾:$W"
LEG_ID='1234abcd-0000-4000-8000-000000000001'
printf -- '---\n種類: node\n節點ID: %s\n節點: 舊檔\n---\n## 特長\n\n舊側寫內容\n' "$LEG_ID" > "$V/nodes/舊檔.md"
printf '{"nodes/舊檔.md":{"召回次數":2,"最後召回":"2026-12-01T00:00:00.000Z"}}' > "$V/.nexus-heat.json"

PORT=$((40000 + RANDOM % 9000))
for v in $(env | grep -oE '^(CLAUDE|ANTHROPIC)[A-Z_0-9]*'); do unset "$v"; done
export NEXUS_FAKE=1 NEXUS_FAKE_NO_ERRORS=1 NEXUS_NO_SEED=1 NEXUS_FAKE_ECHO=1 NEXUS_ARCHIVE_TIMEOUT_MS=20000 \
  NEXUS_REMOTE_PORT=$PORT NEXUS_HOOKS_PORT=$((PORT + 1)) NEXUS_INTEROP_PORT=$((PORT + 2)) \
  NEXUS_DATA_DIR="$(cygpath -w "$W/profile")" NEXUS_TEST_DIR="$(cygpath -w "$W/shots")" \
  NEXUS_TEST_SCRIPT="$(pwd -W)/tests/alpha1.e2e.js" NEXUS_TEST_CWD="$(cygpath -w "$W/plain")"
LOG="$W/run.log"
timeout 240 ./node_modules/electron/dist/electron.exe . > "$LOG" 2>&1
grep -E '^\[test\]' "$LOG" | cut -c1-700 | tee "$W/result.txt"

ok() { echo "[test] 通過 $1" | tee -a "$W/result.txt"; }
no() { echo "[test] 不符 $1" | tee -a "$W/result.txt"; }
chk() { if [ -n "$2" ] && grep -q -- "$3" "$2" 2>/dev/null; then ok "$1"; else no "$1 → $2"; fi; }

# ---- #239 舊版側寫遷移
[ -f "$V/nodes/舊檔-1234abcd.md" ] && [ ! -f "$V/nodes/舊檔.md" ] && ok "舊版側寫改名成帶 ID 的檔名" || no "舊版側寫改名成帶 ID 的檔名"
chk "遷移前有備份" "$V/nodes/封存/_側寫遷移備份/舊檔.md" '舊側寫內容'
chk "遷移後內容不變" "$V/nodes/舊檔-1234abcd.md" '舊側寫內容'
chk "熱度跟著搬到新路徑" "$V/.nexus-heat.json" 'nodes/舊檔-1234abcd.md'

# ---- #241 交接摘要檔
H="$(ls "$V"/nodes/交接/換對話乙-*/*.md 2>/dev/null | head -1)"
chk "交接摘要存進記憶庫(種類)" "$H" '種類: 交接摘要'
chk "交接摘要帶著節點自己寫的內容" "$H" '下一步：補交接測試'

# ---- #238 統計檔 v2(用 node 讀 JSON 比對)
IDS="$(grep -oE 'ids [0-9a-f-]+ [0-9a-f-]+' "$W/result.txt" | head -1)"
OLD="$(echo "$IDS" | awk '{print $2}')"; REN="$(echo "$IDS" | awk '{print $3}')"
node -e '
const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const [old, ren] = process.argv.slice(2);
const out = (ok, label, d = "") => console.log(`[test] ${ok ? "通過" : "不符"} ${label}${ok ? "" : " → " + d}`);
out(s.格式版本 === 2, "統計檔格式版本 2", s.格式版本);
const a = s.節點[old];
out(!!a && a.狀態 === "線上", "延續後統計檔裡同一個 ID 是線上", a && a.狀態);
const ar = a ? a.經歷.map(g => g.結束原因) : [];
out(ar.length === 2 && ar[0] === null && ar[1] === "封存", "延續:經歷是 [新的一段, 封存]", JSON.stringify(ar));
out(a && a.經歷[0].後台ID === "codex", "延續:新的一段是新後台", a && a.經歷[0].後台ID);
const b = s.節點[ren];
const br = b ? b.經歷.map(g => [g.結束原因, g.交接摘要]) : [];
out(br.length === 3 && br[0][0] === null && br[1][0] === "換對話" && br[1][1] === null && br[2][0] === "換對話" && /^nodes\/交接\//.test(br[2][1] || ""), "換對話:經歷三段，第一次換附交接摘要", JSON.stringify(br));
out(Object.values(s.節點).filter(n => n.名稱 === "換對話乙").length === 1, "換對話:統計檔只有一個節點");
' "$V/.nexus-stats.json" "$OLD" "$REN" | tee -a "$W/result.txt"

BAD=$(grep -cE '不符|等不到|失敗' "$W/result.txt")
OK=$(grep -cE '^\[test\] 通過' "$W/result.txt")
if [ "$BAD" = 0 ] && [ "$OK" -gt 0 ] && grep -q '腳本全部通過' "$W/result.txt"; then echo "全部通過($OK 項)"; rm -rf "$W"; else echo "有 $BAD 項不符(資料留在 $W)"; fi
