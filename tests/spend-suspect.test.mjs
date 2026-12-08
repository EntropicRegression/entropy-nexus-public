// 驗收:修正前花費紀錄的「疑似累計」判斷與排除(白板 #138,src/shared/spend-suspect.ts、node-stats、儀表花費)。
// 用法:node --no-warnings tests/spend-suspect.test.mjs
import assert from 'node:assert/strict';
import { addTaskCost, suspectCumulative, excludeSuspectSpend, SUSPECT_CLAUDE_USD, SUSPECT_CUMULATIVE_TOKENS } from '../src/shared/spend-suspect.ts';
import { computeNodeStats } from '../src/shared/node-stats.ts';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };
const t = (backend, cost) => ({ backend, cost });

test('Claude:單回合超過門檻、或有金額卻 0 token 是疑似累計', () => {
  assert.equal(suspectCumulative(t('claude', { tokens: 1e6, usd: SUSPECT_CLAUDE_USD + 0.01 })), true);
  assert.equal(suspectCumulative(t('claude', { tokens: 1e6, usd: SUSPECT_CLAUDE_USD })), false);
  assert.equal(suspectCumulative(t('claude', { tokens: 0, usd: 160 })), true);
  assert.equal(suspectCumulative(t('claude', { tokens: 0, usd: 0 })), false);
  assert.equal(suspectCumulative(t('claude', { tokens: 3e7, usd: 1.2 })), false, 'Claude 的 token 含快取讀取,大不代表累計');
});

test('Codex / Antigravity:token 超過每回合上限是疑似累計', () => {
  for (const b of ['codex', 'antigravity']) {
    assert.equal(suspectCumulative(t(b, { tokens: SUSPECT_CUMULATIVE_TOKENS + 1, usd: 0 })), true);
    assert.equal(suspectCumulative(t(b, { tokens: SUSPECT_CUMULATIVE_TOKENS, usd: 0 })), false);
  }
});

test('修正後記帳(settled)與沒有花費的任務一律不是疑似', () => {
  assert.equal(suspectCumulative(t('claude', { tokens: 1, usd: 99, settled: true })), false);
  assert.equal(suspectCumulative(t('antigravity', { tokens: 9e9, usd: 0, settled: true })), false);
  assert.equal(suspectCumulative({ backend: 'claude' }), false);
});

test('節點統計的花費排除疑似累計任務,並記下被排除的數量', () => {
  const task = (id, backend, cost) => ({ id, agentId: 'a', agentName: 'a', backend, model: '', title: '', status: 'done', note: '', steps: [], subs: [], startedAt: 1, endedAt: 2, cost });
  const s = computeNodeStats([task('1', 'claude', { tokens: 100, usd: 0.5 }), task('2', 'claude', { tokens: 0, usd: 160 }), task('3', 'claude', { tokens: 50, usd: 20, settled: true })]).get('a');
  assert.deepEqual(s.cost, { tokens: 150, usd: 20.5 });
  assert.equal(s.suspectCost, 1);
  assert.equal(s.tasks, 3, '任務數照算,只有花費被排除');
});

test('儀表花費:依日期、後台、節點扣掉疑似累計任務,不低於 0,不改輸入', () => {
  const D = ms => new Date(ms).toISOString().slice(0, 10);
  const day = Date.parse('2026-12-01T12:00:00Z');
  const rows = [
    { date: '2026-12-01', backend: 'claude', agentId: 'a', tokens: 1000, usd: 170 },
    { date: '2026-12-01', backend: 'claude', agentId: 'b', tokens: 500, usd: 1 },
    { date: '2026-12-01', backend: 'codex', agentId: 'a', tokens: 9e6, usd: 0 },
  ];
  const tasks = [
    { ...t('claude', { tokens: 0, usd: 160 }), agentId: 'a', startedAt: day },
    { ...t('claude', { tokens: 100, usd: 10, settled: true }), agentId: 'a', startedAt: day },
    { ...t('codex', { tokens: 99e6, usd: 0 }), agentId: 'a', startedAt: day },
  ];
  const out = excludeSuspectSpend(rows, tasks, D);
  assert.deepEqual(out.map(r => [r.tokens, r.usd]), [[1000, 10], [500, 1], [0, 0]]);
  assert.equal(rows[0].usd, 170);
  assert.equal(excludeSuspectSpend(rows, [], D), rows);
});

test('addTaskCost:新任務與已 settled 的任務維持 settled;升級前的未標記花費不被漂白', () => {
  assert.deepEqual(addTaskCost(undefined, { tokens: 5, usd: 1 }), { tokens: 5, usd: 1, settled: true });
  assert.deepEqual(addTaskCost({ tokens: 5, usd: 1, settled: true }, { tokens: 5, usd: 1 }), { tokens: 10, usd: 2, settled: true });
  const old = addTaskCost({ tokens: 0, usd: 160 }, { tokens: 100, usd: 0.1 });
  assert.equal(old.settled, undefined);
  assert.equal(suspectCumulative({ backend: 'claude', cost: old }), true);
});

console.log(`${passed} 項通過`);
