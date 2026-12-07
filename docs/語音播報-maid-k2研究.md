# 語音播報 Maid K2-3481 整合研究

2026-11-23｜範圍為模型資料及工作樹的唯讀研究，含 M2 進行中的改動。

## 結論

- **可接入。** 建議在 `src/main/speech.ts` 加入可選的 Maid K2 本機合成引擎，從 Windows 上的 Style-Bert-VITS2 2.7.0 獨立 Python 行程取得 WAV，沿用既有播報佇列及播放路徑。
- 官方權重支援華語、日語、英語，只有一個聲線和一個 `Neutral` 預設風格。AivisHub 有 ONNX 版，但 AivisSpeech Engine 的合成入口只支援日文。
- 最大風險是繁中、台灣用語和中英混讀的實際品質，以及 Windows CPU 首播能否趕上現有 15 秒期限。約 199 MB 是 K2 權重大小，中文推論連 BERT 權重約 1.51 GB 起。
- 先做獨立、可離線的 Windows 試跑。語音端先負責新行程與引擎，`core.ts` 和 `interop.ts` 由 claudia jr 保有 M2 改動，正式引擎 ID 與 UI 接線在 M2 合入後進行。

## 模型與可驗證的推論條件

| 項目 | 查核結果 |
| --- | --- |
| 架構與來源 | uezo 以 Style-Bert-VITS2 2.7.0 標準多語架構訓練。訓練語音來自 Irodori-TTS 與 Qwen3-TTS，推論只需 K2、語言模型與推論環境。發布權重是五個檢查點的平均，訓練為 500 epochs、467,500 steps。 [模型卡](https://huggingface.co/uezo/maid-k2-3481-multilingual/raw/c267431a02ebb887bdda0475648a3fe88c364b32/README.md) |
| 語言與取樣率 | 支援日文 `JP`、英文 `EN`、華語 `ZH`，合成輸出 **44,100 Hz**。作者只人工檢查日文訓練語音，英文及中文可能有誤讀。繁體字、台灣口音和單句中英混讀的效果 **不確定**，需用實際播報驗證。 [模型卡](https://huggingface.co/uezo/maid-k2-3481-multilingual/raw/main/README.md) · [模型設定](https://huggingface.co/uezo/maid-k2-3481-multilingual/blob/c267431a02ebb887bdda0475648a3fe88c364b32/model_assets/maid-k2-3481-multilingual/config.json) |
| Hugging Face 檔案 | 修訂 `c267431a02ebb887bdda0475648a3fe88c364b32`。推論資料夾 `model_assets/maid-k2-3481-multilingual/` 內有 `maid-k2-3481-multilingual_e500_s467500_avg.safetensors`（198,768,188 bytes）、`config.json`（2,091 bytes）及 `style_vectors.npy`（1,152 bytes）。模型庫 API 的 `usedStorage` 約 1.58 GB，含訓練材料。 [模型庫 API](https://huggingface.co/api/models/uezo/maid-k2-3481-multilingual) · [推論檔案清單](https://huggingface.co/api/models/uezo/maid-k2-3481-multilingual/tree/c267431a02ebb887bdda0475648a3fe88c364b32/model_assets/maid-k2-3481-multilingual?expand=true) |
| PyTorch、ONNX、GGUF | HF 的 `safetensors` 走 PyTorch 推論。HF 發布清單未列 ONNX 或 GGUF。作者另在 AivisHub 發布約 199.23 MB 的 AIVMX（ONNX 容器），但 AivisSpeech Engine 只提供日文合成。2.7.0 程式庫接受 `.onnx`，直接相容 AIVMX 容器及轉出後的英文、中文結果仍 **不確定**。 [HF 檔案](https://huggingface.co/uezo/maid-k2-3481-multilingual/tree/c267431a02ebb887bdda0475648a3fe88c364b32) · [AivisHub](https://hub.aivis-project.com/aivm-models/623d06c8-18b9-48c1-9dab-e402d26ee68e?owner=uezo) · [AivisSpeech Engine](https://github.com/Aivis-Project/AivisSpeech-Engine) · [TTSModel 原始碼](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/style_bert_vits2/tts_model.py) |
| 授權 | HF 模型卡標示 Apache-2.0，訓練資料中的 CMU ARCTIC 提示文字另有條款，轉散布時須保留 `NOTICE`。AivisHub 版標示 ACML 1.0。2.7.0 推論程式庫為 AGPL-3.0，`user_dict` 模組為 LGPL-3.0。日語、英語、中文 BERT 另適用 CC BY-SA 4.0、MIT、Apache-2.0。若要隨安裝包散布程式或權重，先依各自選用的檔案核對條款。AIVMX 若轉散布須附 ACML 1.0。 [模型卡](https://huggingface.co/uezo/maid-k2-3481-multilingual/raw/main/README.md) · [ACML 1.0](https://github.com/Aivis-Project/ACML/blob/master/ACML-1.0.md) · [2.7.0 授權](https://github.com/litagin02/Style-Bert-VITS2/tree/2.7.0#license) |
| CPU、GPU、Windows | 上游支援 CPU 和 NVIDIA CUDA 推論，提供 Windows 安裝方式，SDK 預設 CPU。2.7.0 宣告 Python ≥3.9，測試矩陣為 3.9–3.11。建議先用 Windows x64、Python 3.11 獨立環境測 CPU，再測對應 CUDA 的 PyTorch。K2 在本機的最低 RAM、VRAM、CPU 配置、冷載入、首句與熱推論延遲均 **不確定**。 [上游 Windows 說明](https://github.com/litagin02/Style-Bert-VITS2/tree/2.7.0#使い方) · [2.7.0 套件設定](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/pyproject.toml) |
| 語者、情緒、語速 | K2 僅有 `maid-k2-3481`（speaker ID 0）及 `Neutral`（style ID 0）。SDK 的 `length` 可調語速，數值愈大愈慢。SDK 也提供 `style_weight`、參考音訊的風格向量與輔助文字。對唯一的 Neutral 向量調整 `style_weight` 不會改變向量，參考音訊需要 `pyannote.audio` 及額外權重，這些額外風格手段在 K2 的效果 **不確定**。這些參數不等同 CosyVoice 的角色聲線複製或自然語言語氣指令。 [模型設定](https://huggingface.co/uezo/maid-k2-3481-multilingual/blob/c267431a02ebb887bdda0475648a3fe88c364b32/model_assets/maid-k2-3481-multilingual/config.json) · [2.7.0 推論參數](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/style_bert_vits2/tts_model.py#L327) |

### 相依套件、容量與最小使用範例

- PyTorch 路線需 2.7.0 的 `torch` extra（`torch>=2.1`、`accelerate`），以及 `transformers`、`safetensors`、`numpy<2`、`onnxruntime` 等共用套件。中文前處理用到 `jieba`、`pypinyin`、`cn2an`，日英依賴見套件表。試跑固定 Python 及 PyTorch 版本並實測載得進 `.bin`，再考慮配發鎖定清單。 [套件設定](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/pyproject.toml)
- BERT 的 PyTorch 權重單檔約為中文 1.306 GB、英語 0.874 GB、日語 1.318 GB，英語另有約 2.46 MB 的 SentencePiece 檔。中文加 K2 約 **1.51 GB**，日英中全加約 **3.70 GB**，均未計 Python、PyTorch、tokenizer 及其他資產。此為下載與磁碟量級，RAM／VRAM 另量。只取指定語言與推論格式所需檔案，完整上游初始化會再下載其他語言與格式。 [2.7.0 BERT 清單](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/bert/bert_models.json) · [初始化程式](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/initialize.py) · [中](https://huggingface.co/hfl/chinese-roberta-wwm-ext-large/tree/main) · [英](https://huggingface.co/microsoft/deberta-v3-large/tree/main) · [日](https://huggingface.co/ku-nlp/deberta-v2-large-japanese-char-wwm/tree/main)
- 把三個 K2 推論檔放進模型資料夾後，可在 Style-Bert-VITS2 UI 直接選模型及語言。下例依 2.7.0 API 整理，使用預先準備好且含設定、權重、tokenizer 所需檔案的本機中文 BERT 目錄。本輪未執行此範例。 [TTSModel](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/style_bert_vits2/tts_model.py) · [BERT 載入介面](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/style_bert_vits2/nlp/bert_models.py)

```python
from pathlib import Path
from wave import open as open_wave

from style_bert_vits2.constants import Languages
from style_bert_vits2.nlp import bert_models
from style_bert_vits2.tts_model import TTSModel

model_dir = Path("model_assets/maid-k2-3481-multilingual")
bert_dir = Path("bert/chinese-roberta-wwm-ext-large")
language = Languages.ZH
bert_models.load_model(language, str(bert_dir), device_map="cpu")
bert_models.load_tokenizer(language, str(bert_dir))
model = TTSModel(
    model_path=model_dir / "maid-k2-3481-multilingual_e500_s467500_avg.safetensors",
    config_path=model_dir / "config.json",
    style_vec_path=model_dir / "style_vectors.npy",
    device="cpu",
)
rate, pcm = model.infer(
    text="語音播報測試。", language=language, speaker_id=0, style="Neutral", length=1.0
)
with open_wave("maid-k2-zh.wav", "wb") as audio:
    audio.setparams((1, 2, rate, 0, "NONE", "not compressed"))
    audio.writeframes(pcm.astype("<i2", copy=False).tobytes())
```

## 主控台現有語音架構

- **事件與摘要。** `Core.onAdapterEvent()` 對活躍回合收集頂層節點最後兩則 agent 訊息，`Core.speakEnd()` 在桌面來源任務正常完成時用 `summarizeForSpeech()`。同一入口處理這類任務出錯與失聯。桌面插話會使回合改列桌面來源，舊任務無來源也視為桌面。遠端、節點互呼、會議、自動回合及已中斷回合沒有完成摘要。待授權、待提問不分來源。另有桌面佇列因額度暫停及後台每日預算的一次性提醒。規則摘要會清理程式碼、表格、堆疊、網址等資訊，優先保留待決策、未解問題、成果，最多 65 個朗讀單位。無摘要時由 renderer `phrase()` 補完成提示，其餘事件也在這裡組固定句。 [核心](../src/main/core.ts#L1102) · [任務結束](../src/main/core.ts#L1647) · [摘要](../src/shared/speech-summary.ts) · [語音規劃](語音模式規劃.md)
- **桌面派送與排隊。** `index.ts` 用 `core.setSpeech()` 把 `SpeechNotice` 經 `nexus:speech` 單獨推給主視窗，preload 的 `onSpeech` 讓 `App.tsx` 交給 `sound.ts` 的 `enqueueSpeech()`。`nexus.speak` 是本機 `localStorage` 的播報開關，預設關閉，與語音服務開關獨立。播放前檢查提醒是否仍有效，授權和提問在等待中項目中優先，完成佇列上限 5 則、60 秒有效、同節點只保留最新一則。故障有每節點 60 秒與同時排隊數限制。錄音會停當前播放，普通完成摘要丟棄，其餘提醒可回排。可手動停止與清空佇列。 [桌面接線](../src/main/index.ts#L484) · [畫面訂閱](../src/renderer/src/App.tsx#L75) · [播放佇列](../src/renderer/src/sound.ts)
- **角色、立繪與選聲。** `index.ts` 為 `initSpeechEngines()` 提供「節點的 `character` → 總管的 `character`」查詢，預算等無對應節點的提醒也可借總管聲音。角色名稱對應立繪根目錄的子資料夾，可同時放圖像、角色卡、參考錄音與固定短句。`speechRender()` 找不到角色直接回 `null`，否則按資料庫 `speech.engines` 順序嘗試，預設 `clips` 再 `local`。引擎失敗或缺資料便試下一個。系統語音是最後退回來源。 [桌面角色回退](../src/main/index.ts#L502) · [引擎層](../src/main/speech.ts) · [立繪與錄音](../src/main/portraits.ts) · [角色文件](角色設定.md) · [CHANGELOG](../CHANGELOG.md#L39)
- **固定短句。** `speech-clips.ts` 的 `listClips()` 取角色 `clips/` 內每檔不大於 5 MiB 的 `done`、`approval`、`question`、`failed`、`lost`、`quota` 類別 WAV／MP3。`pickClip()` 在同類錄音隨機挑選。失聯及額度／預算可退到 `failed`。固定短句播的是預錄台詞，角色聲音辨認節點，無法朗讀這一回合的摘要。 [固定短句](../src/main/speech-clips.ts) · [角色文件](角色設定.md#固定語音)
- **CosyVoice 合成與錄音。** `ENGINES.local` 呼叫 `voice.ts` 的 `localTtsState()`／`localTts()`，後者透過 `portraits.voiceOf()` 找 `voice.wav`、`voice.txt`（可選錄音逐字稿）、`style.txt`（可選語氣指令），再對本機 Python `POST /tts` 送文字及參考資料。沒有逐字稿且沒有語氣指令時，服務可用 Whisper 辨識參考音並快取。`portraits.saveVoice()` 驗證 16-bit PCM WAV、2–30 秒，角色卡可錄音、匯入、辨識、試聽。試聽 `voiceTts()` 單獨接 `localTts()`，與 `speechRender()` 的引擎排序是不同入口。 [本機語音](../src/main/voice.ts#L242) · [角色錄音](../src/main/portraits.ts#L175) · [Python 服務](../tools/voice-server/server.py) · [CosyVoice adapter](../tools/voice-server/tts_cosyvoice.py)
- **音訊與逾時。** `speechRender()` 回 `{ audio: ArrayBuffer, mime, engine }`，`sound.ts` 用 Blob URL 加 `HTMLAudioElement` 播放，出錯或無輸出便使用 Web Speech `speechSynthesis`，含漢字優先選 `zh-TW`，其次其他中文語音。renderer 對整次合成有 15 秒期限，播音另有 watchdog。`localTts()` 的目前 HTTP 時限是 30 秒，所以 renderer 已退回系統語音時，後端仍可能做完原請求。SDK 的 44.1 kHz PCM 包成 WAV 就走現有播放，16 kHz 要求屬於錄音辨識。 [播放](../src/renderer/src/sound.ts#L171) · [HTTP 合成](../src/main/voice.ts#L258) · [服務介面](../tools/voice-server/README.md)
- **設定、安裝與權限。** 資料庫 `voice` 儲存 `enabled`、`command`、`model`、`ttsDir`、`ttsModel`。啟用才由 `voice.ts` 啟動 Python，透過隨機 loopback port、每次啟動生成的 Bearer token、`/health` 與父行程監看管理生命週期。辨識預設 faster-whisper `large-v3-turbo`，可由 CUDA 退到 CPU，CosyVoice 2 為選用並可獨立卸載。專案文件記錄 CosyVoice 2 權重約 4.4 GB、RTX 4060 Ti 每句約 3–5 秒及與辨識一起常駐約 4.6 GB VRAM，這些數字是現況實測，K2 尚無可比數字。`package.json` 的 `extraResources` 已包含語音 Python 腳本、文件與文字檔，`defaultCommand()` 也會搜尋 `resources/voice-server`，實際環境與模型需要另裝。`access.ts` RPC 表與 `index.ts` 的遠端方法表均未暴露語音 API，桌面 IPC 才有語音設定、合成及錄音。Electron 僅允許主視窗請求音訊媒體，語音輸入只填草稿，授權仍走畫面。 [服務管理](../src/main/voice.ts) · [Electron 設定](../src/main/index.ts#L273) · [遠端權限](../src/main/access.ts#L48) · [打包](../package.json#L71) · [安裝及實測](../tools/voice-server/README.md) · [功能說明](功能說明.md#L138) · [安裝與測試](安裝與測試.md)

## 建議整合方式與改動範圍

1. **先在主控台外跑 Windows 試驗。** 用固定 HF revision 的 safetensors、2.7.0 SDK 與本機中文 BERT，做冷啟、首次中文及熱推論。用完成摘要、授權、提問、故障、預算等真實長度的去識別化樣本，涵蓋繁簡對照、台灣用詞、英文節點名、數字與中英混讀。記錄 CPU／CUDA 的載入時間、送出至首播、合成 p50／p95、音訊時長與 RTF、RAM／VRAM 峰值及磁碟量。以人工聽辨和已知逐字稿確認可理解。切斷外網重跑，並測試缺模型、啟動失敗、逾時、取消後連發提醒。先比現有 15 秒播放期限和 CosyVoice 的量級，取得數據再決定引擎排序與時限。
2. **在桌面合成層新增可選引擎。** 建議將 Python 行程的啟動、健康狀態、期限、退出及 WAV 檢查放入新檔 `src/main/maid-k2.ts`，由其管理獨立 Python worker，例如 `tools/voice-server/tts_maid_k2.py`。可採 stdio 或帶隨機 token 的 loopback POST JSON 契約，僅傳文字、語言與經驗證的速度，每次只合成一則。`speech.ts` 的 `ENGINES` 加 `maid-k2`，實作 `Engine.state()`、`Engine.render(req)`，回 `audio/wav`。`speechRender()` 的全域排序和 `{ audio, mime, engine }` 既有 IPC 直接適用。若在同一設定面板管理，讓 `speechSettings()`／`speechSet()` 延伸儲存及校驗選用設定。第一版建議手選角色，保存啟用、角色清單、Python 路徑、模型與語言資產路徑、`cpu`／`cuda`、預設語言（先 `ZH`）。沒有角色、未授予該角色、資產缺失或推論失敗時沿後續引擎退回。既有設定及新裝預設沿用 `clips` → `local` → 系統語音。使用者若要特定角色的動態摘要，可在全域來源順序把 Maid K2 往前移，它只會對勾選的角色生效。語速先保留預設 `length=1.0`，品質通過再開放。
3. **保護播報時限與行程生命週期。** 載好 K2 及選定語言前由 `state` 標記暖機，合成走快速退回路徑。替 worker 設比 renderer 15 秒更短的請求上限，並為後續引擎留預算，避免內層超時後再逐一等待導致提前掉到系統語音。避免 renderer 已退回時留下無限制的工作，驗證取消、結束與專案退出時的行程清理。可透過 `voice.ts` 的服務清理出口集中關閉兩個本機行程，接線放在語音模組，`index.ts` 最多做生命週期注入。既有 `voiceTts()` 試聽目前專供 CosyVoice，正式選項可先使用 `speechRender()` 經角色對應做試聽。若要任意角色試聽且指定引擎，再在既有共享 IPC 機制加最小入口。初期以實際 `playing`、錯誤退回、錄音暫停及來源權限回歸作為驗收。
4. **選用下載，主行程或 worker 本機推論。** 第一版由使用者準備 Python 環境和模型目錄，安裝包增量以 adapter 腳本為主，使用者資料目錄才承擔權重與 runtime。之後可做主行程受控的選用下載，固定模型及語言資產修訂，逐檔驗證 SHA-256，暫存成功再切換，支援離線匯入與顯示所需容量、進度及失敗原因。只取推論檔。K2 權重的官方 SHA-256 為 `31f2021f70367f508b3146a6e58852897aada2f95416b50e75cae4f15bf08b61`。若塞入離線安裝包，原始資源約 1.51 GB 起（中文）或 3.70 GB 起（三語）再加 Python／PyTorch，實際 NSIS 壓縮增量 **不確定**。推論 API 僅走桌面主行程，renderer 繼續播放 Blob，沿用現有 `media-src 'self' blob:`，遠端 CSP 無需擴權。下載需外網。資產及前處理資源都備齊後，斷網通過才可宣稱離線。注意 2.7.0 的 `TTSModel.infer()` 在 INFO 會記錄原文，上游 FastAPI 也會記錄查詢參數並綁 `0.0.0.0`。產品應抑制原文日誌、避免打開原廠 FastAPI、避免往遠端 RPC 或節點 MCP 暴露音訊。 [CSP](../electron.vite.config.ts#L7) · [推論原文日誌](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/style_bert_vits2/tts_model.py#L378) · [上游 API](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/server_fastapi.py)

### M2 分工與衝突點

| 檔案 | 分工 |
| --- | --- |
| `src/main/core.ts`、`src/main/interop.ts` | M2 正改執行器與任務、流程回報。K2 插在 `speechRender()` 下方，可直接沿用目前 `SpeechNotice`、角色查詢與桌面來源判定。兩檔由 claudia jr 處理。 |
| `src/shared/types.ts` | M2 同時在改。正式引擎 ID 要增補 `SpeechEngineId`、`SPEECH_ENGINES`，設定若要進 UI 再增補桌面設定型別。待 M2 合入，再做一筆小範圍語音變更。 |
| `src/main/index.ts`、`src/preload/index.ts` | 工作樹中同為 M2 修改。先用新模組或 `voice.ts` 管理生命週期，沿用 `nexus:speechRender`／`speechSettings`／`speechSet`，需要模型目錄設定、試聽或卸載入口時，再合併最小桌面 IPC 接線。 |
| `src/main/speech.ts`、`src/main/voice.ts`、新 worker、`src/renderer/src/Voice.tsx` | 語音端工作區。型別合入後，在 `Voice.tsx` 增列顯示名稱、狀態及設定。原播放 `sound.ts`、`speech-clips.ts`、`portraits.ts` 與 `access.ts` 可沿用。 |
| `tools/run-tests.mjs` 與共用 E2E 入口 | M2 正改共用測試入口。先個別跑語音測試。整合時依需要補 provider 的成功、缺資產、逾時與桌面限定路徑，再協調測試註冊。 |

分工依本輪工作樹與 M2 進度文件。最早可在獨立 Python 環境試跑並實作 worker。正式引擎順序、共享型別與 UI 接線等 M2 合入後再接。 [M2 進度](進度.md) · [實作計畫](協作流程實作計畫.md)

### 取捨與替代方案

- **沿用 `local` 入口、替換 Python `/tts` 後端**的檔案範圍可以更小，但現有 `localTts()` 要求 `voice.wav`、服務需等辨識就緒，且角色卡試聽一起走這個入口。若把 K2 加在 `server.py` 的 `load_tts()`／`synthesize()` 裡，仍需另辨識 provider 與調整這些前提。獨立引擎可並存、排序，且 K2 可單獨啟動與卸載。
- **只需要事件有角色聲音**時，可從 K2 離線預產 WAV，放入角色 `clips/`。沿用現有導入方式，沒有主控台執行環境與下載成本。要播動態摘要的事件可留給原合成引擎。
- **需要從參考錄音保留每個角色的聲線**時，沿用 CosyVoice 2。它支援現有角色資產及語氣指令，但安裝與顯示卡成本依目前文件較高。K2 適合被明確分配給一個或少數角色，避免多節點播報聲線相同而難辨認。
- **需要降低執行環境容量**時，再驗證用上游匯出器和多語 ONNX BERT 路線，逐語對照輸出及延遲並量實際套件大小。AivisSpeech Engine 只適合日文需求。系統語音可繼續作為零模型下載的即時退回來源。 [2.7.0 ONNX 匯出](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/convert_onnx.py) · [AivisSpeech Engine](https://github.com/Aivis-Project/AivisSpeech-Engine)

## 加查：生成其他角色聲線與音效

**可以訓練新角色。** Style-Bert-VITS2 支援用一組音檔和逐字稿訓練自訂聲線，並能為同一聲線建立多個命名風格。已發布的 Maid K2 多語權重固定為 K2 的一個語者、一個 Neutral 風格。它的語速可調，SDK 的參考音訊入口也能試做風格轉移，但效果未驗證。要讓多個節點有可辨認的不同聲線，建議先用聲音設計模型做出角色樣本，再視播報用途決定是否訓練。 [訓練與風格文件](https://github.com/litagin02/Style-Bert-VITS2/tree/2.7.0#学習) · [SDK 推論介面](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/style_bert_vits2/tts_model.py#L327)

| 想做的效果 | 可行方式 |
| --- | --- |
| 同一個角色的平靜、雀躍或嚴肅台詞 | 2.7.0 可依已整理好的錄音資料夾或人工分群建立命名風格，重算 `style_vectors.npy` 與 `config.json` 的樣式對應。同一角色、同一句文案做跨風格試聽，才能確認區分度。K2 原發行檔隨附的樣式只有 Neutral。 [風格文件](https://github.com/litagin02/Style-Bert-VITS2/tree/2.7.0#スタイルの生成) · [樣式生成原始碼](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/default_style.py) |
| 另一個固定聲線，例如沉穩總管或活潑助理 | 用 Qwen3-TTS VoiceDesign 依文字描述挑出一段原創參考音，再以 Qwen3-TTS Base 的可重用語音提示生成同聲線的新台詞。也能改用自錄或已獲授權的音檔。可直接離線預產事件短句，或整理成新角色的訓練集。 [Qwen3-TTS Voice Design then Clone](https://github.com/QwenLM/Qwen3-TTS#voice-design-then-clone) · [主控台角色聲音](角色設定.md#L109) |
| 叮聲、機械提示、環境音等非語言音效 | 單獨製作或取得已授權的音效素材。事件短音可走既有角色 `clips/`，純 UI 提示聲也已有 `sound.ts` 的 `chime()` 路徑。作者模型卡註明，示範的音樂及音效由程式生成。K2 對笑聲、嘆氣等非詞人聲是否能穩定控制，仍不確定。 [模型卡示範](https://huggingface.co/uezo/maid-k2-3481-multilingual/blob/main/README.md#samples) · [提示音實作](../src/renderer/src/sound.ts#L27) |

### 作者如何做出角色聲線

- uezo 先用 Irodori-TTS v4.1 Small 的文字描述挑出 K2 的原創合成聲線，再用同一段合成參考聲製作訓練樣本。日文用 Irodori-TTS（1,323 段），英文（1,732 段）及華語（1,600 段）用 Qwen3-TTS Base，共 4,655 組音檔及文字。模型從標準多語 `litagin/Style-Bert-VITS2-1.0-base` 起訓，合併同次訓練的五個 checkpoint。作者逐段聽過日文樣本，英中未逐段驗聽。 [作者訓練紀錄](https://huggingface.co/uezo/maid-k2-3481-multilingual/blob/main/README.md#training-data)
- 作者致謝的 Voice-Design-Cloner 可匯出 44.1 kHz WAV 和 Style-Bert-VITS2 所需的 `esd.list`。該工具的 LoRA 訓練介面是給 Irodori 使用。 [Voice-Design-Cloner](https://github.com/reinehonoka/Voice-Design-Cloner#style-bert-vits2-への受け渡し)
- 同一作者也在 AivisHub 分別發行 K1-3486 和日文 K2-3481，兩者是各自的 Style-Bert-VITS2 JP-Extra 模型。這是獨立角色發行的現成例子。華語專案應沿用標準多語訓練路徑。 [K1-3486](https://hub.aivis-project.com/aivm-models/01a7121c-a96f-4809-8925-f5f7359be09e?owner=uezo) · [日文 K2-3481](https://hub.aivis-project.com/aivm-models/16d1e9be-9ea2-4c8e-a73e-89b97a003705?owner=uezo)

### 訓練與主控台接法

1. **先做可試聽的台灣華語聲線。** 用文字設計或合法錄音做兩三種候選，以同一組完成、授權、提問、故障短句對照，聽清楚程度、專有名詞和角色辨識度。固定台詞可匯出 WAV 放入 `clips/`，需要念動態摘要時，也可先用現有 CosyVoice 匯入角色的 `voice.wav` 和與其一致的 `voice.txt`。採用這兩條現成路徑都可以先驗證角色設計。 [現有角色匯入規則](角色設定.md#L98) · [固定語音](角色設定.md#固定語音)
2. **確定要有可攜、獨立的動態聲線，再訓練新角色。** 準備一組乾淨音檔和逐句校過的逐字稿，用 `音檔路徑|語者|語言|文字` 建立清單，留出未參與訓練的句子驗收。Windows 可用 2.7.0 的訓練 GUI 或 `preprocess_all.py` → `train_ms.py`，使用與多語架構相符的預訓練底模。上游原生訓練需要 NVIDIA GPU。音檔可切為數秒一段，K2 的 4,655 段是作者的做法，其他角色的最低資料量、訓練時間及 VRAM **不確定**。發布版 K2 的三個檔案用於推論，完整續訓需要原訓練 checkpoint；拿 K2 的生成器權重初始化新訓練屬另行試驗。 [官方 CLI](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/docs/CLI.md) · [官方 FAQ](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/docs/FAQ.md) · [逐句清單格式](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/preprocess_text.py#L33) · [訓練程式的權重載入](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/train_ms.py#L372-L425)
3. **首版每角色一個模型目錄。** 讓未來 provider 依已解析的 `character` 選擇目錄、預設語言和風格。標準多語訓練程式能依清單建立多個語者 ID，也可日後評估共用一個模型。初期用獨立目錄較容易替換單一角色、試聽比較及保留來源授權。相同語言的 BERT 資產可規劃共用，角色切換的載入延遲和常駐記憶體另測。 [語者 ID 產生邏輯](https://github.com/litagin02/Style-Bert-VITS2/blob/2.7.0/preprocess_text.py#L111-L178) · [模型資料夾格式](https://github.com/litagin02/Style-Bert-VITS2/tree/2.7.0#音声合成)

**尚未完成：** Windows CPU／GPU 實機推論、繁中與中英混讀聽辨、完全離線與播報逾時測量、散布條款落地、新角色訓練及程式整合。  
**下一步：** 先用相同的繁中短句比較 K2 與兩種原創聲線。K2 以 Windows CPU 離線試跑量測首播，新聲線先透過固定短句或現有 CosyVoice 試聽，再決定是否投入 Style-Bert-VITS2 訓練。
