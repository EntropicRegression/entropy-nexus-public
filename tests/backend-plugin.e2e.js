// 驗收:後台插件(2.0 白板 #249)。由 tests/backend-plugin.sh 啟動。
// window.__TEST_IMAGE__:「fake」(假資料模式,走設定畫面新增、修改、移除)或「real,<暗號>」(真正的 CLI:啟動前預先放好的 agy-acp 後台跑一個回合)。
// 兩種模式都先檢查:啟動前放在 backends 資料夾的描述檔有載入、內建三家的名稱與顏色不變。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (what, fn, timeout = 30000) => { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await wait(200); } throw new Error(`等不到:${what}`); };
  let bad = 0;
  const expect = (label, ok, detail = '') => { if (!ok) bad++; log(`${ok ? '通過' : '不符'}:${label}${detail ? ` → ${String(detail).slice(0, 300)}` : ''}`); };
  const clean = e => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const $ = (s, root = document) => root.querySelector(s);
  const caps = async () => (await window.nexus.getSnapshot()).capabilities;
  const capOf = async id => (await caps()).find(c => c.backend === id);
  const snapOf = async id => (await window.nexus.getSnapshot()).agents.find(x => x.id === id);
  const setVal = (el, v) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const rgb = hex => `rgb(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)})`;
  /** 頂部後台清單的色點(主行程附上的名稱與顏色,畫面登記後才畫得出來)。 */
  const chip = label => [...document.querySelectorAll('.chip')].find(c => c.textContent.includes(label));
  const [mode, code = ''] = String(window.__TEST_IMAGE__ ?? 'fake').split(',');
  const cwd = String(window.__TEST_CWD__);
  let sid = '';
  try {
    await window.nexus.setAutopilot(false);
    // ---- 內建三家不變
    const builtin = { claude: ['Claude Code', '#b48cff'], codex: ['Codex', '#5ce0a0'], antigravity: ['Antigravity', '#5cb8ff'] };
    for (const [id, [label, color]] of Object.entries(builtin)) {
      const c = await until(`${id} 的能力`, () => capOf(id));
      expect(`內建 ${id} 的名稱與顏色不變`, c.label === label && c.color === color && !c.custom, JSON.stringify([c.label, c.color, c.custom]));
    }
    // ---- 啟動前放好的描述檔
    const pre = mode === 'real' ? 'agy-acp' : 'preseed-acp';
    // 自訂後台在背景探測:等探測結果(不是「正在確認」)
    const pc = await until('預先放好的後台探測完成', async () => { const c = await capOf(pre); return c && !/正在確認/.test(c.note) ? c : null; }, 60000);
    expect('啟動前放在資料夾的後台有載入', pc.custom === true && pc.label && /^#[0-9a-f]{6}$/.test(pc.color), JSON.stringify(pc));
    const list = await window.nexus.backendList();
    expect('設定清單列出預先放好的後台', list.items.some(b => b.id === pre), JSON.stringify(list.items.map(b => b.id)));
    await until('頂部清單出現預先放好的後台', () => chip(pc.label));
    expect('頂部清單的色點用插件的外框顏色', chip(pc.label).querySelector('i')?.style.background === rgb(pc.color), chip(pc.label)?.querySelector('i')?.style.background);

    if (mode === 'real') {
      expect('真正的 CLI 可以用 ACP 啟動', pc.available && !pc.simulated, pc.note);
      const a = await window.nexus.createAgent({ name: 'ACP 實測', character: '', model: '', backend: pre, cwd, permissionMode: 'auto' });
      await until('節點待命', async () => ['idle', 'error'].includes((await snapOf(a.id))?.state), 180000);
      await window.nexus.send(a.id, `這是主控台的連線測試。不要使用任何工具,只回覆這一行:${code}`);
      await until('回合開始', async () => ['planning', 'working'].includes((await snapOf(a.id))?.state), 60000).catch(() => null);
      let calm = 0;
      await until('回合結束', async () => { const s = await snapOf(a.id); calm = ['idle', 'error', 'lost'].includes(s?.state) ? calm + 1 : 0; return calm >= 15; }, 300000);
      const s = await snapOf(a.id);
      sid = s.sessionId ?? '';
      const hist = await window.nexus.getHistory(a.id);
      const reply = hist.filter(e => e.type === 'message' && e.role === 'agent').map(e => e.text).join('\n');
      const errs = hist.filter(e => e.type === 'error').map(e => String(e.message).slice(0, 200));
      expect('回合結束在待命', s.state === 'idle', `${s.state} ${JSON.stringify(errs)}`);
      expect('回覆帶著暗號', reply.includes(code), reply.slice(0, 300));
      expect('有 session', !!sid);
      const tasks = (await window.nexus.getSnapshot()).tasks.filter(t => t.agentId === a.id);
      expect('任務記成完成', tasks.some(t => t.status === 'done'), JSON.stringify(tasks.map(t => t.status)));
      let blocked = '';
      try { await window.nexus.backendRemove(pre); } catch (e) { blocked = clean(e); }
      expect('有節點在用時不能移除後台', /還有節點在用/.test(blocked), blocked);
      const rm = await window.nexus.removeAgentArchived(a.id, 'stats', false);
      log('RESULT', JSON.stringify({ sessionId: sid, note: rm.note.slice(0, 120) }));
    } else {
      // ---- 設定畫面:新增
      // 後台設定在「⚙ 設定 → 整合與後台」
      $('.topbar .settings-btn').click();
      (await until('設定抽屜', () => $('.settings-drawer [data-tab="integ"]'))).click();
      const panel = await until('後台設定區', () => $('.backends-panel'));
      $('.bk-add', panel).click();
      await until('表單', () => $('.bk-form', panel));
      setVal($('.bk-id', panel), 'Bad ID');
      await until('ID 格式提示', () => [...panel.querySelectorAll('.warn')].some(p => /後台ID 只能/.test(p.textContent)));
      expect('ID 不合格時不能儲存', $('.bk-save', panel).disabled);
      setVal($('.bk-id', panel), 'test-acp');
      setVal($('.bk-label', panel), '測試後台');
      const swatches = [...panel.querySelectorAll('.bk-swatch')];
      expect('有預設色盤', swatches.length >= 6, swatches.length);
      const color = swatches[1].title;
      swatches[1].click();
      await until('選到顏色', () => $('.bk-hex', panel)?.textContent === color && swatches[1].classList.contains('on'));
      setVal($('.bk-bin', panel), 'node');
      setVal($('.bk-args', panel), 'fake-acp.js\n--stdio');
      await until('指令預覽', () => $('.bk-form code', panel)?.textContent === 'node fake-acp.js --stdio');
      $('.bk-test', panel).click();
      await until('試啟動結果', () => /可以啟動/.test($('.bk-msg', panel)?.textContent ?? ''));
      $('.bk-save', panel).click();
      await until('清單出現新後台', () => panel.querySelector('li[data-backend="test-acp"]'));
      const tc = await until('新後台的能力', () => capOf('test-acp'));
      expect('新後台的名稱、顏色', tc.label === '測試後台' && tc.color === color && tc.custom === true, JSON.stringify(tc));
      await until('頂部清單出現新後台', () => chip('測試後台'));
      expect('頂部色點是選的顏色', chip('測試後台').querySelector('i').style.background === rgb(color));
      // ---- 擋下不合格的設定
      let err = '';
      try { await window.nexus.backendSave({ ...(await window.nexus.backendList()).items[0], id: 'claude' }); } catch (e) { err = clean(e); }
      expect('不能用內建的 ID', /已經有人用/.test(err), err);
      err = '';
      try { await window.nexus.backendSave({ id: 'test-acp', label: 'x', color: '#123456', bin: 'node', args: [], env: {}, modes: {}, defaultModel: '' }); } catch (e) { err = clean(e); }
      expect('不能新增重複的 ID', /已經有人用/.test(err), err);
      err = '';
      try { await window.nexus.backendSave({ id: 'renamed', label: 'x', color: '#123456', bin: 'node', args: [], env: {}, modes: {}, defaultModel: '' }, 'test-acp'); } catch (e) { err = clean(e); }
      expect('ID 建立後不能改', /不能改/.test(err), err);
      // ---- 用新後台建立節點、送一句
      const a = await window.nexus.createAgent({ name: '插件甲', character: '', model: '', backend: 'test-acp', cwd, permissionMode: 'auto' });
      await until('插件甲 待命', async () => (await snapOf(a.id))?.state === 'idle');
      await window.nexus.send(a.id, '你好');
      await until('回合結束', async () => (await window.nexus.getSnapshot()).tasks.some(t => t.agentId === a.id && t.endedAt), 90000);
      expect('節點記著自訂後台', (await snapOf(a.id)).backend === 'test-acp');
      // ---- 修改顏色:頂部色點跟著換
      const cur = (await window.nexus.backendList()).items.find(b => b.id === 'test-acp');
      await window.nexus.backendSave({ ...cur, color: '#123456', label: '測試後台二' }, 'test-acp');
      await until('改名後的色點', () => chip('測試後台二'));
      expect('修改後頂部色點換成新顏色', chip('測試後台二').querySelector('i').style.background === rgb('#123456'));
      // ---- 有節點在用時不能移除;終止節點後才能移除
      err = '';
      try { await window.nexus.backendRemove('test-acp'); } catch (e) { err = clean(e); }
      expect('有節點在用時不能移除', /還有節點在用/.test(err) && err.includes('插件甲'), err);
      await window.nexus.removeAgent(a.id);
      await until('插件甲 離開面板', async () => !(await snapOf(a.id)));
      const after = await window.nexus.backendRemove('test-acp');
      expect('移除後設定清單沒有它', !after.items.some(b => b.id === 'test-acp'));
      await until('能力清單拿掉它', async () => !(await capOf('test-acp')));
      await until('頂部清單拿掉它', () => !chip('測試後台二'));
      expect('內建三家還在', (await caps()).filter(c => ['claude', 'codex', 'antigravity'].includes(c.backend)).length === 3);
    }
    log(bad ? `有 ${bad} 項不符` : '全部通過');
  } catch (err) {
    log('失敗', err.stack ?? err.message);
    if (mode === 'real') log('RESULT', JSON.stringify({ sessionId: sid }));
  }
  document.title = 'QUIT';
})();
