// Nexus 通話 2/3 的驗收(假資料模式,主控台這一側):指定總管、開啟遠端、印出配對碼,
// 之後由 tests/call-phone-browser.cjs 用手機尺寸的瀏覽器撥號走完整通電話。通話期間截一張桌面畫面(總管卡片顯示「通話中」)。
// 瀏覽器送出「手機通話檢查完成」後結束。見 tests/call-phone.sh。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  try {
    await window.nexus.setAutopilot(false);
    await wait(2500);
    const snap0 = await window.nexus.getSnapshot();
    const chief = snap0.agents.find(x => !x.parentId && x.state !== 'sleeping') ?? snap0.agents.find(x => !x.parentId);
    await window.nexus.setChief(chief.id);
    if (chief.state === 'sleeping') await window.nexus.wake(chief.id);
    await window.nexus.remoteSet({ enabled: true });
    await wait(1500);
    const st = await window.nexus.remoteStatus();
    log('PAIR', st.pairCode, chief.id, st.port, chief.name);
    const t0 = Date.now();
    let done = false, shotTalking = false, sawCall = false, queuedDuringCall = false;
    while (!done && Date.now() - t0 < 200000) {
      const s = await window.nexus.getSnapshot();
      if (s.call) {
        sawCall = true;
        if (!shotTalking && s.call.phase === 'talking') {
          shotTalking = true;
          document.title = 'SHOT:desktop-call'; await wait(900);
          // 通話中從桌面送給總管的指令要先排隊,掛斷後才送出
          await window.nexus.send(chief.id, '桌面在通話中送的指令');
          const a = (await window.nexus.getSnapshot()).agents.find(x => x.id === chief.id);
          queuedDuringCall = a.queued.some(q => q.text === '桌面在通話中送的指令');
          log(queuedDuringCall ? '通過' : '不符', '通話中桌面送給總管的指令先排隊');
        }
      }
      const h = await window.nexus.getHistory(chief.id);
      done = h.some(e => e.type === 'message' && e.role === 'user' && e.text.startsWith('手機通話檢查完成'));
      await wait(600);
    }
    log(sawCall ? '通過' : '不符', '桌面收到通話狀態');
    // 白板 #29:通話的回合送給總管的文字前面有「用簡短英文回覆」的說明(假資料轉接器的 echo 會把實際送出的文字回吐成說明)
    const hist = await window.nexus.getHistory(chief.id);
    log(hist.some(e => e.type === 'note' && String(e.text).startsWith('[echo] send:') && String(e.text).includes('這是手機語音通話') && String(e.text).includes('英文')) ? '通過' : '不符', '通話回合送給總管的文字要求用英文回覆');
    log(hist.some(e => e.type === 'message' && e.role === 'user' && String(e.text).includes('〔測試授權〕') && !String(e.text).includes('這是手機語音通話')) ? '通過' : '不符', '對話紀錄裡使用者說的話不含那段說明');
    const h = await window.nexus.getHistory(chief.id);
    log(h.some(e => e.type === 'message' && e.role === 'user' && e.text === '桌面在通話中送的指令') ? '通過' : '不符', '掛斷後排隊的桌面指令送出');
    log(done ? '瀏覽器已回報' : '等不到瀏覽器回報');
  } catch (err) {
    log('失敗', err.message);
  }
  document.title = 'QUIT';
})();
