// 驗收:語音服務的交握檔(src/main/voice-handshake.ts):欄位格式、原子寫入、只給目前使用者的權限、覆寫更新、刪除清理、權限設不起來就不寫。
// 用法:在 app 資料夾執行 node tests/voice-handshake.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const H = await import('../src/main/voice-handshake.ts');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const dir = mkdtempSync(join(tmpdir(), 'nexus-voice-hs-'));

test('欄位格式:version、host、port、token、baseUrl、pid、consolePid、startedAt、endpoints', () => {
  const h = H.voiceHandshake({ port: 41234, token: 'abc', pid: 11, consolePid: 22, startedAt: 33 });
  assert.deepEqual(h, {
    version: 1, host: '127.0.0.1', port: 41234, token: 'abc', baseUrl: 'http://127.0.0.1:41234', pid: 11, consolePid: 22, startedAt: 33,
    endpoints: { health: 'GET /health', transcribe: 'POST /transcribe', tts: 'POST /tts', translate: 'POST /translate' },
  });
});

test('寫入:資料夾不存在會建立,內容是完整的 JSON,不留暫存檔;覆寫會換成新內容', async () => {
  const file = join(dir, 'sub', H.VOICE_HANDSHAKE_FILE);
  assert.equal(await H.writeVoiceHandshake(file, H.voiceHandshake({ port: 1, token: 't1', pid: 1, consolePid: 2, startedAt: 3 })), true);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, 't1');
  assert.equal(await H.writeVoiceHandshake(file, H.voiceHandshake({ port: 2, token: 't2', pid: 1, consolePid: 2, startedAt: 4 })), true);
  const j = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(j.token, 't2'); assert.equal(j.port, 2);
  assert.deepEqual(readdirSync(join(dir, 'sub')), [H.VOICE_HANDSHAKE_FILE], '沒有留下 .tmp');
});

test('權限:只有目前使用者(Windows 拿掉繼承,只授權目前使用者的 SID;其他系統 0600)', async () => {
  const file = join(dir, 'acl', H.VOICE_HANDSHAKE_FILE);
  assert.equal(await H.writeVoiceHandshake(file, H.voiceHandshake({ port: 1, token: 'secret', pid: 1, consolePid: 2, startedAt: 3 })), true);
  if (process.platform === 'win32') {
    const sid = /"(S-1-[\d-]+)"/.exec(execFileSync(join(process.env.SystemRoot, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }))[1];
    // /save 輸出 SDDL:D:P 表示拿掉了繼承,每個 (A;...;SID) 是一筆允許
    const tmpAcl = join(dir, 'acl.txt');
    execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [file, '/save', tmpAcl]);
    const sddl = readFileSync(tmpAcl, 'utf16le');
    assert.ok(/D:P/.test(sddl), `拿掉繼承:${sddl}`);
    const aces = [...sddl.matchAll(/\(A;[^)]*;([^;)]+)\)/g)].map(m => m[1]);
    // 內建的 Administrator 帳號(RID 500,例如 CI 的執行環境)在 SDDL 裡會寫成別名 LA
    assert.equal(aces.length, 1, `只有一筆允許:${sddl}`);
    assert.ok(aces[0] === sid || (aces[0] === 'LA' && sid.endsWith('-500')), `只授權目前使用者:${sddl}`);
  } else {
    const { statSync } = await import('node:fs');
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
});

test('權限設不起來就不寫:回傳 false,不留下檔案或暫存檔', async () => {
  const file = join(dir, 'fail', H.VOICE_HANDSHAKE_FILE);
  const ok = await H.writeVoiceHandshake(file, H.voiceHandshake({ port: 1, token: 'secret', pid: 1, consolePid: 2, startedAt: 3 }), { restrict: () => { throw new Error('icacls 失敗'); } });
  assert.equal(ok, false);
  assert.deepEqual(readdirSync(join(dir, 'fail')), []);
});

test('設權限期間暫存檔被刪掉(服務停了):不會用一般權限重建帶權杖的檔案', async () => {
  const file = join(dir, 'gone', H.VOICE_HANDSHAKE_FILE);
  const ok = await H.writeVoiceHandshake(file, H.voiceHandshake({ port: 1, token: 'secret', pid: 1, consolePid: 2, startedAt: 3 }), { restrict: tmp => H.removeVoiceHandshake(tmp.replace(/\.tmp$/, '')) });
  assert.equal(ok, false);
  assert.deepEqual(readdirSync(join(dir, 'gone')), []);
});

test('上次留下的暫存檔:重新設權限後照常寫出', async () => {
  const file = join(dir, 'stale', H.VOICE_HANDSHAKE_FILE);
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(join(dir, 'stale')); writeFileSync(`${file}.tmp`, '舊的內容');
  let restricted = 0;
  assert.equal(await H.writeVoiceHandshake(file, H.voiceHandshake({ port: 9, token: 'n', pid: 1, consolePid: 2, startedAt: 3 }), { restrict: () => { restricted++; } }), true);
  assert.equal(restricted, 1);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).port, 9);
});

test('刪除:檔案與暫存檔一起刪;本來就不在也不會出錯', async () => {
  const file = join(dir, 'rm', H.VOICE_HANDSHAKE_FILE);
  await H.writeVoiceHandshake(file, H.voiceHandshake({ port: 1, token: 't', pid: 1, consolePid: 2, startedAt: 3 }));
  H.removeVoiceHandshake(file);
  assert.equal(existsSync(file), false);
  H.removeVoiceHandshake(file);
});

try {
  for (const [name, fn] of tests) { await fn(); passed++; console.log('[ok]', name); }
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${passed} 項通過`);
