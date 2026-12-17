// 畫面風格參考截圖(假資料模式,由 tests/ui-shots.sh 啟動,不消耗額度):主面板、任務面板、對話視窗、語音面板。
// 給設計新畫面的人參考目前的視覺風格用,不檢查對錯。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (what, fn, timeout = 30000) => { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await wait(200); } throw new Error(`等不到:${what}`); };
  const shot = async name => { document.title = `SHOT:${name}`; await wait(1000); log('截圖', name); };
  try {
    await window.nexus.setAutopilot(false);
    const cwd = window.__TEST_CWD__;
    const chars = (await window.nexus.getSnapshot()).characters;
    const pick = (i) => chars[i % Math.max(chars.length, 1)] ?? '';
    const mk = (name, backend, i) => window.nexus.createAgent({ name, character: pick(i), model: '', backend, cwd, permissionMode: 'auto' });
    const a = await mk('Administrator Hestia', 'claude', 0);
    const b = await mk('Hagemi', 'antigravity', 1);
    const c = await mk('Calliope', 'claude', 2);
    const d = await mk('vault keeper', 'codex', 3);
    await until('節點待命', async () => (await window.nexus.getSnapshot()).agents.filter(x => x.state === 'idle').length >= 4);
    await window.nexus.setChief(a.id);
    // 讓幾個節點各自有事做,畫面上有不同狀態與任務
    await window.nexus.send(c.id, '請慢慢想一下');
    await window.nexus.send(d.id, '請提問');
    await window.nexus.send(b.id, '給我程式碼');
    await wait(2500);
    await shot('01-main-panel');
    window.__nexusSelect(c.id);
    await until('對話視窗', async () => document.querySelector('.dialog'), 8000).catch(() => null);
    await wait(1500);
    await shot('02-dialog');
    document.querySelector('.dialog button[aria-label="關閉"]')?.click();
    await wait(500);
    { if (!document.querySelector('.settings-drawer')) document.querySelector('.topbar .settings-btn').click(); await wait(300); document.querySelector('.settings-drawer [data-tab="voice"]').click(); await wait(400); }
    await wait(400);
    await shot('03-voice-panel');
    document.querySelector('.settings-drawer button[aria-label="關閉"]')?.click();
    await wait(4000);
    await shot('04-main-after-tasks');
  } catch (err) {
    log('失敗', err.message);
  }
  document.title = 'QUIT';
})();
