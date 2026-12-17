// 驗收:Antigravity 對話歷史裡內嵌媒體的修復(src/main/agy-media.ts)。
// 用合成的對話檔(和 agy 一樣的 steps 表與 protobuf 結構)檢查:只移除音訊與影片、圖片保留、先備份、說明文字、沒有可移除的就不動檔案。
// 用法:在 app 資料夾執行 node tests/agy-media.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildFields, isMediaBudgetError, parseFields, stripAgyConversationMedia, stripMessage } from '../src/main/agy-media.ts';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };

const bytes = s => ({ wt: 2, raw: Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8') });
const msg = (fields) => buildFields(fields);
const f = (no, v) => ({ no, ...bytes(v) });
const blob = (head, size) => Buffer.concat([Buffer.from(head, 'latin1'), Buffer.alloc(size, 7)]);

/** 和 agy 的 read_file 工具結果同樣的形狀:/140 { 1: 參數, 2: { 1: 說明, 3: 描述, 4: { 1: MIME, 2: 資料 }, 6: 型別 } } */
function readFileStep(mime, data, path) {
  const result = msg([
    f(1, `Showing binary file of type ${mime}`),
    f(3, `description: <file:///${path}>`),
    f(4, msg([f(1, mime), f(2, data)])),
    f(6, 'type.googleapis.com/exa.cortex.core.tools.ReadFile'),
  ]);
  return msg([f(1, 'step-meta'), f(140, msg([f(1, `{"Path":"${path}"}`), f(2, result)]))]);
}

function rig() {
  const root = mkdtempSync(join(tmpdir(), 'agy-media-'));
  mkdirSync(join(root, 'conversations'));
  const id = '492e64f2-5016-4f96-82e5-23e72eeb5287';
  const db = new DatabaseSync(join(root, 'conversations', `${id}.db`));
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, step_payload blob)');
  const put = db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)');
  put.run(0, 1, msg([f(1, '使用者的指令')]));
  put.run(1, 132, readFileStep('audio/wav', blob('RIFF....WAVEfmt ', 300000), 'C:/w/a.wav'));
  put.run(2, 132, readFileStep('image/png', blob('\x89PNG', 50000), 'C:/w/b.png'));
  put.run(3, 132, readFileStep('video/mp4', blob('....ftypmp42', 200000), 'C:/w/c.mp4'));
  put.run(4, 15, msg([f(1, '回覆'.repeat(800))]));
  db.close();
  return { root, id, file: join(root, 'conversations', `${id}.db`) };
}
const rows = file => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare('SELECT idx, step_payload p FROM steps ORDER BY idx').all().map(r => ({ idx: r.idx, p: Buffer.from(r.p) })); } finally { db.close(); } };
const resultOf = p => parseFields(parseFields(parseFields(p).find(x => x.no === 140).raw).find(x => x.no === 2).raw);

test('辨識內嵌媒體超過上限的錯誤訊息', () => {
  assert.ok(isMediaBudgetError('agent executor error: generating and executing: resolving message[66] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824'));
  assert.ok(isMediaBudgetError('AGY_ERROR: {"short_error":"... request media exceeds limit 25165824"}'));
  assert.ok(!isMediaBudgetError('agy 行程結束(代碼 1):quota exhausted'));
});

test('protobuf 解析後重建,位元組完全相同', () => {
  const p = readFileStep('audio/wav', blob('RIFF', 5000), 'C:/w/a.wav');
  assert.deepEqual(buildFields(parseFields(p)), p);
  assert.equal(parseFields(Buffer.from([0xff, 0xff])), null);
});

test('移除音訊與影片、保留圖片,先備份再改寫', () => {
  const { root, id, file } = rig();
  try {
    const before = rows(file);
    const r = stripAgyConversationMedia(root, id, new Date(2026, 11, 17, 12, 30, 5));
    assert.equal(r.removed, 2);
    assert.equal(r.bytes, 300016 + 200012);
    assert.ok(r.backupDir && r.backupDir.endsWith(`${id}-20261217-123005`));
    // 備份是改寫前的原檔
    const bak = rows(join(r.backupDir, `${id}.db`));
    assert.deepEqual(bak.map(x => x.p), before.map(x => x.p));
    const after = rows(file);
    assert.equal(after.length, 5);
    // 音訊那一步:媒體欄位不見,說明改寫,路徑與其他欄位都在
    const a = resultOf(after[1].p);
    assert.ok(!a.some(x => x.no === 4));
    const note = a.find(x => x.no === 1).raw.toString('utf8');
    assert.match(note, /^Showing binary file of type audio\/wav \(300016 bytes\)\. The inline audio content was removed/);
    assert.match(a.find(x => x.no === 3).raw.toString('utf8'), /C:\/w\/a\.wav/);
    assert.ok(after[1].p.length < 2000);
    // 影片同樣移除
    assert.ok(!resultOf(after[3].p).some(x => x.no === 4));
    assert.match(resultOf(after[3].p).find(x => x.no === 1).raw.toString('utf8'), /type video\/mp4/);
    // 圖片與一般步驟不動
    assert.deepEqual(after[2].p, before[2].p);
    assert.deepEqual(after[0].p, before[0].p);
    assert.deepEqual(after[4].p, before[4].p);
    const db = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('沒有可移除的媒體時不改檔、不建立備份', () => {
  const { root, id, file } = rig();
  try {
    stripAgyConversationMedia(root, id);
    const once = readFileSync(file);
    const r = stripAgyConversationMedia(root, id);
    assert.deepEqual(r, { removed: 0, bytes: 0, backupDir: null });
    assert.deepEqual(readFileSync(file), once);
    assert.equal(readdirSync(join(root, 'conversations-backup')).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('對話 ID 格式錯誤或找不到紀錄檔時丟出說明', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-media-'));
  try {
    assert.throws(() => stripAgyConversationMedia(root, '../x'), /格式/);
    assert.throws(() => stripAgyConversationMedia(root, '492e64f2-5016-4f96-82e5-23e72eeb5287'), /找不到/);
    assert.ok(!existsSync(join(root, 'conversations-backup')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('小的或不像媒體的欄位不受影響', () => {
  assert.equal(stripMessage(msg([f(1, 'audio/wav'), f(2, 'tiny')])), null);
  // MIME 像但資料太小
  assert.equal(stripMessage(msg([f(5, msg([f(1, 'audio/wav'), f(2, Buffer.alloc(100))])), f(6, Buffer.alloc(2000))])), null);
  // 大資料但 MIME 是文字
  assert.equal(stripMessage(msg([f(5, msg([f(1, 'text/plain'), f(2, Buffer.alloc(5000))]))])), null);
});

console.log(`\n${passed} 項通過`);
