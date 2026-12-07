// 來電(白板 #83)的驗收,手機這一側:用 HTTP 扮演前景開著的 App(串流帶 app=1)。由 tests/call-ring.sh 呼叫。
// 檢查:響鈴只送給 App 的連線、事件內容只有 ringId/發起者/短說明/到期時間、拒接、撥號即接聽、來電設定讀取與修改。
// 用法:node tests/call-ring-remote.mjs <遠端連接埠> <配對碼> <總管的 id>
const [port, code, chiefId] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const wait = ms => new Promise(r => setTimeout(r, ms));
let bad = 0;
const check = (what, ok, extra = '') => { if (!ok) bad++; console.log(`[remote] ${ok ? '通過' : '不符'} ${what}${ok || extra === '' ? '' : ` → ${String(typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 300)}`}`); };

const http = async (token, method, path, body) => {
  const r = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j = null;
  try { j = await r.json(); } catch { /* 沒有內容 */ }
  return { status: r.status, body: j };
};
const post = (t, path, body) => http(t, 'POST', path, body);
const rpc = (t, method, ...args) => post(t, '/api/rpc', { method, args });

/** 訂閱串流,收集 data 行解出來的物件。 */
async function listen(token, query) {
  const ac = new AbortController();
  const out = [];
  const r = await fetch(`${base}/api/stream${query}`, { headers: { Authorization: `Bearer ${token}` }, signal: ac.signal });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          for (const line of chunk.split('\n')) if (line.startsWith('data: ')) { try { out.push(JSON.parse(line.slice(6))); } catch { /* 略過 */ } }
        }
      }
    } catch { /* 中止 */ }
  })();
  return { out, stop: () => ac.abort() };
}
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await wait(150); } return null; };

(async () => {
  try {
    const pr = await post(null, '/pair', { code, name: '來電測試手機' });
    if (pr.status !== 200) throw new Error(`配對失敗 ${pr.status}`);
    const token = pr.body.token;
    const app = await listen(token, '?app=1');
    const web = await listen(token, '');
    await wait(600);

    const s = await post(token, '/api/call/ring/settings', {});
    check('App 讀得到來電設定', s.status === 200 && s.body?.settings?.chiefAllowed === false, s);

    const r1 = await rpc(token, 'ringTest');
    check('打給手機:響了', r1.status === 200 && r1.body?.result?.status === 'rang', r1);
    const ev = (await until(() => app.out.find(x => x.ring)))?.ring;
    check('App 的連線收到響鈴', !!ev, app.out);
    check('響鈴內容只有 ringId、發起者、短說明、到期時間', !!ev && JSON.stringify(Object.keys(ev).sort()) === JSON.stringify(['by', 'byName', 'expiresAt', 'ringId', 'text']) && ev.text === '測試來電' && ev.expiresAt - Date.now() <= 60_000, ev);
    check('不是 App 的連線(網頁)收不到響鈴', !web.out.some(x => x.ring || x.ringEnd), web.out);
    const busy = await rpc(token, 'ringTest');
    check('同時只有一通:響鈴中再打會被擋下', busy.status !== 200 && /正在響/.test(JSON.stringify(busy.body)), busy);

    const late = await listen(token, '?app=1');
    check('響鈴中才連上的 App 也會收到這通', !!(await until(() => late.out.find(x => x.ring?.ringId === ev?.ringId))), late.out);
    late.stop();

    const d = await post(token, '/api/call/ring/decline', { ringId: ev?.ringId });
    check('拒接', d.status === 200 && d.body?.ok === true, d);
    check('App 收到響鈴結束(拒接)', !!(await until(() => app.out.find(x => x.ringEnd?.reason === 'declined'))), app.out);

    const p = await post(token, '/api/call/ring/settings', { patch: { dnd: { enabled: true, start: '23:30', end: '07:00' }, perHour: 4 } });
    check('完整權限的裝置可以修改勿擾與每小時上限', p.status === 200 && p.body?.settings?.dnd?.start === '23:30' && p.body?.settings?.perHour === 4, p);

    const r2 = await rpc(token, 'ringTest');
    const ev2 = r2.body?.result?.ringId;
    check('再打一次', r2.body?.result?.status === 'rang', r2);
    const callId = 'c-ring-test-' + Date.now().toString(36);
    const dial = await post(token, '/api/call/dial', { callId });
    check('撥號給總管', dial.status === 200 && dial.body?.ok !== false, dial);
    check('撥號就是接聽:響鈴結束(接聽)', !!(await until(() => app.out.find(x => x.ringEnd?.ringId === ev2 && x.ringEnd.reason === 'answered'))), app.out);
    const r3 = await rpc(token, 'ringTest');
    check('通話中不響', r3.status !== 200 && /通話/.test(JSON.stringify(r3.body)), r3);
    await post(token, '/api/call/hangup', { callId });
    await wait(800);
    app.stop(); web.stop();
    await post(token, '/api/send', { id: chiefId, text: '來電檢查完成' });
  } catch (e) {
    bad++;
    console.log('[remote] 失敗', e.message);
  }
  console.log(`[remote] ${bad ? `${bad} 項不符` : '全部通過'}`);
  process.exit(bad ? 1 : 0);
})();
