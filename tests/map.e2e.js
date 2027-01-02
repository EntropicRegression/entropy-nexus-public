// 地圖與統一面板的驗收(假資料模式,由 tests/map.sh 啟動):休眠節點不在地圖上、名稱完整、點選詳情與開啟對話、
// 拖到任意位置並記住、恢復自動排列、詳情收起時直接開對話、各狀態的動作與快速看回報;排程與設定面板的疊放、Esc 順序與填到一半的表單。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const ok = (cond, what, extra = '') => log(cond ? '通過' : '不符', what + (cond || extra === '' ? '' : ` → ${JSON.stringify(extra).slice(0, 300)}`));
  const until = async (fn, ms = 6000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await wait(100); } return null; };
  const shot = async name => { document.title = `SHOT:${name}`; await wait(700); };
  let n = 0;
  const click = async p => { document.title = `INPUT:${++n}|${JSON.stringify({ type: 'click', ...p })}`; await wait(450); };
  const $ = s => document.querySelector(s);
  const B = () => window.__nexusBoard;
  try {
    await window.nexus.setAutopilot(false);
    const ids = {};
    for (const [i, name] of ['Administrator Echo', 'Beta', 'Gamma', 'Delta', 'Omega'].entries()) ids[name] = (await window.nexus.createAgent({ name, character: '', model: '', backend: ['claude', 'codex', 'antigravity'][i % 3], cwd: window.__TEST_CWD__, permissionMode: 'auto' })).id;
    await wait(2000);
    await window.nexus.setChief(ids['Administrator Echo']);
    await window.nexus.sleep(ids.Omega);
    window.__nexusPage('map');
    await until(() => B()?.positions().length === 4 && B().settled());
    const pos = name => B().positions().find(p => p.id === ids[name]);
    const at = name => { const p = pos(name), c = $('.board canvas').getBoundingClientRect(); return { x: Math.round(c.left + p.x), y: Math.round(c.top + p.y) }; };
    // 詳情欄出現或收起後,畫布要到下一次繪製才換成新的寬度(視窗被蓋住時會晚很多);尺寸跟上了才能拖
    const fitted = () => { const h = $('.board canvas').parentElement; return Math.abs(B().size().w - h.clientWidth) < 2 && Math.abs(B().size().h - h.clientHeight) < 2; };
    const close = async () => { $('.dialog button[aria-label="關閉"]').click(); await until(() => $('.map-bar') && fitted() && B().settled(), 15000); };
    ok(!pos('Omega') && B().total() === 4 && $('.map-bar button b').textContent === '1', '休眠的節點不在地圖上,算在休眠中', B().positions().length);
    ok(pos('Administrator Echo')?.name === 'Administrator Echo', '長名稱完整顯示', B().positions().map(p => p.name));

    await click(at('Beta'));
    ok($('.mp-card')?.dataset.node === ids.Beta && !$('.dialog'), '點一下:顯示詳情,不開對話');
    await shot('1-brief');
    await click(at('Beta'));
    ok($('.dialog')?.textContent.includes('Beta'), '再點一下:打開對話');
    await close();

    // 拖到左下角
    const drag = async (name, x, y, end = 'pointerup') => {
      const c = $('.board canvas'), r = c.getBoundingClientRect(), a = at(name);
      const send = (t, px, py, buttons) => c.dispatchEvent(new PointerEvent(t, { clientX: px, clientY: py, bubbles: true, pointerType: 'mouse', pointerId: 1, isPrimary: true, button: t === 'pointermove' ? -1 : 0, buttons }));
      send('pointermove', a.x, a.y, 0); send('pointerdown', a.x, a.y, 1);
      for (let i = 1; i <= 8; i++) { send('pointermove', a.x + (r.left + x - a.x) * i / 8, a.y + (r.top + y - a.y) * i / 8, 1); await wait(30); }
      if (end === 'esc') { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(50); }
      send('pointerup', r.left + x, r.top + y, 0);
      await until(() => B().settled());
    };
    // 電腦忙的時候動畫會慢、目標位置也晚一點才更新:等到位置對了才判斷,等不到才算不符
    const arrive = (name, x, y) => until(() => near(pos(name), x, y) && B().settled(), 15000);
    const H = B().size().h, near = (p, x, y) => Math.abs(p.x - x) < 3 && Math.abs(p.y - y) < 3;
    const before = { Gamma: { ...pos('Gamma') }, Delta: { ...pos('Delta') }, order: JSON.stringify((await window.nexus.getSnapshot()).nodeOrder) };
    await drag('Delta', 300, H - 90, 'esc');
    await arrive('Delta', before.Delta.x, before.Delta.y);
    ok(near(pos('Delta'), before.Delta.x, before.Delta.y) && !$('.map-reset'), '拖到一半按 Esc:回到原位', pos('Delta'));
    await drag('Gamma', 120, H - 90);
    await arrive('Gamma', 120, H - 90);
    ok(near(pos('Gamma'), 120, H - 90), '拖到左下角並留在那裡', pos('Gamma'));
    ok(near(pos('Delta'), before.Delta.x, before.Delta.y), '其他節點不跟著動');
    ok(!$('.dialog'), '拖曳不會打開對話');
    ok(JSON.stringify((await window.nexus.getSnapshot()).nodeOrder) === before.order, '拖曳不改節點的排列順序');
    await drag('Delta', 130, H - 95);
    await arrive('Delta', 130, H - 95);
    ok(near(pos('Delta'), 130, H - 95) && Math.hypot(pos('Gamma').x - 130, pos('Gamma').y - (H - 95)) > 80, '放在別的節點上:後放的留下,原本的讓開', [pos('Gamma'), pos('Delta')]);
    window.__nexusPage('base'); await wait(300); window.__nexusPage('map');
    await until(() => B()?.positions().length === 4 && B().settled());
    await arrive('Delta', 130, H - 95);
    ok(near(pos('Delta'), 130, H - 95), '離開地圖再回來,位置還在', pos('Delta'));
    await shot('2-dragged');
    $('.map-reset').click();
    await wait(200); await until(() => B().settled());
    await arrive('Gamma', before.Gamma.x, before.Gamma.y);
    ok(near(pos('Gamma'), before.Gamma.x, before.Gamma.y) && !$('.map-reset'), '恢復自動排列', pos('Gamma'));
    $('.map-toggle').click(); await wait(400); await until(() => fitted() && B().settled(), 15000);
    await click(at('Gamma'));
    ok($('.dialog')?.textContent.includes('Gamma'), '詳情收起時,點一下直接打開對話');
    await close(); $('.map-toggle').click(); await wait(300);

    // 各狀態的動作與快速看回報:做事時在動;做完後卡片直接顯示重點並標成新的,點一下看全文就算看過
    const act = name => B().motion().find(m => m.id === ids[name]);
    const moves = async name => { const seen = new Set(); for (let i = 0; i < 12; i++) { seen.add(JSON.stringify(act(name).pose)); await wait(70); } return seen.size > 1; };
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    ok(act('Delta').act === 'idle' && !act('Delta').fresh && !$('.mp-link.news'), '沒有回報時不標新的', act('Delta'));
    await window.nexus.send(ids.Delta, '〔測試執行:3000〕');
    ok(!!await until(() => act('Delta').act === 'working') && (still || await moves('Delta')) && !act('Delta').fresh, '執行中的角色在動,而且還不算有新回報', act('Delta'));
    await window.nexus.send(ids.Beta, '提問:要哪種顏色?');
    ok(!!await until(() => act('Beta').act === 'awaiting'), '等你回答是另一種動作', act('Beta'));
    await shot('3-states');
    ok(!!await until(() => act('Delta').act === 'report', 9000) && act('Delta').fresh && act('Delta').label === '完成。', '做完後卡片直接顯示回報的重點,並標成新回報', act('Delta'));
    ok($(`.mp-link[data-report="${ids.Delta}"]`)?.textContent.includes('完成。'), '右側列出新回報', $('.map-brief')?.textContent);
    await shot('4-report');
    $(`.mp-link[data-report="${ids.Delta}"]`).click();
    ok(!!await until(() => $('.mp-card')?.dataset.node === ids.Delta && $('.mp-report .md')?.textContent.includes('完成。') && !$('.mp-link.news')) && !act('Delta').fresh && !$('.dialog'), '點新回報:看到全文、不開對話,之後不再標成新的', act('Delta'));
    await window.nexus.send(ids.Delta, '〔測試執行:20000〕'); await until(() => act('Delta').act === 'working');
    await window.nexus.interrupt(ids.Delta); await until(() => act('Delta').act !== 'working');
    await wait(300);
    ok(!act('Delta').fresh && act('Delta').act === 'idle' && !$('.mp-link.news') && $('.mp-report .md')?.textContent.includes('完成。'), '中斷不算新回報,原本的回報還在', [act('Delta'), $('.mp-report')?.textContent]);
    await window.nexus.sleep(ids.Delta); await until(() => !act('Delta')); await window.nexus.wake(ids.Delta);
    ok(!!await until(() => act('Delta')?.label === '完成。'), '休眠後再喚醒,卡片仍顯示最近一次回報', act('Delta'));
    const beta = (await window.nexus.getSnapshot()).agents.find(a => a.id === ids.Beta);
    if (beta.pendingQuestion) await window.nexus.interrupt(ids.Beta);
    await until(() => act('Beta').act !== 'awaiting');

    // 排程與設定:同一個位置,後開的在上面;Esc 先關上面的;填到一半的排程不因換頁而消失
    const esc = async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(250); };
    $('.sc-top').click(); await wait(300);
    const spot = $('.sc-panel').getBoundingClientRect();
    $('.sc-panel .panel-head .primary').click(); await wait(200);
    $('[data-nav="echelon"]').click(); await wait(300);
    ok(!!$('.sc-form'), '排程填到一半時切換頁面,表單還在');
    $('.settings-btn').click(); await wait(400);
    const set = $('.settings-drawer').getBoundingClientRect();
    ok(set.left === spot.left && set.top === spot.top && set.width === spot.width, '設定和排程在同一個位置、同樣寬', [set, spot]);
    ok(!!document.elementFromPoint(set.left + 60, set.top + 24)?.closest('.settings-drawer'), '後開的設定蓋在上面');
    await esc();
    ok(!$('.settings-drawer') && !!$('.sc-form'), 'Esc 先關上面的設定,排程表單還在');
    await esc(); await esc();
    ok(!$('.sc-panel'), '再按 Esc:先收表單,再關排程');

    // 填到一半又從別處打開排程:表單留著並提醒;在別的輸入框按 Esc 不會收掉表單
    const type = (el, v) => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
    $('.sc-top').click(); await wait(300);
    $('.sc-panel .panel-head .primary').click(); await wait(200);
    type($('.sc-form textarea'), '還沒存的提示'); await wait(200);
    window.__nexusSelect('Beta'); await wait(600);
    const other = [...document.querySelectorAll('.dialog button')].find(b => /^排程/.test(b.textContent));
    ok(!!other, '對話視窗有「排程」按鈕');
    other?.click(); await wait(300);
    ok($('.sc-form textarea')?.value === '還沒存的提示' && !!$('.sc-panel [role="alert"]'), '從對話視窗再開排程:填到一半的表單留著,並提醒先儲存或取消');
    $('.dlg-input textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true })); await wait(200);
    ok(!!$('.sc-form'), '在對話輸入框按 Esc 不會收掉排程表單');
    $('.sc-panel button[aria-label="關閉"]').click(); await wait(200);

    // 設定裡打過字:切換頁面不關
    $('.settings-btn').click(); await wait(300);
    $('.settings-drawer [data-tab="exec"]').click(); await wait(300);
    const field = $('.settings-drawer .d-pane:not([hidden]) input[type="number"], .settings-drawer .d-pane:not([hidden]) input[type="text"], .settings-drawer .d-pane:not([hidden]) input:not([type])');
    field.dispatchEvent(new Event('input', { bubbles: true }));
    $('[data-nav="map"]').click(); await wait(500);
    ok(!!$('.settings-drawer'), '設定裡打過字,切換頁面時抽屜留著');
    $('.settings-drawer button[aria-label="關閉"]').click(); await wait(200);

    // 總管休眠:地圖上沒有它,但不能誤顯示「指定總管」
    await until(() => B()?.settled());
    await window.nexus.sleep(ids['Administrator Echo']);
    await until(() => !pos('Administrator Echo'));
    await wait(400);
    ok(!pos('Administrator Echo') && !B().chiefPlus().visible, '總管休眠時不顯示「指定總管」');
    await window.nexus.setChief(null); await wait(400);
    ok(B().chiefPlus().visible, '真的沒有總管時才顯示「指定總管」');
    // 介面音效:預設關閉;打開後只有自己操作時出聲
    ok(!window.__nexusUiSounds, '介面音效預設關閉,前面的操作都沒有出聲');
    $('.settings-btn').click(); (await until(() => $('.settings-drawer [data-tab]'))).click(); (await until(() => $('.ui-sound'))).click(); await wait(100);
    $('.settings-drawer button[aria-label="關閉"]').click(); window.__nexusUiSounds = [];
    window.__nexusPage('echelon'); await wait(150); window.__nexusSelect('Beta'); await until(() => $('.dialog'));
    $('.dialog button[aria-label="關閉"]').click(); await wait(150);
    ok(window.__nexusUiSounds.join() === 'nav,open,back', '切換頁面、進出對話各有音效', window.__nexusUiSounds);
    await window.nexus.sleep(ids.Delta); await until(() => $(`.rs-card[data-node="${ids.Delta}"]`)); window.__nexusUiSounds = [];
    $(`.rs-card[data-node="${ids.Delta}"] .rs-main`).click(); await until(() => window.__nexusUiSounds.length, 5000);
    await window.nexus.send(ids.Beta, '別處送來的指令'); await wait(300);
    ok(window.__nexusUiSounds.join() === 'deploy', '喚醒有音效;不是自己在對話裡送出的不出聲', window.__nexusUiSounds);
    await until(() => !$('.wipe'));

    // 轉場:遮片不擋點擊、會自己移除;離開對話時對話立刻關掉;動態效果關掉就不播
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.__nexusPage('base'); const wipe = await until(() => $('.wipe'), 500);
    ok(reduced ? !wipe : !!wipe?.classList.contains('w-base') && !document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest('.wipe'), '切換頁面有轉場,而且不擋點擊');
    ok(await until(() => !$('.wipe'), 5000), '轉場會自己移除');
    window.__nexusSelect('Beta'); await until(() => $('.dialog'));
    $('.dialog button[aria-label="關閉"]').click(); await wait(50);
    ok(!$('.dialog'), '離開對話時不留殘影:對話立刻關掉');
    $('.settings-btn').click(); (await until(() => $('.settings-drawer [data-tab]'))).click(); await until(() => $('.motion-mode')); // 上次停在別的分頁:先回第一個分頁
    $('.motion-mode').click(); await wait(100); $('.motion-mode').click(); await wait(100);
    ok(document.documentElement.dataset.motion === 'off' && localStorage.getItem('nexus.motion') === 'off', '動態效果可以關掉並記住');
    await until(() => !$('.wipe')); window.__nexusPage('map'); await wait(60);
    ok(!$('.wipe'), '動態效果關掉時沒有轉場');
    await until(() => $('.settings-btn')); if (!$('.motion-mode')) $('.settings-btn').click();
    (await until(() => $('.motion-mode'))).click(); await wait(100);
    $('.settings-drawer button[aria-label="關閉"]')?.click(); await wait(200);

    // 狀態標籤只在真的改變時亮一下:剛打開頁面不亮(看起來會像全部節點同時有動靜)
    // 先讓還在做事的節點停下來,免得剛好在換頁時改變狀態
    const busy = async () => (await window.nexus.getSnapshot()).agents.filter(a => ['planning', 'working', 'awaiting'].includes(a.state));
    for (const a of await busy()) await window.nexus.interrupt(a.id);
    await until(async () => !(await busy()).length); await wait(300);
    window.__nexusPage('echelon'); await until(() => $('.op-card .st'));
    ok(!$('.st.ping'), '剛打開節點頁時,狀態標籤不亮');
    await window.nexus.send(ids.Gamma, '提問:要哪種顏色?');
    await until(() => $(`.op-card[data-node="${ids.Gamma}"] .st.ping`));
    ok(!!$(`.op-card[data-node="${ids.Gamma}"] .st.ping`) && !$(`.op-card[data-node="${ids.Beta}"] .st.ping`), '狀態改變的節點才亮');
    log('主控台端結束');
  } catch (err) { log('失敗', err.stack ?? err.message); }
  document.title = 'QUIT';
})();
