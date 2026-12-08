// 驗收:Nexus 通話第一階段的預約模組(docs/Nexus通話規劃.md):撥號條件、去重、同一時間只能一通、說話與回覆、掛斷後釋放、停不下來的掛斷、逾時、休眠喚醒的階段轉換。
// 用法:在 app 資料夾執行 node tests/call-hold.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { CallHolds, CALL_IDLE_MS, ENDED_KEEP_MS, STOP_MAX_MS, WAKE_MAX_MS } = await import('../src/main/call-hold.ts');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const CALL = 'call-0001-aaaa', CALL2 = 'call-0002-bbbb';

function rig(over = {}) {
  let t = 1_000_000;
  const chief = { id: 'chief', name: 'Hestia', state: 'idle', parentId: null, pendingApproval: null };
  const r = {
    chief, chiefId: 'chief', blocked: null, notes: [], views: [], released: 0, woke: [], interrupts: 0, sent: [],
    ended: new Set(), stopAfter: Infinity, sendError: null,
    tick: ms => { t += ms; },
  };
  r.svc = new CallHolds({
    agent: id => (id === 'chief' && r.chief ? r.chief : undefined),
    chiefId: () => r.chiefId,
    blocker: () => r.blocked,
    deviceName: id => (id === 'dev1' ? '手機' : '平板'),
    wake: async id => { r.woke.push(id); },
    send: async (id, text, callId) => { if (r.sendError) throw new Error(r.sendError); r.sent.push({ id, text, callId }); return `task${r.sent.length}`; },
    interrupt: () => { r.interrupts++; if (r.interrupts >= r.stopAfter) for (const s of r.sent) r.ended.add(`task${r.sent.indexOf(s) + 1}`); },
    taskEnded: id => r.ended.has(id),
    replyOf: () => '好的,已經安排。',
    note: (id, text) => r.notes.push(text),
    changed: (v, released) => { r.views.push(v); if (released) r.released++; },
    now: () => t,
    sleep: async ms => { t += ms; },
    ...over,
  });
  return r;
}

test('撥號:總管待命時預約成功;沒有總管、被擋、忙碌、失聯、子代理都不行', () => {
  const r = rig();
  assert.deepEqual(r.svc.dial(CALL, 'dev1'), { ok: true, phase: 'ready' });
  assert.equal(r.svc.heldBy('chief'), CALL);
  assert.equal(r.svc.view().deviceName, '手機');
  assert.ok(r.notes[0].includes('撥號給總管'));
  for (const [setup, re] of [
    [x => { x.chiefId = null; }, /沒有設定總管/],
    [x => { x.blocked = '正在開會'; }, /不能接:正在開會/],
    [x => { x.chief.state = 'working'; }, /正在忙/],
    [x => { x.chief.state = 'lost'; }, /失聯/],
    [x => { x.chief.parentId = 'p'; }, /沒有設定總管/],
  ]) {
    const x = rig(); setup(x);
    const res = x.svc.dial(CALL, 'dev1');
    assert.equal(res.ok, false); assert.match(res.reason, re);
    assert.equal(x.svc.heldBy('chief'), null);
  }
  const bad = rig().svc.dial('短', 'dev1');
  assert.equal(bad.ok, false);
});

test('去重與同一時間只能一通:同 callId 回目前狀態;別的 callId 被拒;別的裝置不能冒用', () => {
  const r = rig();
  r.svc.dial(CALL, 'dev1');
  assert.deepEqual(r.svc.dial(CALL, 'dev1'), { ok: true, phase: 'ready' });
  assert.match(r.svc.dial(CALL2, 'dev2').reason, /別的裝置通話/);
  assert.match(r.svc.dial(CALL, 'dev2').reason, /不是這支裝置/);
  assert.throws(() => r.svc.status(CALL, 'dev2'), /不是這支裝置/);
});

test('說話與回覆:ready 才能說、只能說一次;回合結束記下回覆回到 ready;狀態帶待授權', async () => {
  const r = rig();
  r.svc.dial(CALL, 'dev1');
  await assert.rejects(r.svc.say(CALL, 'dev1', '   '), /沒有內容/);
  const { taskId } = await r.svc.say(CALL, 'dev1', '幫我看今天的白板');
  assert.equal(taskId, 'task1');
  assert.deepEqual(r.sent[0], { id: 'chief', text: '幫我看今天的白板', callId: CALL });
  assert.equal(r.svc.status(CALL, 'dev1').phase, 'talking');
  await assert.rejects(r.svc.say(CALL, 'dev1', '再一句'), /回覆上一段/);
  r.chief.pendingApproval = { requestId: 'q1', tool: 'Bash', summary: 'ls', detail: 'x' };
  assert.deepEqual(r.svc.status(CALL, 'dev1').pendingApproval, { requestId: 'q1', tool: 'Bash', summary: 'ls' });
  r.svc.taskEnded('other');
  assert.equal(r.svc.status(CALL, 'dev1').phase, 'talking', '別的任務結束不影響');
  r.svc.taskEnded('task1');
  const st = r.svc.status(CALL, 'dev1');
  assert.equal(st.phase, 'ready'); assert.equal(st.reply, '好的,已經安排。');
  await assert.rejects(r.svc.say(CALL, 'dev1', '第二句'), /只能說一次/);
});

test('送出失敗時回到 ready,可以再說', async () => {
  const r = rig();
  r.svc.dial(CALL, 'dev1');
  r.sendError = '額度已達上限';
  await assert.rejects(r.svc.say(CALL, 'dev1', '你好'), /額度/);
  assert.equal(r.svc.status(CALL, 'dev1').phase, 'ready');
  r.sendError = null;
  assert.equal((await r.svc.say(CALL, 'dev1', '你好')).taskId, 'task1');
});

test('掛斷後釋放:回合已結束直接釋放並通知佇列繼續;callId 保留 10 分鐘回「已掛斷」', async () => {
  const r = rig();
  r.svc.dial(CALL, 'dev1');
  await r.svc.say(CALL, 'dev1', '你好');
  r.ended.add('task1'); r.svc.taskEnded('task1');
  assert.deepEqual(await r.svc.hangup(CALL, 'dev1'), { ok: true, reason: '手機掛斷' });
  assert.equal(r.interrupts, 0);
  assert.equal(r.svc.heldBy('chief'), null);
  assert.equal(r.released, 1);
  assert.equal(r.views.at(-1), null);
  assert.match(r.svc.dial(CALL, 'dev1').reason, /已經掛斷/);
  assert.deepEqual([r.svc.status(CALL, 'dev1').phase, r.svc.status(CALL, 'dev1').reason], ['ended', '手機掛斷'], '結束後查狀態回結束的原因');
  r.tick(ENDED_KEEP_MS + 1);
  assert.equal(r.svc.dial(CALL, 'dev1').ok, true, '10 分鐘後同一個 callId 當成新電話');
});

test('掛斷時回合還在跑:每 3 秒重送中斷直到停下;30 秒停不下來仍釋放並留說明', async () => {
  const r = rig();
  r.svc.dial(CALL, 'dev1');
  await r.svc.say(CALL, 'dev1', '你好');
  r.stopAfter = 2;
  assert.deepEqual(await r.svc.hangup(CALL, 'dev1'), { ok: true, reason: '手機掛斷' });
  assert.equal(r.interrupts, 2);
  assert.equal(r.svc.heldBy('chief'), null);

  const s = rig();
  s.svc.dial(CALL, 'dev1');
  await s.svc.say(CALL, 'dev1', '你好');
  const res = await s.svc.hangup(CALL, null);
  assert.deepEqual(res, { ok: true, stuck: true, reason: '在電腦上掛斷' });
  assert.ok(s.interrupts >= STOP_MAX_MS / 3000);
  assert.ok(s.notes.some(n => n.includes('沒有停下來')));
  assert.equal(s.svc.heldBy('chief'), null, '停不下來仍然釋放');
});

test('掛斷中不再接受說話;重複掛斷不出錯', async () => {
  const r = rig();
  r.svc.dial(CALL, 'dev1');
  const p = r.svc.hangup(CALL, 'dev1');
  await p;
  await assert.rejects(r.svc.say(CALL, 'dev1', 'x'), /已經掛斷/);
  const s = rig();
  s.svc.dial(CALL, 'dev1');
  await s.svc.say(CALL, 'dev1', '你好');
  s.stopAfter = 3;
  const h = s.svc.hangup(CALL, 'dev1');
  await assert.rejects(s.svc.say(CALL, 'dev1', '再說'), /正在掛斷/);
  assert.equal((await s.svc.hangup(CALL, 'dev1')).ok, true);
  await h;
});

test('逾時:超過 2 分鐘沒查詢自動掛斷;有查詢就續命;總管被刪除時直接釋放', async () => {
  const r = rig();
  r.svc.dial(CALL, 'dev1');
  r.tick(CALL_IDLE_MS - 1000); r.svc.status(CALL, 'dev1');
  r.tick(CALL_IDLE_MS - 1000); r.svc.sweep();
  assert.equal(r.svc.heldBy('chief'), CALL);
  r.tick(CALL_IDLE_MS + 1); r.svc.sweep();
  await new Promise(res => setImmediate(res));
  assert.equal(r.svc.heldBy('chief'), null);
  assert.ok(r.notes.some(n => n.includes('沒有回應')));

  const s = rig();
  s.svc.dial(CALL, 'dev1');
  s.chief = null; s.svc.sweep();
  assert.equal(s.svc.heldBy('chief'), null);
});

test('休眠喚醒:撥號時總管休眠 → waking 並喚醒;醒來回到待命才變 ready;waking 時不能說話', async () => {
  const r = rig();
  r.chief.state = 'sleeping';
  assert.deepEqual(r.svc.dial(CALL, 'dev1'), { ok: true, phase: 'waking' });
  assert.deepEqual(r.woke, ['chief']);
  await assert.rejects(r.svc.say(CALL, 'dev1', '你好'), /還在醒來/);
  r.svc.agentState('chief', 'planning');
  assert.equal(r.svc.status(CALL, 'dev1').phase, 'waking');
  r.svc.agentState('chief', 'idle');
  assert.equal(r.svc.status(CALL, 'dev1').phase, 'ready');
  assert.equal((await r.svc.say(CALL, 'dev1', '你好')).taskId, 'task1');
});

test('審查修正:總管休眠或失聯時自動掛斷;同一支裝置換新 callId 提示先掛斷', async () => {
  for (const st of ['sleeping', 'lost']) {
    const r = rig();
    r.svc.dial(CALL, 'dev1');
    r.svc.agentState('chief', st);
    await new Promise(res => setImmediate(res));
    assert.equal(r.svc.heldBy('chief'), null, st);
    assert.ok(r.notes.some(n => n.includes('通話自動掛斷')));
  }
  const r = rig();
  r.svc.dial(CALL, 'dev1');
  assert.match(r.svc.dial(CALL2, 'dev1').reason, /先掛斷/);
});

test('審查修正:回合在送出回來之前就結束也記得回覆;重複掛斷等同一個結果;送出中掛斷會等送出再停下任務', async () => {
  const r = rig({ send: async () => { r.ended.add('t9'); return 't9'; } });
  r.svc.dial(CALL, 'dev1');
  await r.svc.say(CALL, 'dev1', '很快的問題');
  const st = r.svc.status(CALL, 'dev1');
  assert.equal(st.phase, 'ready'); assert.equal(st.reply, '好的,已經安排。');

  const s = rig();
  s.svc.dial(CALL, 'dev1');
  await s.svc.say(CALL, 'dev1', '你好');
  s.stopAfter = 2;
  const a = s.svc.hangup(CALL, 'dev1'), b = s.svc.hangup(CALL, null);
  assert.deepEqual(await b, { ok: true, reason: '手機掛斷' });
  assert.equal(s.svc.heldBy('chief'), null, '第二次掛斷等到真的釋放才回');
  await a;

  let resolveSend;
  const u = rig({ send: () => new Promise(res => { resolveSend = res; }) });
  u.svc.dial(CALL, 'dev1');
  const said = u.svc.say(CALL, 'dev1', '慢慢送');
  const hung = u.svc.hangup(CALL, 'dev1');
  await new Promise(res => setImmediate(res));
  assert.equal(u.svc.heldBy('chief'), CALL, '送出還沒回來前不釋放');
  u.stopAfter = 1;
  resolveSend('tx');
  await said;
  u.ended.add('tx');
  assert.deepEqual(await hung, { ok: true, reason: '手機掛斷' });
  assert.ok(u.interrupts >= 1, '送出回來後有停下任務');
  assert.equal(u.svc.heldBy('chief'), null);
});

test('手機重送:同一段話回原本的任務,不送第二次;狀態帶說過的話、任務與接聽節點', async () => {
  const r = rig();
  r.svc.dial(CALL, 'dev1');
  assert.deepEqual(r.svc.status(CALL, 'dev1').said, null);
  const a = await r.svc.say(CALL, 'dev1', '幫我排一下');
  const b = await r.svc.say(CALL, 'dev1', '  幫我排一下 ');
  assert.equal(b.taskId, a.taskId);
  assert.equal(r.sent.length, 1, '只送出一次');
  await assert.rejects(r.svc.say(CALL, 'dev1', '別的話'), /回覆上一段|只能說一次/);
  const st = r.svc.status(CALL, 'dev1');
  assert.equal(st.said, '幫我排一下'); assert.equal(st.taskId, a.taskId); assert.equal(st.agentId, 'chief');
  assert.equal(st.reply, null, '還沒回覆是 null');
  r.svc.taskEnded(a.taskId);
  assert.equal((await r.svc.say(CALL, 'dev1', '幫我排一下')).taskId, a.taskId, '回合結束後重送也回原任務');

  const s2 = rig();
  s2.svc.dial(CALL, 'dev1');
  s2.sendError = '總管正在忙';
  await assert.rejects(s2.svc.say(CALL, 'dev1', '你好'));
  assert.equal(s2.svc.status(CALL, 'dev1').said, null, '沒送出就不算說過');
});

test('#7 審查第 5 點:喚醒失敗、喚醒後出錯、喚醒逾時都結束這通並在 status 回原因;出錯不會變成可以說話', async () => {
  const tick = () => new Promise(res => setImmediate(res));
  // 喚醒失敗(wake 丟錯)
  const a = rig({ wake: async () => { throw new Error('session 啟動失敗'); } });
  a.chief.state = 'sleeping';
  assert.equal(a.svc.dial(CALL, 'dev1').phase, 'waking');
  await tick(); await tick();
  assert.equal(a.svc.heldBy('chief'), null, '釋放預約');
  const sa = a.svc.status(CALL, 'dev1');
  assert.equal(sa.phase, 'ended'); assert.match(sa.reason, /喚醒總管失敗:session 啟動失敗/);
  assert.equal(a.released, 1);
  // 喚醒途中進入 error
  const b = rig();
  b.chief.state = 'sleeping';
  b.svc.dial(CALL, 'dev1');
  b.svc.agentState('chief', 'planning');
  b.svc.agentState('chief', 'error');
  await tick();
  assert.equal(b.svc.heldBy('chief'), null);
  const sb = b.svc.status(CALL, 'dev1');
  assert.equal(sb.phase, 'ended', '出錯不能轉成 ready'); assert.match(sb.reason, /喚醒後出錯/);
  // 撥號時就在 error(不是喚醒中):照常可以說話
  const c = rig();
  c.chief.state = 'error';
  assert.equal(c.svc.dial(CALL, 'dev1').phase, 'ready');
  c.svc.agentState('chief', 'error');
  assert.equal(c.svc.status(CALL, 'dev1').phase, 'ready');
  // 喚醒逾時
  const d = rig();
  d.chief.state = 'sleeping';
  d.svc.dial(CALL, 'dev1');
  d.tick(WAKE_MAX_MS - 1000); d.svc.status(CALL, 'dev1'); d.svc.sweep();
  assert.equal(d.svc.heldBy('chief'), CALL);
  d.tick(2000); d.svc.status(CALL, 'dev1'); d.svc.sweep();
  await tick();
  assert.equal(d.svc.heldBy('chief'), null);
  assert.match(d.svc.status(CALL, 'dev1').reason, /沒有醒來/);
});

test('#7 審查第 3 點:掛斷後保留結果(stuck、原因、接聽節點),重送掛斷與查狀態查得到;別的裝置查不到', async () => {
  const s = rig();
  s.svc.dial(CALL, 'dev1');
  await s.svc.say(CALL, 'dev1', '你好');
  const first = await s.svc.hangup(CALL, 'dev1');
  assert.deepEqual(first, { ok: true, stuck: true, reason: '手機掛斷' });
  const interrupts = s.interrupts;
  assert.deepEqual(await s.svc.hangup(CALL, 'dev1'), first, '重送掛斷回同樣的結果');
  assert.equal(s.interrupts, interrupts, '重送不會再停一次');
  const st = s.svc.status(CALL, 'dev1');
  assert.deepEqual([st.phase, st.stuck, st.reason, st.agentId, st.said, st.taskId], ['ended', true, '手機掛斷', 'chief', '你好', 'task1']);
  assert.equal(s.svc.agentOf(CALL), 'chief', '結束後仍查得到接聽節點(遠端權限檢查用)');
  assert.throws(() => s.svc.status(CALL, 'dev2'), /不是這支裝置/);
  await assert.rejects(s.svc.hangup(CALL, 'dev2'), /不是這支裝置/);
  assert.equal((await s.svc.hangup(CALL, null)).stuck, true, '桌面也查得到');
  assert.match(s.svc.dial(CALL, 'dev1').reason, /已經掛斷\(手機掛斷\)/);
  s.tick(ENDED_KEEP_MS + 1);
  assert.equal(s.svc.agentOf(CALL), null);
  assert.throws(() => s.svc.status(CALL, 'dev1'), /沒有這通/);
});

test('來電的預約(白板 #88):總管忙碌時也能預約、新指令先排隊;接聽時撥號接手並再檢查;放掉後恢復', () => {
  const r = rig();
  r.chief.state = 'working';
  assert.equal(r.svc.reserve('r1'), null, '總管在跑回合也能預約(回合不打斷)');
  assert.equal(r.svc.heldBy('chief'), 'ring:r1', '預約期間新指令會排隊');
  assert.equal(r.svc.reservedRing(), 'r1');
  assert.match(r.svc.reserve('r2'), /另一通來電/);
  // 總管還在跑就接聽:回明確原因,預約保留
  let res = r.svc.dial(CALL, 'dev1', 'r1');
  assert.equal(res.ok, false); assert.match(res.reason, /還在執行回合/);
  assert.equal(r.svc.reservedRing(), 'r1');
  r.chief.state = 'idle';
  res = r.svc.dial(CALL, 'dev1', 'wrong');
  assert.equal(res.ok, false); assert.match(res.reason, /換成新的一通/);
  assert.deepEqual(r.svc.dial(CALL, 'dev1', 'r1'), { ok: true, phase: 'ready' }, '待命時接聽成功');
  assert.equal(r.svc.reservedRing(), null, '撥號接手預約');
  assert.equal(r.svc.heldBy('chief'), CALL);
  r.svc.releaseReservation('r1');
  assert.equal(r.svc.heldBy('chief'), CALL, '已經接手的預約放不掉');
  // 來電結束後才接:說明來電已結束
  const x = rig();
  x.svc.reserve('r9');
  const before = x.released;
  x.svc.releaseReservation('r9');
  assert.equal(x.svc.heldBy('chief'), null);
  assert.equal(x.released, before + 1, '放掉時通知排隊的指令繼續送出');
  res = x.svc.dial(CALL, 'dev1', 'r9');
  assert.equal(res.ok, false); assert.match(res.reason, /來電已經結束/);
  assert.match(rig({}).svc.reserve('a') ?? '', /^$/);
  const y = rig(); y.svc.dial(CALL, 'dev1');
  assert.match(y.svc.reserve('r1'), /正在通話/);
});

test('保險:來電的預約超過上限(7 分鐘)由 sweep 放掉,不讓總管的佇列卡住', () => {
  const r = rig();
  r.svc.reserve('r1');
  r.tick(6 * 60_000); r.svc.sweep();
  assert.equal(r.svc.reservedRing(), 'r1');
  r.tick(2 * 60_000); r.svc.sweep();
  assert.equal(r.svc.reservedRing(), null);
  assert.equal(r.svc.heldBy('chief'), null);
});

test('通話中的後續通知(白板 #96):總管回完才送、回覆照樣交給語音;使用者仍可說一次;掛斷時沒送的改走佇列', async () => {
  const replies = [], fallback = [];
  let reply = '好的,已經請 Imare 處理。';
  const r = rig({ replyOf: () => reply, replied: (callId, agentId, text) => replies.push(text), fallback: (id, text) => fallback.push(text) });
  r.svc.dial(CALL, 'dev1');
  assert.equal(r.svc.followUpOpen('chief'), true);
  assert.equal(r.svc.followUpOpen('other'), false);
  assert.equal(r.svc.followUp('other', 'x'), false, '不是通話中的節點不收');
  const s = await r.svc.say(CALL, 'dev1', '請 Imare 修遮罩');
  // 總管還在回(talking):通知先排著
  assert.equal(r.svc.followUp('chief', '(主控台:節點回報。)Imare 完成了'), true);
  assert.equal(r.sent.length, 1, '回合中不插送');
  r.ended.add(s.taskId); reply = '好的,已經請 Imare 處理。';
  r.svc.taskEnded(s.taskId);
  await new Promise(res => setImmediate(res));
  assert.equal(r.sent.length, 2, '回完上一段就接著送通知');
  assert.match(r.sent[1].text, /Imare 完成了/);
  assert.equal(r.sent[1].callId, CALL, '用通話身分送(回覆會用語音念)');
  reply = 'Imare finished the mask fix.';
  r.ended.add('task2');
  r.svc.taskEnded('task2');
  assert.equal(r.svc.status(CALL, 'dev1').reply, 'Imare finished the mask fix.', '手機查得到新的回覆');
  assert.deepEqual(replies, ['好的,已經請 Imare 處理。', 'Imare finished the mask fix.'], '兩段回覆都交給語音合成');
  await assert.rejects(r.svc.say(CALL, 'dev1', '再說一次'), /只能說一次/, '使用者一通仍只能說一次');
  // 使用者還沒說話時收到通知:先排著(不擋使用者那一次說話,手機也要說過話才念回覆),使用者說完、總管回完再處理
  const x = rig({ replyOf: () => 'ok' });
  x.svc.dial(CALL2, 'dev1');
  x.svc.followUp('chief', '白板更新');
  await new Promise(res => setImmediate(res));
  assert.equal(x.sent.length, 0, '使用者還沒說話:通知先排著');
  const xs = await x.svc.say(CALL2, 'dev1', '我想問進度');
  assert.equal(x.sent[0].text, '我想問進度', '使用者那一次說話照常');
  x.ended.add(xs.taskId); x.svc.taskEnded(xs.taskId);
  await new Promise(res => setImmediate(res));
  assert.equal(x.sent.length, 2);
  assert.equal(x.sent[1].text, '白板更新', '回完才處理通知');
  assert.equal((await x.svc.say(CALL2, 'dev1', '我想問進度')).taskId, xs.taskId, '重送同一段話回使用者那一段的任務');
  // 掛斷時還沒送的通知改走一般佇列
  const y = rig({ fallback: (id, text) => fallback.push(text) });
  y.svc.dial(CALL, 'dev1');
  const t = await y.svc.say(CALL, 'dev1', '幫我看白板');
  y.svc.followUp('chief', '沒送到的通知');
  y.ended.add(t.taskId);
  await y.svc.hangup(CALL, 'dev1');
  assert.ok(fallback.includes('沒送到的通知'), '掛斷後改走佇列');
});

for (const [name, fn] of tests) { await fn(); passed++; console.log('[ok]', name); }
console.log(`\n${passed} 項通過`);
