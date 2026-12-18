# 範例-Anima(L2D 動態立繪範例角色)

主控台內建的 L2D 立繪範例(白板 #252),用來驗收動態立繪,也是 `l2d/manifest.json` 的寫法範例。
打包時放在安裝資料夾的 `resources/sample-portraits/`,唯讀;角色清單裡會出現「範例-Anima」。
想改這個角色,在自己的立繪資料夾建立同名資料夾:之後只用你的資料夾(不和內建的混用),要自己放模型或圖檔。

## 來源與授權(措辭待使用者確認)

- 角色圖由使用者用 Nano Banana(Gemini 的圖像模型)生成,拆成分層 PSD 後,依 project-anima 的 Anima 流程在 PSD2Live 裡綁定骨架,
  輸出成 `l2d/model.p2lrt`(原檔名 `anima_fixed.p2lrt`),`l2d/poster.png` 是同一個角色的靜態圖。
- 角色圖的權利屬於使用者。
- 模型與 poster 很大,不放進版本庫(見 `.gitignore`),只隨安裝檔散布;版本庫裡只有這份說明與 `manifest.json`。
  從版本庫建置時要先把這兩個檔案放回 `l2d/`,沒有的話範例角色只會顯示預設圖,相關測試會略過。
- 播放器(p2l.js、p2l_runtime.wasm)是 MIT 授權,授權全文與第三方聲明在 `src/renderer/src/vendor/p2l/`,
  安裝後在 `resources/licenses/psd2live-player/`。

## 檔案

```
範例-Anima/
  README.md
  l2d/
    manifest.json   狀態對應表
    model.p2lrt     模型(psd2live 3.9.1 輸出,deflate 壓縮,約 27 MB;不在版本庫)
    poster.png      沒有靜態立繪時顯示的圖(不在版本庫)
```

沒有 neutral.png 等靜態立繪,所以靜態模式、載入中、沒有動畫名額時顯示 poster。

## manifest.json 欄位

- `format`:固定 1。
- `runtime`:輸出模型時的 psd2live 版本,只當提示:主版號不是 3 時不載入,改用靜態圖(沒寫不擋)。
  真正決定能不能播的是播放器 runtime 的 ABI(1.4 以上的 1.x)、`p2l_format_support()` 有沒有列出模型的格式版本,以及模型實際載入成功。
- `model`、`poster`:l2d 資料夾裡的檔名,不能有路徑或 `..`。
- `canvas`:模型畫布大小(參考用)。
- `view.focus`:裁切範圍 `[x, y, 寬, 高]`,單位是模型畫布的像素(左上角是 0,0)。寫一組兩處共用,或分成 `dialog`(對話視窗左欄,約 168 × 300)
  與 `meeting`(會議室)。矩形的比例最好和顯示框一樣;比例不同時以短邊為準,整個矩形放進框裡置中,另一個方向會多露出一些。
- `fpsCap`(選用):這個角色的幀率上限,預設 30,夾在 10 到 30 之間。
- `states`:主控台 6 種表情(neutral、thinking、busy、asking、troubled、asleep)各對應到
  `expression`(模型的表情)、`clip`(動作)、`params`(每幀套用的參數,離開這個表情時還原成模型的預設值)、
  `look`(固定視線 `[x, y]`,-1..1;不寫就跟著滑鼠)。沒寫的表情用預設對應;模型裡沒有的名稱略過,整組都找不到時退回 neutral。
  asleep 時會關掉自動眨眼與嘴型同步,醒來再打開。

這個模型有的表情:smile、sad、angry、surprised、shy、sleepy;動作只有編輯器產生的內部名稱,所以範例沒有用 `clip`。
