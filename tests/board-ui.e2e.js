// 驗收:總任務白板的畫面(假資料模式,由 tests/board-ui.sh 啟動)。
// - 右側欄的「白板」分頁:等你處理的筆數、精簡清單、用卡片上的「指派 ▾」派給節點。
// - 承辦節點回合結束 → 維持進行中、卡片標「等回報」(白板 #178:假節點不會用 board_act 回報完成),按「標成待驗收」才移到「待驗收」;原地展開的退回輸入(Esc 取消、送出後回到進行中);驗收 → 完成。
// - 展開的大白板:卡片在對的欄位、卡住置頂在進行中、前置項目沒完成時上鎖、擱置收在專案底部。
// - 詳情抽屜與新增項目抽屜(從專案標題列的「+ 新增」進來會預選該專案)。
// 假節點的回合:說明裡寫〔測試執行:毫秒〕會停在執行中這麼久再完成;〔測試出錯〕會直接出錯(項目變成卡住)。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  let bad = 0;
  const ok = (cond, what, extra = '') => { if (!cond) bad++; log(cond ? '通過' : '不符', what + (cond || !extra ? '' : ` → ${String(extra).slice(0, 300)}`)); };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (what, fn, timeout = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await wait(150); } throw new Error(`等不到:${what}`); };
  const shot = async name => { document.title = `SHOT:${name}`; await wait(900); document.title = 'Entropy Nexus'; await wait(100); };
  const setVal = (el, v) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  const key = (el, k, extra = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }));
  const btn = (root, text) => [...(root ?? document).querySelectorAll('button')].find(b => b.textContent.trim().startsWith(text));
  const item = async id => (await window.nexus.boardState()).items.find(i => i.id === id);
  const card = (scope, id) => document.querySelector(`${scope} [data-item="${id}"]`);
  try {
    await window.nexus.setAutopilot(false);
    // 右側抽屜平常收合,先打開要檢查的那一種
    window.__nexusDrawer('tasks');
    localStorage.setItem('nexus.dlgHalf', '1'); // 對話縮成下半部,檢查大白板會讓出位置
    const cwd = window.__TEST_CWD__;
    const mk = (name, dir, backend = 'claude') => window.nexus.createAgent({ name, character: '', model: '', backend, cwd: `${cwd}\\${dir}`, permissionMode: 'auto' });
    const A = await mk('小白', 'anima'), B = await mk('小青', 'anima', 'codex'), C = await mk('小紫', 'nexus-ui', 'antigravity');
    await until('節點待命', async () => (await window.nexus.getSnapshot()).agents.filter(x => x.state === 'idle').length >= 3);

    const st = await until('白板上的專案', async () => { const s = await window.nexus.boardState(); return s.projects.some(p => p.name === 'anima') && s.projects.some(p => p.name === 'nexus-ui') ? s : null; });
    const pA = st.projects.find(p => p.name === 'anima'), pN = st.projects.find(p => p.name === 'nexus-ui');
    ok(pA.members.map(m => m.name).sort().join() === '小白,小青' && pN.members.map(m => m.name).join() === '小紫', '專案成員依工作目錄自動納入', JSON.stringify(st.projects.map(p => [p.name, p.members.map(m => m.name)])));

    // 白板項目:i1 等一下從畫面指派;i2 派給小青後一直在跑;i3 要等 i1 完成;i4 派出去會出錯(卡住);i5 擱置;i6 已完成
    const i1 = await window.nexus.boardCreate({ projectId: pA.id, title: '修正匯出 PSD 圖層順序錯位', body: '圖層順序要和編輯器一致。〔測試執行:1500〕', priority: 'high' });
    const i2 = await window.nexus.boardCreate({ projectId: pA.id, title: '補完立繪遮罩邊緣羽化修正', body: '〔測試執行:120000〕', assigneeId: B.id });
    const i3 = await window.nexus.boardCreate({ projectId: pA.id, title: '加上匯出進度條', priority: 'low', dependsOn: [i1.id] });
    const i4 = await window.nexus.boardCreate({ projectId: pN.id, title: '白板資料表 schema 與 API', body: '〔測試出錯〕', assigneeId: C.id });
    const i5 = await window.nexus.boardCreate({ projectId: pN.id, title: '整理舊版實驗拆層腳本' });
    await window.nexus.boardSetStatus(i5.id, 'shelved');
    const i6 = await window.nexus.boardCreate({ projectId: pN.id, title: '主控台資料庫加上白板欄位' });
    await window.nexus.boardSetStatus(i6.id, 'done');
    await until('i2 進行中、i4 卡住', async () => (await item(i2.id))?.status === 'doing' && (await item(i4.id))?.status === 'stuck', 15000);

    // 右側欄切到「白板」分頁
    const tab = await until('白板分頁', async () => document.querySelector('.bd-tab-board'));
    ok(/白板●1/.test(tab.textContent.replace(/\s/g, '')), '分頁上的等你處理筆數(卡住 1)', tab.textContent);
    tab.click();
    await until('白板清單', async () => document.querySelector('.bd-side'));
    btn(document.querySelector('.bd-filter'), '全部')?.click();
    await wait(200);
    const c1 = await until('i1 的卡片', async () => card('.bd-side', i1.id));
    ok(!!card('.bd-side', i2.id) && !!card('.bd-side', i4.id) && !card('.bd-side', i5.id) && !card('.bd-side', i6.id), '清單列出進行中的項目,不列擱置與完成');
    ok(!!card('.bd-side', i3.id)?.querySelector('.bd-lock') && btn(card('.bd-side', i3.id), '指派')?.disabled === true, '前置項目沒完成:上鎖、不能指派', card('.bd-side', i3.id)?.textContent);

    // 用卡片上的「指派 ▾」派給小白
    btn(c1, '指派')?.click();
    const pick = await until('指派選單', async () => c1.querySelector('.bd-pick'));
    const rows = [...pick.querySelectorAll('.bd-pick-row')].map(r => r.querySelector('.bd-pick-name').textContent);
    ok(rows.slice(0, 2).sort().join() === '小白,小青' && rows[2] === '小紫', '指派選單:專案成員在前,其他節點在後', rows.join());
    [...pick.querySelectorAll('.bd-pick-row')].find(r => r.textContent.includes('小白')).click();
    await until('i1 已指派給小白', async () => { const x = await item(i1.id); return x?.assigneeId === A.id && (x.status === 'assigned' || x.status === 'doing' || x.status === 'review'); }, 8000);
    ok(true, '從畫面指派成功');

    // 回合結束 → 維持進行中、等回報(白板 #178);按卡片上的「標成待驗收」→ 待驗收
    await until('i1 回合結束、等回報', async () => { const x = await item(i1.id); return x?.status === 'doing' && x.awaitingReport !== undefined; }, 30000);
    const markBtn = await until('卡片顯示「標成待驗收」', async () => btn(card('.bd-side', i1.id), '標成待驗收'), 5000);
    ok(card('.bd-side', i1.id).textContent.includes('等回報'), '回合結束的卡片標示「等回報」', card('.bd-side', i1.id).textContent);
    markBtn.click();
    await until('i1 待驗收', async () => (await item(i1.id))?.status === 'review', 8000);
    await until('卡片顯示驗收按鈕', async () => btn(card('.bd-side', i1.id), '✓ 驗收'), 5000);
    ok(/白板●2/.test(document.querySelector('.bd-tab-board').textContent.replace(/\s/g, '')), '分頁上的等你處理筆數變成 2(待驗收 + 卡住)', document.querySelector('.bd-tab-board').textContent);
    ok(card('.bd-side', i1.id).textContent.includes('回報:'), '待驗收卡片顯示回報', card('.bd-side', i1.id).textContent);
    await shot('board-side');

    // 展開大白板
    btn(document.querySelector('.bd-side .tasks-title'), '⤢')?.click();
    const full = await until('大白板', async () => document.querySelector('.bd-full'));
    const colOf = id => full.querySelector(`[data-item="${id}"]`)?.closest('[data-col]')?.getAttribute('data-col');
    ok(colOf(i1.id) === 'review' && colOf(i2.id) === 'doing' && colOf(i3.id) === 'todo' && colOf(i4.id) === 'doing', '卡片在對的欄位', JSON.stringify({ i1: colOf(i1.id), i2: colOf(i2.id), i3: colOf(i3.id), i4: colOf(i4.id) }));
    const nSec = full.querySelector(`[data-project="${CSS.escape(pN.id)}"]`);
    ok(nSec?.querySelector('[data-col="doing"] .bd-card')?.getAttribute('data-item') === i4.id && nSec.querySelector('.bd-pill.bad')?.textContent === '卡住 1', '卡住的卡片置頂在進行中,專案標題列有卡住標示');
    ok((nSec?.querySelector('.bd-shelf-bar')?.textContent ?? '').includes('擱置(1)') && !!nSec.querySelector('.bd-col-strip')?.textContent.includes('1'), '擱置收在專案底部、完成收成窄條', nSec?.textContent);
    const aSec = full.querySelector(`[data-project="${CSS.escape(pA.id)}"]`);
    ok(aSec?.querySelectorAll('.bd-proj-members .bd-hex').length === 2, '專案標題列顯示成員頭像');
    // 版面:卡片沒有超出欄位、大白板沒有蓋到右側欄
    const fr = full.getBoundingClientRect(), sr = document.querySelector('.sidebar').getBoundingClientRect();
    ok(fr.right <= sr.left + 1, '大白板沒有蓋到右側欄', JSON.stringify({ full: fr.right, side: sr.left }));
    const overflow = [...full.querySelectorAll('.bd-col')].filter(col => [...col.querySelectorAll('.bd-card')].some(c => c.getBoundingClientRect().right > col.getBoundingClientRect().right + 1));
    ok(overflow.length === 0, '卡片沒有超出欄位');
    nSec.querySelector('.bd-col-strip').click();
    await wait(200);
    ok(!!nSec.querySelector(`[data-col="done"] [data-item="${i6.id}"]`), '展開完成欄看得到完成的項目');
    nSec.querySelector('.bd-shelf-bar').click();
    await wait(200);
    ok(!!btn(nSec.querySelector(`[data-item="${i5.id}"]`), '恢復待辦'), '展開擱置看得到「恢復待辦」');
    await shot('board-full');

    // 退回:原地展開輸入,Esc 取消
    const fc1 = full.querySelector(`[data-item="${i1.id}"]`);
    btn(fc1, '✕ 退回').click();
    const input = await until('退回輸入框', async () => fc1.querySelector('.bd-reject input'));
    ok(document.activeElement === input, '退回輸入框自動取得焦點');
    setVal(input, '圖層名稱也要保留');
    await wait(150);
    await shot('board-reject');
    key(input, 'Escape');
    await wait(200);
    ok(!fc1.querySelector('.bd-reject') && !!document.querySelector('.bd-full'), 'Esc 只取消退回輸入,不關大白板');
    // 再按一次退回並送出:回到承辦節點,做完又回到待驗收
    btn(fc1, '✕ 退回').click();
    const input2 = await until('退回輸入框', async () => full.querySelector(`[data-item="${i1.id}"] .bd-reject input`));
    setVal(input2, '圖層名稱也要保留');
    await wait(100);
    key(input2, 'Enter');
    await until('退回後重新派出', async () => { const x = await item(i1.id); return x && (x.status === 'assigned' || x.status === 'doing') && x.lastReport.startsWith('退回意見'); }, 8000);
    ok(true, '送出退回:項目回到承辦節點');
    await until('退回後回合結束、等回報', async () => { const x = await item(i1.id); return x?.status === 'doing' && x.awaitingReport !== undefined; }, 30000);
    await window.nexus.boardSetStatus(i1.id, 'review');
    await until('退回後再次待驗收', async () => (await item(i1.id))?.status === 'review', 8000);
    const fc1b = await until('待驗收卡片', async () => full.querySelector(`[data-col="review"] [data-item="${i1.id}"]`), 5000);
    btn(fc1b, '✓ 驗收').click();
    await until('驗收完成', async () => (await item(i1.id))?.status === 'done', 8000);
    await wait(300);
    ok(!full.querySelector(`[data-col="review"] [data-item="${i1.id}"]`) && document.querySelector('.bd-top .bd-badge')?.textContent === '1' && !document.querySelector('.bd-side'), '驗收後卡片離開待驗收,等你處理的筆數回到 1');
    ok(!!card('.bd-full', i3.id) && !card('.bd-full', i3.id).querySelector('.bd-lock'), '前置項目完成後解鎖');

    // 詳情抽屜
    full.querySelector(`[data-item="${i2.id}"]`).click();
    const drawer = await until('詳情抽屜', async () => document.querySelector('.bd-drawer:not(.bd-new)'));
    ok(drawer.querySelector('.bd-field input')?.value === i2.title && drawer.querySelectorAll('.bd-timeline li').length >= 3, '詳情顯示標題與進度紀錄', drawer.textContent);
    ok(drawer.querySelector('.bd-del')?.disabled === true, '進行中的項目不能刪除');
    await shot('board-detail');
    // 改優先度
    btn(drawer.querySelector('.bd-seg'), '▲高').click();
    await until('優先度改成高', async () => (await item(i2.id))?.priority === 'high', 5000);
    ok(true, '詳情裡改優先度');
    key(document.body, 'Escape');
    await wait(250);
    ok(!document.querySelector('.bd-drawer') && !!document.querySelector('.bd-full'), 'Esc 先關抽屜,大白板還在');

    // 新增項目:從 anima 標題列的「+ 新增」進來,預選 anima
    btn(aSec.querySelector('.bd-proj-head'), '+ 新增').click();
    const nd = await until('新增抽屜', async () => document.querySelector('.bd-drawer.bd-new'));
    ok(nd.querySelector('select').value === pA.id, '從專案標題列進來時預選該專案');
    setVal(nd.querySelector('input'), '實作眨眼與嘴型權重曲線');
    setVal(nd.querySelector('textarea'), '參數插值要平滑,附單元測試。');
    await wait(200);
    await shot('board-new');
    key(nd.querySelector('textarea'), 'Enter', { ctrlKey: true });
    const created = await until('新項目', async () => (await window.nexus.boardState()).items.find(i => i.title === '實作眨眼與嘴型權重曲線'), 5000);
    // 主行程建好項目之後,畫面要等回應回來才關抽屜:慢的機器上要等一下
    await until('抽屜關閉', async () => !document.querySelector('.bd-drawer'), 5000).catch(() => null);
    ok(created.projectId === pA.id && created.status === 'todo' && !document.querySelector('.bd-drawer'), 'Ctrl+Enter 上白板並關閉抽屜');
    await until('新卡片出現在待辦', async () => aSec.querySelector(`[data-col="todo"] [data-item="${created.id}"]`), 5000);
    ok(true, '新卡片出現在待辦欄');

    // 任務 ↗:打開承辦節點的對話視窗;大白板讓出下方
    const link = full.querySelector(`[data-item="${i2.id}"] .bd-link`);
    link?.click();
    await until('對話視窗', async () => document.querySelector('.dialog'), 5000);
    const dr = document.querySelector('.dialog').getBoundingClientRect(), fr2 = document.querySelector('.bd-full').getBoundingClientRect();
    ok(document.querySelector('.dialog').textContent.includes('小青') && fr2.bottom <= dr.top + 1, '「任務 ↗」打開承辦節點的對話視窗,大白板讓出下方', JSON.stringify({ board: fr2.bottom, dialog: dr.top }));
    await shot('board-dialog');
    key(document.body, 'Escape');
    await wait(200);
    key(document.body, 'Escape');
    await wait(200);
    ok(!document.querySelector('.dialog') && !document.querySelector('.bd-full'), 'Esc 依序關掉對話視窗與大白板');

    await window.nexus.interrupt(B.id).catch(() => {});
    log(bad ? `有 ${bad} 項不符` : '全部通過');
  } catch (err) {
    log('失敗', err.stack ?? err.message);
  }
  await wait(300);
  document.title = 'QUIT';
})();
