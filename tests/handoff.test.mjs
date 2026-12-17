// 原地換新對話、保留節點 ID(2.0 白板 #241):交接摘要的位置、內容、帶進新對話的通知，以及經歷與統計檔
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HANDOFF_KIND, HANDOFF_NOTICE_MAX, handoffFolder, handoffNotice, nextHandoffPath, writeHandoff } from '../src/main/handoff.ts';
import { entryFromFile, parseFrontMatter } from '../src/main/memory-vault.ts';
import { nodeProfilePath } from '../src/main/memory-write.ts';
import { migrateLegacyProfiles } from '../src/main/profile-migrate.ts';
import { Store } from '../src/main/store.ts';
import { buildVaultStats } from '../src/main/vault-stats.ts';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };
const tmp = () => mkdtempSync(join(tmpdir(), 'nexus-handoff-'));
const clean = d => { try { rmSync(d, { recursive: true, force: true }); } catch { /* 資料庫還開著 */ } };

const ID = 'abcdef12-3456-4789-8abc-def012345678';
const NODE = { id: ID, name: '甲', backend: 'claude', backendLabel: 'Claude Code', model: 'opus' };
const DAY = new Date(2026, 11, 17, 10, 0, 0);

test('位置:nodes/交接/<名稱>-<ID前8碼>/<日期>-<序號>.md,同一天序號遞增;改名後沿用原資料夾', () => {
  const v = tmp();
  try {
    assert.equal(nextHandoffPath(v, NODE, DAY), 'nodes/交接/甲-abcdef12/2026-12-17-1.md');
    const a = writeHandoff(v, { node: NODE, sessionId: 's1', summary: '第一份', now: DAY });
    assert.equal(a, 'nodes/交接/甲-abcdef12/2026-12-17-1.md');
    const b = writeHandoff(v, { node: NODE, sessionId: 's2', summary: '第二份', now: DAY });
    assert.equal(b, 'nodes/交接/甲-abcdef12/2026-12-17-2.md');
    // 改名後:依 ID 找到原本的資料夾
    assert.equal(handoffFolder(v, { id: ID, name: '甲改名' }), 'nodes/交接/甲-abcdef12');
    // 另一個同名節點有自己的資料夾
    assert.equal(handoffFolder(v, { id: '99999999-0000-4000-8000-000000000000', name: '甲' }), 'nodes/交接/甲-99999999');
  } finally { clean(v); }
});

test('內容：種類「交接摘要」、節點ID、被換掉的 session;祕密會遮罩;主控台索引認得節點ID', () => {
  const v = tmp();
  try {
    const rel = writeHandoff(v, { node: NODE, sessionId: 'sess-old', summary: '進度：寫到一半\n金鑰 sk-ant-abcdefghijklmnopqrstuvwxyz', now: DAY });
    const text = readFileSync(join(v, ...rel.split('/')), 'utf8');
    const { meta, body } = parseFrontMatter(text);
    assert.equal(meta.get('種類'), HANDOFF_KIND);
    assert.equal(meta.get('節點ID'), ID);
    assert.equal(meta.get('sessionId'), 'sess-old');
    assert.equal(meta.get('後台ID'), 'claude');
    assert.match(body, /進度：寫到一半/);
    assert.doesNotMatch(text, /sk-ant-abcdef/);
    const e = entryFromFile(rel, text, 0, text.length);
    assert.equal(e.nodeId, ID);
    assert.equal(e.kind, 'node', '主控台索引照資料夾歸在節點類');
  } finally { clean(v); }
});

test('交接摘要不會被當成側寫，也不會被舊版側寫遷移動到', () => {
  const v = tmp();
  try {
    writeHandoff(v, { node: NODE, sessionId: 's1', summary: '摘要', now: DAY });
    assert.equal(nodeProfilePath(v, { id: ID, name: '甲' }), 'nodes/甲-abcdef12.md', '側寫仍在 nodes/ 頂層');
    assert.deepEqual(migrateLegacyProfiles(v, [{ id: ID, name: '甲' }]), { moved: [], skipped: [] });
  } finally { clean(v); }
});

test('帶進新對話的通知：含摘要全文、說明來源;太長截斷;讀不到是空字串', () => {
  const v = tmp();
  try {
    const rel = writeHandoff(v, { node: NODE, sessionId: 's1', summary: '下一步：補測試', now: DAY });
    const n = handoffNotice(v, rel);
    assert.match(n, /^\(主控台通知:這是一段新的對話/);
    assert.match(n, /下一步：補測試/);
    assert.ok(n.includes(rel));
    const long = writeHandoff(v, { node: NODE, sessionId: 's2', summary: 'x'.repeat(HANDOFF_NOTICE_MAX + 500), now: DAY });
    const ln = handoffNotice(v, long);
    assert.match(ln, /以下省略/);
    assert.ok(ln.length < HANDOFF_NOTICE_MAX + 600);
    assert.equal(handoffNotice(v, 'nodes/交接/不存在.md'), '');
    mkdirSync(join(v, 'nodes', '交接', 'x'), { recursive: true });
    writeFileSync(join(v, 'nodes', '交接', 'x', 'empty.md'), '---\n種類: 交接摘要\n---\n');
    assert.equal(handoffNotice(v, 'nodes/交接/x/empty.md'), '');
  } finally { clean(v); }
});

test('經歷：舊段結束原因「換對話」並記下交接摘要路徑;節點 ID 不變，統計檔只有一個節點', () => {
  const d = tmp();
  try {
    const st = new Store(join(d, 'nexus.db'));
    const T = h => Date.UTC(2026, 11, 17, h);
    st.insertAgent({ id: ID, name: '甲', character: '', model: '', worktree: null, backend: 'claude', cwd: 'D:/a', permissionMode: 'ask', sessionId: 's1', state: 'idle', detail: '', createdAt: T(1) });
    st.recordSegment(ID, { sessionId: 's1', backend: 'claude', cwd: 'D:/a' }, undefined, T(1));
    // core.renewSession:session 清空、結束舊段(換對話 + 交接摘要),新 session 開始時記下新的一段
    const rel = 'nodes/交接/甲-abcdef12/2026-12-17-1.md';
    st.closeSegment(ID, '換對話', T(5), rel);
    st.recordSegment(ID, { sessionId: 's2', backend: 'claude', cwd: 'D:/a' }, undefined, T(6));
    const live = st.loadAgents().map(a => ({ id: a.id, name: a.name, character: '', backend: a.backend, sessionId: 's2', cwd: a.cwd, state: 'idle' }));
    const segs = st.loadSegments();
    const out = buildVaultStats({
      now: T(8), portraitsDir: 'D:/p', live, removed: [], archives: [], tasks: [], cases: [], dispatches: [], meetings: [], cliSessions: null,
      dirExists: () => true, images: () => ({ avatar: null, portrait: null }), segments: id => segs.get(id) ?? [],
    });
    assert.deepEqual(Object.keys(out.節點), [ID]);
    assert.deepEqual(out.節點[ID].經歷.map(g => [g.sessionId, g.結束原因, g.交接摘要]), [['s2', null, null], ['s1', '換對話', rel]]);
    // 沒有交接摘要時不會蓋掉
    st.closeSegment(ID, '換對話', T(7));
    st.recordSegment(ID, { sessionId: 's3', backend: 'claude', cwd: 'D:/a' }, undefined, T(7));
    assert.deepEqual(st.loadSegments().get(ID).map(g => g.handoff), [null, null, rel]);
    st.close();
  } finally { clean(d); }
});

console.log(`\nhandoff:${passed} 項通過`);
