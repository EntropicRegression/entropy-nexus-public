// 驗收:打開主控台時自動接回節點與喚醒首頁秘書(假資料模式,由 tests/startup.sh 用同一個資料夾啟動四次)。
// 第幾次啟動記在 localStorage。1 建立節點後關閉;2 接回開著的、首頁秘書也醒、佇列暫停、找不到資料夾的略過;
// 3 使用者收回的不再接回、資料夾回來的補接回;4 兩個開關都關掉後全部維持休眠。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  let bad = 0;
  const ok = (cond, what, extra = '') => { if (!cond) bad++; log(cond ? '通過' : '不符', what + (cond || !extra ? '' : ` → ${String(extra).slice(0, 300)}`)); };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (what, fn, timeout = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await wait(200); } throw new Error(`等不到:${what}`); };
  const snap = () => window.nexus.getSnapshot();
  const byName = async n => (await snap()).agents.find(a => a.name === n);
  const states = async () => Object.fromEntries((await snap()).agents.filter(a => !a.parentId).map(a => [a.name, a.state]));
  const run = Number(localStorage.getItem('test.run') ?? 0) + 1;
  localStorage.setItem('test.run', String(run));
  try {
    await window.nexus.setAutopilot(false);
    if (run === 1) {
      const s = (await snap()).startup;
      ok(s?.team === true && s?.adjutant === true, '兩個開關預設開啟', JSON.stringify(s));
      const mk = (name, dir) => window.nexus.createAgent({ name, character: '', model: '', backend: 'claude', cwd: `${window.__TEST_CWD__}\\${dir}`, permissionMode: 'auto' });
      const open = await mk('Open', 'a'), asleep = await mk('Asleep', 'a'), adj = await mk('Adjutant', 'a'), queued = await mk('Queued', 'a');
      await mk('Gone', 'gone');
      await until('五個節點待命', async () => Object.values(await states()).filter(x => x === 'idle').length === 5);
      await window.nexus.sleep(asleep.id);
      await window.nexus.sleep(adj.id);
      localStorage.setItem('nexus.adjutant', adj.id);
      await window.nexus.setChief(adj.id);
      const worker = await mk('Worker', 'a');
      await until('承辦節點待命', async () => (await byName('Worker')).state === 'idle');
      const pid = (await window.nexus.boardState()).projects.find(p => p.members.some(m => m.id === worker.id)).id;
      await window.nexus.boardCreate({ projectId: pid, title: '關閉時還在做', body: '〔測試執行:90000〕', assigneeId: worker.id });
      await until('項目進行中', async () => (await window.nexus.boardState()).items.some(i => i.status === 'doing'));
      void window.nexus.send(queued.id, '請提問');
      await until('節點在等回答', async () => (await byName('Queued')).state === 'awaiting');
      await window.nexus.enqueue(queued.id, '重開後才要做的事');
      ok((await byName('Queued')).queued.length === 1, '關閉前佇列有一筆');
      ok((await byName('Open')).id === open.id && (await byName('Open')).state === 'idle', '關閉前有節點開著');
    } else if (run === 2) {
      await until('開著的節點接回', async () => { const s = await states(); return s.Open === 'idle' && s.Queued === 'idle' && s.Adjutant === 'idle'; });
      ok(true, '上次開著的節點與首頁秘書自動喚醒');
      await wait(1500);
      const s = await states();
      ok(s.Asleep === 'sleeping', '上次休眠的節點維持休眠', JSON.stringify(s));
      ok(s.Gone === 'sleeping', '找不到工作目錄的節點略過', JSON.stringify(s));
      const gone = await byName('Gone'), q = await byName('Queued');
      const snapEvents = (await snap()).events;
      ok(snapEvents.some(e => e.agentId === gone.id && /找不到工作目錄/.test(e.text ?? '')), '略過的原因寫在對話裡');
      ok(q.queued.length === 1 && q.queuePaused === '主控台重新開啟', '佇列先暫停,不自動送出', JSON.stringify([q.queued.length, q.queuePaused]));
      // 關閉時進行中的項目被標成卡住,總管的通知要等使用者開始工作才送
      const told = async () => (await snap()).events.some(e => e.agentId === q.adj && /白板更新通知/.test(e.text ?? ''));
      q.adj = (await byName('Adjutant')).id;
      ok((await window.nexus.boardState()).items.some(i => i.status === 'stuck'), '關閉時進行中的項目標成卡住');
      await wait(5000);
      ok(!(await told()) && (await byName('Adjutant')).state === 'idle', '自動喚醒的總管不會自己開工');
      void window.nexus.send((await byName('Open')).id, '程式碼');
      await until('使用者開始工作後通知總管', told);
      ok(true, '使用者開始工作後才補送白板通知');
      await until('總管與節點停下來', async () => { const s = await states(); return s.Open === 'idle' && s.Adjutant === 'idle'; }, 40000);
      await window.nexus.sleep((await byName('Open')).id);
    } else if (run === 3) {
      await until('資料夾回來的節點接回', async () => { const s = await states(); return s.Gone === 'idle' && s.Queued === 'idle' && s.Adjutant === 'idle'; });
      ok(true, '上次略過的節點,資料夾回來後接回');
      await wait(1500);
      const s = await states();
      ok(s.Open === 'sleeping' && s.Asleep === 'sleeping', '使用者收回的節點不再接回', JSON.stringify(s));
      await window.nexus.setStartup({ team: false });
      await window.nexus.setStartup({ adjutant: false });
      const v = (await snap()).startup;
      ok(v.team === false && v.adjutant === false, '兩個開關可以分別關閉', JSON.stringify(v));
    } else {
      await wait(4000);
      const s = await states();
      ok(Object.values(s).every(x => x === 'sleeping'), '關閉開關後全部維持休眠', JSON.stringify(s));
    }
    log(bad ? `有 ${bad} 項不符` : '全部通過');
  } catch (err) {
    log('失敗', err.stack ?? err.message, JSON.stringify(await states()));
  }
  await wait(300);
  document.title = 'QUIT';
})();
