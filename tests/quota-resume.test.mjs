// 驗收:額度恢復後自動繼續(白板 #218):額度錯誤判斷、重置時間、可接續的任務,以及等待的放行規則(時間到、輪詢、一家後台一次一個、同時上限、放棄條件)。
// 用法:在 app 資料夾執行 node tests/quota-resume.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { holdResetAt, isQuotaError, liveUsed, QuotaResume, recovered, resetFromMessage, resumable, FALLBACK_MS, GRACE_MS, POLL_MS, QUOTA_PAUSE_PREFIX } = await import('../src/main/quota-resume.ts');

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };

const T0 = 1_800_000_000_000;
const sec = ms => Math.floor(ms / 1000);

test('額度錯誤:各家說法都認得,一般錯誤不算', () => {
  for (const m of ['Claude AI usage limit reached|1800003600', "You've hit your limit · resets 3pm", '5-hour limit reached ∙ resets 3pm', "You've hit your usage limit. Try again in 2 hours.", 'RESOURCE_EXHAUSTED: quota exceeded', 'usageLimitExceeded', 'Rate limit exceeded', 'You have exhausted your capacity on this model', 'You have exhausted your daily quota', 'Quota reached']) assert.ok(isQuotaError(m), m);
  for (const m of ['', null, '模擬錯誤:被限速(429)', 'API Error: 500 Internal Server Error', 'context window limit', 'Context limit reached · /compact or /clear to continue', '分支失敗']) assert.ok(!isQuotaError(m), String(m));
});

test('錯誤訊息裡的重置時間:合理範圍內才採用', () => {
  assert.equal(resetFromMessage('Claude AI usage limit reached|1800003600', T0), 1800003600 * 1000);
  assert.equal(resetFromMessage('usage limit reached', T0), null);
  assert.equal(resetFromMessage('limit reached|1000000000', T0), null);
  assert.equal(resetFromMessage('Try again in 2 hours.', T0), T0 + 2 * 3_600_000);
  assert.equal(resetFromMessage('quota will reset after 1h30m', T0), T0 + 90 * 60_000);
  const at3pm = resetFromMessage("You've hit your limit · resets 3pm", T0);
  assert.equal(new Date(at3pm).getHours(), 15);
  assert.ok(at3pm > T0 && at3pm <= T0 + 86_400_000);
  const at = resetFromMessage('limit resets at 07:30', T0);
  assert.equal(new Date(at).getHours(), 7); assert.equal(new Date(at).getMinutes(), 30);
  assert.equal(resetFromMessage('resets 3', T0), null, '只有數字不像時刻');
});

test('重置時間已過的視窗當成歸零', () => {
  assert.equal(liveUsed({ label: '5 小時', used: 1, resetsAt: sec(T0) - 10 }, T0), 0);
  assert.equal(liveUsed({ label: '5 小時', used: 1, resetsAt: sec(T0) + 10 }, T0), 1);
  assert.equal(liveUsed({ label: '5 小時', used: 0.7, resetsAt: null }, T0), 0.7);
});

test('等待的重置時間:取用滿的視窗裡最晚的;用滿的沒有重置時間就是 null', () => {
  const w5 = { label: '5 小時', used: 1, resetsAt: sec(T0) + 3600 };
  const wk = { label: '每週', used: 0.95, resetsAt: sec(T0) + 86400 };
  const low = { label: '每週', used: 0.2, resetsAt: sec(T0) + 86400 };
  assert.equal(holdResetAt([w5, low], 0.9, T0), (sec(T0) + 3600) * 1000);
  assert.equal(holdResetAt([w5, wk], 0.9, T0), (sec(T0) + 86400) * 1000);
  assert.equal(holdResetAt([{ label: 'x', used: 1, resetsAt: null }], 0.9, T0), null);
  assert.equal(holdResetAt([low], 0.9, T0), null);
  assert.ok(recovered([low], 0.9, T0));
  assert.ok(!recovered([w5], 0.9, T0));
});

test('可接續的任務:使用者、遠端、白板交辦的才接;協作流程、會議、通話、互相呼叫、接續回合不接', () => {
  assert.ok(resumable(undefined, 'desktop'));
  assert.ok(resumable(undefined, 'remote'));
  assert.ok(resumable({ id: 'board', name: '白板', board: { itemId: 'x' } }, 'board'));
  assert.ok(!resumable({ id: 'flow:1', name: 'f', flow: { runId: 'r', assignmentId: 'a', stepId: 's' } }, 'flow'));
  assert.ok(!resumable({ id: 'n1', name: '節點', meeting: true }, 'interop'));
  assert.ok(!resumable({ id: 'call', name: '通話', call: { callId: 'c' } }, 'call'));
  assert.ok(!resumable({ id: 'n1', name: '節點' }, 'interop'));
  assert.ok(!resumable(undefined, 'case'));
  assert.ok(!resumable({ id: 'quota-resume', name: 'x', resume: true }, 'desktop'));
});

/** 假的 core:可以調整時間、節點、用量與名額。 */
function rig(opts = {}) {
  const st = { now: T0, on: true, canStart: true, agents: new Map(), windows: [], usageAt: 0, released: [], notes: [], saved: [] };
  const qr = new QuotaResume({
    on: () => st.on,
    agent: id => st.agents.get(id),
    windows: () => st.windows,
    usageAt: () => st.usageAt,
    threshold: () => 0.9,
    canStart: () => st.canStart,
    release: h => st.released.push(h.agentId),
    changed: list => st.saved.push(list.map(h => h.agentId)),
    note: (id, text) => st.notes.push([id, text]),
    now: () => st.now,
  }, opts.saved ?? []);
  const addAgent = (id, backend = 'claude', extra = {}) => st.agents.set(id, { id, backend, parentId: null, queuePaused: null, ...extra });
  return { st, qr, addAgent };
}

test('設定關著不記;記下後會存起來', () => {
  const { st, qr, addAgent } = rig();
  addAgent('a');
  st.on = false;
  assert.equal(qr.add({ agentId: 'a', backend: 'claude', kind: 'failed', resetsAt: T0 + 1000 }), null);
  st.on = true;
  assert.ok(qr.add({ agentId: 'a', backend: 'claude', kind: 'failed', resetsAt: T0 + 1000 }));
  assert.deepEqual(st.saved.at(-1), ['a']);
});

test('時間到(重置後再等寬限)才放行', () => {
  const { st, qr, addAgent } = rig();
  addAgent('a');
  qr.add({ agentId: 'a', backend: 'claude', kind: 'failed', resetsAt: T0 + 60_000 });
  st.now = T0 + 60_000 + GRACE_MS - 1; qr.tick();
  assert.deepEqual(st.released, []);
  st.now = T0 + 60_000 + GRACE_MS; qr.tick();
  assert.deepEqual(st.released, ['a']);
  assert.equal(qr.list().length, 0);
});

test('不知道重置時間:只相信等待開始後更新的額度資料,恢復了才放行', () => {
  const { st, qr, addAgent } = rig();
  addAgent('a');
  st.windows = [{ label: '5 小時', used: 0.1, resetsAt: null }];
  st.usageAt = T0 - 1000;
  qr.add({ agentId: 'a', backend: 'claude', kind: 'failed', resetsAt: null });
  st.now = T0 + POLL_MS; qr.tick();
  assert.deepEqual(st.released, [], '舊資料看起來沒用滿也不算');
  st.usageAt = T0 + POLL_MS + 500;
  st.now = T0 + POLL_MS + 1000; qr.tick();
  assert.deepEqual(st.released, [], '還沒到下一次檢查');
  st.now = T0 + 2 * POLL_MS; qr.tick();
  assert.deepEqual(st.released, ['a']);
});

test('不知道重置時間、沒有新資料:最晚等 FALLBACK_MS 試一次;沒有額度資料不算恢復', () => {
  const { st, qr, addAgent } = rig();
  addAgent('a');
  st.windows = [];
  st.usageAt = T0 + 1;
  qr.add({ agentId: 'a', backend: 'claude', kind: 'failed', resetsAt: null });
  st.now = T0 + POLL_MS; qr.tick();
  assert.deepEqual(st.released, []);
  st.now = T0 + FALLBACK_MS; qr.tick();
  assert.deepEqual(st.released, ['a']);
});

test('額度資料更新後補上重置時間', () => {
  const { st, qr, addAgent } = rig();
  addAgent('a');
  qr.add({ agentId: 'a', backend: 'claude', kind: 'failed', resetsAt: null });
  st.windows = [{ label: '5 小時', used: 1, resetsAt: sec(T0) + 3600 }];
  qr.usageUpdated('codex');
  assert.equal(qr.get('a').resetsAt, null, '別家後台不影響');
  qr.usageUpdated('claude');
  assert.equal(qr.get('a').resetsAt, (sec(T0) + 3600) * 1000);
});

test('輪詢模式恢復了但沒名額:下一次 tick 就再試,不必等下一輪輪詢', () => {
  const { st, qr, addAgent } = rig();
  addAgent('a');
  st.windows = [{ label: '5 小時', used: 0.1, resetsAt: null }];
  qr.add({ agentId: 'a', backend: 'claude', kind: 'failed', resetsAt: null });
  st.usageAt = T0 + 10;
  st.now = T0 + POLL_MS; st.canStart = false; qr.tick();
  assert.deepEqual(st.released, []);
  st.now += 30_000; st.canStart = true; qr.tick();
  assert.deepEqual(st.released, ['a']);
});

test('同一家後台一次只放一個(先等的先放),不同後台各放一個', () => {
  const { st, qr, addAgent } = rig();
  addAgent('a'); addAgent('b'); addAgent('c', 'codex');
  qr.add({ agentId: 'a', backend: 'claude', kind: 'failed', resetsAt: T0 });
  st.now += 1;
  qr.add({ agentId: 'b', backend: 'claude', kind: 'failed', resetsAt: T0 });
  qr.add({ agentId: 'c', backend: 'codex', kind: 'failed', resetsAt: T0 });
  st.now = T0 + GRACE_MS + 10; qr.tick();
  assert.deepEqual(st.released, ['a', 'c']);
  qr.tick();
  assert.deepEqual(st.released, ['a', 'c', 'b']);
});

test('沒有名額時不放,等下一次', () => {
  const { st, qr, addAgent } = rig();
  addAgent('a');
  qr.add({ agentId: 'a', backend: 'claude', kind: 'failed', resetsAt: T0 });
  st.now = T0 + GRACE_MS; st.canStart = false; qr.tick();
  assert.deepEqual(st.released, []);
  assert.equal(qr.list().length, 1);
  st.canStart = true; qr.tick();
  assert.deepEqual(st.released, ['a']);
});

test('放棄等待:節點刪掉、鎖定休眠、被額度上限暫停的佇列已被使用者恢復', () => {
  const { st, qr, addAgent } = rig();
  addAgent('gone'); addAgent('locked'); addAgent('p', 'codex', { queuePaused: `${QUOTA_PAUSE_PREFIX} 80%` }); addAgent('q', 'antigravity', { queuePaused: `${QUOTA_PAUSE_PREFIX} 80%` });
  for (const [id, backend, kind] of [['gone', 'claude', 'failed'], ['locked', 'claude', 'failed'], ['p', 'codex', 'paused'], ['q', 'antigravity', 'paused']]) qr.add({ agentId: id, backend, kind, resetsAt: T0 + 3_600_000 });
  st.agents.delete('gone');
  st.agents.get('locked').sleepLock = true;
  st.agents.get('p').queuePaused = null;
  qr.tick();
  assert.deepEqual(qr.list().map(h => h.agentId), ['q']);
  assert.ok(st.notes.some(([id]) => id === 'locked'));
});

test('設定關掉:全部取消並留言;使用者接手:drop', () => {
  const { st, qr, addAgent } = rig();
  addAgent('a'); addAgent('b');
  qr.add({ agentId: 'a', backend: 'claude', kind: 'failed', resetsAt: T0 });
  qr.add({ agentId: 'b', backend: 'codex', kind: 'failed', resetsAt: T0 });
  qr.drop('a');
  assert.deepEqual(qr.list().map(h => h.agentId), ['b']);
  st.on = false; qr.tick();
  assert.equal(qr.list().length, 0);
  assert.equal(st.released.length, 0);
  assert.ok(st.notes.some(([id]) => id === 'b'));
});

test('重開主控台:還原存下的等待,壞資料略過', () => {
  const { qr } = rig({ saved: [{ agentId: 'a', backend: 'claude', kind: 'failed', resetsAt: T0, since: T0, lastCheck: T0 }, { agentId: 'b', kind: 'weird' }, null] });
  assert.deepEqual(qr.list().map(h => h.agentId), ['a']);
});

console.log(`\n${passed} 項通過`);
