// L2D 動態立繪(白板 #252)。假資料模式,由 tests/l2d-portrait.sh 啟動。
// 檢查:nexus-portrait://l2d/ 的檔案與路徑防護、沒有靜態圖時退回 poster、動態(自動)模式下範例角色播放動畫
// (這台電腦沒有 WebGL 時改成檢查退回靜態圖)、沒有 L2D 或 L2D 壞掉的角色顯示靜態圖、卸載後釋放名額、三段設定。
// 範例角色(anima)要本機有測試用的範例模型才會放進立繪資料夾;沒有時需要真模型的檢查印出「略過」。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const shot = async name => { document.title = `SHOT:${name}`; await wait(900); document.title = `SHOT:${name}-b`; await wait(900); };
  const until = async (what, fn, timeout = 30000) => { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await wait(200); } throw new Error(`等不到:${what}`); };
  let bad = 0;
  const expect = (label, ok, detail = '') => { if (!ok) bad++; log(`${ok ? '通過' : '不符'}:${label}${detail ? ` → ${detail}` : ''}`); };
  const SAMPLE = 'anima';
  const enc = encodeURIComponent;
  const status = async url => { try { return (await fetch(url)).status; } catch { return 'error'; } };
  const frame = () => document.querySelector('.dlg-portrait .portrait-frame');
  const l2d = () => frame()?.dataset.l2d ?? '(沒有立繪框)';
  const holders = () => window.__nexusL2d?.holders() ?? [];
  try {
    await window.nexus.setAutopilot(false);
    localStorage.removeItem('nexus.portrait');
    const cwd = window.__TEST_CWD__;
    const chars = (await window.nexus.getSnapshot()).characters;
    const has = chars.includes(SAMPLE);
    expect('角色清單有測試角色(只有 l2d 的角色也算)', ['plain', 'broken', 'badmodel', 'posteronly'].every(c => chars.includes(c)), JSON.stringify(chars));
    if (!has) log('略過:本機沒有測試用的範例模型(tests/fixtures/l2d-sample/model.p2lrt),不檢查實際播放');

    // ---- 協定與路徑防護
    const r = await fetch('nexus-portrait://l2d/posteronly/manifest');
    const m = r.ok ? await r.json() : null;
    expect('manifest 讀得到,附上模型版本', r.status === 200 && m?.format === 1 && m?.model === 'model.p2lrt' && /^4096-\d+$/.test(m?.__modelVersion ?? ''), `${r.status} ${m?.__modelVersion}`);
    expect('manifest 寫了跳出資料夾的模型 → 整個 L2D 不算', (await status(`nexus-portrait://l2d/broken/manifest`)) === 404 && (await status(`nexus-portrait://l2d/broken/model`)) === 404);
    expect('沒有 L2D 的角色、不認得的檔案種類、不在清單的角色都是 404',
      (await status('nexus-portrait://l2d/plain/manifest')) === 404 && (await status('nexus-portrait://l2d/posteronly/secret')) === 404
      && (await status(`nexus-portrait://l2d/${enc('..\\..')}/manifest`)) === 404 && (await status('nexus-portrait://l2d/nobody/model')) === 404);
    const size = await fetch('nexus-portrait://l2d/posteronly/model').then(x => x.arrayBuffer()).then(b => b.byteLength);
    expect('模型讀成位元組', size === 4096, String(size));
    if (has) {
      const head = await fetch(`nexus-portrait://l2d/${enc(SAMPLE)}/model`).then(x => x.arrayBuffer()).then(b => new TextDecoder().decode(new Uint8Array(b, 0, 5)));
      expect('範例模型的檔頭', head === 'P2LRT', head);
    }
    const poster = await fetch('nexus-portrait://c/posteronly/asleep');
    expect('沒有靜態立繪的角色退回 poster', poster.status === 200 && (await poster.blob()).size > 1000, String(poster.status));

    // ---- 動態(自動):範例角色播放動畫
    const gl = (() => { const c = document.createElement('canvas').getContext('webgl'); c?.getExtension('WEBGL_lose_context')?.loseContext(); return !!c; })();
    log('這台電腦的 WebGL:', gl ? '有' : '沒有');
    for (const [name, character] of [...(has ? [['Sample', SAMPLE]] : []), ['Plain', 'plain'], ['Broken', 'broken'], ['BadModel', 'badmodel'], ['PosterOnly', 'posteronly']]) {
      await window.nexus.createAgent({ name, character, model: '', backend: 'claude', cwd, permissionMode: 'ask' });
    }
    // 剛打開時停在首頁,第一個節點就是首頁秘書
    if (has && gl) {
      await until('首頁秘書播放動畫', () => document.querySelector('.hq-portrait .portrait-frame')?.dataset.l2d === 'live', 20000);
      await until('上線動畫', () => window.__nexusL2d.act(), 2000).catch(() => null);
      expect('首頁秘書第一次出現播上線動畫', window.__nexusL2d.act() === 'online', String(window.__nexusL2d.act()));
      await shot('l2d-5-online');
      await until('上線動畫播完', () => !window.__nexusL2d.act(), 10000);
    }
    await wait(800);
    const s1 = has ? (window.__nexusSelect('Sample'), await until('範例角色的立繪載入完成', () => (['live', 'failed'].includes(l2d()) ? l2d() : null))) : '';
    if (!has) { /* 沒有範例模型:不檢查實際播放 */ } else if (gl) {
      expect('範例角色播放動畫', s1 === 'live', s1);
      const cv = frame().querySelector('canvas.l2d-canvas');
      const rect = cv?.getBoundingClientRect();
      expect('canvas 填滿立繪框、靜態圖藏起來', !!cv && rect.width > 100 && rect.height > 100 && getComputedStyle(frame().querySelector('img')).visibility === 'hidden', rect ? `${Math.round(rect.width)}×${Math.round(rect.height)}` : '');
      expect('佔一個動畫名額', holders().length === 1, JSON.stringify(holders()));
      await until('平常的表情', () => frame().dataset.l2dState, 3000).catch(() => null);
      expect('平常的表情', frame().dataset.l2dState === 'neutral:', frame().dataset.l2dState);
      await wait(1500);
      await shot('l2d-1-live');
      // ---- 點擊反應:真的點在畫面上(elementFromPoint 確認沒有被別的東西蓋住)
      const act = () => window.__nexusL2d.act();
      const tap = (fx, fy) => {
        const r = frame().getBoundingClientRect();
        const x = r.left + r.width * fx, y = r.top + r.height * fy;
        const el = document.elementFromPoint(x, y);
        if (!frame().contains(el)) return `被蓋住:${el?.className}`;
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
        return act();
      };
      let frames = 0; (function f() { frames++; requestAnimationFrame(f); })();
      const rest = async () => { const n = frames; await until('反應播完', () => !act(), 8000).catch(e => { throw new Error(`${e.message}(這段時間畫面更新 ${frames - n} 次;0 次表示測試視窗被蓋住)`); }); };
      const h1 = tap(0.5, 0.35);
      expect('點頭 → 摸頭的反應', h1 === 'head', String(h1));
      await wait(500);
      await shot('l2d-4-head');
      await rest();
      const b1 = tap(0.5, 0.8);
      expect('點身體 → 身體的反應', b1 === 'body', String(b1));
      await rest();
      const none = tap(0.02, 0.02);
      expect('點空白處沒有反應', none === null, String(none));
      await wait(4200);
      let last = null;
      for (let i = 0; i < 5; i++) { last = tap(0.5, 0.35); await wait(120); }
      expect('一直點 → 搖頭抗議', last === 'annoyed', String(last));
      tap(0.5, 0.35);
      expect('抗議時再點不會打斷', act() === 'annoyed', String(act()));
      await rest();
      expect('反應播完仍在播放、回到平常的表情', l2d() === 'live' && frame().dataset.l2dState === 'neutral:', `${l2d()} ${frame().dataset.l2dState}`);
      // 休眠:asleep 對應到模型的 sleepy 表情(閉眼參數每幀套用)
      const sample = (await window.nexus.getSnapshot()).agents.find(x => x.name === 'Sample');
      await window.nexus.sleep(sample.id);
      const st = await until('休眠的表情', () => (frame()?.dataset.l2dState === 'asleep:sleepy' ? frame().dataset.l2dState : null), 15000).catch(() => frame()?.dataset.l2dState);
      expect('休眠時換成 sleepy 表情、仍在播放', st === 'asleep:sleepy' && l2d() === 'live', `${st} ${l2d()}`);
      await wait(1500);
      await shot('l2d-1b-asleep');
      const z = tap(0.5, 0.35);
      expect('休眠中被點 → 半睜眼又睡著', z === 'asleep', String(z));
      await rest();
      await window.nexus.wake(sample.id);
      await until('上線動畫', () => act() === 'online', 8000).catch(() => null);
      expect('醒來時播上線動畫', act() === 'online', String(act()));
      await until('醒來', () => frame()?.dataset.l2dState === 'neutral:', 15000).catch(() => null);
      expect('醒來回到平常的表情', frame()?.dataset.l2dState === 'neutral:', frame()?.dataset.l2dState);
      // ---- 收到指令、任務完成、狀態的動作片段(playing 是播放器實際在播的片段)
      await rest();
      const playing = () => window.__nexusL2d.playing();
      const C = n => `modifier:m${n}:6d6f74696f6e`;
      const state = async () => (await window.nexus.getSnapshot()).agents.find(x => x.id === sample.id).state;
      const motion = async to => {
        if (!document.querySelector('.settings-drawer')) document.querySelector('.topbar .settings-btn').click();
        await wait(300);
        document.querySelector('.settings-drawer [data-tab="display"]').click();
        await wait(300);
        for (let i = 0; i < 3 && document.documentElement.dataset.motion !== to; i++) { document.querySelector('.settings-drawer button.motion-mode').click(); await wait(100); }
        document.querySelector('.topbar .settings-btn').click();
        await wait(300);
        return document.documentElement.dataset.motion === to;
      };
      // 執行期間每 20 毫秒記下反應與片段的組合
      const run = async ms => {
        const seen = [];
        window.nexus.send(sample.id, `〔測試執行:${ms}〕`);
        const look = () => { const k = `${frame().dataset.l2dState.split(':')[0]}|${act()}|${playing()}`; if (seen.at(-1) !== k) seen.push(k); };
        const t0 = Date.now();
        while (Date.now() - t0 < ms + 600 || (await state()) !== 'idle' || act()) { look(); await wait(20); if (Date.now() - t0 > 20000) break; }
        look();
        return seen;
      };
      expect('動態效果切成關', await motion('off'));
      const q = await run(900);
      expect('減少動態:執行中不播狀態的片段,也沒有收到指令與完成的動作', q.some(k => k.startsWith('busy|')) && q.every(k => k.endsWith('|null|null')), JSON.stringify(q));
      expect('動態效果切回完整', await motion('full'));
      const w = await run(3500);
      expect('收到指令的動作沒有被執行中的片段蓋掉', w.includes(`busy|order|${C(30)}`) && !w.includes(`busy|order|${C(28)}`), JSON.stringify(w));
      expect('播完換上執行中的片段', w.includes(`busy|null|${C(28)}`));
      expect('任務完成播一次,之後回到平常', w.some(k => k.endsWith(`|done|${C(31)}`)) && w.at(-1) === 'neutral|null|null');
      const again = await run(900);
      expect('冷卻時間內不重播', again.every(k => k.split('|')[1] === 'null') && again.includes(`busy|null|${C(28)}`), JSON.stringify(again));
      // 同一個對話視窗裡換角色:L2D → L2D 要用新的 canvas 重新播放(舊的 canvas 卸載時 loseContext 過)
      if (chars.includes('anima2')) {
        const old = frame().querySelector('canvas.l2d-canvas');
        await window.nexus.updateAgent(sample.id, { character: 'anima2' });
        await until('換角色後開始載入', () => frame()?.querySelector('canvas.l2d-canvas') !== old || l2d() !== 'live', 10000);
        const s3 = await until('換成另一個 L2D 角色', () => (['live', 'failed'].includes(l2d()) && frame().querySelector('canvas.l2d-canvas') !== old ? l2d() : null));
        const cv = frame().querySelector('canvas.l2d-canvas');
        const ctxOk = (() => { const g = cv?.getContext('webgl'); return !!g && !g.isContextLost(); })();
        expect('L2D → L2D:換新的 canvas 繼續播放', s3 === 'live' && !!cv && cv !== old && ctxOk && holders().length === 1, `${s3} 新 canvas:${cv !== old} context:${ctxOk} ${JSON.stringify(holders())}`);
        await wait(1200);
        await shot('l2d-1c-switch');
        // L2D → 沒有 L2D 的角色
        await window.nexus.updateAgent(sample.id, { character: 'plain' });
        await until('換成沒有 L2D 的角色', () => l2d() === 'none' && frame()?.querySelector('img')?.naturalWidth > 0, 10000).catch(() => null);
        expect('L2D → 沒有 L2D:顯示靜態圖、釋放名額', l2d() === 'none' && frame().querySelector('img')?.naturalWidth > 0 && !frame().classList.contains('l2d-on') && holders().length === 0, `${l2d()} ${JSON.stringify(holders())}`);
        await window.nexus.updateAgent(sample.id, { character: SAMPLE });
        await until('換回範例角色', () => l2d() === 'live');
      } else log('略過換角色的檢查(沒有範例模型可以複製)');
    } else {
      expect('沒有 WebGL 時退回靜態圖', s1 === 'failed' && frame().querySelector('img')?.naturalWidth > 0, s1);
    }

    // ---- 首頁秘書:點了有反應,離開再回來不重播上線動畫
    if (gl && has) {
      const sample = (await window.nexus.getSnapshot()).agents.find(x => x.name === 'Sample');
      localStorage.setItem('nexus.adjutant', sample.id);
      const goBase = async () => {
        document.querySelector('.rail [data-nav="echelon"]')?.click();
        await wait(700);
        document.querySelector('.rail [data-nav="base"]')?.click();
        await until('首頁秘書播放動畫', () => document.querySelector('.hq-portrait .portrait-frame')?.dataset.l2d === 'live', 15000);
      };
      await goBase();
      await wait(300);
      const f = document.querySelector('.hq-portrait .portrait-frame'), r = f.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height * 0.3, el = document.elementFromPoint(x, y);
      if (f.contains(el)) el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
      expect('點首頁秘書有反應', window.__nexusL2d.act() === 'head', `${window.__nexusL2d.act()} ${el?.className}`);
      await wait(500);
      await shot('l2d-6-base-tap');
      await goBase();
      await wait(200);
      expect('離開首頁再回來不重播', window.__nexusL2d.act() === null, String(window.__nexusL2d.act()));
    }

    // ---- 沒有 L2D 或壞掉的角色:靜態圖,不佔名額
    window.__nexusSelect('Plain');
    await wait(1500);
    expect('沒有 L2D 的角色顯示靜態圖', l2d() === 'none' && frame().querySelector('img')?.naturalWidth > 0 && !frame().classList.contains('l2d-on'), l2d());
    expect('換節點後釋放名額', holders().length === 0, JSON.stringify(holders()));
    window.__nexusSelect('Broken');
    await wait(1500);
    expect('manifest 不正確的角色顯示靜態圖', l2d() === 'none' && frame().querySelector('img')?.naturalWidth > 0, l2d());
    window.__nexusSelect('BadModel');
    const s2 = await until('壞掉的模型有結果', () => (['live', 'failed'].includes(l2d()) ? l2d() : null));
    expect('模型不是 .p2lrt → 退回靜態圖、不佔名額', s2 === 'failed' && frame().querySelector('img')?.naturalWidth > 0 && holders().length === 0, `${s2} ${JSON.stringify(holders())}`);
    window.__nexusSelect('PosterOnly');
    const s4 = await until('只有 poster 的角色有結果', () => (['live', 'failed'].includes(l2d()) ? l2d() : null));
    expect('沒有靜態圖、模型壞掉 → 顯示 poster', s4 === 'failed' && frame().querySelector('img')?.naturalWidth > 0, s4);
    await shot('l2d-2-fallback');

    // ---- 反覆掛載與卸載:名額每次都釋放
    if (gl && has) {
      for (let i = 0; i < 4; i++) {
        window.__nexusSelect('Sample');
        await until(`第 ${i + 1} 次載入`, () => l2d() === 'live');
        window.__nexusSelect('Plain');
        await wait(400);
      }
      expect('反覆切換 4 次後沒有留下名額', holders().length === 0, JSON.stringify(holders()));
    }

    // ---- 三段設定:動態 → 靜態 → 關 → 動態
    { if (!document.querySelector('.settings-drawer')) document.querySelector('.topbar .settings-btn').click(); await wait(300); document.querySelector('.settings-drawer [data-tab="display"]').click(); await wait(400); }
    const btn = () => document.querySelector('.settings-drawer button.portrait-mode');
    expect('預設是動態(自動)', btn()?.dataset.mode === 'live' && btn().textContent.includes('動態'), btn()?.textContent);
    btn().click(); await wait(500);
    expect('切成靜態並記住', btn().dataset.mode === 'static' && localStorage.getItem('nexus.portrait') === 'static');
    window.__nexusSelect(has ? 'Sample' : 'PosterOnly');
    await wait(1500);
    expect('靜態模式不建立動畫、顯示 poster', l2d() === 'off' && !frame().querySelector('canvas') && frame().querySelector('img')?.naturalWidth > 0 && holders().length === 0, l2d());
    await shot('l2d-3-static');
    btn().click(); await wait(500);
    expect('切成關:不顯示立繪', btn().dataset.mode === 'off' && localStorage.getItem('nexus.portrait') === '0' && document.querySelector('.shell').classList.contains('portrait-off'));
    btn().click(); await wait(500);
    expect('再切回動態', btn().dataset.mode === 'live' && localStorage.getItem('nexus.portrait') === '1');
    if (gl && has) {
      await until('切回動態後重新播放', () => l2d() === 'live');
      expect('切回動態後重新播放', true);
    }
    log(bad ? `有 ${bad} 項不符` : '全部通過');
  } catch (err) {
    log('失敗', err.message);
  }
  document.title = 'QUIT';
})();
