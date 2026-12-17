# Entropy Nexus 語音服務(實驗性)

語音模式 Phase 1:對話視窗的「說話」按鈕按住說話,放開後由這個本機服務把語音轉成文字,填進輸入框,由你確認後自己送出。

- 全部在本機執行,語音不會上傳到網路。
- 不會自動送出指令,也不能用語音回覆授權。
- 服務由主控台啟動與結束;主控台被強制關閉時,服務也會在幾秒內自己結束。

## 一鍵下載(語音套件,Windows)

設定 → 語音 →「語音套件(一鍵下載)」可以代你準備好下面「準備」與「語音合成」兩節的全部內容:

- **只有你按下「確認下載」才會開始**,畫面會先列出要下載多少、裝好佔多少空間、從哪些來源下載。
- 裝在 `%LOCALAPPDATA%\entropy-nexus\voice-pack`,有自己的 Python,不會動到這台電腦原本的 Python 或其他環境。
- 只從官方來源下載鎖定的版本,每個檔案都比對雜湊:
  - Python 3.11.9:NuGet 上 Python Software Foundation 發布的 `python` 套件(python.org 文件介紹的安裝方式,不寫登錄檔);
  - Python 套件:PyPI;PyTorch 2.3.1(CUDA 12.1):download.pytorch.org;
  - 模型:Hugging Face 上的 `dropbox-dash/faster-whisper-large-v3-turbo`(原 `mobiuslabsgmbh`,faster-whisper 的 large-v3-turbo 就是它)與 `FunAudioLLM/CosyVoice2-0.5B`,固定在某一版;
  - CosyVoice 與 Matcha-TTS 的原始碼:GitHub 上固定 commit 的封存檔。
- 開始前會先確認每個來源都還在、內容沒有改變;有來源下架或改變時不會開始,並列出是哪一個。
- 中斷(取消、斷線、關掉主控台)後再按一次會接著下載。
- 裝好後自動填好語音設定:只填空白或還是預設值的欄位,你自訂過的不覆蓋;要全部改用語音套件可以按「改用語音套件」。
- 「移除語音合成」只移除語音合成的套件與模型;「全部移除」刪掉整個資料夾,並清掉指到這裡的語音設定。

版本與雜湊記在 `voice-pack.lock.json`,由 `tools/voice-pack/make-lock.mjs` 從一個實際能用的環境產生(用法見檔案開頭)。

## 準備

1. 安裝 Python 3.10 以上。
2. 安裝套件:

   ```bash
   pip install -r tools/voice-server/requirements.txt
   ```

3. 用 NVIDIA 顯示卡加速(建議):faster-whisper 的 GPU 版需要 cuBLAS 與 cuDNN。沒有另外安裝 CUDA Toolkit 時,執行下面這行,服務會自動找到它們:

   ```bash
   pip install nvidia-cublas-cu12 "nvidia-cudnn-cu12==9.*"
   ```

   沒有裝也能用,只是會改用 CPU,一句話要等好幾秒。設定面板的狀態會顯示實際使用的裝置,例如 `cuda/int8_float16` 或 `cpu/int8`。

4. 選用:要讓輸出改成台灣用字,可以加裝 `pip install opencc-python-reimplemented`。

第一次啟動會從 Hugging Face 下載模型。預設的 large-v3-turbo 約 1.6 GB,之後會留在快取裡。

## 在主控台啟用

1. 按頂部的「語音」,勾選「啟用語音模式」。
2. 啟動指令留白,就會用預設的 `python "<專案>/tools/voice-server/server.py"`。安裝版找不到這個檔案,要自己填完整的指令,例如 `C:\venv\Scripts\python.exe "C:\路徑\server.py"`。
3. 模型留白會用 `large-v3-turbo`。也可以填其他 faster-whisper 模型名稱,或已轉換好的模型資料夾路徑。
4. 狀態變成「可以使用」之後,對話視窗的輸入框旁就會出現「說話」按鈕。

## 介面

主控台用環境變數傳設定:`NEXUS_VOICE_PORT`、`NEXUS_VOICE_TOKEN`、`NEXUS_VOICE_PARENT_PID`、`NEXUS_VOICE_MODEL`、`NEXUS_VOICE_DEVICE`(auto、cuda、cpu)、`NEXUS_VOICE_COMPUTE`。

服務只聽 `127.0.0.1`,只接受 Host 是 `127.0.0.1` 或 `localhost` 的請求,而且每個請求都要帶 `Authorization: Bearer <權杖>`。

- `GET /health`:回傳 `{ status: "warming_up" | "ready" | "error", model, device, error, pid }`。
- `POST /transcribe`:內容是 16 kHz、16-bit、單聲道的 WAV,最長 120 秒。標頭 `X-Voice-Prompt`(URL 編碼)可以帶提示詞,主控台會放入節點名稱。回傳 `{ text, audioMs, durationMs, language }`。

驗收:`bash tests/voice.sh`。需要上面的 Python 環境;可以用 `NEXUS_VOICE_MODEL` 指定已經下載的模型。

## 語音合成:節點自己的聲音(選用,Phase 3)

用 [CosyVoice 2](https://github.com/FunAudioLLM/CosyVoice)(Apache-2.0)模仿參考錄音的聲音,念語音播報。沒有設定時,播報用系統語音。

**限制**:

- 繁體字會先轉成簡體再交給 CosyVoice;沒有裝 OpenCC 時,繁體字常被念錯。
- 英文名字(例如節點名稱 Hagemi)的發音不太準。

**效能**(RTX 4060 Ti 實測):

- 語音辨識和語音合成可以放在同一個服務。兩個模型一起常駐,顯示卡記憶體多用約 4.6 GB。
- 暫時需要顯示卡記憶體(例如玩遊戲、跑其他模型)時,在「語音」面板語音合成狀態旁、或「播報的聲音來源」的本機語音合成那一列按「**卸載**」:只卸載語音合成,語音辨識照常,播報改用下一個聲音來源(固定語音或系統語音)。按「載入」重新載入;重新啟動語音服務時也會自動載入。
- 一句播報約 3 到 5 秒合成完。服務啟動時載入約 17 秒。
- 合成超過 15 秒或失敗時,改用系統語音。

**安裝**(Windows,Python 3.11;在獨立資料夾裝,不影響全域的 Python):

```bash
cd %LOCALAPPDATA%\entropy-nexus-tts      # 自己選一個資料夾
python -m venv venv
git clone --recursive https://github.com/FunAudioLLM/CosyVoice.git
venv/Scripts/python -m pip install -U pip wheel setuptools
venv/Scripts/python -m pip install torch==2.3.1 torchaudio==2.3.1 --index-url https://download.pytorch.org/whl/cu121
grep -v -E '^(--|torch|deepspeed|tensorrt|onnxruntime-gpu|openai-whisper|gradio|fastapi|grpcio|tensorboard|matplotlib|gdown|wget|pyworld)' CosyVoice/requirements.txt > req-win.txt
venv/Scripts/python -m pip install -r req-win.txt --extra-index-url https://download.pytorch.org/whl/cu121
venv/Scripts/python -m pip install pyworld==0.3.4 tiktoken gdown wget matplotlib==3.7.5
venv/Scripts/python -m pip install --no-deps --no-build-isolation openai-whisper==20231117
# 語音辨識也在同一個服務裡跑:CTranslate2 要用 4.4(配合 PyTorch 2.3 的 cuDNN 8)
venv/Scripts/python -m pip install "ctranslate2==4.4.0" "faster-whisper==1.1.1"
# 必要:CosyVoice 2 主要用簡體中文訓練,繁體字會被念錯,服務會先轉成簡體
venv/Scripts/python -m pip install opencc-python-reimplemented
```

**安裝說明:**

- 以下套件在 Windows 上跳過:`ttsfrd`、`deepspeed`、`tensorrt`、`onnxruntime-gpu`(改用 CPU 版的 `onnxruntime`)。文字正規化改用 `wetext`。
- `wetext` 第一次執行時,會把一個小模型下載到 `%USERPROFILE%\.cache\modelscope`。
- faster-whisper 和 PyTorch 各帶一份 OpenMP;同一個服務同時載入兩者時,服務會自動設定 `KMP_DUPLICATE_LIB_OK=TRUE`。

**模型**:下載 CosyVoice2-0.5B,約 4.4 GB。

- 放到 `CosyVoice\pretrained_models\CosyVoice2-0.5B`。
- 可以用 ModelScope 下載:`modelscope.snapshot_download('iic/CosyVoice2-0.5B', local_dir=...)`,在台灣通常很慢。
- 也可以從 Hugging Face `FunAudioLLM/CosyVoice2-0.5B` 下載,同時開幾個連線會比較快。

**在主控台啟用:**

1. 語音設定面板的「啟動指令」填 `"<資料夾>\venv\Scripts\python.exe" "<專案>\tools\voice-server\server.py"`。
2. 「CosyVoice 資料夾」填 `<資料夾>\CosyVoice`。
3. 按「儲存」,狀態會顯示「語音合成:可以使用」。

**每個角色的聲音**:最方便的是在主控台角色卡底下的「聲音」區塊錄音或選檔,也可以自己把檔案放在立繪資料夾的 `<角色>\` 底下。

- `voice.wav`:參考錄音。建議 3 到 10 秒、16-bit、只有一個人說話、沒有背景音。
- `voice.txt`(選用):錄音說的內容。沒有的話,服務會自動辨識一次。**內容一定要和錄音實際念的一致**,差一兩個字,模仿出來的發音就可能整句亂掉。用其他語音合成生成的參考音,常常和原本給它的文字不一樣,請先播放確認,或用「自動辨識內容」。
- `style.txt`(選用):語氣指令,例如「用活潑、甜美的語氣說」。有這個檔案時,改用 instruct 模式合成。
- 只用自己錄的聲音,或取得本人同意的聲音。不要用動畫、遊戲角色或配音員的錄音片段。

驗收:`bash tests/voice-tts.sh`。

## 英文語音播報(選用)

「語音」面板的「播報語言」選英文時:

- **英文的參考錄音**:角色資料夾放 `voice.en.wav`(格式和 `voice.wav` 相同),`voice.en.txt` 寫錄音**實際念出**的英文。沒有逐字稿時,主控台會帶 `language: "en"` 給 `/tts`,用英文辨識一次補稿;聽寫(`/transcribe`)照舊固定用中文。語氣指令放 `style.en.txt`(建議先留空,用 zero-shot)。
- **中文摘要的翻譯**:`mt_opus.py` 用 Helsinki-NLP/opus-mt-zh-en 轉成的 CTranslate2 INT8 模型,在 CPU 上翻譯(不佔顯示卡記憶體)。準備一次:

  ```
  pip install ctranslate2 sentencepiece transformers
  ct2-transformers-converter --model Helsinki-NLP/opus-mt-zh-en --quantization int8 --output_dir mt/opus-mt-zh-en --copy_files source.spm target.spm
  ```

  模型放在這個資料夾的 `mt/opus-mt-zh-en`,或用環境變數 `NEXUS_VOICE_MT_DIR` 指定。沒有模型時 `/translate` 回 503,主控台改念固定的英文句;`/health` 的 `mt.status` 會顯示 off、idle(語音服務啟動時在背景載入,約 2 秒)、ready 或 error。暖機後一句約 50 毫秒(RTX 4060 Ti 那台的 CPU 實測)。翻譯前先拿掉表情符號、依句尾標點切成一句一句再一起翻(整段多句一起翻時模型常漏掉內容或把名字翻掉),三句約 0.16 秒。翻譯結果主控台會再做一次防呆(否定詞、數字、怪字元、1.5 秒上限)。

## 給同一台電腦的其他程式共用(交握檔)

語音服務就緒時,主控台會寫出 `%LOCALAPPDATA%\entropy-nexus\voice-server.json`,讓同一個使用者的其他程式(例如 project hoshimi 的桌面角色)共用這份服務,不必另開一份佔顯示卡記憶體的服務。實作見 `src/main/voice-handshake.ts`。

- 內容:`version`(1)、`host`(127.0.0.1)、`port`、`token`、`baseUrl`、`pid`(語音服務的行程)、`consolePid`、`startedAt`、`endpoints`。
- 存取清單只允許目前使用者(不繼承);先寫暫存檔再改名。服務停用、出錯、重新啟動或主控台關閉時刪除,重新啟動就緒後換新的連接埠與權杖重寫。
- 讀的一方:每次連線前重新讀檔;確認 `pid` 的行程還在,並以 `GET /health` 為準(主控台當掉時檔案可能留著)。權杖錯誤時服務回 404。
- 只從本機後端呼叫,不要從網頁直接呼叫(服務不處理 CORS 預檢,權杖也不該進到網頁)。
- 顯示卡由主控台與共用的程式輪流使用;不要呼叫 `/tts/unload`、`/tts/load`(那是使用者在主控台手動釋放顯示卡記憶體用的)。
