// 驗收:後台插件(2.0 白板 #249,docs/後台插件.md)。
// - shared/backends.ts:後台ID 規則、設定驗證、登記表(名稱與外框顏色)、統計檔的後台表。
// - main/backend-plugins.ts:描述檔的讀寫、資料夾載入(壞檔略過)、移除時留底。
// 用法:在 app 資料夾執行 node tests/backend-plugins.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const B = await import('../src/shared/backends.ts');
const P = await import('../src/main/backend-plugins.ts');

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };
const good = { id: 'gemini-acp', label: 'Gemini CLI', color: '#FF8FC8', bin: 'gemini', args: ['--experimental-acp'] };

test('後台ID 規則和寶庫對齊:小寫字母開頭、2–32 字、只有小寫英數與連字號', () => {
  for (const ok of ['ab', 'gemini-acp', 'qwen3', 'a'.repeat(32)]) assert.ok(B.BACKEND_ID_RE.test(ok), ok);
  for (const bad of ['a', 'Gemini', '1abc', '-ab', 'ab_c', 'ab c', 'a'.repeat(33), '中文']) assert.ok(!B.BACKEND_ID_RE.test(bad), bad);
});

test('設定驗證:整理欄位、顏色轉小寫、沒填的給預設', () => {
  const b = B.parseCustomBackend(good);
  assert.deepEqual(b, { id: 'gemini-acp', label: 'Gemini CLI', color: '#ff8fc8', bin: 'gemini', args: ['--experimental-acp'], env: {}, modes: {}, defaultModel: '' });
  const full = B.parseCustomBackend({ ...good, env: { FOO_BAR: '1' }, modes: { ask: 'default', auto: ' yolo ' }, defaultModel: 'pro' });
  assert.deepEqual(full.env, { FOO_BAR: '1' });
  assert.deepEqual(full.modes, { ask: 'default', auto: 'yolo' });
  assert.equal(full.defaultModel, 'pro');
});

test('.cmd 以外的執行檔參數可以有 & 等字元(不經 cmd)', () => {
  assert.deepEqual(B.parseCustomBackend({ ...good, bin: 'agent.exe', args: ['a&b'] }).args, ['a&b']);
});

test('設定驗證:擋下內建或重複的 ID、壞顏色、空執行檔、換行、非文字參數、壞環境變數', () => {
  const bad = [
    [{ ...good, id: 'claude' }, /已經有人用/],
    [{ ...good, id: 'Bad ID' }, /後台ID/],
    [{ ...good, color: 'red' }, /外框顏色/],
    [{ ...good, color: '#12345' }, /外框顏色/],
    [{ ...good, bin: '' }, /執行檔/],
    [{ ...good, bin: 'gemini\r\nrm' }, /執行檔/],
    [{ ...good, args: ['ok', 3] }, /參數/],
    [{ ...good, args: 'acp' }, /參數/],
    [{ ...good, args: ['a\nb'] }, /參數/],
    [{ ...good, env: { 'BAD-KEY': '1' } }, /環境變數/],
    [{ ...good, env: { OK: 1 } }, /環境變數/],
    [{ ...good, label: '' }, /顯示名稱/],
    [{ ...good, label: 'x'.repeat(33) }, /顯示名稱/],
    [{ ...good, label: 'a' + String.fromCharCode(0x200b) + 'b' }, /顯示名稱/],
    [{ ...good, id: 'other' }, /保留字/],
    [{ ...good, id: 'constructor' }, /保留字/],
    [{ ...good, bin: 'C:/tools/agent.CMD', args: ['acp&calc'] }, /cmd/],
    [{ ...good, bin: 'agent.bat', args: ['%PATH%'] }, /cmd/],
    [null, /格式/],
    [[good], /格式/],
  ];
  for (const [raw, re] of bad) assert.throws(() => B.parseCustomBackend(raw), re, JSON.stringify(raw));
  assert.throws(() => B.parseCustomBackend(good, ['gemini-acp']), /已經有人用/);
});

test('登記表:內建三家一直都在,自訂後台可以取代;查不到的後台用 ID 與預設顏色', () => {
  assert.equal(B.backendLabel('claude'), 'Claude Code');
  assert.equal(B.backendColor('codex'), '#5ce0a0');
  assert.equal(B.backendLabel('nope-x'), 'nope-x');
  assert.equal(B.backendColor('nope-x'), B.UNKNOWN_BACKEND_COLOR);
  B.registerBackends([{ id: 'gemini-acp', label: 'Gemini CLI', color: '#ff8fc8' }, { id: 'claude', label: '冒充', color: '#000000' }, { id: 'BAD', label: 'x', color: '#000000' }]);
  assert.equal(B.backendLabel('gemini-acp'), 'Gemini CLI');
  assert.equal(B.backendColor('gemini-acp'), '#ff8fc8');
  assert.equal(B.backendLabel('claude'), 'Claude Code', '內建的不能被蓋掉');
  assert.ok(!B.isKnownBackend('BAD'));
  assert.deepEqual(B.backendInfos().map(b => b.id), ['claude', 'codex', 'antigravity', 'gemini-acp']);
  // 再登記一次(使用者移除了 gemini-acp、新增了 qwen):舊的自訂後台不留
  B.registerBackends([{ id: 'qwen', label: 'Qwen Code', color: 'oops' }]);
  assert.ok(!B.isKnownBackend('gemini-acp'));
  assert.equal(B.backendColor('qwen'), B.UNKNOWN_BACKEND_COLOR, '壞顏色改用預設');
  B.registerBackends([]);
  assert.deepEqual(B.backendInfos().map(b => b.id), [...B.BUILTIN_BACKENDS]);
});

test('統計檔的後台表只放名稱與外框顏色', () => {
  const t = B.backendTable([{ id: 'claude', label: 'Claude Code', color: '#b48cff', builtin: true }, { id: 'x-acp', label: 'X', color: '#123456', builtin: false }]);
  assert.deepEqual(t, { claude: { 名稱: 'Claude Code', 外框顏色: '#b48cff' }, 'x-acp': { 名稱: 'X', 外框顏色: '#123456' } });
});

const dir = mkdtempSync(join(tmpdir(), 'nexus-backends-'));
try {
  test('存檔與載入:一個後台一個檔案,描述檔帶格式代號,沒填的欄位不寫', () => {
    const b = B.parseCustomBackend(good);
    P.saveCustomBackend(dir, b);
    const text = readFileSync(join(dir, 'gemini-acp.json'), 'utf8');
    const obj = JSON.parse(text);
    assert.equal(obj.format, P.BACKEND_FILE_FORMAT);
    assert.ok(!('env' in obj) && !('modes' in obj) && !('defaultModel' in obj));
    assert.ok(!existsSync(join(dir, 'gemini-acp.json.tmp')));
    const r = P.loadCustomBackends(dir);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.list, [b]);
  });

  test('載入時略過壞檔、檔名和 ID 對不上、格式代號不認得、太大的檔案', () => {
    writeFileSync(join(dir, 'broken.json'), '{ not json');
    writeFileSync(join(dir, 'other-name.json'), JSON.stringify({ ...good, id: 'qwen' }));
    writeFileSync(join(dir, 'future.json'), JSON.stringify({ ...good, id: 'future', format: 'nexus.backend/9' }));
    writeFileSync(join(dir, 'huge.json'), JSON.stringify({ ...good, id: 'huge', label: 'x'.repeat(P.BACKEND_FILE_MAX) }));
    writeFileSync(join(dir, 'claude.json'), JSON.stringify({ ...good, id: 'claude' }));
    writeFileSync(join(dir, 'notes.txt'), 'ignored');
    const r = P.loadCustomBackends(dir);
    assert.deepEqual(r.list.map(b => b.id), ['gemini-acp']);
    assert.equal(r.errors.length, 5);
    assert.ok(r.errors.some(e => e.startsWith('other-name.json') && /檔名要是 qwen\.json/.test(e)));
    assert.ok(r.errors.some(e => e.startsWith('future.json') && /不認得的描述檔格式/.test(e)));
    for (const f of ['broken.json', 'other-name.json', 'future.json', 'huge.json', 'claude.json']) rmSync(join(dir, f));
  });

  test('匯出分享時環境變數只帶名稱,值清空', () => {
    const b = B.parseCustomBackend({ ...good, env: { API_KEY: 'secret-value', MODE: 'x' } });
    assert.deepEqual(P.descriptorOf(b, { envValues: false }).env, { API_KEY: '', MODE: '' });
    assert.deepEqual(P.descriptorOf(b).env, { API_KEY: 'secret-value', MODE: 'x' }, '本機存檔保留原值');
    assert.equal(P.parseDescriptor(JSON.stringify(P.descriptorOf(b, { envValues: false }))).env.API_KEY, '', '清空後仍可匯入');
  });

  test('資料夾不存在時是空的', () => {
    assert.deepEqual(P.loadCustomBackends(join(dir, 'missing')), { list: [], errors: [] });
  });

  test('匯入描述檔:接受 BOM、檢查重複 ID', () => {
    const text = String.fromCharCode(0xfeff) + JSON.stringify(P.descriptorOf(B.parseCustomBackend(good)));
    assert.equal(P.parseDescriptor(text).id, 'gemini-acp');
    assert.throws(() => P.parseDescriptor(text, ['gemini-acp']), /已經有人用/);
    assert.throws(() => P.parseDescriptor('[1,2'), /JSON/);
  });

  test('移除:檔案移到「已移除」資料夾留底;找不到或 ID 不合法回傳 false', () => {
    assert.equal(P.removeCustomBackend(dir, 'gemini-acp', Date.UTC(2026, 11, 17, 8, 0, 0)), true);
    assert.ok(!existsSync(join(dir, 'gemini-acp.json')));
    const kept = readdirSync(join(dir, '已移除'));
    assert.deepEqual(kept, ['gemini-acp-2026-12-17T08-00-00-000Z.json']);
    assert.equal(P.removeCustomBackend(dir, 'gemini-acp'), false);
    assert.equal(P.removeCustomBackend(dir, '../x'), false);
    assert.deepEqual(P.loadCustomBackends(dir).list, [], '已移除的不會再被載入');
  });

  test('存檔拒絕不合法的 ID(防止寫到資料夾外)', () => {
    assert.throws(() => P.saveCustomBackend(dir, { ...B.parseCustomBackend(good), id: '../evil' }), /後台ID/);
    mkdirSync(join(dir, 'sub'), { recursive: true });
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nbackend-plugins:${passed} 項通過`);
