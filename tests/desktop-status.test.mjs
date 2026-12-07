// 驗收:桌面狀態檔(白板 #77,src/main/desktop-status.ts)。內容白名單、計數、排序與上限、節流寫檔、內容不變不寫、關閉時刪檔。
// 用法:在 app 資料夾執行 node tests/desktop-status.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { desktopStatus, DesktopStatusWriter, DESKTOP_STATUS_SCHEMA, MAX_STATES } = await import('../src/main/desktop-status.ts');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const wait = ms => new Promise(r => setTimeout(r, ms));

const agent = (id, state, over = {}) => ({ id, name: `秘密名稱-${id}`, cwd: 'C:/secret/path', model: 'opus', backend: 'claude', state, parentId: null, createdAt: 0, detail: '工具摘要', ...over });
const item = (id, status, over = {}) => ({ id, seq: 1, projectId: 'p', projectName: '秘密專案', title: '秘密標題', body: '秘密內文', status, log: [], ...over });

/** 遞迴列出所有鍵的路徑(陣列只看元素型別)。 */
function keyPaths(o, prefix = '') {
  const out = [];
  for (const [k, v] of Object.entries(o)) {
    const p = prefix ? `${prefix}.${k}` : k;
    out.push(p);
    if (v && typeof v === 'object' && !Array.isArray(v)) out.push(...keyPaths(v, p));
  }
  return out.sort();
}

test('內容白名單:鍵的集合完全等於規格(日後加了名稱、id、路徑、標題、花費都會讓這個測試失敗)', () => {
  const s = desktopStatus([agent('a', 'working')], [item('i', 'review')], 123);
  assert.deepEqual(keyPaths(s), ['attention', 'board', 'board.proposal', 'board.review', 'board.stuck', 'board.suggestion',
    'nodes', 'nodes.awaiting', 'nodes.busy', 'nodes.error', 'nodes.states', 'nodes.total', 'schema', 'ts']);
  assert.equal(s.schema, DESKTOP_STATUS_SCHEMA);
  assert.equal(s.ts, 123);
  assert.ok(s.nodes.states.every(x => typeof x === 'string'));
  const text = JSON.stringify(s);
  for (const secret of ['秘密', 'secret', 'opus', 'claude', '工具摘要']) assert.ok(!text.includes(secret), `不含 ${secret}`);
});

test('計數:子代理不算、異常含失聯、忙碌含規劃/執行/待授權;白板只算沒刪除的,建議只算待辦;attention 是總和', () => {
  const agents = [
    agent('a1', 'working'), agent('a2', 'planning'), agent('a3', 'awaiting'), agent('a4', 'idle'),
    agent('a5', 'error'), agent('a6', 'lost'), agent('a7', 'sleeping'),
    agent('sub', 'working', { parentId: 'a1' }),
  ];
  const items = [
    item('r1', 'review'), item('r2', 'review', { deleted: true }), item('s1', 'stuck'),
    item('p1', 'todo', { proposal: { by: { kind: 'chief' }, at: 0 } }),
    item('g1', 'todo', { suggestion: { agentId: 'a4', agentName: 'x', reason: '', by: { kind: 'chief' }, at: 0 } }),
    item('g2', 'assigned', { suggestion: { agentId: 'a4', agentName: 'x', reason: '', by: { kind: 'chief' }, at: 0 } }),
    item('d1', 'done'), item('t1', 'todo'),
  ];
  const s = desktopStatus(agents, items, 0);
  assert.deepEqual(s.nodes, { total: 7, busy: 3, awaiting: 1, error: 2, states: ['working', 'planning', 'awaiting', 'idle', 'error', 'lost', 'sleeping'] });
  assert.deepEqual(s.board, { review: 1, stuck: 1, proposal: 1, suggestion: 1 });
  assert.equal(s.attention, 1 + 1 + 1 + 1 + 1);
});

test('states 依建立時間排序、最多 64 筆;沒有節點也沒有項目時全是 0', () => {
  const many = Array.from({ length: 70 }, (_, i) => agent(`n${i}`, i === 0 ? 'idle' : 'sleeping', { createdAt: 1000 - i }));
  const s = desktopStatus(many, [], 0);
  assert.equal(s.nodes.total, 70);
  assert.equal(s.nodes.states.length, MAX_STATES);
  assert.equal(s.nodes.states.at(-1), 'sleeping');
  assert.ok(!s.nodes.states.includes('idle'), '最晚建立的(idle,createdAt 最大)排在 64 筆之外');
  const empty = desktopStatus([], [], 0);
  assert.deepEqual([empty.nodes.total, empty.attention, empty.nodes.states.length], [0, 0, 0]);
});

test('寫檔:多次 request 合併成一次、內容(不含時間)不變就不寫、變了才寫;關閉時刪檔與暫存檔,之後不再寫', async () => {
  let agents = [agent('a', 'idle')];
  const writes = [], removed = [];
  const w = new DesktopStatusWriter('X/desktop-status.json', {
    agents: () => agents, items: () => [], minMs: 20,
    write: async (f, data) => { writes.push({ f, data }); return true; },
    remove: f => removed.push(f),
  });
  await w.flush();
  assert.equal(writes.length, 1);
  w.request(); w.request(); w.request();
  await wait(60);
  assert.equal(writes.length, 1, '內容沒變:不寫');
  agents = [agent('a', 'working')];
  w.request(); w.request();
  await wait(60);
  assert.equal(writes.length, 2, '內容變了:合併成一次寫入');
  assert.equal(writes[1].data.nodes.busy, 1);
  w.close();
  assert.deepEqual(removed, ['X/desktop-status.json', 'X/desktop-status.json.tmp']);
  agents = [agent('a', 'error')];
  w.request();
  await wait(60);
  assert.equal(writes.length, 2, '關閉後不再寫');
});

test('寫到一半主控台關閉:寫完後再刪一次(改名可能晚於刪檔)', async () => {
  let release;
  const removed = [];
  const w = new DesktopStatusWriter('Y/s.json', {
    agents: () => [agent('a', 'idle')], items: () => [],
    write: () => new Promise(r => { release = () => r(true); }),
    remove: f => removed.push(f),
  });
  const p = w.flush();
  w.close();
  assert.equal(removed.length, 2);
  release();
  await p;
  assert.equal(removed.length, 4, '寫完後又刪了一次');
});

test('真的寫檔:先寫暫存再改名,內容是合法 JSON;關閉後檔案不在', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-desktop-status-'));
  const file = join(dir, 'desktop-status.json');
  const w = new DesktopStatusWriter(file, { agents: () => [agent('a', 'awaiting')], items: () => [item('i', 'stuck')] });
  assert.equal(await w.flush(), true);
  const s = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(s.schema, DESKTOP_STATUS_SCHEMA);
  assert.equal(s.attention, 2);
  assert.ok(!existsSync(`${file}.tmp`), '沒有留下暫存檔');
  w.close();
  assert.ok(!existsSync(file), '關閉後刪檔');
});

test('心跳:內容沒變時,超過心跳間隔也會重寫(更新 ts,讀的一方用來判斷主控台還活著);未知的狀態不會原樣寫出', async () => {
  let now = 1000;
  const writes = [];
  const w = new DesktopStatusWriter('Z/s.json', {
    agents: () => [agent('a', 'idle'), agent('b', '某段自由文字')], items: () => [], minMs: 5, heartbeatMs: 10_000, now: () => now,
    write: async (f, data) => { writes.push(data); return true; }, remove: () => {},
  });
  await w.flush();
  assert.deepEqual(writes[0].nodes.states, ['idle', 'unknown'], '未知的狀態寫成 unknown');
  now += 5_000; w.request(); await wait(30);
  assert.equal(writes.length, 1, '還沒到心跳間隔:不寫');
  now += 6_000; w.request(); await wait(30);
  assert.equal(writes.length, 2, '超過心跳間隔:重寫');
  assert.equal(writes[1].ts, now, 'ts 更新');
  w.close();
});

for (const [name, fn] of tests) { await fn(); passed++; console.log('[ok]', name); }
console.log(`\n${passed} 項通過`);
