// 驗收:2.0 α1(假資料模式，由 tests/alpha1.sh 啟動)。
// - #240 新增同名節點時「延續這個角色」:沿用已終止節點的 ID,開新的對話。
// - #241 原地換新對話、保留節點 ID:先寫交接摘要，帶進新對話的第一則訊息。
// 檔案與統計檔(.nexus-stats.json)的內容由 alpha1.sh 在結束後檢查;#239 舊版側寫遷移也在 alpha1.sh 檢查。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (what, fn, timeout = 30000) => { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await wait(200); } throw new Error(`等不到:${what}`); };
  let bad = 0;
  const expect = (label, ok, detail = '') => { if (!ok) bad++; log(`${ok ? '通過' : '不符'}:${label}${detail ? ` → ${String(detail).slice(0, 300)}` : ''}`); };
  const clean = e => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const snapOf = async id => (await window.nexus.getSnapshot()).agents.find(x => x.id === id);
  const idle = id => async () => (await snapOf(id))?.state === 'idle';
  const notes = async id => (await window.nexus.getHistory(id)).filter(e => e.type === 'note').map(e => String(e.text ?? ''));
  try {
    await window.nexus.setAutopilot(false);
    const cwd = String(window.__TEST_CWD__ ?? window.__TEST_IMAGE__);
    const mk = async name => { const a = await window.nexus.createAgent({ name, character: '', model: '', backend: 'claude', cwd, permissionMode: 'auto' }); await until(`${name} 待命`, idle(a.id)); return a; };

    // ---- #240 延續這個角色
    const old = await mk('延續甲');
    const oldSid = (await snapOf(old.id)).sessionId;
    await window.nexus.removeAgentArchived(old.id, 'stats');
    await until('延續甲 離開面板', async () => !(await snapOf(old.id)));
    const found = await window.nexus.findContinuable('延續甲');
    expect('同名的已終止節點查得到', found.some(p => p.id === old.id), JSON.stringify(found));
    expect('名稱不分大小寫、前後空白', (await window.nexus.findContinuable('  延續甲 ')).some(p => p.id === old.id));
    expect('不同名稱查不到', (await window.nexus.findContinuable('別人')).length === 0);
    const back = await window.nexus.createAgent({ name: '延續甲', character: '', model: '', backend: 'codex', cwd, permissionMode: 'ask', continueFrom: old.id });
    expect('延續後沿用原本的節點 ID', back.id === old.id, `${old.id} → ${back.id}`);
    await until('延續甲 待命', idle(back.id));
    const sb = await snapOf(back.id);
    expect('延續後是新的對話與新的設定', sb.sessionId && sb.sessionId !== oldSid && sb.backend === 'codex', `${oldSid} → ${sb.sessionId} ${sb.backend}`);
    expect('對話裡有延續的說明', (await notes(back.id)).some(t => /延續角色「延續甲」/.test(t)));
    expect('延續後就不在可延續清單', !(await window.nexus.findContinuable('延續甲')).some(p => p.id === old.id));
    let dup = '';
    try { await window.nexus.createAgent({ name: '延續甲', character: '', model: '', backend: 'claude', cwd, permissionMode: 'ask', continueFrom: old.id }); } catch (e) { dup = clean(e); }
    expect('已在面板上的節點不能再延續一次', /找不到要延續的節點/.test(dup), dup);
    // 開新角色:新的 ID(和以前一樣)
    const fresh = await mk('延續甲');
    expect('開新角色是新的節點 ID', fresh.id !== old.id);

    // ---- #241 原地換新對話
    const r = await mk('換對話乙');
    const rSid = (await snapOf(r.id)).sessionId;
    let noSess = '';
    const blank = await window.nexus.createAgent({ name: '還沒對話', character: '', model: '', backend: 'claude', cwd, permissionMode: 'ask' });
    await until('還沒對話 待命', idle(blank.id));
    // 假後台啟動就有 session;改測休眠中要寫交接摘要時要擋下
    await window.nexus.sleep(blank.id);
    await until('還沒對話 休眠', async () => (await snapOf(blank.id))?.state === 'sleeping');
    try { await window.nexus.renewSession(blank.id, { handoff: true }); } catch (e) { noSess = clean(e); }
    expect('休眠中要寫交接摘要時擋下並說明', /休眠/.test(noSess), noSess);
    const res = await window.nexus.renewSession(r.id, { handoff: true });
    expect('換新對話回傳交接摘要路徑', /^nodes\/交接\/換對話乙-[0-9a-f]{8}\/\d{4}-\d{2}-\d{2}-1\.md$/.test(res.handoff ?? ''), res.handoff);
    expect('節點 ID 不變', res.agent.id === r.id);
    await until('換對話乙 新 session', async () => { const s = await snapOf(r.id); return s?.state === 'idle' && s.sessionId && s.sessionId !== rSid; });
    expect('對話裡有換新對話的說明', (await notes(r.id)).some(t => /已換新的對話/.test(t) && t.includes(res.handoff)));
    // 第一則訊息帶著交接摘要(假後台 ECHO 會把實際送出的文字回吐成 note)
    await window.nexus.send(r.id, '接著做');
    await until('換對話乙 回覆', async () => (await notes(r.id)).some(t => t.startsWith('[echo] send:') && t.includes('接著做')));
    const sent = (await notes(r.id)).filter(t => t.startsWith('[echo] send:') && t.includes('接著做')).pop() ?? '';
    expect('新對話的第一則訊息帶著交接摘要', /主控台通知:這是一段新的對話/.test(sent) && /下一步：補交接測試/.test(sent), sent);
    await until('換對話乙 待命', idle(r.id));
    await window.nexus.send(r.id, '第二則');
    await until('第二則送出', async () => (await notes(r.id)).some(t => t.startsWith('[echo] send:') && t.includes('第二則')));
    const second = (await notes(r.id)).filter(t => t.startsWith('[echo] send:') && t.includes('第二則')).pop() ?? '';
    expect('交接摘要只帶一次', !/交接摘要/.test(second), second);
    await until('換對話乙 再次待命', idle(r.id));
    // 不寫交接摘要也可以換
    const res2 = await window.nexus.renewSession(r.id, { handoff: false });
    expect('不寫交接摘要也能換', res2.handoff === null && /沒有寫交接摘要/.test(res2.note), res2.note);
    await until('換對話乙 第三段', idle(r.id));
    // 給統計檔一點時間寫出(節流 5 秒)
    await wait(7000);
    log(`ids ${old.id} ${r.id}`);
    log(bad ? `有 ${bad} 項不符` : '腳本全部通過');
  } catch (err) {
    log('失敗', err.message);
  }
  document.title = 'QUIT';
})();
