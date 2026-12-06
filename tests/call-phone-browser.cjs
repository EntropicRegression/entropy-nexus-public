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

    // 語音 API 換成假的物件(白板 #14):語音辨識由測試餵辨識結果,系統語音只記下要念的文字,不真的出聲
    const fakeVoice = () => js(`(() => {
      window.__sr = { started: [], instances: [] };
      class FakeRec { constructor() { window.__sr.instances.push(this); } start() { window.__sr.started.push(this.lang + '|' + this.interimResults); this.running = true; } stop() { this.running = false; setTimeout(() => this.onend && this.onend(), 30); } abort() { this.stop(); } }
      window.SpeechRecognition = FakeRec;
      window.__hear = text => { const r = window.__sr.instances[window.__sr.instances.length - 1]; r.onresult({ results: [[{ transcript: text }]] }); };
      window.__tts = { spoken: [], cancelled: 0, current: null };
      const synth = { getVoices: () => [], speak(u) { if (!u.text.trim()) return; window.__tts.spoken.push({ text: u.text, lang: u.lang }); window.__tts.current = u; }, cancel() { window.__tts.cancelled++; const u = window.__tts.current; window.__tts.current = null; if (u && u.onend) u.onend(); } };
      Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
    })()`);
    await fakeVoice();
    const press = (type) => js(`document.getElementById('callmic').dispatchEvent(new PointerEvent('${type}', { bubbles: true }))`);

    // 第一通:總管待命 → 直接可以說話
    await click('#calldial');
    check('撥號後進入通話畫面', await until(`document.getElementById('v-call').classList.contains('show')`));
    check('總管待命時撥通就是「可以說話」', await until(`!!document.querySelector('.cphase.ready') && !!document.getElementById('callcmd')`));
    await shot('phone-call-ready');
    const token = await js(`localStorage.getItem('nexus.token')`);
    const status = async () => (await fetch(`${base}/api/state`, { headers: { Authorization: `Bearer ${token}` } })).json();
    check('/api/state 帶總管與通話(1/3 對齊)', await status().then(s => s.chiefId === chiefId && s.call && s.call.phase === 'ready'));

    // 按住說話 → 辨識結果出現在文字框 → 放開後倒數 3 秒自動送出
    check('支援語音辨識時有「按住說話」按鈕與念出回覆的開關', await js(`!!document.getElementById('callmic') && !!document.getElementById('calltts') && document.getElementById('calltts').checked`));
    await press('pointerdown');
    check('按住時開始辨識(zh-TW、即時結果)', await until(`window.__sr.started[0] === 'zh-TW|true' && document.getElementById('callmic').classList.contains('on')`, 3000));
    await js(`window.__hear('幫我看一下工作目錄')`);
    check('說話中文字框即時顯示辨識結果', await until(`document.getElementById('callcmd').value === '幫我看一下工作目錄'`, 3000));
    await js(`window.__hear('幫我看一下工作目錄有哪些檔案〔測試授權〕')`);
    await press('pointerup');
    check('放開後先倒數、可以看結果', await until(`document.getElementById('callvhint').textContent.includes('秒後送出')`, 3000));
    await shot('phone-call-voice');
    check('倒數完自動送出,顯示「總管回覆中」', await until(`!!document.querySelector('.cphase.talking')`, 6000));
    check('送出的是辨識結果', await js(`document.getElementById('callbody').textContent.includes('有哪些檔案〔測試授權〕')`));
    check('回覆串流中先不念', await js(`window.__tts.spoken.length === 0`));
    check('總管跳出待授權時手機出現允許/拒絕', await until(`!!document.querySelector('[data-cdec="allow"]')`));
    await shot('phone-call-approval');
    await click('[data-cdec="allow"]');
    check('允許後即時收到回覆', await until(`document.getElementById('callbody').textContent.includes('3 個檔案')`));
    check('回合結束回到「可以說話」並提示一通說一段', await until(`!!document.querySelector('.cphase.ready') && !document.getElementById('callcmd')`));
    // 通話回覆是英文(白板 #29):角色語音用不了時,手機的系統語音用英文語系
    check('回覆完整後用系統語音念出來(角色語音用不了時退回 en-US)', await until(`window.__tts.spoken.length === 1 && window.__tts.spoken[0].text.includes('3 個檔案') && window.__tts.spoken[0].lang === 'en-US'`, 10000));
    check('念的時候有「停止念」', await until(`!!document.getElementById('callstop')`, 3000));
    await shot('phone-call-reply');
    await click('#callstop');
    // 角色語音(白板 #15):假資料模式沒有語音合成 → status 的 voice 是 off 並說明原因,音檔端點回 404(手機改用系統語音)
    const callIdNow = await js(`localStorage.getItem('nexus.call')`);
    const st = await (await fetch(`${base}/api/call/status`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ callId: callIdNow }) })).json();
    check('沒有語音合成時 status 的角色語音是 off 並說明原因', !!st.voice && st.voice.state === 'off' && /語音/.test(st.voice.reason || ''), JSON.stringify(st.voice));
    const au = await fetch(`${base}/api/call/audio`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ callId: callIdNow, index: 0 }) });
    check('沒有音檔時 /api/call/audio 回 404', au.status === 404);
    check('按「停止念」會停下來', await until(`window.__tts.cancelled > 0 && !document.getElementById('callstop')`, 3000));
    await js(`document.getElementById('calltts').click()`);
    check('念出回覆可以關掉(記在手機上)', await until(`localStorage.getItem('nexus.callTts') === '0' && !document.getElementById('calltts').checked`, 3000));
    await js(`document.getElementById('calltts').click()`);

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
    // 手指還按著,瀏覽器自己停了(Android 安靜幾秒就停):照樣開始倒數;點文字框就停下倒數讓你改
    await fakeVoice();
    await js(`document.getElementById('calltts').click(); document.getElementById('calltts').click();`);
    await until(`!!document.getElementById('callmic')`, 3000);
    await press('pointerdown');
    await js(`window.__hear('第二通的內容'); const r = window.__sr.instances[window.__sr.instances.length - 1]; r.onend();`);
    check('瀏覽器自己停止辨識時也開始倒數', await until(`document.getElementById('callvhint').textContent.includes('秒後送出') && !document.getElementById('callmic').classList.contains('on')`, 3000));
    // 隱藏的測試視窗裡 focus() 不會送 focus 事件,改送 input(等同開始打字修改)
    await js(`document.getElementById('callcmd').dispatchEvent(new Event('input', { bubbles: true }))`);
    check('點文字框就停下倒數、可以修改', await until(`document.getElementById('callvhint').textContent.includes('改好後按')`, 3000));
    await wait(3500);
    check('停下倒數後不會自己送出', await js(`!!document.querySelector('.cphase.ready') && document.getElementById('callcmd').value === '第二通的內容'`));
    // 瀏覽器不支援語音辨識:退回打字並說明原因(切一次念出回覆的開關讓畫面重畫)
    await js(`delete window.SpeechRecognition; delete window.webkitSpeechRecognition; window.webkitSpeechRecognition = undefined; document.getElementById('calltts').click(); document.getElementById('calltts').click();`);
    check('不支援語音辨識時沒有按鈕、說明原因、仍可打字', await until(`!document.getElementById('callmic') && (document.getElementById('callvwhy') || {}).textContent?.includes('不支援語音輸入') && !!document.getElementById('callcmd')`, 3000));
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
