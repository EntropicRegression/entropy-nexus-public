// CLI 安裝精靈(2.0 白板 #245):官方安裝指令、安裝後的位置、PATH 合併與登錄檔輸出解析
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { CLI_SPECS, CLI_BACKENDS, loginScript, installInvocation, installedPath, mergePath, expandEnv, parseRegPath } = await import('../src/main/cli-install.ts');

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };

test('三家都只用官方網域的 https 安裝腳本;畫面顯示的指令就是實際執行的', () => {
  const official = { claude: 'claude.ai', codex: 'chatgpt.com', antigravity: 'antigravity.google' };
  assert.deepEqual(CLI_BACKENDS, ['claude', 'codex', 'antigravity']);
  for (const b of CLI_BACKENDS) {
    const s = CLI_SPECS[b];
    const u = new URL(s.script);
    assert.equal(u.protocol, 'https:');
    assert.equal(u.hostname, official[b], `${b} 的腳本網域`);
    assert.equal(s.command, `irm ${s.script} | iex`);
    assert.ok(new URL(s.docs).protocol === 'https:');
    const inv = installInvocation(b);
    assert.equal(inv.file, 'powershell.exe');
    assert.ok(inv.args.includes('-NoProfile') && inv.args.includes('-NonInteractive'), '不載入使用者設定檔、不等互動輸入');
    assert.ok(inv.args.at(-1).endsWith(s.command), '實際執行的指令和顯示的相同');
    assert.ok(!inv.args.some(a => /-Verb|RunAs/i.test(a)), '不要求系統管理員');
  }
  assert.throws(() => installInvocation('nope'), /不支援/);

});

test('安裝後的位置:依官方文件的預設位置找,找不到是 null', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', USERPROFILE: 'C:\\Users\\u' };
  const seen = [];
  const exists = p => { seen.push(p); return p.endsWith('agy.exe') && p.includes('Local'); };
  assert.equal(installedPath('claude', env, exists), null);
  assert.equal(installedPath('antigravity', env, exists), 'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe');
  assert.ok(seen.includes('C:\\Users\\u\\.local\\bin\\claude.exe'));
  const codex = 'C:\\Users\\u\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe';
  assert.equal(installedPath('codex', env, p => p === codex), codex);
  // 沒有 LOCALAPPDATA 時用 USERPROFILE 推
  assert.equal(installedPath('codex', { USERPROFILE: 'C:\\Users\\u' }, p => p.includes('Codex')), codex);
});

test('PATH 合併:保留原本的順序,補上登錄檔新增的,不分大小寫與結尾斜線去重,展開 %VAR%', () => {
  const env = { LOCALAPPDATA: 'C:\\L' };
  assert.equal(expandEnv('%LOCALAPPDATA%\\agy\\bin', env), 'C:\\L\\agy\\bin');
  assert.equal(expandEnv('%localappdata%\\x', env), 'C:\\L\\x', '變數名稱不分大小寫');
  assert.equal(expandEnv('%NOPE%\\x', env), '%NOPE%\\x');
  const merged = mergePath('C:\\Windows;C:\\Tools\\', 'c:\\tools;C:\\New\\bin', null, 'C:\\WINDOWS\\;;');
  assert.equal(merged, 'C:\\Windows;C:\\Tools\\;C:\\New\\bin');
});

test('登錄檔輸出解析:REG_SZ 與 REG_EXPAND_SZ;沒有 Path 是 null', () => {
  const out = '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\.local\\bin;C:\\x\r\n\r\n';
  assert.equal(parseRegPath(out), '%USERPROFILE%\\.local\\bin;C:\\x');
  assert.equal(parseRegPath('    Path    REG_SZ    C:\\a'), 'C:\\a');
  assert.equal(parseRegPath('ERROR: The system was unable to find the specified registry key or value.'), null);
});

test('登入視窗:直接執行會開瀏覽器的登入指令,用找到的完整路徑而不靠 PATH(白板 #263)', () => {
  // 只執行 claude / codex 會進互動介面,要先手動選好幾步才登入;新電腦上精靈按「登入」不會打開瀏覽器
  assert.deepEqual(CLI_BACKENDS.map(b => CLI_SPECS[b].login), ['claude auth login', 'codex login', 'agy login']);
  for (const b of CLI_BACKENDS) assert.equal(CLI_SPECS[b].login, [CLI_SPECS[b].exe, ...CLI_SPECS[b].loginArgs].join(' '), '畫面顯示的就是實際執行的');
  const exe = "C:\\Users\\O'Neil\\.local\\bin\\claude.exe";
  const s = loginScript('claude', exe);
  assert.ok(s.endsWith(`& 'C:\\Users\\O''Neil\\.local\\bin\\claude.exe' auth login`), s);
  assert.match(s, /^Write-Host '.*瀏覽器.*'; /);
  assert.ok(loginScript('codex', null).endsWith(`& 'codex' login`), '找不到完整路徑時才用 PATH 上的指令');
  assert.throws(() => loginScript('nope', null), /不支援/);
});

console.log(`\ncli-install:${passed} 項通過`);
