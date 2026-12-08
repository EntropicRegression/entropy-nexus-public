// 驗收:ask_node 的 async 選項與依後台的等待上限(白板 #134,src/main/interop.ts)。
// 用法:在 app 資料夾執行 node tests/interop-ask-async.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
delete process.env.NEXUS_INTEROP_WAIT_MS;
process.env.NEXUS_REPORT_MERGE_MS = '0';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { Interop, REPORT_GRACE_MS, waitMsFor, WAIT_MS_BY_BACKEND } = await import('../src/main/interop.ts');

// 1) 等待上限:各後台比實測的工具逾時(60/120/180 秒)少至少 10 秒
assert.equal(waitMsFor('claude'), 45_000);
assert.equal(waitMsFor('codex'), 105_000);
assert.equal(waitMsFor('antigravity'), 165_000);
for (const [b, cutoff] of [['claude', 60_000], ['codex', 120_000], ['antigravity', 180_000]]) assert.ok(WAIT_MS_BY_BACKEND[b] <= cutoff - 10_000, `${b} 留安全邊際`);
assert.equal(waitMsFor(undefined), 45_000, '不認得的後台用最保守的值');
console.log('[ok] 依後台的等待上限');

const dir = mkdtempSync(join(tmpdir(), 'nexus-ask-async-'));
const agent = (id, name, backend, state = 'idle') => ({ id, name, backend, model: '', cwd: dir, state, permissionMode: 'auto', terminal: false });
function setup(backend = 'claude') {
  const chief = agent('chief', '總管', backend, 'working');
  const worker = agent('w1', 'Imare', 'codex');
  const reports = [];
  const core = {
    snapshot: () => ({ agents: [chief, worker] }),
    knownProjects: async () => [],
    send: async () => { worker.state = 'working'; },
    currentTaskId: () => null, recordDispatch: () => {}, isChief: id => id === 'chief',
    calls: { heldBy: () => null, followUpOpen: () => false },
    requestApproval: async () => 'allow', setMeetings: () => {}, setLinks: () => {},
    deliverReport: (id, text) => reports.push({ id, text }),
  };
  const i = new Interop(join(dir, 'data'));
  i.core = core;
  return { i, chief, reports, pendingOf: () => [...i.pending.values()].at(-1) };
}

// 2) async: true 送出就返回,做完時結果當成節點回報補送
{
  const { i, chief, reports, pendingOf } = setup();
  const t0 = Date.now();
  const out = await i['askNode']('chief', 'Imare', '跑完整測試', '', true);
  assert.ok(Date.now() - t0 < 1000, '1 秒內返回');
  const p = pendingOf();
  assert.equal(p.status, 'running');
  assert.match(out, /不等它做完/);
  assert.ok(out.includes(p.id), '附上 request_id');
  chief.state = 'idle';
  p.parts.push('全部通過。');
  i['finish'](p, 'done', '');
  await new Promise(r => setTimeout(r, REPORT_GRACE_MS + 300));
  assert.equal(reports.length, 1, '補送一次');
  assert.match(reports[0].text, /全部通過。/);
  console.log('[ok] async 送出就返回,結果補送');
}

// 3) async 之後自己 wait_reply 拿到結果,就不再補送
{
  const { i, chief, reports, pendingOf } = setup();
  await i['askNode']('chief', 'Imare', '查一下', '', true);
  const p = pendingOf();
  p.parts.push('查好了。');
  i['finish'](p, 'done', '');
  assert.match(await i['waitReply']('chief', p.id), /查好了。/);
  chief.state = 'idle';
  await new Promise(r => setTimeout(r, REPORT_GRACE_MS + 300));
  assert.equal(reports.length, 0, '已經拿到結果就不補送');
  console.log('[ok] async 後 wait_reply 拿到結果不重複補送');
}

// 4) 呼叫方的後台決定等多久:Codex 呼叫方用 105 秒的上限
{
  const { i, pendingOf } = setup('codex');
  const timers = [];
  const orig = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => { timers.push(ms); return orig(fn, ms, ...a); };
  const ask = i['askNode']('chief', 'Imare', '慢慢做');
  await new Promise(r => orig(r, 50));
  globalThis.setTimeout = orig;
  assert.ok(timers.some(ms => ms > 100_000 && ms <= 105_000), `等待計時器用 Codex 的上限,扣掉已花的時間(看到 ${timers.join(',')})`);
  const p = pendingOf();
  p.parts.push('好了');
  i['finish'](p, 'done', '');
  assert.match(await ask, /好了/);
  console.log('[ok] 等待上限依呼叫方的後台');
}

rmSync(dir, { recursive: true, force: true });
console.log('\n4 項通過');
process.exit(0);
