#!/usr/bin/env bash
# 語音模式(Phase 1)的驗收:用 Windows 內建語音合成產生一段中文 WAV,假資料模式啟動主控台(tests/voice.e2e.js),
# 讓它啟動真正的語音服務(tools/voice-server/server.py)辨識這段語音;主控台結束後檢查語音服務有沒有一起結束。
# 需要:Python 與 faster-whisper。不消耗任何 CLI 額度,但第一次會下載模型(除非用 NEXUS_VOICE_MODEL 指定已有的模型)。
# 用法:先 npm run build,再在 app 資料夾執行 bash tests/voice.sh。可用 NEXUS_VOICE_MODEL 指定模型(例如 large-v3)。
set -u
cd "$(dirname "$0")/.."
T="$(cygpath -u "$TEMP")/nexus-voice-$$-$RANDOM"
mkdir -p "$T/shots" "$T/profile" "$T/work"
PORT=$((40000 + RANDOM % 9000))
LOG="$T/run.log"
WAV="$(cygpath -w "$T/zh.wav")"
powershell -NoProfile -Command "Add-Type -AssemblyName System.Speech; \$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; \$v = \$s.GetInstalledVoices() | Where-Object { \$_.VoiceInfo.Culture.Name -like 'zh-*' } | Select-Object -First 1; if (\$v) { \$s.SelectVoice(\$v.VoiceInfo.Name) }; \$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono); \$s.SetOutputToWaveFile('$WAV', \$f); \$s.Speak('請幫我檢查一下主控台的會議功能,然後把結果告訴我。'); \$s.Dispose()"
SERVER="$(pwd -W)/tools/voice-server/server.py"
{
  printf 'const VOICE_CMD = %s;\n' "$(node -e 'console.log(JSON.stringify(process.argv[1]))' "python -I \"$SERVER\"")"
  printf 'const WAV_B64 = "%s";\n' "$(base64 -w0 "$T/zh.wav")"
  cat tests/voice.e2e.js
} > "$T/voice-test.js"
export NEXUS_FAKE=1 NEXUS_NO_SEED=1 NEXUS_REMOTE_PORT=$PORT NEXUS_HOOKS_PORT=$((PORT + 1)) NEXUS_INTEROP_PORT=$((PORT + 2)) \
  NEXUS_DATA_DIR="$(cygpath -w "$T/profile")" NEXUS_TEST_DIR="$(cygpath -w "$T/shots")" NEXUS_TEST_SCRIPT="$(cygpath -w "$T/voice-test.js")" NEXUS_TEST_CWD="$(cygpath -w "$T/work")"
# 已經在執行的語音服務(例如正在用的主控台開的)不算
voice_pids() { powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { \$_.CommandLine -like '*voice-server*server.py*' -and \$_.Name -like 'python*' } | ForEach-Object { \$_.ProcessId }" | tr -d '\r' | sort; }
BEFORE=$(voice_pids)
# 交握檔(src/main/voice-handshake.ts):主控台執行時在背景觀察,記下每一份不同的內容與「有/沒有」的變化;
# 第一次看到時用裡面的權杖查 /health,並存下檔案的存取清單
HS="$T/profile/voice-server.json"
watch_hs() {
  local last="" n=0 seen=""
  while [ ! -f "$T/stop-watch" ]; do
    if [ -f "$HS" ]; then
      cur=$(cat "$HS" 2>/dev/null)
      if [ -n "$cur" ] && [ "$cur" != "$last" ]; then
        n=$((n + 1)); printf '%s' "$cur" > "$T/hs-$n.json"; last="$cur"; seen="$seen present"
        if [ "$n" = 1 ]; then
          url=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(j.baseUrl)' "$(cygpath -w "$T/hs-1.json")")
          tok=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(j.token)' "$(cygpath -w "$T/hs-1.json")")
          curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $tok" "$url/health" > "$T/hs-health-ok.txt"
          curl -s -o /dev/null -w '%{http_code}' "$url/health" > "$T/hs-health-no.txt"
          MSYS_NO_PATHCONV=1 icacls "$(cygpath -w "$HS")" /save "$(cygpath -w "$T/hs-acl.txt")" > /dev/null 2>&1
        fi
      fi
    elif [ -n "$last" ] && [ "${seen##* }" != "absent" ]; then seen="$seen absent"
    fi
    echo "$seen" > "$T/hs-timeline.txt"
    sleep 0.3
  done
}
watch_hs &
WATCH=$!
timeout 400 ./node_modules/electron/dist/electron.exe . > "$LOG" 2>&1
sleep 2
touch "$T/stop-watch"; wait $WATCH
LEFT=$(comm -13 <(echo "$BEFORE") <(voice_pids) | grep -c .)
OUT="$T/result.txt"
grep -E '^\[test\]' "$LOG" | cut -c1-400 | tee "$OUT"
if [ "$LEFT" = 0 ]; then echo "[test] 通過 主控台結束後語音服務也結束了" | tee -a "$OUT"; else echo "[test] 不符 主控台結束後還有 $LEFT 個語音服務行程" | tee -a "$OUT"; fi
# 交握檔:就緒時寫出、格式正確、權杖能用、只給目前使用者;停用時刪除;重新啟用換新的權杖;主控台結束後刪除
hs_check() { if [ "$1" = ok ]; then echo "[test] 通過 交握檔:$2" | tee -a "$OUT"; else echo "[test] 不符 交握檔:$2 → $3" | tee -a "$OUT"; fi; }
if [ -f "$T/hs-1.json" ]; then
  FMT=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const ok=j.version===1&&j.host==="127.0.0.1"&&j.port>0&&/^[0-9a-f]{64}$/.test(j.token)&&j.baseUrl===`http://127.0.0.1:${j.port}`&&j.pid>0&&j.consolePid>0&&j.startedAt>0&&j.endpoints.tts==="POST /tts";console.log(ok?"ok":JSON.stringify({...j,token:"…"}))' "$(cygpath -w "$T/hs-1.json")")
  hs_check "$FMT" '就緒時寫出,欄位格式正確' "$FMT"
  [ "$(cat "$T/hs-health-ok.txt")" = 200 ] && [ "$(cat "$T/hs-health-no.txt")" != 200 ] && R=ok || R="帶權杖 $(cat "$T/hs-health-ok.txt")、不帶 $(cat "$T/hs-health-no.txt")"
  hs_check "$R" '用檔案裡的權杖查得到 /health,不帶權杖被拒絕(回 404)' "$R"
  SID=$(MSYS_NO_PATHCONV=1 /c/Windows/System32/whoami.exe /user /fo csv /nh | grep -oE 'S-1-[0-9-]+')
  ACL=$(iconv -f UTF-16LE -t UTF-8 "$T/hs-acl.txt" 2>/dev/null | tr -d '\r\n')
  { echo "$ACL" | grep -q "D:PAI(A;;FA;;;$SID)$" || { case "$SID" in *-500) echo "$ACL" | grep -q "D:PAI(A;;FA;;;LA)$";; *) false;; esac; }; } && R=ok || R="$ACL"
  hs_check "$R" '存取清單只有目前使用者(不繼承)' "$R"
else hs_check no '就緒時寫出' '沒有看到交握檔'; fi
TL=$(cat "$T/hs-timeline.txt" 2>/dev/null)
echo "$TL" | grep -q 'present absent present' && R=ok || R="$TL"
hs_check "$R" '停用時刪除,重新啟用後再寫出' "$R"
if [ -f "$T/hs-2.json" ] && [ "$(node -e 'const r=f=>JSON.parse(require("fs").readFileSync(f,"utf8")).token;console.log(r(process.argv[1])!==r(process.argv[2])?"ok":"same")' "$(cygpath -w "$T/hs-1.json")" "$(cygpath -w "$T/hs-2.json")")" = ok ]; then R=ok; else R='沒有換成新的權杖'; fi
hs_check "$R" '重新啟動後換成新的權杖' "$R"
# 結束時剛好在設權限,可能留下空的暫存檔(沒有權杖,下次啟動清掉);有內容才算不符
[ ! -f "$HS" ] && [ ! -s "$HS.tmp" ] && R=ok || R='檔案還在'
hs_check "$R" '主控台結束後刪除' "$R"
BAD=$(grep -cE '不符|失敗' "$OUT")
OK=$(grep -cE '通過' "$OUT")
if [ "$BAD" = 0 ] && [ "$OK" -gt 0 ] && grep -q '主控台端結束' "$OUT"; then echo "全部通過($OK 項)"; else echo "有 $BAD 項不符"; fi
