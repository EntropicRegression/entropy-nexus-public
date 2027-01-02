// 節點健康檢查(2.0 白板 #244):錯誤分類、卡住偵測、問題清單、存點損壞檢查
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);

const { classifyError, errorSignature, StuckTracker, diagnose, STUCK_KNOWN, STUCK_OTHER } = await import('../src/main/health.ts');
const sp = await import('../src/main/session-savepoint.ts');

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('[ok]', name); };
const tmp = p => mkdtempSync(join(tmpdir(), `nexus-health-${p}-`));
const put = (file, text) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text); };

await test('錯誤分類:內嵌媒體、對話太長(各家說法)、其他', () => {
  assert.equal(classifyError('Error: inline media budget exceeded (25 MB)'), 'media');
  assert.equal(classifyError('API Error: 400 prompt is too long: 210000 tokens > 200000 maximum'), 'context');
  assert.equal(classifyError('context_length_exceeded'), 'context');
  assert.equal(classifyError("This model's maximum context length is 128000 tokens"), 'context');
  assert.equal(classifyError('Your input exceeds the context window of this model'), 'context');
  assert.equal(classifyError('rate limit: too many requests'), 'other', '沒列到的說法不亂猜');
  assert.equal(classifyError('ECONNRESET'), 'other');
});

await test('錯誤特徵:數字、編號、路徑不同仍算同一個錯誤;已知錯誤用種類當特徵', () => {
  assert.equal(errorSignature('timeout after 30123 ms at C:\\a\\b.txt'), errorSignature('timeout after 999 ms at C:\\x\\y.txt'));
  assert.equal(errorSignature('request 0123456789abcdef failed'), errorSignature('request fedcba9876543210 failed'));
  assert.notEqual(errorSignature('ECONNRESET'), errorSignature('EPIPE'));
  assert.equal(errorSignature('prompt is too long: 1 tokens'), 'context');
});

await test('卡住偵測:已知錯誤兩次、其他錯誤三次;只在跨過門檻時提醒一次;成功或換錯誤就重算', () => {
  const t = new StuckTracker();
  t.error('a', 'prompt is too long');
  assert.equal(t.failed('a', '失敗', 1), false);
  assert.equal(t.stuck('a'), null);
  t.error('a', 'prompt is too long: 2 tokens');
  assert.equal(t.failed('a', '失敗', 2), true, `第 ${STUCK_KNOWN} 次達到門檻`);
  assert.equal(t.stuck('a').kind, 'context');
  t.error('a', 'prompt is too long');
  assert.equal(t.failed('a', '失敗', 3), false, '超過門檻後不重複提醒');
  assert.equal(t.stuck('a').count, 3);
  t.ok('a');
  assert.equal(t.stuck('a'), null, '成功一次就清掉');
  // 其他錯誤:三次;中間換了錯誤就從 1 重算;沒有中途錯誤時用結束時的說明
  for (let i = 1; i < STUCK_OTHER; i++) assert.equal(t.failed('b', 'boom 1', i), false);
  assert.equal(t.failed('b', 'something else', 9), false);
  assert.equal(t.stuck('b'), null);
  assert.equal(t.failed('b', 'something else', 10), false);
  assert.equal(t.failed('b', 'something else', 11), true);
  assert.equal(t.stuck('b').kind, 'other');
  // 沒有任何訊息的失敗不算
  assert.equal(t.failed('c', '', 1), false);
  // 換了對話(sessionId 不同)就從 1 重算
  const u = new StuckTracker();
  u.failed('d', 'prompt is too long', 1, 'S1');
  assert.equal(u.failed('d', 'prompt is too long', 2, 'S2'), false);
  assert.equal(u.stuck('d'), null);
  assert.equal(u.failed('d', 'prompt is too long', 3, 'S2'), true);
  assert.equal(u.stuck('d').sessionId, 'S2');
  t.forget('b');
  assert.equal(t.stuck('b'), null);
});

const base = { backend: 'claude', simulated: false, sessionId: 'S', cwd: 'C:\\w', cwdExists: true, sessionFileExists: true, restorable: false, damagedSavepoints: 0, worktreeRebuildable: false, stuck: null };
await test('問題清單:健康時沒有問題;工作目錄、對話檔、卡住各自給對的修復', () => {
  assert.deepEqual(diagnose(base), []);
  assert.equal(diagnose({ ...base, cwdExists: false, worktreeRebuildable: true })[0].fix, 'rebuild-worktree');
  const cwd = diagnose({ ...base, cwdExists: false });
  assert.equal(cwd[0].fix, null);
  assert.match(cwd[0].detail, /轉移工作區/);
  assert.equal(diagnose({ ...base, sessionFileExists: false, restorable: true })[0].fix, 'restore-savepoint');
  const gone = diagnose({ ...base, sessionFileExists: false, damagedSavepoints: 2 })[0];
  assert.equal(gone.fix, 'renew');
  assert.match(gone.detail, /2 份存點損壞/);
  assert.deepEqual(diagnose({ ...base, simulated: true, sessionFileExists: false }), [], '模擬後台不檢查對話檔');
  assert.deepEqual(diagnose({ ...base, sessionId: null, sessionFileExists: null }), []);
  const st = k => ({ signature: k, kind: k, count: 2, message: 'm', at: 0 });
  assert.equal(diagnose({ ...base, backend: 'antigravity', stuck: st('media'), mediaRemovable: true })[0].fix, 'strip-media');
  assert.equal(diagnose({ ...base, backend: 'antigravity', stuck: st('media'), mediaRemovable: false })[0].fix, 'renew', '自動移除過、沒有可移除的就改建議換新對話');
  assert.equal(diagnose({ ...base, stuck: st('media') })[0].fix, 'renew', '其他家沒有移除媒體的工具');
  assert.equal(diagnose({ ...base, stuck: st('context') })[0].fix, 'renew');
  assert.equal(diagnose({ ...base, stuck: { ...st('other'), count: 3 } })[0].fix, 'restart');
  assert.equal(diagnose({ ...base, stuck: { ...st('other'), count: 3, message: 'API Error: 429 rate limit' } })[0].fix, null, '額度、速率限制重新啟動沒用');
  assert.equal(diagnose({ ...base, stuck: { ...st('other'), count: 3, message: 'request 1429001 failed' } })[0].fix, 'restart', '數字裡剛好有 429 不算');
  // 最新存點讀不到:不給修復(不往較舊的找)
  const locked = diagnose({ ...base, sessionFileExists: false, restorable: false, savepointLocked: true })[0];
  assert.equal(locked.fix, null);
  assert.match(locked.detail, /暫時讀不到/);
  // 嚴重的在前:工作目錄 → 對話檔 → 卡住
  assert.deepEqual(diagnose({ ...base, cwdExists: false, sessionFileExists: false, stuck: st('context') }).map(i => i.kind), ['cwd-missing', 'session-missing', 'context']);
});

await test('存點損壞檢查:完整的通過;檔案被改、缺檔、說明檔壞掉都算損壞;還原前也會擋下', async () => {
  const home = tmp('home');
  const vault = tmp('vault');
  try {
    const roots = sp.defaultSessionRoots({ NEXUS_SESSION_HOME: home });
    const SID = '3c8aaa02-4f3d-47eb-9b55-96dd3fc6683c';
    put(join(roots.claude, 'projects', 'C--work-a', `${SID}.jsonl`), '{"a":1}\n');
    const node = { id: 'b65bc7d7-9c2a-4158-a89e-5f5f66add0ff', name: 'n', backend: 'claude', backendLabel: 'Claude Code', sessionId: SID, cwd: 'C:\\work\\a' };
    const r1 = await sp.createSavepoint(vault, node, roots, new Date(2026, 11, 1, 10, 0, 0));
    const r2 = await sp.createSavepoint(vault, node, roots, new Date(2026, 11, 2, 10, 0, 0));
    assert.ok(r1.ok && r2.ok);
    const [newer, older] = sp.savepointSummaries(vault, node.id);
    assert.deepEqual(await sp.verifySavepoint(vault, newer.path), { ok: true });
    // 最新一份的檔案被改:損壞;較舊的仍然完整
    const file = join(vault, ...newer.path.split('/'), 'files', 'claude', 'projects', 'C--work-a', `${SID}.jsonl`);
    appendFileSync(file, 'x');
    const bad = await sp.verifySavepoint(vault, newer.path);
    assert.equal(bad.ok, false);
    assert.equal(bad.damaged, true);
    assert.match(bad.reason, /檢查碼不符/);
    assert.deepEqual(await sp.verifySavepoint(vault, older.path), { ok: true });
    // 還原時同樣擋下(不放回任何檔案)
    rmSync(join(roots.claude, 'projects', 'C--work-a', `${SID}.jsonl`));
    const rr = await sp.restoreSavepoint(vault, newer.path, roots);
    assert.equal(rr.ok, false);
    assert.equal(sp.sessionMainExists('claude', SID, roots), false);
    assert.equal((await sp.restoreSavepoint(vault, older.path, roots)).ok, true, '改用較舊的那份就能還原');
    // 缺檔
    rmSync(file);
    assert.match((await sp.verifySavepoint(vault, newer.path)).reason, /缺少檔案/);
    // 說明檔壞掉
    writeFileSync(join(vault, ...older.path.split('/'), sp.SAVEPOINT_MANIFEST), '{壞掉');
    const m = await sp.verifySavepoint(vault, older.path);
    assert.equal(m.ok, false);
    assert.equal(m.damaged, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(vault, { recursive: true, force: true });
  }
});

console.log(`\nnode-health:${passed} 項通過`);
