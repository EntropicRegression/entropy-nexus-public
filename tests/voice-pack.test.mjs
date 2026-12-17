// 語音套件一鍵下載(2.0 白板 #246):鎖定檔只指向官方來源、下載續傳與雜湊比對、來源下架、語音設定的填入與清除
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const vp = await import('../src/main/voice-pack.ts');

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('[ok]', name); };
const tmp = mkdtempSync(join(tmpdir(), 'nexus-vpack-'));
const lock = JSON.parse(readFileSync(new URL('../tools/voice-server/voice-pack.lock.json', import.meta.url), 'utf8'));

await test('鎖定檔:每個來源都是官方網域的 https,每個檔案都有雜湊,沒有本機路徑', () => {
  const hosts = new Set();
  const check = (url) => { const u = new URL(url); assert.equal(u.protocol, 'https:', url); hosts.add(u.hostname); };
  check(lock.python.url);
  assert.equal(Buffer.from(lock.python.sha512, 'base64').length, 64, 'Python 的 SHA512');
  const pins = [...lock.tools, ...lock.components.flatMap(c => c.pip)];
  for (const p of pins) {
    assert.match(p.req, /--hash=sha256:[0-9a-f]{64}/, `${p.name} 要有雜湊`);
    if (p.req.includes(' @ ')) check(p.req.split(' @ ')[1].split(' ')[0]);
    else assert.match(p.req, new RegExp(`^${p.name}==${p.version.replace(/[.+]/g, '\\$&')} `));
  }
  for (const c of lock.components) {
    for (const f of c.files) { check(f.url); assert.match(f.sha256, /^[0-9a-f]{64}$/); assert.ok(f.size > 0); assert.ok(!f.path.includes('..')); }
    for (const a of c.archives) { check(a.url); assert.match(a.sha256, /^[0-9a-f]{64}$/); assert.match(a.url, new RegExp(a.commit)); }
  }
  assert.deepEqual([...hosts].sort(), ['api.nuget.org', 'download.pytorch.org', 'github.com', 'huggingface.co']);
  const text = JSON.stringify(lock);
  assert.ok(!/[A-Za-z]:\\\\|\\\\Users\\\\|\/Users\//.test(text), '鎖定檔不能有本機路徑');
  assert.deepEqual(lock.components.map(c => c.id), ['asr', 'tts']);
  assert.deepEqual(lock.components[1].requires, ['asr']);
  // 語音辨識的套件不重複出現在語音合成裡(解除安裝語音合成時才不會刪到)
  const asr = new Set(lock.components[0].pip.map(p => p.name));
  assert.ok(!lock.components[1].pip.some(p => asr.has(p.name)));
  assert.ok(!pins.some(p => p.name === 'av' && p.version === '18.1.0'), '已被 PyPI 撤回的版本不能用');
});

// 測試用的下載伺服器:支援 Range;/cut 第一次只送一半就斷線
const body = Buffer.from('0123456789abcdef'.repeat(4096));
const sha = createHash('sha256').update(body).digest('hex');
let ranges = [];
let cutOnce = true;
const server = createServer((req, res) => {
  if (req.url === '/gone') { res.writeHead(404); res.end(); return; }
  const m = /bytes=(\d+)-/.exec(req.headers.range ?? '');
  ranges.push(m ? Number(m[1]) : 0);
  const start = m ? Number(m[1]) : 0;
  const part = body.subarray(start);
  res.writeHead(m ? 206 : 200, { 'Content-Length': part.length, ...(m ? { 'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}` } : {}) });
  if (req.url === '/cut' && cutOnce) { cutOnce = false; res.write(part.subarray(0, 20000)); setTimeout(() => res.destroy(), 50); return; }
  res.end(part);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const noop = () => {};

await test('下載中斷後,再下載一次會從斷點接著抓,比對雜湊後才改名', async () => {
  const dest = join(tmp, 'dl', 'a.bin');
  ranges = [];
  await assert.rejects(vp.download(`${base}/cut`, dest, { size: body.length, sha256: sha }, noop, new AbortController().signal));
  assert.ok(existsSync(dest + '.part') && !existsSync(dest), '只留下 .part');
  let last = 0;
  await vp.download(`${base}/cut`, dest, { size: body.length, sha256: sha }, n => { last = n; }, new AbortController().signal);
  assert.ok(ranges[1] > 0, `第二次帶 Range 續傳(${ranges.join(',')})`);
  assert.equal(last, body.length);
  assert.ok(readFileSync(dest).equals(body));
  assert.ok(!existsSync(dest + '.part'));
});

await test('內容和鎖定的雜湊不同:刪掉下載的檔案並停止', async () => {
  const dest = join(tmp, 'dl', 'b.bin');
  await assert.rejects(vp.download(`${base}/ok`, dest, { size: body.length, sha256: '0'.repeat(64) }, noop, new AbortController().signal), e => e instanceof vp.HashError && /內容可能改變/.test(e.message));
  assert.ok(!existsSync(dest) && !existsSync(dest + '.part'));
  // 檔案比鎖定的大,也算內容改變
  await assert.rejects(vp.download(`${base}/ok`, dest, { size: 100, sha256: sha }, noop, new AbortController().signal), e => e instanceof vp.HashError);
});

await test('來源下架(404)時說明是哪個來源', async () => {
  await assert.rejects(vp.download(`${base}/gone`, join(tmp, 'dl', 'c.bin'), { size: 1, sha256: sha }, noop, new AbortController().signal), e => e instanceof vp.SourceError && /下架/.test(e.message) && e.message.includes('/gone'));
});
server.close();

await test('裝好後填語音設定:只填空白或預設值的欄位,自訂的保留並說明;改用語音套件時全部覆蓋', () => {
  const root = join(tmp, 'pack');
  const empty = { command: '', model: '', ttsDir: '', ttsModel: '', enabled: false };
  let r = vp.settingsPatch(root, empty, ['asr', 'tts']);
  assert.deepEqual(r.patch, { model: vp.whisperDir(root), ttsDir: vp.cosyDir(root) });
  assert.deepEqual(r.notes, []);
  const custom = { command: 'python "D:/my/server.py"', model: 'medium', ttsDir: 'D:/CosyVoice', ttsModel: 'D:/m', enabled: true };
  r = vp.settingsPatch(root, custom, ['asr', 'tts']);
  assert.deepEqual(r.patch, {});
  assert.equal(r.notes.length, 3);
  r = vp.settingsPatch(root, { ...empty, model: 'large-v3-turbo' }, ['asr']);
  assert.equal(r.patch.model, vp.whisperDir(root), '預設模型名稱換成語音套件的模型資料夾');
  r = vp.settingsPatch(root, custom, ['asr', 'tts'], true);
  assert.deepEqual(r.patch, { command: '', model: vp.whisperDir(root), ttsDir: vp.cosyDir(root), ttsModel: '' });
});

await test('路徑比對:正反斜線與大小寫視為相同,名稱相近的資料夾不算;自訂的啟動指令不會被自動清空', () => {
  const root = join(tmp, 'pack');
  assert.ok(vp.pointsInto(root, vp.whisperDir(root).split('\\').join('/').toUpperCase()));
  assert.ok(vp.pointsInto(root, `"${vp.whisperDir(root)}"`));
  assert.ok(!vp.pointsInto(root, root + '2' + '/models'));
  assert.ok(!vp.pointsInto(root, 'large-v3-turbo'));
  const py = `"${join(root, 'python', 'python.exe')}"`;
  assert.ok(vp.commandUses(root, `${py} "D:/mine/server.py" --x`));
  assert.ok(!vp.commandUses(root, `"${root}2/python/python.exe" server.py`));
  const custom = { command: `${py} "D:/mine/server.py"`, model: '', ttsDir: '', ttsModel: '', enabled: true };
  const r = vp.settingsPatch(root, custom, ['asr']);
  assert.equal(r.patch.command, undefined, '使用者自己寫的指令(即使用到語音套件的 Python)保留');
  assert.equal(r.notes.length, 1);
  assert.deepEqual(vp.clearPatch(root, { ...custom, model: vp.whisperDir(root).split('\\').join('/') }, ['asr', 'tts']), { command: '', model: '' }, '整個移除後指令與模型都不能用了');
});

await test('鎖定檔換了 Python 版本:Python、工具與已裝的元件都重裝;只換工具時只重裝工具', () => {
  const root = join(tmp, 'pyver');
  mkdirSync(join(root, 'python'), { recursive: true });
  writeFileSync(join(root, 'python', 'python.exe'), '');
  const mark = (python, tools) => writeFileSync(join(root, 'installed.json'), JSON.stringify({ python, tools, components: { asr: { digest: vp.lockDigest(lock.components[0]), at: 1 } } }));
  mark(lock.python.version, vp.toolsDigest(lock));
  let p = vp.plan(root, lock, 'asr');
  assert.deepEqual([p.python, p.tools], [false, false]);
  mark('3.10.0', vp.toolsDigest(lock));
  p = vp.plan(root, lock, 'tts');
  assert.deepEqual([p.python, p.tools], [true, true]);
  assert.deepEqual(p.ids, ['asr', 'tts']);
  mark(lock.python.version, 'old');
  p = vp.plan(root, lock, 'asr');
  assert.deepEqual([p.python, p.tools], [false, true]);
});

await test('解除安裝時清掉指到被刪資料夾的設定,其他的不動', () => {
  const root = join(tmp, 'pack');
  const cur = { command: '', model: vp.whisperDir(root), ttsDir: vp.cosyDir(root), ttsModel: '', enabled: true };
  assert.deepEqual(vp.clearPatch(root, cur, ['tts']), { ttsDir: '' });
  assert.deepEqual(vp.clearPatch(root, cur, ['asr', 'tts']), { model: '', ttsDir: '' });
  assert.deepEqual(vp.clearPatch(root, { ...cur, model: 'medium', ttsDir: 'D:/CosyVoice' }, ['asr', 'tts']), {});
  assert.ok(vp.insideRoot(root, join(root, 'tts', 'x')));
  assert.ok(!vp.insideRoot(root, join(root, '..', 'other')));
  assert.ok(!vp.insideRoot(root, root + '-evil'));
});

await test('要裝什麼、還要下載多少:語音合成會帶上還沒裝的語音辨識與 Python;下載到一半的不重算', () => {
  const root = join(tmp, 'plan');
  let p = vp.plan(root, lock, 'tts');
  assert.deepEqual(p.ids, ['asr', 'tts']);
  assert.equal(p.python, true);
  const full = p.downloadBytes;
  assert.ok(full > 6 * 2 ** 30 && p.diskBytes > full, `${full} / ${p.diskBytes}`);
  // 語音辨識已裝好(鎖定版本相同)
  mkdirSync(join(root, 'python'), { recursive: true });
  writeFileSync(join(root, 'python', 'python.exe'), '');
  writeFileSync(join(root, 'installed.json'), JSON.stringify({ python: lock.python.version, components: { asr: { digest: vp.lockDigest(lock.components[0]), at: 1 } } }));
  assert.equal(vp.installedState(root, lock, 'asr'), 'yes');
  p = vp.plan(root, lock, 'tts');
  assert.deepEqual(p.ids, ['tts']);
  assert.equal(p.python, false);
  // 模型檔下載到一半
  const f = lock.components[1].files[0];
  mkdirSync(join(root, ...f.path.split('/').slice(0, -1)), { recursive: true });
  writeFileSync(join(root, ...f.path.split('/')) + '.part', Buffer.alloc(1000));
  assert.equal(vp.plan(root, lock, 'tts').downloadBytes, p.downloadBytes - 1000);
  // 鎖定檔換了版本:顯示可以更新
  writeFileSync(join(root, 'installed.json'), JSON.stringify({ python: lock.python.version, components: { asr: { digest: 'old', at: 1 } } }));
  assert.equal(vp.installedState(root, lock, 'asr'), 'outdated');
  assert.equal(vp.packPythonIfReady(lock, root), join(root, 'python', 'python.exe'), '舊版本也可以先用著');
  assert.equal(vp.packPythonIfReady(lock, join(tmp, 'none')), null);
});

await test('沒有在畫面上確認就不會下載', () => {
  assert.throws(() => vp.voicePackInstall('asr', {}), /確認/);
  assert.throws(() => vp.voicePackInstall('asr', { confirmed: 'yes' }), /確認/);
});

await test('pip 只裝鎖定的版本:比對雜湊、不自己找相依、不連網抓建置工具,快取放在語音套件裡', () => {
  const a = vp.pipArgs('R', 'req.txt');
  for (const flag of ['--require-hashes', '--no-deps', '--no-build-isolation', '--isolated']) assert.ok(a.includes(flag), flag);
  assert.equal(a[a.indexOf('--index-url') + 1], 'https://pypi.org/simple');
  assert.equal(a[a.indexOf('--cache-dir') + 1], join('R', 'cache', 'pip'));
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\nvoice-pack:${passed} 項通過`);
