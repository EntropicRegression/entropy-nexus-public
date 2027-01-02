# 三家 CLI 的官方 Windows 安裝方式(白板 #245 前置調查)

查證日期:2026-12-17。只列官方來源;「未證實」的部分實作前要再確認。

## 共通

- 三家都有官方的使用者層級 PowerShell 安裝腳本,不需要系統管理員。
- 主控台(Electron)行程拿到的 PATH 是啟動時的舊值:裝完要用絕對路徑偵測,或重新讀取使用者層級的 PATH。
- 登入一定由使用者自己做:主控台只開終端機、帶出登入指令,不碰憑證。
- 被公司網路擋下時連不到的網域:Claude 是 claude.ai、downloads.claude.ai;Codex 是 releases.openai.com、GitHub;Antigravity 是 antigravity.google 與一個 run.app 網址。

## Claude Code(`claude`)

來源:https://code.claude.com/docs/en/setup

- 建議方式(官方標 Recommended):`irm https://claude.ai/install.ps1 | iex`。
  - CMD 版:`curl -fsSL https://claude.ai/install.cmd -o install.cmd && install.cmd && del install.cmd`。
  - 可以指定頻道或版本:`& ([scriptblock]::Create((irm https://claude.ai/install.ps1))) stable`。
- 其他方式:
  - `winget install Anthropic.ClaudeCode`:不會自動更新,要另外跑 `winget upgrade`。
  - `npm install -g @anthropic-ai/claude-code@latest`:需要 Node 18 以上。
- 前置需求:Windows 10 1809 以上。Git for Windows 選用。
- 安裝後:開新終端機,用 `claude --version` 確認;用 `claude` 登入(會開瀏覽器)。
- 更新:原生安裝會在背景自動更新,也可以手動跑 `claude update`。診斷用 `claude doctor`。
- 完整性:每個版本都有含 SHA256 的 manifest 與 GPG 簽章;claude.exe 有 Authenticode 簽章。
- 未證實:
  - 原生安裝的落地路徑:文件只在移除步驟提到 `%USERPROFILE%\.local\bin\claude.exe`。
  - 有沒有靜默安裝旗標:文件沒寫。

## Codex CLI(`codex`)

來源:https://github.com/openai/codex(README)、安裝腳本 https://releases.openai.com/codex/install.ps1

- 官方指令:`powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"`。
- 另一種方式:`npm install -g @openai/codex`。
- 沒有官方的 winget ID。
- 以下行為讀自腳本內容,文件沒有寫:
  - 預設裝到 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`,可用 `CODEX_INSTALL_DIR` 改。
  - 會把這個資料夾加進使用者層級的 PATH。
  - 不需要 Node。
  - 用 `CODEX_NON_INTERACTIVE` 與 `CODEX_RELEASE` 可以靜默安裝。
  - 下載後檢查 SHA-256,失敗就改走 GitHub Releases;腳本本身有 Authenticode 簽章。
  - 已經裝過時會偵測舊版本並更新。
- 登入:跑 `codex`,選 Sign in with ChatGPT。
- 確認版本:`codex --version`。

## Antigravity CLI(`agy`)

來源:https://antigravity.google/docs/cli/install、安裝腳本 https://antigravity.google/cli/install.ps1

- 有獨立的安裝腳本,不必先裝桌面版。
- 官方指令:`irm https://antigravity.google/cli/install.ps1 | iex`。
  - CMD 版:`curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd`。
  - 要帶旗標(`--skip-aliases`、`--skip-path`、`-d`)時,先下載腳本再執行。
- 預設路徑:`%LOCALAPPDATA%\agy\bin`。
  - 本機看過的 `%USERPROFILE%\.gemini\bin\agy.exe` 不在官方文件裡,偵測時兩個位置都要找。
- 腳本行為:
  - 用 manifest 的 sha512 檢查下載的檔案,不符就中止。
  - agy.exe 已經存在時直接結束,不重新安裝。
- 登入:`agy login`(`--no-browser` 可以不開瀏覽器);`agy login --status` 已登入回 0、沒登入回 1。
- 更新:會在背景自動更新;沒找到手動更新的指令。
- 未證實:
  - PATH 交給 `agy.exe install` 設定,實際會不會加進 PATH、要不要開新終端機,都沒查到。
  - 靜默安裝的選項:文件沒寫。
- 不要用 Chocolatey 的 antigravity-cli:那是社群維護的非官方套件。
