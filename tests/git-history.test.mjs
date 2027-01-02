// git 歷史視窗(2.0 白板 #247):只讀地列出分支與提交、提交的差異、判斷提交是哪個節點做的
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const gh = await import('../src/main/git-history.ts');

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('[ok]', name); };
// CI 的暫存路徑是 8.3 短檔名,git 回傳的是完整路徑:先換成完整路徑再比
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'nexus-gh-')));
const g = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=測試者', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
let t = 1_700_000_000;
const commit = (msg, file, text) => {
  writeFileSync(join(dir, file), text);
  g('add', '-A');
  t += 60;
  execFileSync('git', ['-c', 'user.name=測試者', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg], { cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: `${t} +0000`, GIT_COMMITTER_DATE: `${t} +0000` } });
  return g('rev-parse', 'HEAD');
};

g('init', '-q', '-b', 'main');
const c1 = commit('第一個提交', 'a.txt', 'one\n');
const c2 = commit('改 a', 'a.txt', 'one\ntwo\n');
g('checkout', '-q', '-b', 'nexus/node-x');
const c3 = commit('節點的提交\n\n詳細說明', 'b.txt', 'bee\n');
g('checkout', '-q', 'main');
const c4 = commit('主線的提交', 'c.txt', 'sea\n');
g('-c', 'user.name=測試者', '-c', 'user.email=t@example.invalid', 'merge', '-q', '--no-ff', '--no-edit', 'nexus/node-x');
const merge = g('rev-parse', 'HEAD');
g('tag', 'v1', c2);

await test('版本庫頂層、目前分支、分支清單', async () => {
  assert.equal((await gh.repoTop(dir)).toLowerCase().replace(/\\/g, '/'), dir.toLowerCase().replace(/\\/g, '/'));
  assert.equal(await gh.currentBranch(dir), 'main');
  assert.deepEqual((await gh.listBranches(dir)).sort(), ['main', 'nexus/node-x']);
  assert.equal(await gh.repoTop(tmpdir()), null);
});

await test('分頁讀取提交(含分支與標籤),後面還有時 more 為 true', async () => {
  const p1 = await gh.readLog(dir, 'HEAD', 0, 2);
  assert.deepEqual(p1.commits.map(c => c.hash), [merge, c4]);
  assert.equal(p1.more, true);
  assert.deepEqual(p1.commits[0].refs, ['main']);
  assert.equal(p1.commits[0].parents.length, 2);
  assert.equal(p1.commits[0].author, '測試者');
  const all = await gh.readLog(dir, 'HEAD', 0, 100);
  assert.equal(all.more, false);
  assert.equal(all.commits.length, 5);
  assert.ok(all.commits.find(c => c.hash === c2).refs.includes('tag: v1'));
  assert.equal(all.commits.find(c => c.hash === c1).time, (1_700_000_000 + 60) * 1000);
  const branch = await gh.readLog(dir, 'nexus/node-x', 0, 100);
  assert.deepEqual(branch.commits.map(c => c.hash), [c3, c2, c1]);
});

await test('全部本機分支:含沒合併的分支,子提交在父提交前面,標出 HEAD', async () => {
  g('checkout', '-q', '-b', 'side', c1);
  const s1 = commit('旁支的提交', 's.txt', 'side\n');
  g('checkout', '-q', 'main');
  const all = await gh.readLog(dir, null, 0, 100);
  assert.equal(all.commits.length, 6);
  assert.ok(all.commits.some(c => c.hash === s1));
  const at = new Map(all.commits.map((c, i) => [c.hash, i]));
  for (const c of all.commits) for (const p of c.parents) assert.ok(at.get(p) > at.get(c.hash), `${c.subject} 在父提交前面`);
  assert.deepEqual(all.commits.filter(c => c.head).map(c => c.hash), [merge]);
  assert.deepEqual(all.commits.find(c => c.hash === s1).refs, ['side']);
  const p1 = await gh.readLog(dir, null, 0, 2);
  assert.equal(p1.commits.length, 2);
  assert.equal(p1.more, true);
  assert.ok(!(await gh.readLog(dir, 'HEAD', 0, 100)).commits.some(c => c.hash === s1), '只看 HEAD 時沒有旁支');
  g('branch', '-q', '-D', 'side');
});

await test('git 失敗或逾時要報錯(不是默默變成空清單);還沒有提交的版本庫是空的', async () => {
  await assert.rejects(gh.readLog(dir, 'no-such-branch', 0), /git log 失敗/);
  await assert.rejects(gh.readLog(dir, null, 0, 100, 1), /逾時/);
  await assert.rejects(gh.readLog(dir, 'HEAD', 0, 100, 1), /逾時/, '只看一條分支時重試一次後仍逾時');
  const empty = mkdtempSync(join(tmpdir(), 'nexus-gh-empty-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: empty });
  assert.deepEqual(await gh.readLog(empty, null, 0), { commits: [], more: false });
  assert.deepEqual(await gh.readLog(empty, 'HEAD', 0), { commits: [], more: false });
  rmSync(empty, { recursive: true, force: true });
});

await test('只接受版本庫裡的提交', async () => {
  assert.equal(await gh.resolveCommit(dir, c3.slice(0, 10)), c3);
  assert.equal(await gh.resolveCommit(dir, '--all'), null);
  assert.equal(await gh.resolveCommit(dir, 'HEAD'), null, '只收雜湊');
  assert.equal(await gh.resolveCommit(dir, g('rev-parse', 'HEAD^{tree}')), null, '樹不是提交');
  assert.equal(await gh.resolveCommit(dir, 'deadbeef'), null);
});

await test('提交的內容:根提交對空樹、一般提交對父提交、合併提交對第一個父提交', async () => {
  const root = await gh.commitDetail(dir, c1);
  assert.deepEqual(root.changes.files.map(f => [f.path, f.status, f.added]), [['a.txt', 'A', 1]]);
  const d3 = await gh.commitDetail(dir, c3);
  assert.equal(d3.subject, '節點的提交');
  assert.equal(d3.body, '詳細說明');
  assert.deepEqual(d3.parents, [c2]);
  assert.deepEqual(d3.changes.files.map(f => f.path), ['b.txt']);
  assert.match(d3.changes.files[0].patch, /^@@/);
  const dm = await gh.commitDetail(dir, merge);
  assert.deepEqual(dm.changes.files.map(f => f.path), ['b.txt']);
  assert.match(dm.changes.note, /合併提交/);
});

await test('節點獨立工作區分支上的提交', async () => {
  assert.deepEqual([...await gh.branchOnly(dir, 'nexus/node-x', c2)], [c3]);
});

await test('判斷是哪個節點做的:變更檢視提交與分支是確定的;只有時間吻合時才標「可能」', () => {
  const a = { committed: [{ sha: c4.slice(0, 7), name: '甲' }], branch: new Map([[c3, '乙']]), tasks: [{ name: '丙', from: 0, to: Number.MAX_SAFE_INTEGER }] };
  assert.deepEqual(gh.attribute({ hash: c4, time: 1 }, a), [{ name: '甲', how: 'commit' }]);
  assert.deepEqual(gh.attribute({ hash: c3, time: 1 }, a), [{ name: '乙', how: 'branch' }]);
  assert.deepEqual(gh.attribute({ hash: c1, time: 1 }, a), [{ name: '丙', how: 'time' }]);
  assert.deepEqual(gh.attribute({ hash: c1, time: 1 }, { ...a, tasks: [{ name: '丙', from: 10 * 60_000, to: 20 * 60_000 }] }), [], '任務期間外');
  assert.deepEqual(gh.attribute({ hash: c1, time: 1 }, { ...a, committed: [{ sha: 'abc', name: '短' }], tasks: [] }), [], '太短的雜湊不比對');
});

await test('改名的檔案拆成刪除加新增,行數與差異都對得上', async () => {
  g('mv', 'c.txt', 'd.txt');
  const r = commit('改名', 'd.txt', 'sea\nmore\n');
  const d = await gh.commitDetail(dir, r);
  assert.deepEqual(d.changes.files.map(f => [f.path, f.status, f.added, f.removed, !!f.patch]), [['c.txt', 'D', 0, 1, true], ['d.txt', 'A', 2, 0, true]]);
});

await test('以 - 開頭的分支名稱不交給 git(避免被當成選項)', async () => {
  g('update-ref', 'refs/heads/--output=pwned.txt', 'HEAD');
  assert.ok(!(await gh.listBranches(dir)).some(b => b.startsWith('-')));
  assert.deepEqual(await gh.readLog(dir, '--output=pwned.txt', 0), { commits: [], more: false });
  assert.equal((await gh.branchOnly(dir, '--output=pwned.txt', 'main')).size, 0);
  assert.ok(!existsSync(join(dir, 'pwned.txt')));
  g('update-ref', '-d', 'refs/heads/--output=pwned.txt');
});

await test('只讀:看歷史不會改動版本庫', async () => {
  const before = g('for-each-ref') + g('status', '--porcelain') + g('rev-parse', 'HEAD');
  await gh.readLog(dir, 'HEAD', 0);
  await gh.readLog(dir, null, 0);
  await gh.commitDetail(dir, merge);
  await gh.branchOnly(dir, 'nexus/node-x', 'main');
  assert.equal(g('for-each-ref') + g('status', '--porcelain') + g('rev-parse', 'HEAD'), before);
});

rmSync(dir, { recursive: true, force: true });
console.log(`\ngit-history:${passed} 項通過`);
