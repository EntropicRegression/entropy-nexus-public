import { execFile } from 'node:child_process';
import type { GitCommitDetail, GitCommitInfo } from '../shared/types';
import { diffTrees } from './changes';

/**
 * git 歷史視窗(#247):只讀。列出分支與提交,看每個提交的差異,並標出哪些提交是哪個節點做的。
 * 這裡只執行讀取的 git 指令(for-each-ref、log、show、cat-file、rev-list、diff),不改 refs、索引或工作區。
 * 分支與提交一律先比對過(分支名稱必須在 for-each-ref 列出的清單裡,提交必須是 cat-file 認得的 commit)才交給 git。
 */

const SEP = '\x1f';
const END = '\x1e';
/** 空的樹(根提交和它比對)。 */
const EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const EMPTY_TREE_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';
export const PAGE = 100;

const TIMEOUT = 30000;

function git(cwd: string, args: string[], timeout = TIMEOUT): Promise<{ ok: boolean; out: string; err: string; timedOut: boolean }> {
  return new Promise(resolve => {
    execFile('git', ['-c', 'core.quotepath=false', '-c', 'log.showSignature=false', ...args], { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout), err: String(stderr ?? '').trim(), timedOut: !!err && (err as { killed?: boolean }).killed === true && (err as { code?: unknown }).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }));
  });
}

/** 工作目錄所在版本庫的頂層;不是版本庫時回傳 null。 */
export async function repoTop(cwd: string): Promise<string | null> {
  const r = await git(cwd, ['rev-parse', '--show-toplevel']);
  return r.ok && r.out.trim() ? r.out.trim() : null;
}

export async function currentBranch(top: string): Promise<string> {
  const r = await git(top, ['symbolic-ref', '-q', '--short', 'HEAD']);
  return r.ok ? r.out.trim() : '';
}

/** 本機分支(依最近提交排序)。 */
export async function listBranches(top: string): Promise<string[]> {
  const r = await git(top, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads/']);
  return r.ok ? r.out.split('\n').map(s => s.trim()).filter(b => b && safeRef(b)) : [];
}

/** 解析 git log 的輸出(每筆以 \x1e 結束,欄位以 \x1f 分隔)。 */
export function parseLog(out: string): Omit<GitCommitInfo, 'by'>[] {
  const list: Omit<GitCommitInfo, 'by'>[] = [];
  for (const rec of out.split(END)) {
    const f = rec.replace(/^\s+/, '').split(SEP);
    if (f.length < 6 || !/^[0-9a-f]{40,64}$/.test(f[0])) continue;
    const [hash, parents, author, time, subject, refs] = f;
    list.push({
      hash,
      short: hash.slice(0, 7),
      parents: parents.trim() ? parents.trim().split(' ') : [],
      author,
      time: Number(time) * 1000,
      subject,
      refs: refs.split(', ').map(s => s.replace(/^HEAD -> /, '').trim()).filter(s => s && s !== 'HEAD'),
      // HEAD 指向這個提交(在分支上時是「HEAD -> 分支」,分離時是「HEAD」)
      head: refs.split(', ').some(s => s.trim() === 'HEAD' || s.startsWith('HEAD -> ')),
    });
  }
  return list;
}

/** 分支名稱不能被 git 當成選項(例如節點用 update-ref 建了 refs/heads/--output=x)。 */
const safeRef = (ref: string): boolean => !!ref && !ref.startsWith('-');

/**
 * 一頁提交。ref 必須是 HEAD 或 listBranches 列出的分支(呼叫端先比對);null 是全部本機分支(加上 HEAD,分離時也看得到)。
 * 依日期排但子提交一定在父提交前面(--date-order),分支樹才排得出來。多抓一筆判斷後面還有沒有。
 */
export async function readLog(top: string, ref: string | null, skip: number, limit = PAGE, timeout = TIMEOUT): Promise<{ commits: Omit<GitCommitInfo, 'by'>[]; more: boolean }> {
  if (ref !== null && !safeRef(ref)) return { commits: [], more: false };
  const revs = ref === null ? ['--branches', 'HEAD'] : [ref];
  const args = (order: string[]) => ['log', `--format=%H${SEP}%P${SEP}%an${SEP}%ct${SEP}%s${SEP}%D${END}`, '--decorate=short', ...order, `--skip=${Math.max(0, Math.floor(skip))}`, `-n${limit + 1}`, ...revs, '--'];
  let r = await git(top, args(['--date-order']), timeout);
  // 很大的版本庫:--date-order 要先走完整個歷史才排得出來。只看一條分支時改用 git 預設的順序再試一次
  if (!r.ok && r.timedOut && ref !== null) r = await git(top, args([]), timeout);
  if (!r.ok) {
    if (r.timedOut) throw new Error(`讀取提交逾時(超過 ${Math.round(timeout / 1000)} 秒),版本庫可能太大;可以改成只看一條分支`);
    // 還沒有任何提交(HEAD 還沒誕生)不算錯誤,只是空的
    const head = await git(top, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
    if (!head.ok && !(await listBranches(top)).length) return { commits: [], more: false };
    throw new Error(`git log 失敗:${r.err.split(/\r?\n/)[0] || '沒有錯誤訊息'}`);
  }
  const commits = parseLog(r.out);
  return { commits: commits.slice(0, limit), more: commits.length > limit };
}

/** 分支上「從 base 分出來之後」的提交(節點獨立工作區的分支用)。 */
export async function branchOnly(top: string, branch: string, base: string): Promise<Set<string>> {
  if (!safeRef(branch) || !safeRef(base)) return new Set();
  const r = await git(top, ['rev-list', '--max-count=2000', `${base}..${branch}`, '--']);
  return new Set(r.ok ? r.out.split('\n').map(s => s.trim()).filter(Boolean) : []);
}

/** 確認是這個版本庫裡的提交,回傳完整雜湊;不是時回傳 null。 */
export async function resolveCommit(top: string, hash: string): Promise<string | null> {
  if (!/^[0-9a-f]{4,64}$/i.test(hash)) return null;
  const t = await git(top, ['cat-file', '-t', hash]);
  if (!t.ok || t.out.trim() !== 'commit') return null;
  const r = await git(top, ['rev-parse', '--verify', '-q', `${hash}^{commit}`]);
  return r.ok ? r.out.trim() : null;
}

/** 一個提交的完整內容:訊息與對第一個父提交(根提交對空樹)的差異。hash 要先經過 resolveCommit。 */
export async function commitDetail(top: string, hash: string): Promise<Omit<GitCommitDetail, 'by'>> {
  const r = await git(top, ['show', '-s', `--format=%H${SEP}%P${SEP}%an${SEP}%ct${SEP}%s${SEP}%b`, hash]);
  const [full, parents, author, time, subject, ...body] = r.out.split(SEP);
  const ps = (parents ?? '').trim() ? parents.trim().split(' ') : [];
  const base = ps[0] ?? (full.trim().length === 64 ? EMPTY_TREE_SHA256 : EMPTY_TREE_SHA1);
  const changes = await diffTrees(top, base, hash);
  if (ps.length > 1) changes.note = `合併提交:顯示的是和第一個父提交(${ps[0].slice(0, 7)})的差異。`;
  return { hash: full.trim(), parents: ps, author: author ?? '', time: Number(time) * 1000, subject: subject ?? '', body: body.join(SEP).trim(), changes };
}

/** 判斷提交是哪個節點做的。 */
export interface AttributionInput {
  /** 主控台幫節點提交的(變更檢視的「提交這些變更」):短雜湊 → 節點名稱。 */
  committed: Array<{ sha: string; name: string }>;
  /** 節點獨立工作區分支上的提交 → 節點名稱。 */
  branch: Map<string, string>;
  /** 在這個版本庫工作的節點任務期間(提交時間落在這段期間,只能算「可能」)。 */
  tasks: Array<{ name: string; from: number; to: number }>;
}

export function attribute(c: { hash: string; time: number }, a: AttributionInput): GitCommitInfo['by'] {
  const by: GitCommitInfo['by'] = [];
  const add = (name: string, how: 'commit' | 'branch' | 'time') => { if (!by.some(b => b.name === name)) by.push({ name, how }); };
  for (const x of a.committed) if (x.sha.length >= 7 && c.hash.startsWith(x.sha)) add(x.name, 'commit');
  const b = a.branch.get(c.hash);
  if (b) add(b, 'branch');
  if (!by.length) {
    // git 的提交時間只到秒;任務期間前後各放寬 1 分鐘
    for (const t of a.tasks) if (c.time >= t.from - 60_000 && c.time <= t.to + 60_000) add(t.name, 'time');
  }
  return by;
}
