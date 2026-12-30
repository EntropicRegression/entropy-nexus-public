// 驗收:Antigravity 轉移工作區(實驗功能,白板 #253;src/main/agy-relocate.ts)。
// 用合成的對話檔(和 agy 1.5.32、1.6.4 一樣的 trajectory_metadata_blob 結構)檢查:兩處 URI 都換掉、其他欄位原樣、先備份、
// 路徑長度不同也能重新編碼、格式不符時不動檔案也不備份;多個工作區時只換節點原本的資料夾並放到第一個、拿掉舊的 git 資料、
// 找不到或有多個符合時停下。
// 用法:在 app 資料夾執行 node tests/agy-relocate.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildFields, parseFields } from '../src/main/agy-media.ts';
import { agyWorkspaceUri, relocateAgyConversation, restoreAgyConversation, rewriteTrajectoryWorkspace } from '../src/main/agy-relocate.ts';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };

const s = (no, v) => ({ no, wt: 2, raw: Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8') });
const n = (no, v) => ({ no, wt: 0, raw: Buffer.from([v]) });
const OLD = 'file:///C:/work/wsA';
const OLD_DIR = fileURLToPath(OLD);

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
  const r = rewriteTrajectoryWorkspace(b, OLD_DIR, nu);
  assert.equal(r.oldUri, OLD);
  assert.deepEqual(uris(r.buf), [nu, nu]);
  assert.ok(r.buf.length > b.length);
  assert.deepEqual(r.buf, traj(nu), '和直接用新 URI 建出來的一樣(其他欄位與順序不變)');
  assert.deepEqual(rewriteTrajectoryWorkspace(r.buf, fileURLToPath(nu), OLD).buf, b, '換回去和原本完全一樣');
});

test('格式和預期不同時丟出錯誤:兩處不一致、少了欄位、不是 protobuf', () => {
  assert.throws(() => rewriteTrajectoryWorkspace(traj(OLD, 'file:///C:/other'), OLD_DIR, 'file:///C:/x'), /不一致/);
  assert.throws(() => rewriteTrajectoryWorkspace(buildFields([s(7, OLD)]), OLD_DIR, 'file:///C:/x'), /找不到工作區欄位/);
  assert.throws(() => rewriteTrajectoryWorkspace(Buffer.from([0xff, 0xff, 0xff]), OLD_DIR, 'file:///C:/x'), /無法完整解析/);
  assert.throws(() => rewriteTrajectoryWorkspace(traj('not-a-uri'), OLD_DIR, 'file:///C:/x'), /不一致/);
});

test('改寫對話檔:先備份,只改工作區紀錄,其他表不動', () => {
  const { root, id, file } = rig(traj());
  try {
    const dir = process.platform === 'win32' ? 'C:\\work\\wsB' : '/work/wsB';
    const r = relocateAgyConversation(root, id, OLD_DIR, dir, new Date(2026, 11, 18, 9, 5, 7));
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
    assert.throws(() => relocateAgyConversation(bad.root, bad.id, OLD_DIR, join(bad.root, 'x')), /agy 改版/);
    assert.deepEqual(readBlob(bad.file), before);
    assert.equal(existsSync(join(bad.root, 'conversations-backup')), false);
  } finally { rmSync(bad.root, { recursive: true, force: true }); }
  const empty = rig(null);
  try {
    assert.throws(() => relocateAgyConversation(empty.root, empty.id, OLD_DIR, join(empty.root, 'x')), /工作區紀錄有 0 筆/);
    assert.throws(() => relocateAgyConversation(empty.root, 'aaaaaaaa-0000', OLD_DIR, join(empty.root, 'x')), /找不到/);
    assert.throws(() => relocateAgyConversation(empty.root, '../evil/..', OLD_DIR, join(empty.root, 'x')), /格式不對/);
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
    assert.throws(() => relocateAgyConversation(ide.root, ide.id, OLD_DIR, join(ide.root, 'x')), /寫法/);
    assert.deepEqual(readBlob(ide.file), before);
    assert.equal(existsSync(join(ide.root, 'conversations-backup')), false);
  } finally { rmSync(ide.root, { recursive: true, force: true }); }
});

test('還原備份:對話檔回到改寫前', () => {
  const { root, id, file } = rig(traj());
  try {
    const r = relocateAgyConversation(root, id, OLD_DIR, join(root, 'wsB'));
    assert.notDeepEqual(uris(readBlob(file)), [OLD, OLD]);
    restoreAgyConversation(root, id, r.backupDir);
    assert.deepEqual(uris(readBlob(file)), [OLD, OLD]);
    assert.throws(() => restoreAgyConversation(root, id, join(root, 'nope')), /找不到備份/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---- 多個工作區(主控台啟動 agy 時用 --add-dir 加了附件、上傳、互通外掛三個資料夾) ----
const ADDS = ['file:///C:/data/attachments', 'file:///C:/data/uploads', 'file:///C:/data/interop/agy/node-1'];
const NEW = 'file:///C:/work/wsB';
const plain = (uri) => buildFields([s(1, uri), s(3, '')]);
const gitEntry = (uri, repo = uri) => buildFields([s(1, uri), s(2, repo), s(3, buildFields([s(1, 'acme/demo'), s(2, 'https://example.com/acme/demo.git')])), s(4, 'master')]);
/** entries:[URI, 欄位 1 的內容] 的清單。 */
const multi = (entries, seven = entries.map(e => e[0])) => buildFields([
  ...entries.map(e => s(1, e[1])),
  s(2, Buffer.from([8, 1])), s(3, '11111111-2222-3333-4444-555555555555'),
  ...seven.map(u => s(7, u)),
  s(15, Buffer.from([1, 2, 3])), s(18, 'default-cli-project'), n(25, 1),
]);
const p = (uri) => [uri, plain(uri)];
const moved = multi([p(NEW), ...ADDS.map(p)]);

test('多個工作區:只換節點原本的資料夾,附加資料夾與其他欄位原樣', () => {
  const r = rewriteTrajectoryWorkspace(multi([p(OLD), ...ADDS.map(p)]), OLD_DIR, NEW);
  assert.equal(r.oldUri, OLD);
  assert.deepEqual(r.buf, moved);
});

test('主要工作區不在第一個:換掉後放到第一個(agy 以第一個當預設目錄),附加資料夾先後不變', () => {
  for (const at of [1, 2, 3]) {
    const list = ADDS.map(p);
    list.splice(at, 0, p(OLD));
    assert.deepEqual(rewriteTrajectoryWorkspace(multi(list), OLD_DIR, NEW).buf, moved);
  }
});

test('有 git 資料(根目錄、遠端、分支):舊的拿掉,附加資料夾自己的 git 資料不動', () => {
  assert.deepEqual(rewriteTrajectoryWorkspace(multi([...ADDS.map(p), [OLD, gitEntry(OLD, 'file:///C:/work')]]), OLD_DIR, NEW).buf, moved);
  const extra = 'file:///C:/work/lib';
  assert.deepEqual(
    rewriteTrajectoryWorkspace(multi([[OLD, gitEntry(OLD)], [extra, gitEntry(extra)]]), OLD_DIR, NEW).buf,
    multi([p(NEW), [extra, gitEntry(extra)]]));
});

test('新資料夾原本就在附加清單裡:不重複列', () => {
  assert.deepEqual(rewriteTrajectoryWorkspace(multi([p(OLD), p(ADDS[0]), p(NEW), p(ADDS[1]), p(ADDS[2])]), OLD_DIR, NEW).buf, moved);
});

test('找不到或有多個符合的工作區:停下,不改、不備份', () => {
  assert.throws(() => rewriteTrajectoryWorkspace(multi([p(OLD), ...ADDS.map(p), p(OLD)]), OLD_DIR, NEW), /有 2 個都是/);
  const none = rig(multi(ADDS.map(p)));
  try {
    const before = readBlob(none.file);
    assert.throws(() => relocateAgyConversation(none.root, none.id, OLD_DIR, join(none.root, 'x')), /3 個工作區裡,沒有節點目前的資料夾/);
    assert.deepEqual(readBlob(none.file), before);
    assert.equal(existsSync(join(none.root, 'conversations-backup')), false);
  } finally { rmSync(none.root, { recursive: true, force: true }); }
});

test('多個工作區時兩處清單對不上、有沒看過的子欄位:停下', () => {
  const list = [p(OLD), ...ADDS.map(p)];
  assert.throws(() => rewriteTrajectoryWorkspace(multi(list, [ADDS[0], OLD, ADDS[1], ADDS[2]]), OLD_DIR, NEW), /不一致/);
  assert.throws(() => rewriteTrajectoryWorkspace(multi(list, [OLD, ADDS[0]]), OLD_DIR, NEW), /不一致/);
  assert.throws(() => rewriteTrajectoryWorkspace(multi([[OLD, buildFields([s(1, OLD), s(3, ''), s(9, 'x')])]]), OLD_DIR, NEW), /沒看過/);
});

test('登記的路徑大小寫不同、或經由 junction 指到同一個資料夾,也找得到', () => {
  if (process.platform !== 'win32') return;
  assert.deepEqual(rewriteTrajectoryWorkspace(multi([p(OLD), ...ADDS.map(p)]), OLD_DIR.toLowerCase(), NEW).buf, moved);
  const root = mkdtempSync(join(tmpdir(), 'nexus-agy-relocate-'));
  try {
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'link'), 'junction');
    const uri = agyWorkspaceUri(join(root, 'link'));
    assert.deepEqual(rewriteTrajectoryWorkspace(multi([p(uri), ...ADDS.map(p)]), join(root, 'real'), NEW).buf, moved);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

console.log(`\nagy-relocate:${passed} 項通過`);
