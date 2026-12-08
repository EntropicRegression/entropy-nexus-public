// 驗收:閒置自動休眠(假資料模式,由 tests/idle-sleep.sh 啟動,門檻 NEXUS_IDLE_SLEEP_MS=4000 毫秒)。
// 預設關閉不動作;開啟後待命超過門檻的節點自動休眠並留註記;鎖定休眠與總管不受影響;分鐘數夾在 60 以上。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  let bad = 0;
  const ok = (cond, what, extra = '') => { if (!cond) bad++; log(cond ? '通過' : '不符', what + (cond || !extra ? '' : ` → ${String(extra).slice(0, 300)}`)); };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (what, fn, timeout = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await wait(200); } throw new Error(`等不到:${what}`); };
  const agentOf = async id => (await window.nexus.getSnapshot()).agents.find(a => a.id === id);
  try {
    await window.nexus.setAutopilot(false);
    const cwd = `${window.__TEST_CWD__}\a`;
    const mk = name => window.nexus.createAgent({ name, character: '', model: '', backend: 'claude', cwd, permissionMode: 'auto' });
    const A = await mk('Idle'), L = await mk('Locked');
    await until('節點待命', async () => (await window.nexus.getSnapshot()).agents.filter(x => x.state === 'idle').length >= 2);
    await window.nexus.updateAgent(L.id, { sleepLock: true });

    ok((await window.nexus.getSnapshot()).idleSleep?.on === false, '預設關閉');
    await wait(6500);
    ok((await agentOf(A.id)).state === 'idle', '關閉時待命超過門檻也不休眠');

    await window.nexus.setIdleSleep({ on: true, minutes: 5 });
    const s = (await window.nexus.getSnapshot()).idleSleep;
    ok(s.on === true && s.minutes === 60, '分鐘數低於 60 會被夾到 60', JSON.stringify(s));
    await until('閒置節點休眠', async () => (await agentOf(A.id)).state === 'sleeping');
    ok(true, '開啟後待命超過門檻的節點自動休眠');
    const ev = (await window.nexus.getSnapshot()).events.some(e => e.agentId === A.id && /自動讓它休眠/.test(e.text ?? ''));
    ok(ev, '對話留有自動休眠的註記');
    ok((await agentOf(L.id)).state === 'idle', '鎖定休眠的節點不被自動休眠');
    await window.nexus.setIdleSleep({ on: false });
    log(bad ? `有 ${bad} 項不符` : '全部通過');
  } catch (err) {
    log('失敗', err.stack ?? err.message);
  }
  await wait(300);
  document.title = 'QUIT';
})();
