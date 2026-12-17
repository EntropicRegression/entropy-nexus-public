// 驗收:Antigravity 轉移工作區(實驗功能,白板 #253;src/main/agy-relocate.ts)。
// 用合成的對話檔(和 agy 1.5.32 一樣的 trajectory_metadata_blob 結構)檢查:兩處 URI 都換掉、其他欄位原樣、先備份、
// 路徑長度不同也能重新編碼、格式不符時不動檔案也不備份。
// 用法:在 app 資料夾執行 node tests/agy-relocate.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildFields, parseFields } from '../src/main/agy-media.ts';
import { agyWorkspaceUri, relocateAgyConversation, restoreAgyConversation, rewriteTrajectoryWorkspace } from '../src/main/agy-relocate.ts';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };

const s = (no, v) => ({ no, wt: 2, raw: Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8') });
const n = (no, v) => ({ no, wt: 0, raw: Buffer.from([v]) });
const OLD = 'file:///C:/work/wsA';

/** 和 agy 1.5.32 的 trajectory_metadata_blob 同樣的形狀:1={1:uri,3:""}、3/6 uuid、7 uri、15 packed、18 專案名稱。 */
function traj(uri = OLD, uri7 = uri) {
  return buildFields([
    s(1, buildFields([s(1, uri), s(3, '')])),
    s(3, '11111111-2222-3333-4444-555555555555'),
    s(6, '66666666-7777-8888-9999-000000000000'),
    s(7, uri7),
    s(15, Buffer.from([1, 2, 3])),
    s(18, 'default-cli-project'),
    n(20, 5),
  ]);
}
const uris = (buf) => {
  const top = parseFields(buf);
  const f1 = parseFields(top.find(f => f.no === 1).raw);
  return [f1.find(f => f.no === 1).raw.toString('utf8'), top.find(f => f.no === 7).raw.toString('utf8')];
};

function rig(blob) {
  const root = mkdtempSync(join(tmpdir(), 'nexus-agy-relocate-'));
  mkdirSync(join(root, 'conversations'));
  const id = 'd7bd24c2-8a4d-455d-872c-43ad34263790';
  const db = new DatabaseSync(join(root, 'conversations', `${id}.db`));
  db.exec('CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB)');
  if (blob) db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', blob);
  db.prepare('INSERT INTO steps VALUES (?, ?)').run(1, Buffer.from('history mentions file:///C:/work/wsA'));
  db.close();
  return { root, id, file: join(root, 'conversations', `${id}.db`) };
}
const readBlob = (file) => { const db = new DatabaseSync(file, { readOnly: true }); try { return Buffer.from(db.prepare('SELECT data FROM trajectory_metadata_blob').get().data); } finally { db.close(); } };

test('URI 用 agy CLI 的寫法:磁碟代號大寫、空白與中文百分比編碼', () => {
  if (process.platform !== 'win32') return;
  assert.equal(agyWorkspaceUri('c:\\work\\ws 新工作區'), 'file:///C:/work/ws%20%E6%96%B0%E5%B7%A5%E4%BD%9C%E5%8D%80');
  assert.equal(agyWorkspaceUri('D:\\a\\'), 'file:///D:/a');
});

test('兩處 URI 都換掉,其他欄位原樣;路徑變長時重新計算長度', () => {
  const b = traj();
  const nu = 'file:///C:/work/ws%20%E6%96%B0%E5%B7%A5%E4%BD%9C%E5%8D%80/long';
  const r = rewriteTrajectoryWorkspace(b, nu);
  assert.equal(r.oldUri, OLD);
  assert.deepEqual(uris(r.buf), [nu, nu]);
  assert.ok(r.buf.length > b.length);
  assert.deepEqual(r.buf, traj(nu), '和直接用新 URI 建出來的一樣(其他欄位與順序不變)');
  assert.deepEqual(rewriteTrajectoryWorkspace(r.buf, OLD).buf, b, '換回去和原本完全一樣');
});

test('格式和預期不同時丟出錯誤:兩處不一致、少了欄位、不是 protobuf', () => {
  assert.throws(() => rewriteTrajectoryWorkspace(traj(OLD, 'file:///C:/other'), 'file:///C:/x'), /不一致/);
  assert.throws(() => rewriteTrajectoryWorkspace(buildFields([s(7, OLD)]), 'file:///C:/x'), /找不到工作區欄位/);
  assert.throws(() => rewriteTrajectoryWorkspace(Buffer.from([0xff, 0xff, 0xff]), 'file:///C:/x'), /無法完整解析/);
  assert.throws(() => rewriteTrajectoryWorkspace(traj('not-a-uri'), 'file:///C:/x'), /不一致/);
});

test('改寫對話檔:先備份,只改工作區紀錄,其他表不動', () => {
  const { root, id, file } = rig(traj());
  try {
    const dir = process.platform === 'win32' ? 'C:\\work\\wsB' : '/work/wsB';
    const r = relocateAgyConversation(root, id, dir, new Date(2026, 11, 18, 9, 5, 7));
    assert.equal(r.oldUri, OLD);
    assert.deepEqual(uris(readBlob(file)), [r.newUri, r.newUri]);
    assert.equal(r.backupDir, join(root, 'conversations-backup', `${id}-move-20261218-090507`));
    assert.ok(readdirSync(r.backupDir).includes(`${id}.db`));
    assert.deepEqual(uris(readBlob(join(r.backupDir, `${id}.db`))), [OLD, OLD], '備份是改寫前的內容');
    const db = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(Buffer.from(db.prepare('SELECT step_payload FROM steps').get().step_payload).toString(), 'history mentions file:///C:/work/wsA'); } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('格式和預期不同或找不到對話檔:不改、不備份', () => {
  const bad = rig(traj(OLD, 'file:///C:/other'));
  try {
    const before = readBlob(bad.file);
    assert.throws(() => relocateAgyConversation(bad.root, bad.id, join(bad.root, 'x')), /agy 改版/);
    assert.deepEqual(readBlob(bad.file), before);
    assert.equal(existsSync(join(bad.root, 'conversations-backup')), false);
  } finally { rmSync(bad.root, { recursive: true, force: true }); }
  const empty = rig(null);
  try {
    assert.throws(() => relocateAgyConversation(empty.root, empty.id, join(empty.root, 'x')), /工作區紀錄有 0 筆/);
    assert.throws(() => relocateAgyConversation(empty.root, 'aaaaaaaa-0000', join(empty.root, 'x')), /找不到/);
    assert.throws(() => relocateAgyConversation(empty.root, '../evil/..', join(empty.root, 'x')), /格式不對/);
    assert.equal(existsSync(join(empty.root, 'conversations-backup')), false);
  } finally { rmSync(empty.root, { recursive: true, force: true }); }
});

test('磁碟根目錄保留結尾斜線', () => {
  if (process.platform !== 'win32') return;
  assert.equal(agyWorkspaceUri('C:' + String.fromCharCode(92)), 'file:///C:/');
});

test('原本的 URI 寫法和主控台不同(IDE 建立的 file:///c%3A/):不改、不備份', () => {
  const ide = rig(traj('file:///c%3A/work/wsA'));
  try {
    const before = readBlob(ide.file);
    assert.throws(() => relocateAgyConversation(ide.root, ide.id, join(ide.root, 'x')), /寫法/);
    assert.deepEqual(readBlob(ide.file), before);
    assert.equal(existsSync(join(ide.root, 'conversations-backup')), false);
  } finally { rmSync(ide.root, { recursive: true, force: true }); }
});

test('還原備份:對話檔回到改寫前', () => {
  const { root, id, file } = rig(traj());
  try {
    const r = relocateAgyConversation(root, id, join(root, 'wsB'));
    assert.notDeepEqual(uris(readBlob(file)), [OLD, OLD]);
    restoreAgyConversation(root, id, r.backupDir);
    assert.deepEqual(uris(readBlob(file)), [OLD, OLD]);
    assert.throws(() => restoreAgyConversation(root, id, join(root, 'nope')), /找不到備份/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

console.log(`\nagy-relocate:${passed} 項通過`);
