// 新增同名節點時「延續這個角色」或「開新角色」(2.0 白板 #240):兩條路在資料庫與統計檔 v2 的樣子
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/main/store.ts';
import { buildVaultStats } from '../src/main/vault-stats.ts';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };

const T = (d, h = 0) => Date.UTC(2026, 11, d, h, 0, 0);
const agent = (o) => ({ id: 'old-1111', name: '甲', character: '', model: '', worktree: null, backend: 'claude', cwd: 'D:/a', permissionMode: 'ask', sessionId: 's1', state: 'idle', detail: '', createdAt: T(1), ...o });

/** 用資料庫的內容組統計檔(和 core.statsInput 同樣的來源)。 */
function stats(st) {
  const segs = st.loadSegments();
  const live = st.loadAgents().map(a => ({ id: a.id, name: a.name, character: a.character, backend: a.backend, sessionId: a.sessionId, cwd: a.cwd, state: a.state }));
  const removed = st.loadRemovedAgents().map(r => ({ id: r.agent.id, name: r.agent.name, character: r.agent.character, backend: r.agent.backend, sessionId: r.agent.sessionId, cwd: r.agent.cwd }));
  return buildVaultStats({
    now: T(20), portraitsDir: 'D:/p', live, removed, archives: [], tasks: [], cases: [], dispatches: [], meetings: [], cliSessions: null,
    dirExists: () => true, images: () => ({ avatar: null, portrait: null }),
    segments: id => segs.get(id) ?? [], projectIdOf: cwd => cwd.toLowerCase(),
  });
}

/** 一個用過一段對話、已經終止的節點「甲」。 */
function withRemoved(dir) {
  const st = new Store(join(dir, 'nexus.db'));
  st.insertAgent(agent({}));
  st.recordSegment('old-1111', { sessionId: 's1', backend: 'claude', cwd: 'D:/a' }, undefined, T(1));
  st.markRemoved('old-1111');
  st.closeSegment('old-1111', '封存', T(5));
  return st;
}

test('延續這個角色：沿用同一個節點 ID,經歷多一段，建立時間保留、session 清空', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-cont-'));
  try {
    const st = withRemoved(dir);
    // core.createAgent 帶 continueFrom 時:同一個 ID、新的設定、session 先清空,啟動後才有新的 session
    const ok = st.reviveAgent(agent({ name: '甲', backend: 'codex', cwd: 'D:/b', model: 'gpt', sessionId: null, state: 'planning', detail: '啟動中', createdAt: T(10) }));
    assert.equal(ok, true);
    const back = st.loadAgents().find(a => a.id === 'old-1111');
    assert.ok(back, '回到面板上的節點清單');
    assert.deepEqual([back.backend, back.cwd, back.model, back.sessionId, back.createdAt], ['codex', 'D:/b', 'gpt', null, T(1)]);
    assert.equal(st.loadRemovedAgents().some(r => r.agent.id === 'old-1111'), false, '不再是已終止');
    // session 開起來後:core 寫回新的 session(updateAgent),並記下新的一段
    st.updateAgent({ ...back, sessionId: 's2', state: 'idle', detail: '', spent: { tokens: 0, usd: 0 } });
    st.recordSegment('old-1111', { sessionId: 's2', backend: 'codex', cwd: 'D:/b' }, undefined, T(10));
    const out = stats(st);
    assert.deepEqual(Object.keys(out.節點), ['old-1111'], '沒有多出新節點');
    const n = out.節點['old-1111'];
    assert.equal(n.狀態, '線上');
    assert.deepEqual(n.經歷.map(g => [g.sessionId, g.後台ID, g.結束原因]), [['s2', 'codex', null], ['s1', 'claude', '封存']]);
    assert.equal(n.目前專案ID, 'd:/b');
    assert.equal(n.session.sessionId, 's2');
    st.close();
  } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 斷言失敗時資料庫還開著 */ } }
});

test('延續只對已終止的節點有效', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-cont-'));
  try {
    const st = new Store(join(dir, 'nexus.db'));
    st.insertAgent(agent({ id: 'live-1' }));
    assert.equal(st.reviveAgent(agent({ id: 'live-1', cwd: 'D:/x' })), false);
    assert.equal(st.loadAgents()[0].cwd, 'D:/a', '在線上的節點不被改');
    assert.equal(st.reviveAgent(agent({ id: 'nobody' })), false);
    st.close();
  } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 斷言失敗時資料庫還開著 */ } }
});

test('開新角色：新的節點 ID,舊節點維持封存，各自有自己的經歷', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-cont-'));
  try {
    const st = withRemoved(dir);
    st.insertAgent(agent({ id: 'new-2222', sessionId: null, createdAt: T(10) }));
    st.recordSegment('new-2222', { sessionId: 's9', backend: 'claude', cwd: 'D:/a' }, undefined, T(10));
    const out = stats(st);
    assert.deepEqual(Object.keys(out.節點).sort(), ['new-2222', 'old-1111']);
    assert.equal(out.節點['old-1111'].狀態, '封存');
    assert.deepEqual(out.節點['old-1111'].經歷.map(g => [g.sessionId, g.結束原因]), [['s1', '封存']]);
    assert.equal(out.節點['new-2222'].狀態, '線上');
    assert.deepEqual(out.節點['new-2222'].經歷.map(g => [g.sessionId, g.結束原因]), [['s9', null]]);
    // 兩者沒有別名關係(合併身分是 #243 的事)
    assert.deepEqual(out.節點別名, {});
    assert.deepEqual(out.節點['new-2222'].前身ID, []);
    st.close();
  } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 斷言失敗時資料庫還開著 */ } }
});

console.log(`\nnode-continue:${passed} 項通過`);
