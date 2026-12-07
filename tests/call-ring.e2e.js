// 來電(白板 #83)的驗收,主控台這一側(假資料模式,由 tests/call-ring.sh 啟動):
// 預設不允許總管來電;沒有 App 連線時「打給手機」改成通知;印出配對碼後由 tests/call-ring-remote.mjs 扮演前景的 App
// 走響鈴、拒接、接聽(撥號),最後送「來電檢查完成」給總管。結束前檢查稽核紀錄。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  const ok = (cond, what, extra = '') => log(cond ? '通過' : '不符', what + (cond || !extra ? '' : ` → ${String(extra).slice(0, 300)}`));
  const wait = ms => new Promise(r => setTimeout(r, ms));
  try {
    await window.nexus.setAutopilot(false);
    await wait(2500);
    const snap = await window.nexus.getSnapshot();
    const chief = snap.agents.find(x => !x.parentId && x.state !== 'sleeping') ?? snap.agents.find(x => !x.parentId);
    await window.nexus.setChief(chief.id);
    if (chief.state === 'sleeping') await window.nexus.wake(chief.id);
    const s0 = await window.nexus.ringSettings();
    ok(s0.chiefAllowed === false && s0.dnd.enabled === false && s0.perHour === 3 && s0.prepareSec === 90, '來電設定的預設值:不允許總管來電、勿擾關、每小時 3 次、準備最多 90 秒', JSON.stringify(s0));
    await window.nexus.remoteSet({ enabled: true });
    await wait(1500);
    const r0 = await window.nexus.ringTest();
    ok(r0.status === 'fallback' && /App 沒有連線/.test(r0.message), '沒有 App 連線:不響,改用桌面通知', JSON.stringify(r0));
    const st = await window.nexus.remoteStatus();
    log('PAIR', st.pairCode, chief.id, st.port, chief.name);
    const t0 = Date.now();
    let done = false;
    while (!done && Date.now() - t0 < 150000) {
      const h = await window.nexus.getHistory(chief.id);
      done = h.some(e => e.type === 'message' && e.role === 'user' && String(e.text).startsWith('來電檢查完成'));
      await wait(700);
    }
    log(done ? 'App 端已回報' : '等不到 App 端回報');
    const audit = await window.nexus.remoteAudit();
    const acts = audit.filter(e => String(e.action).startsWith('callRing:')).map(e => e.action);
    for (const a of ['callRing:no-device', 'callRing:preparing', 'callRing:rang', 'callRing:declined', 'callRing:answered']) ok(acts.includes(a), `稽核紀錄有 ${a}`, acts.join(','));
  } catch (err) {
    log('失敗', err.message);
  }
  document.title = 'QUIT';
})();
