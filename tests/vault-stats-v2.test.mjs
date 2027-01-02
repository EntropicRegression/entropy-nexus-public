// 驗收:統計檔格式版本 2(docs/統計檔v2格式.md,2.0 白板 #238)。
// - buildVaultStats 輸出 格式版本、經歷、目前專案ID、前身ID、節點別名,存點多 sessionId、損壞、還原對象;舊欄位不變。
// - store 的節點經歷:第一次建表補上目前那一段、換對話/搬資料夾/換後台自動判斷結束原因、終止時結束在「封存」。
// - 樣本檔 tests/fixtures/nexus-stats-v2.sample.json 由這裡的合成資料產生,給記憶寶庫寫契約測試;格式改了要重新產生:
//   UPDATE_FIXTURES=1 node tests/vault-stats-v2.test.mjs
// 用法:在 app 資料夾執行 node tests/vault-stats-v2.test.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildVaultStats, STATS_FORMAT_VERSION } from '../src/main/vault-stats.ts';
import { Store } from '../src/main/store.ts';
import { backendInfos } from '../src/shared/backends.ts';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, 'fixtures', 'nexus-stats-v2.sample.json');
const NOW = Date.UTC(2026, 11, 17, 8, 0, 0);
const T = (d, h = 0) => Date.UTC(2026, 11, d, h, 0, 0);

// 合成資料(樣本檔的來源)。路徑一律是假的;專案ID 是主控台的專案識別(正規化後的根目錄路徑),寶庫會轉成代號
const PROJ = { 'D:/work/alpha': 'd:/work/alpha', 'D:/work/beta': 'd:/work/beta', 'D:/work/alpha/sub': 'd:/work/alpha' };
const segments = {
  // 線上節點:換過一次對話(附交接摘要)、搬過一次資料夾,目前在 beta
  'node-aaaa1111': [
    { sessionId: 'sess-a3', backend: 'claude', cwd: 'D:/work/beta', startedAt: T(15), endedAt: null, endReason: null, handoff: null },
    { sessionId: 'sess-a2', backend: 'claude', cwd: 'D:/work/alpha', startedAt: T(10), endedAt: T(15), endReason: '搬資料夾', handoff: null },
    { sessionId: 'sess-a1', backend: 'claude', cwd: 'D:/work/alpha/sub', startedAt: T(1), endedAt: T(10), endReason: '換對話', handoff: 'nodes/交接/甲-node-aaa/2026-12-10-1.md' },
  ],
  // 已終止的節點:換過後台,最後封存
  'node-bbbb2222': [
    { sessionId: 'sess-b2', backend: 'codex', cwd: 'D:/work/alpha', startedAt: T(5), endedAt: T(12), endReason: '封存', handoff: null },
    { sessionId: 'sess-b1', backend: 'claude', cwd: 'D:/work/alpha', startedAt: T(2), endedAt: T(5), endReason: '換後台', handoff: null },
  ],
};
const sp = (o) => ({ time: '2026-12-12T10:00:00+08:00', backend: 'codex', size: 2048, ...o });
const savepoints = {
  // 最新一份損壞 → 還原對象是第二份;第三份是舊 session 的,只列出
  'node-bbbb2222': [
    sp({ path: 'nodes/封存/_存點/node-bbbb2222/20261212-100000', sessionId: 'sess-b2', damaged: true }),
    sp({ path: 'nodes/封存/_存點/node-bbbb2222/20261211-090000', sessionId: 'sess-b2', time: '2026-12-11T09:00:00+08:00' }),
    sp({ path: 'nodes/封存/_存點/node-bbbb2222/20261204-180000', sessionId: 'sess-b1', backend: 'claude', time: '2026-12-04T18:00:00+08:00' }),
  ],
};
const input = () => ({
  now: NOW, portraitsDir: 'D:/vault-sample/portraits',
  // 後台表(白板 #249):內建三家加一個使用者新增的 ACP 後台
  backends: [...backendInfos().filter(b => b.builtin), { id: 'gemini-acp', label: 'Gemini CLI', color: '#ff8fc8', builtin: false }],
  live: [{ id: 'node-aaaa1111', name: '甲', character: '', backend: 'claude', sessionId: 'sess-a3', cwd: 'D:/work/beta', state: 'idle' }],
  removed: [{ id: 'node-bbbb2222', name: '乙', character: '', backend: 'codex', sessionId: 'sess-b2', cwd: 'D:/work/alpha' }],
  // 只剩封存檔的舊節點:已經用別名併進「甲」
  archives: [{ nodeId: 'node-old00000', name: '甲', character: '', backend: 'antigravity', sessionId: 'sess-old', cwd: 'D:/work/alpha', tasks: 4, done: 3, completionRate: 0.75, accepted: 2, rejected: 0, cases: 1, avatar: null, portrait: null, at: T(1), projects: [{ id: 'd:/work/alpha', name: 'alpha' }] }],
  tasks: [], cases: [], dispatches: [], meetings: [], cliSessions: null,
  dirExists: () => true, images: () => ({ avatar: null, portrait: null }),
  savepoints: id => savepoints[id] ?? [],
  sessionFileExists: (b, s) => !(b === 'codex' && s === 'sess-b2'),
  segments: id => segments[id] ?? [],
  projectIdOf: cwd => PROJ[cwd] ?? null,
  // 舊 ID → 現在的 ID;指向自己的不收
  aliases: { 'node-old00000': 'node-aaaa1111', 'node-self': 'node-self' },
});

test('格式版本 2,舊的頂層欄位都還在', () => {
  const out = buildVaultStats(input());
  assert.equal(STATS_FORMAT_VERSION, 2);
  assert.equal(out.格式版本, 2);
  for (const k of ['更新時間', '圖像目錄', '節點', '協作', '同席', '協作不含總管', '同席不含總管', '協作專案不含總管', '專案表', '總管任期']) assert.ok(k in out, k);
  assert.deepEqual(out.節點別名, { 'node-old00000': 'node-aaaa1111' }, '指向自己的別名不收');
});

test('每個節點的舊欄位不變,另外多 經歷、目前專案ID、前身ID', () => {
  const out = buildVaultStats(input());
  const a = out.節點['node-aaaa1111'];
  for (const k of ['名稱', '角色', '狀態', '任務數', '完成數', '完成率', '驗收數', '退回數', '判例數', '專案', '專案ID', '專案任務數', '總管', '頭像路徑', '立繪路徑', 'session', '存點']) assert.ok(k in a, k);
  assert.deepEqual(Object.keys(a.session), ['後台', 'sessionId', '主控台有紀錄', 'CLI有紀錄', '工作目錄存在', '可接回']);
  assert.equal(a.目前專案ID, 'd:/work/beta');
  assert.deepEqual(a.前身ID, ['node-old00000']);
  assert.deepEqual(a.經歷.map(g => [g.sessionId, g.後台ID, g.專案ID, g.結束原因]), [
    ['sess-a3', 'claude', 'd:/work/beta', null],
    ['sess-a2', 'claude', 'd:/work/alpha', '搬資料夾'],
    ['sess-a1', 'claude', 'd:/work/alpha', '換對話'],
  ]);
  assert.equal(a.經歷[0].結束, null, '目前這一段沒有結束時間');
  assert.equal(a.經歷[2].開始, '2026-12-01T00:00:00.000Z');
  assert.equal(a.經歷[2].交接摘要, 'nodes/交接/甲-node-aaa/2026-12-10-1.md');
  assert.ok(!JSON.stringify(out).includes('D:/work'), '經歷不帶工作目錄,只有專案ID');
  // 只剩封存檔的節點也在,沒有經歷
  assert.deepEqual(out.節點['node-old00000'].經歷, []);
  assert.deepEqual(out.節點['node-old00000'].前身ID, []);
});

test('存點:損壞的不可還原,還原對象是新到舊第一份可還原的,最多一份', () => {
  const b = buildVaultStats(input()).節點['node-bbbb2222'];
  assert.deepEqual(b.存點.map(s => [s.sessionId, s.損壞, s.可還原, s.還原對象]), [
    ['sess-b2', true, false, false],
    ['sess-b2', false, true, true],
    ['sess-b1', false, false, false],
  ]);
  assert.equal(b.session.可接回, true, '還有一份可還原的,點喚醒會有結果');
  assert.deepEqual(b.經歷.map(g => g.結束原因), ['封存', '換後台']);
  // 只有損壞的存點:沒有還原對象、不可接回
  const only = buildVaultStats({ ...input(), savepoints: id => (id === 'node-bbbb2222' ? [savepoints[id][0]] : []) }).節點['node-bbbb2222'];
  assert.equal(only.存點.filter(s => s.還原對象).length, 0);
  assert.equal(only.session.可接回, false);
  // 原檔還在(接回直接用原檔)或沒檢查原檔:沒有還原對象
  const fileThere = buildVaultStats({ ...input(), sessionFileExists: () => true }).節點['node-bbbb2222'];
  assert.equal(fileThere.存點.filter(s => s.還原對象).length, 0);
  const unchecked = buildVaultStats({ ...input(), sessionFileExists: undefined }).節點['node-bbbb2222'];
  assert.equal(unchecked.存點.filter(s => s.還原對象).length, 0);
});

test('合計:自己加上前身ID 的數字(主控台算好);舊 ID 那筆照樣保留自己的數字', () => {
  const out = buildVaultStats(input());
  assert.deepEqual(out.節點['node-aaaa1111'].合計, { 任務數: 4, 完成數: 3, 驗收數: 2, 退回數: 0, 判例數: 1 });
  assert.equal(out.節點['node-aaaa1111'].任務數, 0, '自己的數字不變');
  assert.equal(out.節點['node-old00000'].任務數, 4, '舊 ID 那筆保留');
  assert.deepEqual(out.節點['node-old00000'].合計, { 任務數: 4, 完成數: 3, 驗收數: 2, 退回數: 0, 判例數: 1 }, '舊 ID 自己沒有前身，合計等於自己');
  // 撤銷別名:合計回到自己的數字
  const none = buildVaultStats({ ...input(), aliases: {} });
  assert.deepEqual(none.節點['node-aaaa1111'].合計, { 任務數: 0, 完成數: 0, 驗收數: 0, 退回數: 0, 判例數: 0 });
});

test('沒提供新的輸入時:經歷、前身ID 是空清單,目前專案ID 是 null,別名是空物件', () => {
  const { segments: _s, projectIdOf: _p, aliases: _a, ...old } = input();
  const out = buildVaultStats(old);
  const a = out.節點['node-aaaa1111'];
  assert.deepEqual([a.經歷, a.前身ID, a.目前專案ID], [[], [], null]);
  assert.deepEqual(out.節點別名, {});
});

test('樣本檔和目前的輸出一致(給記憶寶庫的契約樣本)', () => {
  const text = `${JSON.stringify(buildVaultStats(input()), null, 1)}\n`;
  if (process.env.UPDATE_FIXTURES === '1') { mkdirSync(dirname(FIXTURE), { recursive: true }); writeFileSync(FIXTURE, text); }
  assert.equal(readFileSync(FIXTURE, 'utf8').replace(/\r\n/g, '\n'), text, '格式改了:用 UPDATE_FIXTURES=1 重新產生樣本檔,並通知記憶寶庫');
});

// ---- store 的節點經歷 ----
const agent = (o) => ({ id: 'n1', name: 'n', character: '', model: '', worktree: null, backend: 'claude', cwd: 'D:/a', permissionMode: 'ask', sessionId: 's1', state: 'idle', detail: '', createdAt: T(1), ...o });

test('經歷:第一次建表時補上每個節點目前那一段,已終止的結束在「封存」', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-seg-'));
  const file = join(dir, 'nexus.db');
  try {
    let st = new Store(file);
    st.insertAgent(agent({ id: 'live', sessionId: 's-live', createdAt: T(3) }));
    st.insertAgent(agent({ id: 'gone', sessionId: 's-gone', createdAt: T(2) }));
    st.insertAgent(agent({ id: 'none', sessionId: null }));
    st.markRemoved('gone');
    st.close();
    // 模擬舊版資料庫:還沒有 node_sessions 表
    const raw = new DatabaseSync(file); raw.exec('DROP TABLE node_sessions'); raw.close();
    st = new Store(file);
    const all = st.loadSegments();
    assert.deepEqual(all.get('live').map(g => [g.sessionId, g.startedAt, g.endedAt, g.endReason]), [['s-live', T(3), null, null]]);
    const gone = all.get('gone')[0];
    assert.equal(gone.endReason, '封存');
    assert.ok(gone.endedAt >= T(2));
    assert.equal(all.has('none'), false, '沒有 session 的節點沒有經歷');
    st.close();
    // 再開一次不會重複補
    st = new Store(file);
    assert.equal(st.loadSegments().get('live').length, 1);
    st.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('經歷:相同不動;換對話、搬資料夾、換後台自動判斷原因;終止結束在「封存」,接回開新的一段', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-seg-'));
  try {
    const st = new Store(join(dir, 'nexus.db'));
    st.recordSegment('n1', { sessionId: 's1', backend: 'claude', cwd: 'D:/a' }, undefined, T(1));
    st.recordSegment('n1', { sessionId: 's1', backend: 'claude', cwd: 'D:/a' }, undefined, T(2));
    st.recordSegment('n1', { sessionId: 's2', backend: 'claude', cwd: 'D:/a' }, undefined, T(3));
    st.recordSegment('n1', { sessionId: 's2', backend: 'claude', cwd: 'D:/b' }, undefined, T(4));
    st.recordSegment('n1', { sessionId: 's3', backend: 'codex', cwd: 'D:/b' }, undefined, T(5));
    st.recordSegment('n1', { sessionId: null, backend: 'codex', cwd: 'D:/b' }, undefined, T(6));
    st.closeSegment('n1', '封存', T(7));
    st.closeSegment('n1', '封存', T(8));
    st.recordSegment('n1', { sessionId: 's3', backend: 'codex', cwd: 'D:/b' }, undefined, T(9));
    const segs = st.loadSegments().get('n1');
    assert.deepEqual(segs.map(g => [g.sessionId, g.cwd, g.startedAt, g.endedAt, g.endReason]), [
      ['s3', 'D:/b', T(9), null, null],
      ['s3', 'D:/b', T(5), T(7), '封存'],
      ['s2', 'D:/b', T(4), T(5), '換後台'],
      ['s2', 'D:/a', T(3), T(4), '搬資料夾'],
      ['s1', 'D:/a', T(1), T(3), '換對話'],
    ]);
    // 指定原因時用指定的
    st.recordSegment('n1', { sessionId: 's4', backend: 'codex', cwd: 'D:/b' }, '修復', T(10));
    assert.equal(st.loadSegments().get('n1')[1].endReason, '修復');
    st.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

console.log(`\n${passed} 項通過`);
