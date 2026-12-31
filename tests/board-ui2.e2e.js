// 驗收:總任務白板第二階段的畫面(假資料模式,由 tests/board-ui2.sh 啟動)。
// 假資料的總管不會呼叫 MCP 工具,總管與節點的操作改用只在測試模式才有的 window.nexus.boardTest(src/main/index.ts)。
// - 提議卡:虛線橘框、置頂在待辦、「X 提議」,「✓ 上白板」「✕ 婉拒」;詳情抽屜也有。
// - 總管建議卡:排在已指派欄頂端,「總管 建議 → X」與理由,「▶ 派出」「換人 ▾」「略過」。
// - 專案標題列:管理模式切換、暫停與橫幅(手動、自動暫停原因)、進行 n/上限、成員 [+] 的加入與移出。
// - 總管派/總管驗小標;大白板工具列的「總管可以喚醒/休眠節點」與「恢復通知總管」。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  let bad = 0;
  const ok = (cond, what, extra = '') => { if (!cond) bad++; log(cond ? '通過' : '不符', what + (cond || !extra ? '' : ` → ${String(extra).slice(0, 300)}`)); };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (what, fn, timeout = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await wait(150); } throw new Error(`等不到:${what}`); };
  // 白板 #178:回合結束只會變成「進行中 · 等回報」(假節點不會用 board_act 回報完成);要待驗收就手動標
  const ended = async (what, id) => until(what, async () => { const i = (await window.nexus.boardState()).items.find(x => x.id === id); return i?.status === 'doing' && i.awaitingReport !== undefined; }, 30000);
  const markReview = async (what, id) => { await ended(`${what}:回合結束`, id); await window.nexus.boardSetStatus(id, 'review'); };
  // 先等開啟動畫(大白板、抽屜約 0.2 秒)跑完再截圖
  const shot = async name => { await wait(400); document.title = `SHOT:${name}`; await wait(900); document.title = 'Entropy Nexus'; await wait(100); };
  const btn = (root, text) => root && [...root.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(text));
  const st = () => window.nexus.boardState();
  const item = async id => (await st()).items.find(i => i.id === id);
  const proj = async id => (await st()).projects.find(p => p.id === id);
  const T = window.nexus.boardTest;
  try {
    ok(typeof T === 'function', '測試模式有 boardTest');
    await window.nexus.setAutopilot(false);
    // 右側抽屜平常收合,先打開要檢查的那一種
    window.__nexusDrawer('tasks');
    const cwd = window.__TEST_CWD__;
    const mk = (name, dir, backend = 'claude') => window.nexus.createAgent({ name, character: '', model: '', backend, cwd: `${cwd}\\${dir}`, permissionMode: 'auto' });
    const H = await mk('Hestia', 'command'), A = await mk('Imare', 'anima'), B = await mk('Hagemi', 'anima', 'codex'), C = await mk('Calliope', 'nexus-ui', 'antigravity');
    await until('節點待命', async () => (await window.nexus.getSnapshot()).agents.filter(x => x.state === 'idle').length >= 4);
    const s0 = await until('專案', async () => { const s = await st(); return s.projects.some(p => p.name === 'anima') && s.projects.some(p => p.name === 'nexus-ui') ? s : null; });
    const pA = s0.projects.find(p => p.name === 'anima');
    const chief = { actorId: H.id, actorName: 'Hestia' };

    // 使用者管理(預設):總管新增 → 提議;節點提議;總管分派 → 建議
    const P1 = await T('chiefCreate', { ...chief, input: { projectId: pA.id, title: '補上匯出失敗的錯誤提示', priority: 'high' } });
    const P2 = await T('chiefCreate', { ...chief, input: { projectId: pA.id, title: '把舊的拆層腳本改成可重用的模組' } });
    ok(!!P1.proposal && !!P2.proposal, '使用者管理時總管新增的是提議');
    // 一般節點發布:兩種模式都直接上白板(不是提議)
    const N1 = await T('nodeCreate', { actorId: A.id, actorName: 'Imare', input: { projectId: pA.id, title: '節點自己發布的待辦' } });
    ok(!N1.proposal && N1.status === 'todo' && N1.createdBy?.name === 'Imare', '一般節點發布的待辦直接上白板', JSON.stringify({ proposal: N1.proposal, status: N1.status }));
    const S1 = await window.nexus.boardCreate({ projectId: pA.id, title: '補完立繪遮罩邊緣羽化修正', body: '〔測試執行:90000〕' });
    const S2 = await window.nexus.boardCreate({ projectId: pA.id, title: '實作眨眼與嘴型權重曲線', body: '〔測試執行:90000〕', priority: 'low' });
    const S3 = await window.nexus.boardCreate({ projectId: pA.id, title: '整理參數命名' });
    await T('chiefAssign', { ...chief, id: S1.id, agentId: A.id, reason: 'Imare 剛完成上一輪,而且熟悉遮罩這塊' });
    await T('chiefAssign', { ...chief, id: S2.id, agentId: A.id, reason: '同一個模組' });
    await T('chiefAssign', { ...chief, id: S3.id, agentId: B.id, reason: '' });
    ok((await item(S1.id)).suggestion?.agentId === A.id && (await item(S1.id)).status === 'todo', '使用者管理時總管分派變成建議(狀態仍是待辦)');

    // 右側欄「待處理」:提議與建議都在,附主要按鈕
    const tab = await until('白板分頁', async () => document.querySelector('.bd-tab-board'));
    ok(/白板●5/.test(tab.textContent.replace(/\s/g, '')), '等你處理的筆數包含提議與建議(5)', tab.textContent);
    tab.click();
    await until('白板清單', async () => document.querySelector('.bd-side'));
    btn(document.querySelector('.bd-filter'), '待處理').click();
    await wait(300);
    const side = id => document.querySelector(`.bd-side [data-item="${id}"]`);
    ok(!!btn(side(P1.id), '✓ 上白板') && !!btn(side(P2.id), '✕ 婉拒') && !!btn(side(S1.id), '▶ 派出') && !!btn(side(S3.id), '略過'), '待處理清單列出提議與建議,附主要按鈕');
    ok(!btn(side(P1.id), '指派'), '提議不能指派(沒有指派按鈕)');
    await shot('board2-side');

    // 大白板:提議置頂在待辦、建議在已指派欄頂端
    btn(document.querySelector('.bd-side .tasks-title'), '⤢').click();
    const full = await until('大白板', async () => document.querySelector('.bd-full'));
    const sec = () => full.querySelector(`[data-project="${CSS.escape(pA.id)}"]`);
    const colOf = id => full.querySelector(`[data-item="${id}"]`)?.closest('[data-col]')?.getAttribute('data-col');
    const firstIn = col => sec().querySelector(`[data-col="${col}"] .bd-card`)?.getAttribute('data-item');
    ok(colOf(P1.id) === 'todo' && colOf(P2.id) === 'todo' && [P1.id, P2.id].includes(firstIn('todo')), '提議置頂在待辦', JSON.stringify({ p1: colOf(P1.id), first: firstIn('todo') }));
    ok(colOf(S1.id) === 'assigned' && colOf(S3.id) === 'assigned', '總管建議移到已指派欄', JSON.stringify({ s1: colOf(S1.id), s3: colOf(S3.id) }));
    const p1c = full.querySelector(`[data-item="${P1.id}"]`);
    ok(p1c.classList.contains('proposal') && getComputedStyle(p1c).borderTopStyle === 'dashed' && p1c.querySelector('.bd-proposal-by')?.textContent.includes('Hestia'), '提議卡:虛線框、標示 Hestia 提議', p1c.textContent);
    const s1c = full.querySelector(`[data-item="${S1.id}"]`);
    const sg = s1c.querySelector('.bd-suggest')?.textContent ?? '';
    ok(sg.includes('Hestia') && sg.includes('建議 →') && sg.includes('Imare') && sg.includes('待命') && sg.includes('熟悉遮罩'), '建議卡:總管 建議 → 承辦(狀態)與理由', sg);
    await shot('board2-full');

    // 提議:上白板、婉拒
    btn(p1c, '✓ 上白板').click();
    await until('P1 上白板', async () => { const x = await item(P1.id); return x && !x.proposal; }, 5000);
    btn(full.querySelector(`[data-item="${P2.id}"]`), '✕ 婉拒').click();
    await until('P2 婉拒', async () => !(await item(P2.id)), 5000);
    await wait(300);
    ok(colOf(P1.id) === 'todo' && !full.querySelector(`[data-item="${P1.id}"]`).classList.contains('proposal') && !full.querySelector(`[data-item="${P2.id}"]`), '上白板後變成一般待辦卡;婉拒後從白板消失');

    // 建議:派出、換人、略過
    btn(full.querySelector(`[data-item="${S1.id}"]`), '▶ 派出').click();
    await until('S1 派給 Imare', async () => { const x = await item(S1.id); return x.assigneeId === A.id && !x.suggestion && (x.status === 'assigned' || x.status === 'doing'); }, 5000);
    ok(true, '「▶ 派出」照建議派給 Imare');
    const s2c = full.querySelector(`[data-item="${S2.id}"]`);
    btn(s2c, '換人').click();
    const pick = await until('換人選單', async () => s2c.querySelector('.bd-pick'));
    [...pick.querySelectorAll('.bd-pick-row')].find(r => r.textContent.includes('Hagemi')).click();
    await until('S2 改派 Hagemi', async () => { const x = await item(S2.id); return x.assigneeId === B.id && !x.suggestion; }, 5000);
    ok(true, '「換人 ▾」改派給 Hagemi');
    btn(full.querySelector(`[data-item="${S3.id}"]`), '略過').click();
    await until('S3 略過', async () => { const x = await item(S3.id); return x && !x.suggestion && x.status === 'todo'; }, 5000);
    await wait(300);
    ok(colOf(S3.id) === 'todo', '「略過」後回到待辦欄');
    ok(!full.querySelector(`[data-item="${S1.id}"] .bd-chief-tag`), '使用者按派出的卡片沒有「總管派」');

    // 進行 n/上限:S1、S2 都在跑 → 2/4;上限改 2 → 已滿(橘)
    await until('兩項進行中', async () => (await st()).items.filter(i => i.projectId === pA.id && (i.status === 'assigned' || i.status === 'doing')).length === 2, 10000);
    await wait(300);
    const load = () => sec().querySelector('.bd-pill.load');
    ok(load()?.textContent === '進行 2/4' && !load().classList.contains('full'), '進行上限徽章 2/4', load()?.textContent);
    await window.nexus.boardSetProject(pA.id, { limit: 2 });
    await until('上限 2', async () => load()?.textContent === '進行 2/2', 5000);
    ok(load().classList.contains('full'), '達到上限時徽章變橘');
    await window.nexus.boardSetProject(pA.id, { limit: 4 });

    // 管理模式:切到共同管理
    btn(sec().querySelector('.bd-mode'), '共同管理').click();
    await until('共同管理', async () => (await proj(pA.id)).mode === 'shared', 5000);
    await wait(200);
    ok(sec().querySelector('.bd-mode .m-shared').classList.contains('on') && !sec().querySelector('.bd-mode .m-user').classList.contains('on'), '管理模式切到共同管理(綠)');
    // 共同管理:總管直接派 → 總管派;做完後總管驗收 → 總管驗
    const K = await window.nexus.boardCreate({ projectId: pA.id, title: '修正匯出 PSD 圖層順序錯位', body: '〔測試執行:1500〕' });
    // 總管只能派給專案成員:Calliope 不在 anima 裡先被擋下,加成手動成員後才能派(派完還原成員設定)
    const notMember = await T('chiefAssign', { ...chief, id: K.id, agentId: C.id, reason: 'Calliope 有空' }).then(() => '', e => String(e?.message ?? e));
    ok(/不是這個專案的成員/.test(notMember), '總管不能派給非成員', notMember);
    const before = await proj(pA.id);
    await window.nexus.boardSetProject(pA.id, { addMembers: [...before.addMembers, C.id] });
    await T('chiefAssign', { ...chief, id: K.id, agentId: C.id, reason: 'Calliope 有空' });
    await window.nexus.boardSetProject(pA.id, { addMembers: before.addMembers });
    const tagged = await until('總管派小標', async () => full.querySelector(`[data-item="${K.id}"] .bd-chief-tag`), 5000).catch(() => null);
    ok(tagged?.textContent === '總管派', '共同管理時總管直接派出,卡片有「總管派」');
    await shot('board2-shared');
    await markReview('K', K.id);
    await until('K 待驗收', async () => (await item(K.id)).status === 'review', 5000);
    await T('chiefAccept', { ...chief, id: K.id });
    await until('K 完成', async () => (await item(K.id)).status === 'done', 5000);
    sec().querySelector('.bd-col-strip')?.click();
    const doneTag = await until('總管驗小標', async () => sec().querySelector(`[data-col="done"] [data-item="${K.id}"] .bd-chief-tag`), 5000).catch(() => null);
    ok(doneTag?.textContent === '總管驗', '總管驗收的完成卡有「總管驗」');
    btn(sec().querySelector('.bd-mode'), '使用者管理').click();
    await until('使用者管理', async () => (await proj(pA.id)).mode === 'user', 5000);

    // 暫停:手動 → 橫幅 → 恢復運作
    btn(sec().querySelector('.bd-proj-head'), '⏸ 暫停').click();
    const banner = await until('暫停橫幅', async () => sec().querySelector('.bd-banner'), 5000);
    ok(banner.textContent.includes('本專案白板已暫停') && !banner.classList.contains('auto') && !!btn(sec().querySelector('.bd-proj-head'), '▶ 已暫停'), '手動暫停:橫幅與「▶ 已暫停」');
    await shot('board2-paused');
    btn(banner, '恢復運作').click();
    await until('恢復', async () => !sec().querySelector('.bd-banner') && !(await proj(pA.id)).paused, 5000);
    ok(true, '「恢復運作」解除暫停');
    // 自動暫停(防呆):顯示原因
    await window.nexus.boardSetProject(pA.id, { paused: true, pauseReason: `項目 #${S3.seq}「整理參數命名」已經派過 3 次` });
    const auto = await until('自動暫停橫幅', async () => sec().querySelector('.bd-banner.auto'), 5000);
    ok(auto.textContent.includes('已自動暫停') && auto.textContent.includes('已經派過 3 次'), '自動暫停橫幅寫出原因', auto.textContent);
    await shot('board2-autopause');
    btn(auto, '恢復運作').click();
    await until('恢復', async () => !(await proj(pA.id)).paused, 5000);

    // 成員 [+]:Imare 是自動成員,取消就移出;Hestia 不是成員,勾選就加入
    sec().querySelector('.bd-members-btn').click();
    const panel = await until('成員面板', async () => sec().querySelector('.bd-members'), 5000);
    const row = id => panel.querySelector(`[data-agent="${id}"]`);
    ok(row(A.id)?.querySelector('em')?.textContent === '自動' && row(A.id).querySelector('input').checked && !row(H.id).querySelector('input').checked && !row(H.id).querySelector('em'), '成員面板:自動成員已勾選並標「自動」,其他節點未勾選');
    row(H.id).querySelector('input').click();
    await until('Hestia 加入', async () => { const p = await proj(pA.id); return p.addMembers.includes(H.id) && p.members.some(m => m.id === H.id && m.source === 'manual'); }, 5000);
    await until('畫面顯示 Hestia 已加入', async () => row(H.id)?.querySelector('input').checked, 5000);
    row(A.id).querySelector('input').click();
    await until('Imare 移出', async () => { const p = await proj(pA.id); return p.removeMembers.includes(A.id) && !p.members.some(m => m.id === A.id); }, 5000);
    await wait(300);
    ok(sec().querySelectorAll('.bd-proj-members .bd-hex').length === 2 && !!row(A.id).querySelector('em') && !row(A.id).querySelector('input').checked, '手動加入 Hestia、移出 Imare(仍標「自動」可以再勾回)');
    await shot('board2-members');
    row(A.id).querySelector('input').click();
    await until('Imare 回來', async () => { const p = await proj(pA.id); return !p.removeMembers.includes(A.id) && p.members.some(m => m.id === A.id); }, 5000);
    ok(true, '再勾回自動成員');
    btn(panel, '✕').click();

    // 專案的「⋯」選單(白板 #251):有沒完成的項目時「關閉專案」不能按,並寫出原因;鍵盤焦點在選項上,Esc 只關選單
    sec().querySelector('.bd-proj-more').click();
    const pm = await until('專案選單', async () => document.querySelector('.bd-proj-menu'), 5000);
    await wait(200);
    const closeBtn = pm.querySelector('[data-close-project]');
    ok(!!closeBtn && closeBtn.getAttribute('role') === 'menuitem' && closeBtn.disabled && (pm.querySelector('.bd-close-why')?.textContent ?? '').includes('沒完成') && closeBtn.title.includes('沒完成'), '專案「⋯」選單有「關閉專案」,有未完成項目時停用並寫出原因', pm.textContent);
    ok(document.activeElement === pm, '只有停用的選項時焦點在選單本身', document.activeElement?.className);
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(300);
    ok(!document.querySelector('.bd-proj-menu') && !!document.querySelector('.bd-full') && document.activeElement === sec().querySelector('.bd-proj-more'), 'Esc 關專案選單,大白板還在,焦點回到「⋯」');

    // 全域選項
    // 全域選項收在工具列的「⚙ 白板設定」
    btn(full.querySelector('.bd-toolbar'), '⚙ 白板設定').click();
    const optBox = await until('總管權限選項', async () => document.querySelector('.bd-opts-pop .bd-option input'), 5000);
    ok(optBox.checked === true, '「總管可以喚醒/休眠節點」預設開啟');
    optBox.click();
    await until('關閉總管權限', async () => (await window.nexus.boardOptions()).chiefPower === false, 5000);
    await until('勾選框跟著取消', async () => document.querySelector('.bd-opts-pop .bd-option input')?.checked === false, 5000);
    ok(true, '關閉「總管可以喚醒/休眠節點」');
    document.querySelector('.bd-opts-pop .bd-option input').click();
    await until('開啟總管權限', async () => (await window.nexus.boardOptions()).chiefPower === true, 5000);
    await T('silenceNotify', {});
    btn(full.querySelector('.bd-toolbar'), '✕').click();
    await wait(200);
    document.querySelector('.bd-top').click();
    const notice = await until('通知總管已暫停', async () => document.querySelector('.bd-full .bd-silenced'), 5000);
    ok(notice.textContent.includes('通知總管已暫停'), '重新打開大白板時讀到「通知總管已暫停」');
    await shot('board2-options');
    btn(notice, '恢復通知總管').click();
    await until('恢復通知', async () => !document.querySelector('.bd-full .bd-silenced') && !(await window.nexus.boardOptions()).notifySilenced, 5000);
    ok(true, '「恢復通知總管」');

    // 詳情抽屜:提議與建議的按鈕
    const P3 = await T('chiefCreate', { ...chief, input: { projectId: pA.id, title: '匯出時顯示進度條', body: '大檔案匯出要看得到進度。' } });
    const pc = await until('P3 卡片', async () => document.querySelector(`.bd-full [data-item="${P3.id}"]`), 5000);
    pc.click();
    const dr = await until('詳情抽屜', async () => document.querySelector('.bd-drawer.proposal'), 5000);
    ok(!!btn(dr.querySelector('.bd-drawer-pending'), '✓ 上白板') && !!btn(dr.querySelector('.bd-drawer-pending'), '✕ 婉拒') && !btn(dr, '指派') && !btn(dr, '標成完成'), '提議的詳情:上白板、婉拒,沒有指派與標成完成');
    await shot('board2-detail-proposal');
    btn(dr.querySelector('.bd-drawer-pending'), '✓ 上白板').click();
    await until('P3 上白板', async () => !(await item(P3.id)).proposal, 5000);
    await T('chiefAssign', { ...chief, id: P3.id, agentId: B.id, reason: 'Hagemi 熟悉匯出流程' });
    const dr2 = await until('建議的詳情', async () => document.querySelector('.bd-drawer.suggest'), 5000);
    ok(dr2.querySelector('.bd-suggest')?.textContent.includes('Hagemi') && !!btn(dr2, '▶ 派出') && !!btn(dr2, '略過'), '建議的詳情:建議內容與派出、略過', dr2.textContent);
    await shot('board2-detail-suggest');
    btn(dr2, '略過').click();
    await until('P3 略過', async () => !(await item(P3.id)).suggestion, 5000);

    // 派給休眠節點自動喚醒(白板 #128):醒來後佇列裡的交辦自動送出;鎖定休眠時不喚醒,項目寫原因
    const D = await mk('Thalia', 'nexus-ui');
    const agentOf = async id => (await window.nexus.getSnapshot()).agents.find(x => x.id === id);
    await until('Thalia 待命', async () => (await agentOf(D.id))?.state === 'idle');
    await window.nexus.sleep(D.id);
    await until('Thalia 休眠', async () => (await agentOf(D.id))?.state === 'sleeping');
    const pB = (await st()).projects.find(p => p.name === 'nexus-ui');
    const W1 = await window.nexus.boardCreate({ projectId: pB.id, title: '派給休眠節點會自動喚醒' });
    await window.nexus.boardAssign(W1.id, D.id);
    const w1 = await item(W1.id);
    ok(w1.log.some(l => /已自動喚醒/.test(l.text)), '派給休眠節點:項目紀錄寫「已自動喚醒」', JSON.stringify(w1.log.map(l => l.text)));
    await until('Thalia 醒來開工', async () => { const i = await item(W1.id); return i.status === 'doing'; });
    ok(true, '休眠節點醒來後自動開工');
    await ended('W1 結束', W1.id);
    await until('Thalia 待命(W1 後)', async () => (await agentOf(D.id))?.state === 'idle');
    await window.nexus.updateAgent(D.id, { sleepLock: true });
    ok((await agentOf(D.id))?.sleepLock === true, '節點設定可以鎖定休眠');
    await window.nexus.sleep(D.id);
    await until('Thalia 再次休眠', async () => (await agentOf(D.id))?.state === 'sleeping');
    const W2 = await window.nexus.boardCreate({ projectId: pB.id, title: '鎖定休眠時不喚醒' });
    await window.nexus.boardAssign(W2.id, D.id);
    await wait(1500);
    const w2 = await item(W2.id);
    ok((await agentOf(D.id))?.state === 'sleeping' && w2.status === 'assigned', '鎖定休眠的節點不會被喚醒,項目維持已指派', JSON.stringify({ state: (await agentOf(D.id))?.state, status: w2.status }));
    ok(/沒有自動喚醒:使用者鎖定了這個節點的休眠/.test(w2.lastReport), '項目寫明沒有喚醒的原因', w2.lastReport);
    await window.nexus.boardSetStatus(W2.id, 'shelved');

    // 解鎖後自動派出(白板 #135):共同管理的專案,B 依賴 A、預定承辦 Calliope 並開啟自動派出(在詳情抽屜設定);A 驗收完成 → B 自動派給 Calliope
    await window.nexus.boardSetProject(pB.id, { mode: 'shared' });
    const UA = await window.nexus.boardCreate({ projectId: pB.id, title: '上游:定好設定檔格式', body: '〔測試執行:1500〕' });
    const UB = await window.nexus.boardCreate({ projectId: pB.id, title: '下游:依格式寫讀取器', body: '〔測試執行:1500〕', dependsOn: [UA.id] });
    ok(!(await item(UB.id)).autoDispatch && !(await item(UB.id)).plannedAssigneeId, '預設沒有預定承辦節點、不自動派出');
    const ubc = await until('UB 卡片', async () => document.querySelector(`.bd-full [data-item="${UB.id}"]`), 5000);
    ubc.click();
    const dr3 = await until('UB 的詳情', async () => { const d = document.querySelector('.bd-drawer'); return d?.getAttribute('aria-label') === `白板項目 #${UB.seq}` ? d : null; }, 5000);
    const sel = dr3.querySelector('select[data-planned]');
    ok(!!sel && !!dr3.querySelector('input[data-auto-dispatch]'), '詳情抽屜有預定承辦與「解鎖後自動派出」');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, C.id);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await until('預定承辦 Calliope', async () => (await item(UB.id)).plannedAssigneeId === C.id, 5000);
    // 白板 #151:「自動派下游預設開啟」預設開,選了預定承辦後勾選框依預設已勾上,項目本身沒有明確設定
    if (!document.querySelector('.bd-opts-pop')) btn(document.querySelector('.bd-full .bd-toolbar'), '⚙ 白板設定').click();
    const dflt = await until('白板設定的自動派下游', async () => document.querySelector('.bd-opts-pop [data-auto-dispatch-default]'), 5000);
    ok((await window.nexus.boardOptions()).autoDispatchDefault === true && !!dflt.checked, '大白板「⚙ 白板設定」有「自動派下游預設開啟」,預設開');
    btn(document.querySelector('.bd-full .bd-toolbar'), '⚙ 白板設定').click();
    const box = await until('勾選框依預設勾上', async () => { const x = document.querySelector('.bd-drawer input[data-auto-dispatch]'); return x?.checked ? x : null; }, 5000);
    ok(!!box && (await item(UB.id)).autoDispatch === undefined, '選了預定承辦後依白板預設開啟(項目沒有明確設定)');
    // 取消再勾回:明確存 false / true
    box.click();
    await until('明確關閉', async () => (await item(UB.id)).autoDispatch === false, 5000);
    (await until('勾選框取消', async () => { const x = document.querySelector('.bd-drawer input[data-auto-dispatch]'); return x && !x.checked ? x : null; }, 5000)).click();
    await until('開啟自動派出', async () => (await item(UB.id)).autoDispatch === true, 5000);
    const hint = await until('提示', async () => [...document.querySelectorAll('.bd-drawer .bd-auto .bd-note')].map(n => n.textContent).find(t => t.includes('自動派給 Calliope')), 5000).catch(() => '');
    ok(!!hint, '抽屜提示最後一個前置項目完成時自動派給 Calliope', hint);
    await shot('board2-auto-dispatch');
    await window.nexus.boardAssign(UA.id, C.id);
    await markReview('UA', UA.id);
    await until('UA 待驗收', async () => (await item(UA.id)).status === 'review', 5000);
    ok((await item(UB.id)).status === 'todo', '前置項目還沒驗收時下游不派');
    await window.nexus.boardAccept(UA.id);
    const ub = await until('UB 自動派出', async () => { const i = await item(UB.id); return i.status !== 'todo' ? i : null; }, 5000);
    ok(ub.assigneeId === C.id && (ub.status === 'assigned' || ub.status === 'doing' || ub.status === 'review'), '驗收前置項目後下游自動派給 Calliope', JSON.stringify({ status: ub.status, who: ub.assigneeName }));
    ok(ub.log.some(l => l.kind === 'assigned' && /自動派出給 Calliope/.test(l.text) && /解鎖後自動派出/.test(l.text)), '紀錄標明是自動派出', JSON.stringify(ub.log.map(l => l.text)));
    await ended('UB 結束', UB.id);

    await window.nexus.interrupt(A.id).catch(() => {});
    await window.nexus.interrupt(B.id).catch(() => {});
    log(bad ? `有 ${bad} 項不符` : '全部通過');
  } catch (err) {
    log('失敗', err.stack ?? err.message);
  }
  await wait(300);
  document.title = 'QUIT';
})();
