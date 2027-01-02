// 權限的畫面驗收(主控台這一側,假資料模式):在「遠端」面板把下一支配對裝置設成唯讀、只看一個節點,截圖面板,
// 印出配對碼;tests/access-ui-browser.cjs 當成唯讀的瀏覽器連進來檢查畫面。裝置配對後再等一段時間就結束。見 tests/access-ui.sh。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const shot = async name => { document.title = `SHOT:${name}`; await wait(900); document.title = `SHOT:${name}-b`; await wait(900); };
  try {
    await window.nexus.setAutopilot(false);
    await wait(2500);
    await window.nexus.remoteSet({ enabled: true });
    const snap = await window.nexus.getSnapshot();
    const a = snap.agents.find(x => !x.parentId);
    // 配對與權限在「⚙ 設定 → 遠端與觀察」
    { if (!document.querySelector('.settings-drawer')) document.querySelector('.topbar .settings-btn').click(); await wait(300); document.querySelector('.settings-drawer [data-tab="remote"]').click(); await wait(400); }
    await wait(1500);
    // 經畫面操作:選「唯讀」→「只有指定的節點」→ 勾第一個節點
    const click = async el => { el.click(); await wait(3600); };
    await click([...document.querySelectorAll('.remote-roles button')].find(b => b.textContent === '唯讀'));
    await click(document.querySelectorAll('.remote-access input[type=radio]')[1]);
    await click([...document.querySelectorAll('.remote-agents label')].find(l => l.textContent.includes(a.name)).querySelector('input'));
    const st = await window.nexus.remoteStatus();
    log(JSON.stringify(st.pairAccess) === JSON.stringify({ role: 'viewer', agents: [a.id] }) ? '通過' : '不符', '面板設定的配對權限', JSON.stringify(st.pairAccess));
    await shot('panel-pair');
    log('PAIR', st.pairCode, a.id, st.port, snap.agents.length);
    const t0 = Date.now();
    while (Date.now() - t0 < 60000 && (await window.nexus.remoteStatus()).devices.length === 0) await wait(500);
    await wait(14000);
    // 裝置清單與操作紀錄
    // 偶爾在這裡找不到按鈕(約五次一次,原因未明):等一下再找,找不到就留下畫面狀態與截圖以便追查
    let logBtn = null;
    for (let i = 0; i < 50 && !logBtn; i++) { logBtn = document.querySelector('.remote-log-head button'); if (!logBtn) await wait(200); }
    if (!logBtn) {
      log('不符', '遠端面板的操作紀錄按鈕不見了', JSON.stringify({ drawer: !!document.querySelector('.settings-drawer'), tab: document.querySelector('.drawer-tabs .on')?.textContent, settingsBtn: document.querySelector('.topbar .settings-btn')?.className, body: document.body.innerText.slice(0, 300) }));
      await shot('panel-missing');
      throw new Error('找不到操作紀錄按鈕');
    }
    logBtn.click();
    await wait(1500);
    const dev = document.querySelector('.remote-dev')?.textContent ?? '';
    const rows = [...document.querySelectorAll('.remote-log-row')].map(r => r.textContent);
    log(/唯讀/.test(dev) && dev.includes(a.name) ? '通過' : '不符', '裝置清單顯示角色與節點', dev.slice(0, 80));
    log(rows.some(r => r.includes('配對')) && rows.some(r => r.includes('被拒') && r.includes('送出指令')) ? '通過' : '不符', '操作紀錄顯示配對與被拒的嘗試', JSON.stringify(rows.slice(0, 4)));
    await shot('panel-log');
  } catch (err) {
    log('失敗', err.message);
  }
  document.title = 'QUIT';
})();
