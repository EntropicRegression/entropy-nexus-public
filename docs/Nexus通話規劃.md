# Nexus Calling 第一階段:主控台的「預約／釋放」規劃

狀態:第一階段的主控台端已實作(分支 `feat/nexus-calling-reserve`,白板項目 #3);手機端由 vault assistant 接手。

## 目標

手機透過遠端連線「打電話」給總管。第一階段只做最小的一通電話:

1. 手機撥號,主控台確認總管能接,把總管**預約**給這通電話;
2. 手機送一段文字,總管回一段文字;
3. 掛斷:確認總管的回合真的停了,才**釋放**給其他任務。

語音、背景來電(主控台主動打給手機)、多輪對話之後再做。手機端的畫面與流程由 vault assistant 負責,這份只寫主控台這邊。

## 現況(2026-12-06 依 main 513b109 / 1.5.1 重新確認)

- `Core.send()` 的順序:轉移中檢查 → 節點與 session 存在 → **插話判斷**(節點忙碌或 `starting` 時:不支援插話、正在中斷、上一句還在送出就改排隊;Claude Code / Codex 支援插話時文字會併進正在跑的回合)→ 額度上限 → 同時執行上限 → 拍快照開任務。`starting` 已經會擋(1.3.0 插話功能),原規劃「順便補 starting 檢查」不用再做。
- `pump()`(佇列)只送給待命或出錯、沒在終端機、沒在 `starting` 的頂層節點。
- 總任務白板(1.5.0):`ChiefNotifier` 把白板變化 30 秒合併一則,總管待命時排進它的佇列(來源 board,不念),每小時最多 8 則。
- 喚醒:`core.wake`;白板的 `wakeBlocker` 在轉移或終止中擋下。總管休眠由 `sleepBlocker` 防呆(白板的 node_power)。
- interop 的 `checkReady()` 只看終端機與狀態。
- 遠端:裝置身分 `deviceOf()`、權限 `access.ts`(沒登記的端點預設只給完整角色)、稽核 `audit`;即時更新經 `filterUpdate` 白名單過濾。沒有請求去重。
- `SpeechSource`:desktop、remote、interop、autopilot、archive、case、draft、flow、board。

## 設計(已實作)

### 1. 預約模組 `src/main/call-hold.ts`

純邏輯的 `CallHolds`(依賴由 Core 注入,可單獨測試)。主控台記憶體裡最多同時一通電話,第一階段只接總管:

```ts
interface CallHold {
  callId: string; agentId: string; deviceId: string;
  phase: 'waking' | 'ready' | 'talking' | 'ending';
  taskId: string | null; reply: string | null; lastSeen: number; startedAt: number;
}
```

`dial(callId, deviceId)` 是**同步**的(中間沒有 await,單執行緒下就是原子的)。通過條件:

- callId 是 8 到 80 個英數字、底線或連字號;
- 有總管、不是子代理;
- `Core.callBlocker`:不在終端機、轉移、終止;沒有協作流程佔用、不在會議;不在 `starting`;沒有待授權或待回答;
- 狀態是 `idle`、`error` 或 `sleeping`(休眠時 phase 是 `waking`,順便呼叫 `core.wake`,回到待命後變 `ready`);失聯的不接;
- 沒有別的通話。

佇列裡有排隊的指令**不擋**撥號。去重:同一個 callId 再撥回傳目前狀態(別的裝置不能冒用);已結束的 callId 保留 10 分鐘,重撥回「已掛斷」,重送掛斷直接回成功。

### 2. 預約期間其他入口

`Core.send()` 在「節點與 session 存在」之後、**插話判斷之前**檢查:總管被預約,而且這次不是那通電話送的(`from.call.callId` 不同):

| 來源 | 處理 |
|---|---|
| 佇列 | 放回佇列開頭 |
| 自動駕駛 | 略過 |
| 桌面、瀏覽器、遠端 `/api/send` | 排進佇列,留說明「總管通話中,這句指令已排隊,掛斷後自動送出」 |
| ask_node、會議、判例、草稿、封存…其他 | 丟出「正在通話中」;interop 的 `checkReady()` 也先擋 |

`pump()` 跳過被預約的節點;`sleepBlocker` 多一條「正在通話」(總管的 node_power 不能讓它休眠)。白板的 `ChiefNotifier` 多一個 `held` 依賴:通話中累積不送,掛斷時 `onCallReleased` 呼叫 `tick()` 合併補送。

### 3. 通話中送文字

`say(callId, deviceId, text)`:只有 `ready` 而且還沒說過話才接受(第一階段一通電話說一次)。走 `Core.callSend`:一般的 `send()`,來源 `'call'`、`from = { id: 'call', name: '手機通話', call: { callId } }`;通話的回合**略過同時執行上限**,也不會順便解除佇列暫停。沒開出任務(例如額度上限)就丟錯,phase 回到 `ready` 可以再說。任務結束時 `finishTask` 通知 `taskEnded`,記下這個回合總管最後一則回覆(`reply`),phase 回到 `ready` 等手機掛斷。待授權沿用 `/api/approve`(`status` 會帶 `pendingApproval`)。

### 4. 掛斷

`hangup(callId, deviceId | null)`(null 是桌面強制掛斷):phase 改成 `ending` → 這通電話的任務還在跑就每 3 秒重送中斷 → 結束後釋放(`schedulePump` 讓佇列繼續、白板通知補送)。30 秒還停不下來仍然釋放,回 `stuck: true` 並在總管的對話裡留說明。手機超過 2 分鐘沒有查詢(`sweep`,主控台每 30 秒跑一次)就自動掛斷;總管被刪除時直接釋放;主控台重開不保留。

**結束的結果保留**(白板 #5,依 #7 審查第 3、5 點):通話結束後 10 分鐘內保留結果(原因、`stuck`、接聽節點、說過的話、回覆、任務)。重送掛斷回當時的結果(不再停一次);查狀態回 `phase: 'ended'` 與 `reason`;遠端的權限檢查照當時的接聽節點(總管換人也查得到)。別的裝置查不到。

**喚醒失敗**:休眠的總管喚醒時丟錯、喚醒途中進入 error、或 90 秒內沒醒來,都直接結束這通(釋放預約),`status` 回原因;撥號時本來就在 error 的總管照常可以說話。

### 5. 遠端 API

都是 `POST`,body 帶 `callId`;權限檢查的對象是接聽節點(通話中的那一個,否則目前的總管),要對它有操作權限而且看得到它。撥號、說話、掛斷寫進操作紀錄(`callDial`、`callSay`、`callHangup`);`status` 是心跳,不寫。撥號被拒(忙碌、別人通話中、沒有總管…)回 **200** `{ ok: false, reason }`;其他動作的錯誤(通話不存在、不是這支裝置的、狀態不對)回 409 `{ ok: false, reason }`;權限不足是 401/403 `{ error }`。手機統一讀 `reason ?? error`。

| 路徑 | 作用 | 回應 |
|---|---|---|
| `/api/call/dial` | 撥號(預約) | `{ ok: true, phase }` 或 `{ ok: false, reason }` |
| `/api/call/say` | 送一段文字(`text`,最多 4000 字) | `{ taskId }`;重送同一段話回原本的 taskId,不會開第二個回合 |
| `/api/call/status` | 查狀態(兼心跳) | `{ phase, reply, said, taskId, agentId, pendingApproval }`;`reply` 是 null 表示還沒回覆、空字串表示回合結束但沒有文字;`said` 是這通說過的話(null 表示還沒說) |
| `/api/call/hangup` | 掛斷 | `{ ok: true, stuck? }` |

即時推送:快照與更新多一個 `call`(`CallView`:callId、agentId、deviceName、phase、startedAt;掛斷時是 null),`/api/stream` 只推給看得到總管的裝置。手機以串流為主、`status` 保底(格式還要跟 vault assistant 對齊)。

### 6. 桌面畫面

總管卡片的狀態文字顯示「通話中(裝置名稱)」(待授權與出錯照常顯示);對話視窗標題列多「通話中/來電・喚醒中/掛斷中(裝置)」標籤與「強制掛斷」按鈕(`window.nexus.callHangup`,遠端只有完整角色呼叫得到)。任務卡的來源顯示「手機通話」。

稱)」;對話視窗多一個「強制掛斷」按鈕(走同一個 `hangup`)。

### 7. 手機撥號畫面(2/3,`src/main/remote-page.html`)

承辦人(claudia jr)判斷 API 是自己在 1/3 定的,直接做比交接給 vault assistant 快,所以自己做。

- 節點清單最上方的撥號卡片:自己有通話 → 「通話中」回到通話畫面;別的裝置通話中 → 佔線;否則「撥號給總管」(總管休眠時註明會先喚醒)。唯讀權限隱藏。
- callId 用 `crypto.getRandomValues` 產生(Tailscale 的 http 位址不是安全環境,`randomUUID` 不能用),存在 localStorage,重新整理或斷線重連會用 `status` 接回。
- 回覆:`/api/stream` 的總管 delta 即時顯示、agent 訊息當成完整回覆;每 8 秒 `status` 保底兼心跳,主控台推來 `call: null` 或 status 回「已掛斷」就顯示通話結束(例如電腦強制掛斷)。
- 待授權:`status` 或串流的 `pendingApproval` 出現時顯示允許/拒絕,走 `/api/approve`。
- 不穩定連線:撥號前先存 callId;狀態回應帶世代號,舊回應(掛斷後、換了一通、剛送出一段話)直接丟掉;只有伺服器明確說「已掛斷/沒有這通/不是這支裝置」才放掉通話,網路一時不通就留著讓心跳再試。重送同一段話伺服器回原本的任務。
- 輸入框與按鈕只在 phase、是否說過、授權請求改變時重畫,串流事件不會打斷打字與輸入法。
- 另一個節點的審查(白板 #7,`docs/審查/Nexus通話-手機端審查.md`)提出的實機測試清單留給白板 #5。
- 主控台端補上:`/api/state` 帶 `chiefId`、`deviceId` 與 `call`(看得到總管才給);即時更新的 `chiefId` 也經 `filterUpdate` 過濾後送出。

### 8. 通話語音(白板 #14,`src/main/remote-page.html`)

**按住說話**:可以說話時多一個「🎤 按住說話」。按住開始瀏覽器內建的語音辨識(Web Speech API,`zh-TW`、即時結果),辨識到的字即時出現在文字框;放開後倒數 3 秒自動送出,倒數中點文字框或打字就停下來,改好按「送出」。

**不能用時退回打字**,畫面寫出原因:

- 瀏覽器沒有語音辨識(例如 Firefox):請換 Chrome、Samsung Internet 或 iPhone 的 Safari。
- **不是安全連線**:語音辨識要麥克風,瀏覽器只在 https(或 localhost)給麥克風。Tailscale 的 `http://100.x.x.x:47615` 不算安全連線,Chrome、Samsung Internet、Safari 都會拒絕(辨識回 `not-allowed`)。要用說的,在電腦上執行 `tailscale serve --bg 47615`(tailnet 要開 HTTPS 憑證與 MagicDNS,新的 tailnet 預設開啟),再用手機開它顯示的 `https://<電腦名稱>.<tailnet>.ts.net` 位址並重新配對;主控台本來就接受 `*.ts.net` 的主機名稱。
- 使用者沒有給麥克風權限。

**念出回覆**:總管的回覆完整之後(phase 回到 ready、status 帶回完整回覆)用手機的系統語音(`speechSynthesis`,`zh-TW`)念出來;串流中不念。程式碼區塊念成「程式碼略」、網址不念、Markdown 記號拿掉。開關記在這支手機上(預設開),念的時候有「■ 停止念」;掛斷或回到節點時停下。重新整理接回的通話不再念一次已經有的回覆。iPhone 的 Safari 要在點擊當下先念過一次才能自動念,所以按住說話、送出、打開開關時會先「解鎖」(念一段空字串)。系統語音不需要權限,http 也能用。

**瀏覽器支援**(語音辨識依 caniuse / MDN 的相容性資料;實機還沒測):

| 瀏覽器 | 語音輸入 | 念出回覆 |
|---|---|---|
| Android Chrome | 支援,但只在 https | 支援 |
| Samsung Internet | 支援,但只在 https | 支援 |
| iPhone Safari(iOS 14.5 以上) | 支援,但只在 https | 支援(第一次要在點擊後) |
| Android Firefox | 不支援(退回打字) | 支援 |
| 原生 App(entropy-nexus-mobile) | 這一步沒做 | 這一步沒做 |

驗收:`tests/call-phone.sh` 把語音 API 換成假的物件,檢查按住開始辨識(zh-TW)、文字框即時顯示、放開倒數後送出、串流中不念、完整後念出(zh-TW)、停止念、開關記住、不支援時退回打字並說明原因。

### 9. 回覆用總管的角色語音(白板 #15)

通話回合結束、記下回覆時(`CallHolds` 的 `replied`),主控台在背景用本機語音合成(`voiceTts`,總管角色的 `voice.wav`)把回覆合成成語音(`src/main/call-voice.ts`):

- 先照手機的規則整理文字(`src/shared/speakable.ts`:程式碼略、網址不念、拿掉 Markdown 記號),最多念 1500 字;再照句尾標點切成每段 120 字以內(單句太長在逗號後切),一段一段依序合成,手機邊抓邊播。
- 用不了時 `state` 是 `off` 並附原因:語音模式或語音合成沒開、總管沒選角色、角色沒有參考錄音、回覆沒有可念的文字。某段合成失敗只標那一段(`failed`)。
- 音檔只放在記憶體、只留目前這一通,總量上限 24 MB(超過的段落標成失敗),下一通開始或 10 分鐘後清掉。
- `/api/call/status` 多回 `voice: { state: off|generating|ready|failed, reason?, segments: [{ text, ready, failed }] }`(回覆還沒好時是 null)。
- `POST /api/call/audio { callId, index }` 回第 index 段的 `audio/wav`;權限和其他通話端點一樣(對接聽節點的操作權限、看得到它),而且只給撥這通電話的裝置;還沒好、失敗或沒有這段回 404。不寫操作紀錄。
- App:回覆完整後,`voice` 是 generating/ready 就依序等每段好了、下載、用 MediaPlayer 播(暫存檔放快取資料夾,播完就刪);第一段 8 秒內沒好、或某段失敗/播不出來,從那段起改用系統語音念完;`voice` 是 off 或沒有(舊版主控台)就直接用系統語音,畫面說明原因。念的時候標示「總管的聲音」或「手機語音」,免持收音在念完之前不會開始。
- 延遲:回覆結束後到第一句,主要是合成一段(約 120 字以內)的時間,CosyVoice 在本機顯示卡上一般幾秒;之後邊播邊合成。
- 測試:`tests/call-voice.test.mjs`(分段、狀態、失敗、上限、清理、回合結束觸發);手機版頁面的 E2E 檢查沒有語音合成時是 off、音檔回 404;App 的 `tools/call-e2e.mjs` 以 `NEXUS_FAKE_TTS=1`(只在測試模式,角色語音回傳合成的小音檔)檢查用總管的聲音播放。網頁版這一步沒做(仍用手機的系統語音)。

### 10. 通話回覆改用英文(白板 #29)

使用者的總管角色(claude)只有英文的參考錄音(`voice.en.wav`),原本通話回覆用中文合成,檢查中文 `voice.wav` 一律失敗,所以手機永遠聽到系統語音。改成:

- 角色語音用英文合成(`voiceTts(…, 'en')`、`agentVoiceBlocker(id, 'en')`),`voice` 多帶 `lang: 'en'`;英文句點後接空白才切句,英文一段上限 220 字元。
- 通話回合送給總管的文字前面加一段說明(`CALL_VOICE_NOTE`):這是語音通話,請用簡短自然的英文口語回覆、兩三句以內,使用者說中文也用英文回答,不要用 Markdown、清單、程式碼或網址。只加在送進 CLI 的文字,對話紀錄裡使用者說的話不變。
- 角色語音用不了時,手機的系統語音照 `voice.lang` 用英文(en-US),不再退成中文;App 與網頁版都一樣。網頁版也會播主控台合成的角色語音(之前只有 App)。
- 語音辨識仍是 zh-TW(使用者照樣說中文)。

桌面語音播報:使用者的設定是播報語言 English、引擎只有「本機語音合成」(固定語音 clips 被拿掉了)。所以本機語音合成沒準備好(語音模式沒開、模型載入中或卸載)時,沒有角色聲音可退,會用系統語音。建議在語音設定把「固定語音」加回引擎清單當備援(claude 的 clips 都是英文,和播報語言一致)。

## 測試(只做直接相關的)

- `tests/call-hold.test.mjs`:預約條件、去重、同一時間只能一通、掛斷後釋放、逾時、睡眠喚醒的 phase 轉換。
- 有新增 `NexusApi` 方法就更新 `tests/remote-shim-api.test.mjs`。
- `npm run typecheck`;完成後一次獨立審查。

## 已確認(2026-12-05,使用者)

1. 總管休眠時撥號:直接喚醒接聽(phase 先是 waking,回到待命後變 ready)。
2. 佇列有排隊的指令時:通話可以插隊,掛斷後佇列照順序繼續。
3. 通話中使用者在桌面直接打字給總管:先排隊,掛斷後送出。
4. 手機拿回覆的方式:即時推送(`/api/stream`)為主,定時查 `status` 保底兼心跳(還要跟 vault assistant 對齊格式)。
5. 第一階段只有總管能接電話。
6. 通話期間暫停白板通知總管,掛斷後合併補送。

## 動工前要重新核對(2026-12-05 記下,2026-12-06 已處理)

- 插話:預約檢查放在插話判斷之前(第 2 節)。
- 白板通知:通話中累積、掛斷後補送(第 2 節)。
- 喚醒:沿用 `core.wake`;`callBlocker` 涵蓋轉移與終止(`wakeBlocker` 的條件)。
- 全雙工語音:目前的顯示卡跑不動本機全雙工模型,第一階段只傳文字。
