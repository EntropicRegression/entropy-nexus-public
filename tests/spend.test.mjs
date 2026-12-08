// 驗收:花費記帳(白板 #138,src/main/spend.ts)。累計值依 session 的基準取差;重開後第一回合、有基準、無基準三種情境。
// 用法:在 app 資料夾執行 node tests/spend.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { settleSpend, estimateClaudeTurnUsd } = await import('../src/main/spend.ts');

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };
const close = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}:${a} ≠ ${b}`);

// 實測(claude 2.1.337,haiku):同一段 session 第一次回報 total 0.00505181,用 --resume 開新行程接回後第二次回報 0.00937914(累計)
const turn2 = {
  total_cost_usd: 0.009379140000000001,
  usage: { input_tokens: 2, cache_creation_input_tokens: 20525, cache_read_input_tokens: 22013, output_tokens: 4, cache_creation: { ephemeral_1h_input_tokens: 20525, ephemeral_5m_input_tokens: 0 }, server_tool_use: { web_search_requests: 0 } },
  modelUsage: { 'claude-haiku-5-5': { inputTokens: 4, outputTokens: 8, cacheReadInputTokens: 40174, cacheCreationInputTokens: 44865, cacheCreationEphemeral5mInputTokens: 0, cacheCreationEphemeral1hInputTokens: 44865, webSearchRequests: 0, costUSD: 0.009379140000000001 } },
};
const TURN1_TOTAL = 0.005051810000000001;

test('重開後第一回合、有基準:累計減基準,不是整段累計', () => {
  const r = settleSpend({ tokens: 42544, total: { usd: turn2.total_cost_usd }, fresh: false, estimate: { usd: 1 } }, { usd: TURN1_TOTAL });
  close(r.usd, turn2.total_cost_usd - TURN1_TOTAL, '這一回合的金額');
  assert.equal(r.tokens, 42544, 'token 用轉接器給的這一回合用量');
  assert.equal(r.estimated, false);
  assert.deepEqual(r.next, { usd: turn2.total_cost_usd }, '記下新的基準');
});

test('重開後第一回合、無基準(接回的舊 session):用估算值,不記成累計', () => {
  const est = estimateClaudeTurnUsd(turn2);
  close(est, turn2.total_cost_usd - TURN1_TOTAL, '只用一個模型時估算等於實際差額');
  const r = settleSpend({ tokens: 42544, total: { usd: turn2.total_cost_usd }, fresh: false, estimate: { usd: est } }, null);
  close(r.usd, est, '採用估算值');
  assert.equal(r.estimated, true);
  assert.deepEqual(r.next, { usd: turn2.total_cost_usd }, '之後的回合以這次的累計為基準');
  // 沒有估算值:記 0,不記累計
  assert.equal(settleSpend({ tokens: 0, total: { tokens: 48_000_000 } }, null).tokens, 0);
});

test('全新 session 的第一回合:沒有基準時累計就是這一回合', () => {
  const r = settleSpend({ tokens: 100, total: { usd: TURN1_TOTAL }, fresh: true }, null);
  close(r.usd, TURN1_TOTAL, '金額');
  assert.equal(r.estimated, false);
});

test('同一行程接著的回合:以上一回合的累計為基準;累計變小時改用估算', () => {
  const a = settleSpend({ tokens: 0, total: { tokens: 1000 }, fresh: true }, null);
  const b = settleSpend({ tokens: 0, total: { tokens: 1500 }, fresh: true }, a.next);
  assert.equal(b.tokens, 500);
  const c = settleSpend({ tokens: 0, total: { tokens: 200 }, estimate: { tokens: 50 } }, b.next);
  assert.equal(c.tokens, 50, '累計比基準小(例如對話被重設):用估算值');
  assert.equal(c.estimated, true);
});

test('沒有累計值的回報(假資料、其他轉接器)照舊直接採用', () => {
  const r = settleSpend({ tokens: 1234, usd: 0.02 }, { usd: 99 });
  assert.equal(r.tokens, 1234); close(r.usd, 0.02, '金額'); assert.equal(r.next, null);
  assert.equal(settleSpend({ tokens: -5, usd: Number.NaN }, null).tokens, 0, '負數與 NaN 當 0');
});

test('估算:多個模型時用加權平均;網路搜尋按次計費;資料不足時回傳 undefined', () => {
  assert.equal(estimateClaudeTurnUsd({ total_cost_usd: 0, usage: {}, modelUsage: {} }), undefined);
  assert.equal(estimateClaudeTurnUsd({ total_cost_usd: 1, usage: {}, modelUsage: {} }), undefined);
  // 累計 0.012 扣掉 1 次搜尋 0.01,權重 1000 → 單價 2e-6
  const r = estimateClaudeTurnUsd({ total_cost_usd: 0.002 + 0.01, usage: { input_tokens: 500, server_tool_use: { web_search_requests: 1 } }, modelUsage: { m: { inputTokens: 1000, webSearchRequests: 1 } } });
  close(r, 500 * 2e-6 + 0.01, '這一回合 = 500 權重 × 單價 + 1 次搜尋');
});

console.log(`\n${passed} 項通過`);
