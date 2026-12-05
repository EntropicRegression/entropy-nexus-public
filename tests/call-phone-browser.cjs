// Nexus 通話 2/3 的驗收(手機這一側):另開一個沒有 preload 的 Electron 視窗,用手機的尺寸與 User-Agent 連到主控台的遠端服務,
// 配對後撥號給總管,走完整通電話:可以說話 → 送一段話 → 總管跳出待授權、在手機上允許 → 即時收到回覆 → 掛斷;
// 再讓總管休眠後撥一次,確認先「醒來中」再變成可以說話。由 tests/call-phone.sh 啟動。參數:連接埠 配對碼 總管id 截圖資料夾 暫存資料夾
const { app, BrowserWindow } = require('electron');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const [port, code, chiefId, shots, tmp] = process.argv.slice(-5);
app.setPath('userData', join(tmp, 'phone-profile'));
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
const base = `http://127.0.0.1:${port}`;
const PHONE = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36';
let bad = 0;
const log = (...a) => console.log('[browser]', ...a);
const check = (what, ok, extra = '') => { if (!ok) bad++; log(ok ? '通過' : '不符', what, extra); };

app.whenReady().then(async () => {
  const w = new BrowserWindow({ width: 390, height: 844, show: false, useContentSize: true, webPreferences: { backgroundThrottling: false } });
  const js = src => w.webContents.executeJavaScript(src, true);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  // 隱藏的視窗要等畫面真的重畫完才截得到最新的狀態
  const shot = async name => { await wait(700); writeFileSync(join(shots, `${name}.png`), (await w.webContents.capturePage()).toPNG()); };
  const until = async (src, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await js(src).catch(() => false)) return true; await wait(250); } return false; };
  const click = sel => js(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); if (!b || b.disabled) return false; b.click(); return true; })()`);
  const errors = [];
  w.webContents.on('console-message', (_e, level, message) => { if (level >= 3) errors.push(message.slice(0, 200)); });
  try {
    await w.loadURL(`${base}/?pair=${code}`, { userAgent: PHONE });
    check('手機的瀏覽器拿到手機版頁面', await until(`!!document.getElementById('pairbtn')`));
    await js(`document.getElementById('devname').value = '測試手機'; document.getElementById('pairbtn').click()`);
    check('配對後節點清單出現撥號按鈕', await until(`!!document.getElementById('calldial')`));
    check('撥號按鈕寫著總管的名字與狀態', await js(`document.getElementById('calldial').textContent.includes('撥號給總管')`));
    await shot('phone-nodes');

    // 第一通:總管待命 → 直接可以說話
    await click('#calldial');
    check('撥號後進入通話畫面', await until(`document.getElementById('v-call').classList.contains('show')`));
    check('總管待命時撥通就是「可以說話」', await until(`!!document.querySelector('.cphase.ready') && !!document.getElementById('callcmd')`));
    await shot('phone-call-ready');
    const token = await js(`localStorage.getItem('nexus.token')`);
    const status = async () => (await fetch(`${base}/api/state`, { headers: { Authorization: `Bearer ${token}` } })).json();
    check('/api/state 帶總管與通話(1/3 對齊)', await status().then(s => s.chiefId === chiefId && s.call && s.call.phase === 'ready'));

    await js(`document.getElementById('callcmd').value = '幫我看一下工作目錄有哪些檔案〔測試授權〕'`);
    await click('#callsay');
    check('送出後顯示「總管回覆中」', await until(`!!document.querySelector('.cphase.talking')`, 5000));
    check('總管跳出待授權時手機出現允許/拒絕', await until(`!!document.querySelector('[data-cdec="allow"]')`));
    await shot('phone-call-approval');
    await click('[data-cdec="allow"]');
    check('允許後即時收到回覆', await until(`document.getElementById('callbody').textContent.includes('3 個檔案')`));
    check('回合結束回到「可以說話」並提示一通說一段', await until(`!!document.querySelector('.cphase.ready') && !document.getElementById('callcmd')`));
    await shot('phone-call-reply');

    // 重新整理頁面:用存下的 callId 接回同一通,顯示剛才說的話與回覆,不再給輸入框
    w.webContents.reload();
    check('重新整理後節點清單顯示「通話中」', await until(`!!document.getElementById('callopen')`));
    await click('#callopen');
    check('接回的通話顯示剛才說的話與回覆、不再給輸入框', await until(`document.getElementById('callbody').textContent.includes('〔測試授權〕') && document.getElementById('callbody').textContent.includes('3 個檔案') && !document.getElementById('callcmd')`));

    await click('#callhang');
    check('掛斷後顯示「通話結束」', await until(`!!document.querySelector('.cphase.ended')`));
    await shot('phone-call-ended');
    check('掛斷後主控台已沒有通話', await until(`true`) && await status().then(s => !s.call));
    await click('#callclose');

    // 第二通:總管休眠 → 先醒來中、喚醒後可以說話
    await fetch(`${base}/api/sleep`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: chiefId }) });
    check('總管休眠後撥號按鈕註明會先喚醒', await until(`(document.getElementById('calldial') || {}).textContent?.includes('先喚醒')`, 15000));
    await click('#calldial');
    check('休眠中的總管撥號後先顯示「總管醒來中」', await until(`!!document.querySelector('.cphase.waking')`, 5000));
    await shot('phone-call-waking');
    check('喚醒完成後變成「可以說話」', await until(`!!document.querySelector('.cphase.ready')`, 30000));
    await click('#callhang');
    check('第二通也能掛斷', await until(`!!document.querySelector('.cphase.ended')`));

    check('頁面沒有錯誤訊息', errors.length === 0, errors.join(' | '));
  } catch (e) {
    bad++;
    log('失敗', e.message);
    await shot('phone-error').catch(() => {});
  }
  // 讓主控台那一側結束
  try {
    const token = await js(`localStorage.getItem('nexus.token')`);
    await fetch(`${base}/api/send`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: chiefId, text: `手機通話檢查完成(${bad ? bad + ' 項不符' : '全部通過'})` }) });
  } catch { /* 主控台已經關了 */ }
  log(bad ? `${bad} 項不符` : '全部通過');
  app.exit(0);
});
