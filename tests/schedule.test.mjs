// 驗收:排程喚醒(白板 #179):時間解析、建立限制、到期觸發(送出、等額度、未觸發)、重啟判定錯過、每小時上限、排程鏈、節點工具的權限。
// 用法:在 app 資料夾執行 node tests/schedule.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { checkSchedule, parseAfter, parseAt, schedulePrompt, SCHEDULE_LIMITS } = await import('../src/shared/schedule.ts');
const { ScheduleService } = await import('../src/main/schedule.ts');
const { scheduleTool } = await import('../src/main/schedule-tools.ts');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const T0 = new Date(2026, 11, 12, 10, 0, 0, 0).getTime();
const MIN = 60_000, HOUR = 3_600_000;
const user = { kind: 'user' };
const nodeA = { kind: 'node', id: 'a', name: 'Atlas' };
const chief = { kind: 'chief', id: 'c', name: 'Hestia' };

test('相對時間', () => {
  assert.equal(parseAfter('90m'), 90 * MIN);
  assert.equal(parseAfter('2h'), 2 * HOUR);
  assert.equal(parseAfter('1h30m'), 90 * MIN);
  assert.equal(parseAfter('45 分鐘'), 45 * MIN);
  assert.equal(parseAfter('2 小時'), 2 * HOUR);
  assert.equal(parseAfter('1d'), 24 * HOUR);
  for (const bad of ['', 'soon', '2', '2h later']) assert.equal(parseAfter(bad), null, bad);
});

test('絕對時間(本機時間)', () => {
  assert.equal(parseAt('2026-12-13 09:30', T0), new Date(2026, 11, 13, 9, 30).getTime());
  assert.equal(parseAt('2026/12/13 9:05', T0), new Date(2026, 11, 13, 9, 5).getTime());
  assert.equal(parseAt('12/13 09:00', T0), new Date(2026, 11, 13, 9, 0).getTime());
  assert.equal(parseAt('11:00', T0), new Date(2026, 11, 12, 11, 0).getTime(), '今天還沒到');
  assert.equal(parseAt('09:00', T0), new Date(2026, 11, 13, 9, 0).getTime(), '今天已過 → 明天');
  for (const bad of ['', '2026-02-30 09:00', '25:00', 'tomorrow']) assert.equal(parseAt(bad, T0), null, bad);
});

test('建立限制:節點至少 10 分鐘後、最遠 7 天、最多 3 筆、排程鏈 3 次;使用者 1 分鐘後即可、不限筆數', () => {
  const base = { prompt: '回來看測試結果', chain: 0, pendingByNodes: 0 };
  assert.equal(checkSchedule({ ...base, at: T0 + 10 * MIN, by: nodeA }, T0), null);
  assert.match(checkSchedule({ ...base, at: T0 + 9 * MIN, by: nodeA }, T0), /10 分鐘/);
  assert.equal(checkSchedule({ ...base, at: T0 + 2 * MIN, by: user }, T0), null);
  assert.match(checkSchedule({ ...base, at: T0 + 8 * 24 * HOUR, by: user }, T0), /7 天/);
  assert.match(checkSchedule({ ...base, at: T0 + HOUR, by: nodeA, pendingByNodes: 3 }, T0), /3 筆/);
  assert.equal(checkSchedule({ ...base, at: T0 + HOUR, by: user, pendingByNodes: 9 }, T0), null);
  assert.equal(checkSchedule({ ...base, at: T0 + HOUR, by: nodeA, chain: 3 }, T0), null);
  assert.match(checkSchedule({ ...base, at: T0 + HOUR, by: nodeA, chain: 4 }, T0), /排程鏈/);
  assert.match(checkSchedule({ ...base, prompt: ' ', at: T0 + HOUR, by: user }, T0), /提示/);
  assert.match(checkSchedule({ ...base, prompt: 'x'.repeat(SCHEDULE_LIMITS.promptMax + 1), at: T0 + HOUR, by: user }, T0), /字/);
});

test('送出的提示:來源說明、白板項目與回報提醒', () => {
  const s = { id: 's1', agentId: 'a', agentName: 'Atlas', at: T0 + HOUR, prompt: '確認背景訓練跑完', createdBy: nodeA, createdAt: T0, chain: 0 };
  const p = schedulePrompt(s, { seq: 12, title: '訓練模型', lastReport: '背景跑著' });
  assert.match(p, /這是你在 12\/12 10:00 設定、12\/12 11:00 觸發/);
  assert.match(p, /確認背景訓練跑完/);
  assert.match(p, /#12「訓練模型」/);
  assert.match(p, /board_act/);
  assert.match(schedulePrompt({ ...s, createdBy: chief }, null), /總管「Hestia」/);
  assert.match(schedulePrompt({ ...s, createdBy: user }, null), /使用者在/);
});

/** 假的主控台:節點、白板項目、送出結果都可以調整。 */
function rig(saved = []) {
  const st = { now: T0, agents: new Map([['a', { id: 'a', name: 'Atlas', parentId: null }], ['b', { id: 'b', name: 'Vega', parentId: null }]]), items: new Map(), fire: () => ({ ok: true }), fired: [], notes: [], db: new Map(saved.map(x => [x.id, x])), changes: 0 };
  const svc = new ScheduleService({
    load: () => [...st.db.values()],
    save: x => st.db.set(x.id, x),
    remove: id => st.db.delete(id),
    agent: id => st.agents.get(id),
    fire: (x, text) => { const r = st.fire(x); if (r.ok) st.fired.push([x.agentId, text]); return r; },
    boardItem: id => st.items.get(id),
    note: (id, text) => st.notes.push([id, text]),
    changed: () => { st.changes++; },
    now: () => st.now,
  });
  return { st, svc };
}

test('到期觸發:時間到才送,送出後標成已觸發', () => {
  const { st, svc } = rig();
  const s = svc.create({ agentId: 'a', at: T0 + 30 * MIN, prompt: '回來看', by: user });
  st.now = T0 + 29 * MIN; svc.tick();
  assert.equal(st.fired.length, 0);
  st.now = T0 + 30 * MIN; svc.tick();
  assert.equal(st.fired.length, 1);
  assert.match(st.fired[0][1], /回來看/);
  assert.equal(svc.get(s.id).status, 'fired');
  svc.tick();
  assert.equal(st.fired.length, 1, '不重複送');
});

test('額度到上限:留在待觸發,恢復後自動觸發;只留言一次', () => {
  const { st, svc } = rig();
  const s = svc.create({ agentId: 'a', at: T0 + 30 * MIN, prompt: '回來看', by: user });
  st.fire = () => ({ ok: false, reason: '額度已用 95%', quota: true });
  st.now = T0 + 30 * MIN; svc.tick(); svc.tick();
  assert.equal(svc.get(s.id).status, 'pending');
  assert.ok(svc.get(s.id).waitingQuota);
  assert.equal(st.notes.length, 1);
  st.fire = () => ({ ok: true });
  st.now += HOUR; svc.tick();
  assert.equal(svc.get(s.id).status, 'fired');
  assert.equal(svc.get(s.id).waitingQuota, undefined);
});

test('其他原因擋下:標成未觸發並留言;補觸發可以再送', () => {
  const { st, svc } = rig();
  const s = svc.create({ agentId: 'a', at: T0 + 30 * MIN, prompt: '回來看', by: user });
  st.fire = () => ({ ok: false, reason: '使用者鎖定了這個節點的休眠' });
  st.now = T0 + 30 * MIN; svc.tick();
  assert.equal(svc.get(s.id).status, 'blocked');
  assert.match(svc.get(s.id).result, /鎖定/);
  assert.ok(st.notes.some(([id, t]) => id === 'a' && /補觸發/.test(t)));
  st.fire = () => ({ ok: true });
  assert.equal(svc.fireNow(s.id).status, 'fired');
});

test('重開主控台:沒開著時到期的標成錯過,不補跑;改時間後回到待觸發', () => {
  const old = { id: 'old1', agentId: 'a', agentName: 'Atlas', at: T0 - MIN, prompt: 'x', createdBy: user, createdAt: T0 - HOUR, updatedAt: T0 - HOUR, status: 'pending', result: '', chain: 0 };
  const { st, svc } = rig([old]);
  assert.equal(svc.get('old1').status, 'missed');
  svc.tick();
  assert.equal(st.fired.length, 0);
  assert.equal(svc.update('old1', { at: T0 + 5 * MIN }, user).status, 'pending');
  assert.throws(() => svc.update('old1', { prompt: 'y' }, nodeA), /自己設定/);
});

test('節點刪除、白板項目刪除或完成:待觸發的排程自動取消', () => {
  const { st, svc } = rig();
  st.items.set('i1', { seq: 7, title: 't', lastReport: '', status: 'doing' });
  const s1 = svc.create({ agentId: 'a', at: T0 + HOUR, prompt: 'x', itemId: 'i1', by: user });
  const s2 = svc.create({ agentId: 'b', at: T0 + HOUR, prompt: 'x', by: user });
  assert.equal(s1.itemSeq, 7);
  st.items.set('i1', { seq: 7, title: 't', lastReport: '', status: 'done' });
  st.agents.delete('b');
  svc.tick();
  assert.equal(svc.get(s1.id).status, 'cancelled');
  assert.match(svc.get(s1.id).result, /#7 已完成/);
  assert.equal(svc.get(s2.id).status, 'cancelled');
  assert.throws(() => svc.create({ agentId: 'a', at: T0 + HOUR, prompt: 'x', itemId: 'nope', by: user }), /白板項目/);
});

test('全主控台每小時最多觸發 10 次,其餘延後到有名額', () => {
  const { st, svc } = rig();
  for (let i = 0; i < 12; i++) svc.create({ agentId: 'a', at: T0 + 2 * MIN, prompt: `p${i}`, by: user });
  st.now = T0 + 2 * MIN; svc.tick();
  assert.equal(st.fired.length, 10);
  assert.equal(svc.list().filter(s => s.status === 'pending').length, 2);
  assert.ok(svc.list().some(s => /每小時/.test(s.result)));
  st.now = T0 + 2 * MIN + HOUR + 1; svc.tick();
  assert.equal(st.fired.length, 12);
});

test('取消權限:節點只能取消自己設定的', () => {
  const { svc } = rig();
  const mine = svc.create({ agentId: 'a', at: T0 + HOUR, prompt: 'x', by: nodeA });
  const theirs = svc.create({ agentId: 'a', at: T0 + HOUR, prompt: 'x', by: user });
  assert.throws(() => svc.cancel(theirs.id, nodeA), /自己設定/);
  assert.equal(svc.cancel(mine.id.slice(0, 8), nodeA).status, 'cancelled');
});

/** 節點工具的假依賴。 */
function toolRig() {
  const { st, svc } = rig();
  const env = { st, svc, allowed: true, chiefPower: true, from: new Map(), chiefId: 'c' };
  st.agents.set('c', { id: 'c', name: 'Hestia', parentId: null });
  st.items.set('i9', { seq: 9, title: 'job', lastReport: '', status: 'doing' });
  const deps = {
    schedules: svc,
    agents: () => [...st.agents.values()],
    isChief: id => id === env.chiefId,
    nodesAllowed: () => env.allowed,
    chiefPower: () => env.chiefPower,
    currentFrom: id => env.from.get(id),
    findItem: key => (key.replace(/^#/, '') === '9' ? 'i9' : null),
    now: () => st.now,
  };
  return { env, call: (caller, args) => scheduleTool(deps, caller, args) };
}

test('工具:建立、列出、取消;關聯白板項目', async () => {
  const { env, call } = toolRig();
  const r = await call('a', { action: 'create', after: '2h', prompt: '回來看訓練', item: '#9' });
  assert.match(r, /已設定排程喚醒/);
  assert.match(r, /#9/);
  const s = env.svc.list()[0];
  assert.equal(s.at, T0 + 2 * HOUR);
  assert.equal(s.createdBy.kind, 'node');
  assert.match(await call('a', { action: 'list' }), /回來看訓練/);
  assert.match(await call('a', { action: 'cancel', id: s.id.slice(0, 8) }), /已取消/);
  await assert.rejects(call('a', { action: 'create', after: '5m', prompt: 'x' }), /10 分鐘/);
  await assert.rejects(call('a', { action: 'create', at: '09:00', after: '2h', prompt: 'x' }), /擇一/);
});

test('工具:一般節點只能排自己;總管可以替別人排,但關掉總管喚醒權限就不行;整個功能可以關掉', async () => {
  const { env, call } = toolRig();
  await assert.rejects(call('a', { action: 'create', node: 'Vega', after: '1h', prompt: 'x' }), /只能替自己/);
  assert.match(await call('c', { action: 'create', node: 'Vega', after: '1h', prompt: 'x' }), /Vega/);
  assert.equal(env.svc.list()[0].createdBy.kind, 'chief');
  env.chiefPower = false;
  await assert.rejects(call('c', { action: 'create', node: 'Vega', after: '1h', prompt: 'x' }), /總管可以喚醒/);
  env.allowed = false;
  await assert.rejects(call('a', { action: 'list' }), /關掉/);
});

test('工具:排程鏈在排程喚醒的回合裡累加,超過 3 次拒絕', async () => {
  const { env, call } = toolRig();
  let parent = null;
  for (let i = 1; i <= 3; i++) {
    if (parent) env.from.set('a', { id: 'schedule', name: '排程喚醒', schedule: { id: parent.id } });
    await call('a', { action: 'create', after: '1h', prompt: `第 ${i} 次` });
    parent = env.svc.list().find(s => s.prompt === `第 ${i} 次`);
    assert.equal(parent.chain, i - 1);
    // 觸發掉,避免撞到 3 筆上限
    env.svc.cancel(parent.id, { kind: 'user' });
  }
  env.from.set('a', { id: 'schedule', name: '排程喚醒', schedule: { id: parent.id } });
  await call('a', { action: 'create', after: '1h', prompt: '第 4 次' });
  parent = env.svc.list().find(s => s.prompt === '第 4 次');
  assert.equal(parent.chain, 3);
  env.svc.cancel(parent.id, { kind: 'user' });
  env.from.set('a', { id: 'schedule', name: '排程喚醒', schedule: { id: parent.id } });
  await assert.rejects(call('a', { action: 'create', after: '1h', prompt: '第 5 次' }), /排程鏈/);
  env.from.delete('a');
  assert.match(await call('a', { action: 'create', after: '1h', prompt: '使用者交辦的回合裡重新開始' }), /已設定/);
});

test('修正:年底寫明年初的日期算明年', () => {
  const dec28 = new Date(2026, 11, 28, 10, 0).getTime();
  assert.equal(parseAt('1/2 09:00', dec28), new Date(2027, 0, 2, 9, 0).getTime());
});

test('修正:等額度超過上限改成未觸發;只改提示不檢查時間;使用者改節點的排程照使用者限制', () => {
  const { st, svc } = rig();
  const s = svc.create({ agentId: 'a', at: T0 + 30 * MIN, prompt: '回來看', by: nodeA });
  st.fire = () => ({ ok: false, reason: '額度已用 95%', quota: true });
  st.now = T0 + 30 * MIN; svc.tick();
  assert.ok(svc.get(s.id).waitingQuota);
  assert.equal(svc.update(s.id, { prompt: '改過的提示' }, user).prompt, '改過的提示', '時間已過也能只改提示');
  st.now += SCHEDULE_LIMITS.quotaWaitMs + MIN; svc.tick();
  assert.equal(svc.get(s.id).status, 'blocked');
  assert.match(svc.get(s.id).result, /超過 5 小時/);
  assert.equal(svc.update(s.id, { at: st.now + 2 * MIN }, user).status, 'pending', '使用者可以改到 2 分鐘後');
});

test('修正:未觸發、錯過的排程在節點或白板項目消失時也取消', () => {
  const { st, svc } = rig();
  st.items.set('i1', { seq: 3, title: 't', lastReport: '', status: 'doing' });
  const s = svc.create({ agentId: 'a', at: T0 + 30 * MIN, prompt: 'x', itemId: 'i1', by: user });
  st.fire = () => ({ ok: false, reason: '鎖定休眠' });
  st.now = T0 + 30 * MIN; svc.tick();
  assert.equal(svc.get(s.id).status, 'blocked');
  st.items.set('i1', { seq: 3, title: 't', lastReport: '', status: 'done' });
  svc.tick();
  assert.equal(svc.get(s.id).status, 'cancelled');
});

test('修正:請總管替自己再排也算進排程鏈(目標節點剛被排程喚醒過)', async () => {
  const { env, call } = toolRig();
  // 目標節點 a 最近觸發過一筆鏈長 3 的排程
  env.st.db.clear();
  const fired = env.svc.create({ agentId: 'a', at: T0 + 20 * MIN, prompt: 'x', by: nodeA, chain: 3 });
  env.st.now = T0 + 20 * MIN; env.svc.tick();
  assert.equal(env.svc.get(fired.id).status, 'fired');
  await assert.rejects(call('c', { action: 'create', node: 'Atlas', after: '1h', prompt: '再排一次' }), /排程鏈/);
  env.st.now += SCHEDULE_LIMITS.chainWindowMs + MIN;
  assert.match(await call('c', { action: 'create', node: 'Atlas', after: '1h', prompt: '隔很久了' }), /已設定/);
});

test('hasPendingFor:只算承辦節點替這個項目排的、還待觸發的排程(白板 #219)', () => {
  const { st, svc } = rig();
  st.items.set('i1', { seq: 7, title: 't', lastReport: '', status: 'doing' });
  assert.equal(svc.hasPendingFor('i1', 'a'), false);
  const other = svc.create({ agentId: 'b', at: T0 + HOUR, prompt: 'x', itemId: 'i1', by: user });
  assert.equal(svc.hasPendingFor('i1', 'a'), false, '別的節點掛同一個項目不算');
  assert.equal(svc.hasPendingFor('i1', 'b'), true);
  svc.create({ agentId: 'a', at: T0 + 30 * MIN, prompt: 'x', itemId: 'i1', by: user });
  assert.equal(svc.hasPendingFor('i1', 'a'), true);
  st.now = T0 + 30 * MIN; svc.tick();
  assert.equal(svc.hasPendingFor('i1', 'a'), false, '觸發後就不算');
  assert.equal(svc.get(other.id).status, 'pending');
});

for (const [name, fn] of tests) { await fn(); passed++; console.log('[ok]', name); }
console.log(`\n${passed} 項通過`);
