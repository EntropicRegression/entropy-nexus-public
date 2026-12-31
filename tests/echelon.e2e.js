// 編隊與編組庫的驗收(假資料模式,由 tests/echelon.sh 啟動):基地首頁、點擊與拖曳編入/收回、順序、篩選、待處理警示與草稿保留。
// 編入編隊就是既有的喚醒、收進編組庫就是既有的休眠,所以每一步都對照主行程快照裡的節點狀態。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (fn, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await wait(100); } return null; };
  let bad = 0;
  const ok = (cond, what, extra = '') => { if (!cond) bad++; log(cond ? '通過' : '不符', what, cond ? '' : extra); };
  const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
  try {
    await window.nexus.setAutopilot(false);
    const cwd = window.__TEST_CWD__;
    const ids = {};
    const names = ['甲', '乙', '丙', '丁', '戊', '己', '庚'];
    for (const [i, name] of names.entries()) ids[name] = (await window.nexus.createAgent({ name, character: '', model: '', backend: ['claude', 'codex', 'antigravity'][i % 3], cwd, permissionMode: 'ask' })).id;
    const stateOf = async n => (await window.nexus.getSnapshot()).agents.find(a => a.id === ids[n])?.state;
    const nameOf = id => names.find(n => ids[n] === id);
    const card = n => $(`.op-card[data-node="${ids[n]}"]`), bank = n => $(`.rs-card[data-node="${ids[n]}"]`);
    const order = () => $$('.op-card[data-node]').map(e => nameOf(e.dataset.node)).join('');
    await until(async () => (await window.nexus.getSnapshot()).agents.every(a => a.state === 'idle'));
    ok(!!$('.hq') && $('.hq-id b').textContent !== '' && !!$('.hq-clear'), '打開時是基地首頁,沒有待處理事項');
    await window.nexus.setChief(ids['丙']);
    ok(!!await until(() => $('.hq-id b')?.textContent === '丙'), '秘書官預設是總管', $('.hq-id b')?.textContent);
    const pick = $('.hq-pick select'); pick.value = ids['甲']; pick.dispatchEvent(new Event('change', { bubbles: true })); await wait(200);
    ok($('.hq-id b').textContent === '甲', '秘書官可以手動更換');
    for (const n of ['戊', '己', '庚']) await window.nexus.sleep(ids[n]);
    $('[data-nav="echelon"]').click();
    ok(!!await until(() => bank('戊') && bank('己') && bank('庚')) && order() === '丙甲乙丁', '休眠的在編組庫,醒著的在編隊,總管排第一', order());

    bank('戊').querySelector('.rs-main').click();
    ok(!!await until(() => card('戊') && !bank('戊')) && !!await until(async () => (await stateOf('戊')) === 'idle'), '點一下編組庫的節點就喚醒並編入編隊');
    ok((await window.nexus.getHistory(ids['戊'])).every(e => !(e.type === 'message' && e.role === 'user')), '編入編隊不會送出指令');
    bank('己').querySelector('.rs-open').click();
    ok(!!await until(() => $('.dialog')) && (await stateOf('己')) === 'sleeping', '「對話」只打開對話,不喚醒');
    $('.dialog button[aria-label="關閉"]').click(); await wait(300);

    const dnd = async (from, to, left = true) => {
      const dt = new DataTransfer(), r = to.getBoundingClientRect();
      const o = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: left ? r.left + 4 : r.right - 4, clientY: r.top + 20 };
      from.dispatchEvent(new DragEvent('dragstart', o)); await wait(80);
      to.dispatchEvent(new DragEvent('dragover', o)); await wait(80);
      to.dispatchEvent(new DragEvent('drop', o)); from.dispatchEvent(new DragEvent('dragend', o));
      await wait(700);
    };
    await dnd(bank('己'), card('乙'));
    ok(!!await until(async () => card('己') && (await stateOf('己')) === 'idle') && order().includes('己乙'), '從編組庫拖到卡片前面:喚醒並排在它前面', order());
    await dnd(card('丁'), card('甲'));
    ok(order().startsWith('丙丁甲') && !!await until(async () => { const o = (await window.nexus.getSnapshot()).nodeOrder; return o.indexOf(ids['丁']) < o.indexOf(ids['甲']); }), '拖曳卡片調整順序,主行程也存下來', order());
    await dnd(card('己'), $('.ech-bank'));
    ok(!!await until(async () => bank('己') && (await stateOf('己')) === 'sleeping'), '拖回編組庫就休眠');
    // 總管的實際順序在中間,畫面上固定第一:放到它旁邊就是排第二
    await dnd(card('乙'), card('丙'));
    ok(order() === '丙乙丁甲戊', '放到總管旁邊就排第二,不會排到總管前面', order());

    await window.nexus.send(ids['乙'], '請提問');
    await until(async () => (await stateOf('乙')) === 'awaiting'); await wait(300);
    await dnd(card('乙'), $('.ech-bank'));
    ok(!!card('乙') && (await stateOf('乙')) === 'awaiting' && card('乙').querySelector('.op-foot button').disabled, '等你處理的節點不能收進編組庫');
    $('[data-filter="wait"]').click(); await wait(200);
    ok(order() === '乙', '依狀態篩選', order());
    $('[data-filter="all"]').click(); await wait(200);

    window.__nexusSelect('甲'); await wait(500);
    const ta = () => $('.dlg-input textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta(), '還沒送出'); ta().dispatchEvent(new Event('input', { bubbles: true })); await wait(200);
    ok($('.dialog').classList.contains('full') && $('.need-you').textContent.includes('下一個待處理'), '對話預設全畫面,頂部仍有待處理警示', $('.need-you').textContent);
    $('.need-you').click(); await wait(500);
    ok($('.dlg-id b').textContent === '乙' && $('.need-you').disabled, '按警示跳到等你處理的節點;沒有下一個時停用');
    $('[data-nav="base"]').click(); await wait(300);
    ok(!$('.dialog') && $('.hq-wait').textContent.includes('乙'), '切頁會關閉對話,基地列出等你處理的節點');
    window.__nexusSelect('甲'); await wait(500);
    ok(ta().value === '還沒送出', '切頁後草稿還在');
    log(bad ? `有 ${bad} 項不符` : '全部通過');
  } catch (err) { log('失敗', err.stack ?? err.message); }
  document.title = 'QUIT';
})();
