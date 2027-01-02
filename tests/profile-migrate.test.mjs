// 舊版側寫遷移(2.0 白板 #239):nodes/<名稱>.md → nodes/<名稱>-<ID前8碼>.md
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateLegacyProfiles, MIGRATE_BACKUP_DIR } from '../src/main/profile-migrate.ts';
import { nodeProfilePath } from '../src/main/memory-write.ts';
import { HEAT_FILE, resetHeat } from '../src/main/vault-sidecar.ts';

let pass = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const ID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const ID_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const ID_C = 'cccccccc-3333-4333-8333-333333333333';
const ID_D = 'dddddddd-4444-4444-8444-444444444444';

function vault() {
  const v = mkdtempSync(join(tmpdir(), 'nexus-mig-'));
  mkdirSync(join(v, 'nodes', '封存'), { recursive: true });
  return v;
}
const put = (v, rel, text) => writeFileSync(join(v, ...rel.split('/')), text);
const read = (v, rel) => readFileSync(join(v, ...rel.split('/')), 'utf8');
const nodesDir = v => readdirSync(join(v, 'nodes')).filter(f => f.endsWith('.md')).sort();
const backups = v => { try { return readdirSync(join(v, ...MIGRATE_BACKUP_DIR.split('/'))).sort(); } catch { return []; } };

test('有節點ID 的舊檔只改名、內容不變，並先備份', () => {
  const v = vault();
  const text = `---\n種類: node\n節點ID: ${ID_A}\n節點: 甲\n---\n\n## 特長\n- 寫程式\n`;
  put(v, 'nodes/甲.md', text);
  const r = migrateLegacyProfiles(v, []);
  assert.deepEqual(r.moved, [{ from: 'nodes/甲.md', to: 'nodes/甲-aaaaaaaa.md', addedId: false }]);
  assert.deepEqual(nodesDir(v), ['甲-aaaaaaaa.md']);
  assert.equal(read(v, 'nodes/甲-aaaaaaaa.md'), text);
  assert.deepEqual(backups(v), ['甲.md']);
  assert.equal(read(v, `${MIGRATE_BACKUP_DIR}/甲.md`), text);
  // 遷移後依 ID 找得到原本的側寫
  assert.equal(nodeProfilePath(v, { id: ID_A, name: '甲' }), 'nodes/甲-aaaaaaaa.md');
  rmSync(v, { recursive: true, force: true });
});

test('重跑不重複遷移也不重複備份', () => {
  const v = vault();
  put(v, 'nodes/甲.md', `---\n節點ID: ${ID_A}\n---\n內容\n`);
  migrateLegacyProfiles(v, []);
  const again = migrateLegacyProfiles(v, []);
  assert.deepEqual(again, { moved: [], skipped: [] });
  assert.deepEqual(nodesDir(v), ['甲-aaaaaaaa.md']);
  assert.deepEqual(backups(v), ['甲.md']);
  rmSync(v, { recursive: true, force: true });
});

test('沒有節點ID:名稱對到唯一一個節點才補 ID 改名;對不到或對到多個就不動', () => {
  const v = vault();
  put(v, 'nodes/乙.md', '---\n種類: node\n節點: 乙\n---\n乙的側寫\n');
  put(v, 'nodes/丙.md', '---\n種類: node\n---\n丙\n');
  put(v, 'nodes/丁.md', '---\n種類: node\n---\n丁\n');
  put(v, 'nodes/戊.md', '沒有屬性區塊\n');
  const r = migrateLegacyProfiles(v, [
    { id: ID_B, name: '乙' },
    { id: ID_C, name: '丁' }, { id: ID_D, name: '丁' },
    { id: ID_A, name: '戊' },
  ]);
  assert.deepEqual(r.moved, [{ from: 'nodes/乙.md', to: 'nodes/乙-bbbbbbbb.md', addedId: true }]);
  assert.deepEqual(r.skipped.sort((a, b) => a.path.localeCompare(b.path)), [
    { path: 'nodes/丁.md', reason: '沒有節點ID且對到多個節點' },
    { path: 'nodes/丙.md', reason: '沒有節點ID且對不到節點' },
    { path: 'nodes/戊.md', reason: '沒有屬性區塊' },
  ].sort((a, b) => a.path.localeCompare(b.path)));
  assert.equal(read(v, 'nodes/乙-bbbbbbbb.md'), `---\n種類: node\n節點: 乙\n節點ID: ${ID_B}\n---\n乙的側寫\n`);
  assert.equal(existsSync(join(v, 'nodes', '乙.md')), false);
  assert.equal(read(v, `${MIGRATE_BACKUP_DIR}/乙.md`), '---\n種類: node\n節點: 乙\n---\n乙的側寫\n');
  // 沒動的保持原樣，也沒有備份
  assert.deepEqual(backups(v), ['乙.md']);
  // 重跑:略過的仍略過，已遷移的不再動
  const again = migrateLegacyProfiles(v, [{ id: ID_B, name: '乙' }]);
  assert.deepEqual(again.moved, []);
  assert.deepEqual(backups(v), ['乙.md']);
  rmSync(v, { recursive: true, force: true });
});

test('目標檔名已存在就不動;已經帶 ID 後綴的不算舊檔', () => {
  const v = vault();
  put(v, 'nodes/甲.md', `---\n節點ID: ${ID_A}\n---\n舊\n`);
  put(v, 'nodes/甲-aaaaaaaa.md', `---\n節點ID: ${ID_A}\n---\n新\n`);
  const r = migrateLegacyProfiles(v, []);
  assert.deepEqual(r.moved, []);
  assert.deepEqual(r.skipped, [{ path: 'nodes/甲.md', reason: '目標檔名已存在' }]);
  assert.equal(read(v, 'nodes/甲.md'), `---\n節點ID: ${ID_A}\n---\n舊\n`);
  assert.deepEqual(backups(v), []);
  rmSync(v, { recursive: true, force: true });
});

test('寫入登記與召回熱度跟著搬到新路徑', () => {
  const v = vault();
  put(v, 'nodes/甲.md', `---\n節點ID: ${ID_A}\n---\n甲\n`);
  put(v, 'nodes/乙.md', '---\n種類: node\n---\n乙\n');
  const sa = statSync(join(v, 'nodes', '甲.md'));
  const sb = statSync(join(v, 'nodes', '乙.md'));
  writeFileSync(join(v, '.nexus-writes.json'), JSON.stringify({
    'nodes/甲.md': { mtime: Math.floor(sa.mtimeMs), size: sa.size },
    'nodes/乙.md': { mtime: Math.floor(sb.mtimeMs), size: sb.size },
    'cases/x.md': { mtime: 1, size: 1 },
  }));
  writeFileSync(join(v, HEAT_FILE), JSON.stringify({
    'nodes/甲.md': { 召回次數: 3, 最後召回: '2026-12-01T00:00:00.000Z' },
    'nodes/甲-aaaaaaaa.md': { 召回次數: 2, 最後召回: '2026-12-05T00:00:00.000Z' },
  }));
  resetHeat(v);
  migrateLegacyProfiles(v, [{ id: ID_B, name: '乙' }]);
  const reg = JSON.parse(readFileSync(join(v, '.nexus-writes.json'), 'utf8'));
  assert.deepEqual(Object.keys(reg).sort(), ['cases/x.md', 'nodes/乙-bbbbbbbb.md', 'nodes/甲-aaaaaaaa.md'].sort());
  // 改名:登記照搬;補 ID:登記更新成新內容(仍算主控台寫的)
  assert.deepEqual(reg['nodes/甲-aaaaaaaa.md'], { mtime: Math.floor(sa.mtimeMs), size: sa.size });
  const nb = statSync(join(v, 'nodes', '乙-bbbbbbbb.md'));
  assert.deepEqual(reg['nodes/乙-bbbbbbbb.md'], { mtime: Math.floor(nb.mtimeMs), size: nb.size });
  const heat = JSON.parse(readFileSync(join(v, HEAT_FILE), 'utf8'));
  assert.deepEqual(heat, { 'nodes/甲-aaaaaaaa.md': { 召回次數: 5, 最後召回: '2026-12-05T00:00:00.000Z' } });
  resetHeat(v);
  rmSync(v, { recursive: true, force: true });
});

test('被使用者改過的舊檔補 ID 後仍標成被改過', () => {
  const v = vault();
  put(v, 'nodes/乙.md', '---\n種類: node\n---\n使用者改過\n');
  writeFileSync(join(v, '.nexus-writes.json'), JSON.stringify({ 'nodes/乙.md': { mtime: 1, size: 1 } }));
  migrateLegacyProfiles(v, [{ id: ID_B, name: '乙' }]);
  const reg = JSON.parse(readFileSync(join(v, '.nexus-writes.json'), 'utf8'));
  assert.equal(reg['nodes/乙-bbbbbbbb.md'].edited, true);
  rmSync(v, { recursive: true, force: true });
});

test('備份已有同名但內容不同的檔案時加序號', () => {
  const v = vault();
  mkdirSync(join(v, ...MIGRATE_BACKUP_DIR.split('/')), { recursive: true });
  put(v, `${MIGRATE_BACKUP_DIR}/甲.md`, '別的內容\n');
  put(v, 'nodes/甲.md', `---\n節點ID: ${ID_A}\n---\n甲\n`);
  migrateLegacyProfiles(v, []);
  assert.deepEqual(backups(v), ['甲-2.md', '甲.md']);
  assert.equal(read(v, `${MIGRATE_BACKUP_DIR}/甲-2.md`), `---\n節點ID: ${ID_A}\n---\n甲\n`);
  rmSync(v, { recursive: true, force: true });
});

test('沒有 nodes 資料夾時什麼都不做', () => {
  const v = mkdtempSync(join(tmpdir(), 'nexus-mig-'));
  assert.deepEqual(migrateLegacyProfiles(v, []), { moved: [], skipped: [] });
  rmSync(v, { recursive: true, force: true });
});

for (const [name, fn] of tests) {
  try { await fn(); pass++; } catch (e) { console.error(`不符:${name}\n`, e); process.exitCode = 1; }
}
console.log(`profile-migrate:${pass} 項通過`);
