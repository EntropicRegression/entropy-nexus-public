import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { VoicePackComponentId, VoicePackView } from '../shared/types';

/**
 * 語音套件一鍵下載(#246):把語音辨識(faster-whisper)與語音合成(CosyVoice 2)需要的 Python、套件與模型
 * 裝進主控台自己的資料夾,不動到使用者原本的 Python 或其他環境。
 *
 * - 絕不自動下載:只有使用者在畫面上按了確認(帶 confirmed: true)才開始,開始前先檢查官方來源與磁碟空間。
 * - 只從官方來源下載,版本與雜湊都鎖在 voice-pack.lock.json(由 tools/voice-pack/make-lock.mjs 產生);
 *   每個檔案下載完都比對雜湊,不符就刪掉並停止。來源下架(404/410)或內容改變時,說明是哪個來源。
 * - 中斷後可以續傳:模型與封存檔用 HTTP Range 接著下載;Python 套件由 pip 的快取與續傳處理。
 * - 解除安裝只刪這個資料夾裡的東西,並把指到這裡的語音設定清掉。
 */

export interface LockFile { url: string; path: string; size: number; sha256: string }
export interface LockArchive { url: string; dest: string; size: number; sha256: string; strip: number; commit: string }
export interface LockPip { name: string; version: string; req: string; size: number; sdist: boolean }
export interface LockComponent { id: VoicePackComponentId; requires: VoicePackComponentId[]; pip: LockPip[]; files: LockFile[]; archives: LockArchive[] }
export interface Lock { format: number; python: { version: string; url: string; size: number; sha512: string }; tools: LockPip[]; components: LockComponent[] }

interface Marker { python?: string; tools?: string; components: Partial<Record<VoicePackComponentId, { digest: string; at: number }>> }

/** 語音設定裡和語音套件有關的欄位(見 voice.ts 的 voiceSet)。 */
export interface VoiceFields { command: string; model: string; ttsDir: string; ttsModel: string; enabled: boolean }
export interface VoiceHooks {
  settings(): VoiceFields;
  set(patch: Partial<Omit<VoiceFields, 'enabled'>> & { restart?: boolean }): Promise<unknown>;
  stop(): Promise<void>;
}

const LOG_LINES = 30;
/** 安裝後大約佔用的空間:wheel 解開後通常是下載大小的兩倍多;原始碼封存檔解開約三倍。 */
const PIP_EXPAND = 2.5;
const ARCHIVE_EXPAND = 3;

export class SourceError extends Error {}
export class HashError extends Error {}

export function packRoot(): string {
  const override = process.env.NEXUS_VOICE_PACK_DIR?.trim();
  if (override) return override;
  return join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '.', 'AppData', 'Local'), 'entropy-nexus', 'voice-pack');
}
export const packPython = (root = packRoot()): string => join(root, 'python', 'python.exe');
export const whisperDir = (root = packRoot()): string => join(root, 'models', 'faster-whisper-large-v3-turbo');
export const cosyDir = (root = packRoot()): string => join(root, 'tts', 'CosyVoice');

export function lockDigest(c: LockComponent): string {
  return createHash('sha256').update(JSON.stringify(c)).digest('hex').slice(0, 16);
}

/** pip 與建置工具的版本指紋;鎖定檔換了版本就要重裝。 */
export function toolsDigest(lock: Lock): string {
  return createHash('sha256').update(JSON.stringify(lock.tools)).digest('hex').slice(0, 16);
}

function readMarker(root: string): Marker {
  try {
    const m = JSON.parse(readFileSync(join(root, 'installed.json'), 'utf8')) as Marker;
    return { python: typeof m.python === 'string' ? m.python : undefined, tools: typeof m.tools === 'string' ? m.tools : undefined, components: m.components && typeof m.components === 'object' ? m.components : {} };
  } catch { return { components: {} }; }
}

/** Python 要不要(重新)安裝:沒裝、python.exe 不見了,或鎖定檔換了 Python 版本(這時舊的套件也要全部重裝)。 */
function pythonNeeded(root: string, lock: Lock): boolean {
  return readMarker(root).python !== lock.python.version || !existsSync(packPython(root));
}
function writeMarker(root: string, m: Marker): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'installed.json'), JSON.stringify(m, null, 1));
}

/** 這個元件裝好了嗎(而且裝的是目前鎖定的版本)。 */
export function installedState(root: string, lock: Lock, id: VoicePackComponentId): 'no' | 'yes' | 'outdated' {
  const c = lock.components.find(x => x.id === id);
  const m = readMarker(root).components[id];
  if (!c || !m) return 'no';
  return m.digest === lockDigest(c) ? 'yes' : 'outdated';
}

/** 給啟動語音服務用:語音辨識裝好了就回傳語音套件的 python.exe,否則 null。 */
export function packPythonIfReady(lock: Lock | null, root = packRoot()): string | null {
  if (!lock || installedState(root, lock, 'asr') === 'no') return null;
  const py = packPython(root);
  return existsSync(py) ? py : null;
}

/** 檔案已經完整下載的位元組數(.part 是下載到一半的)。 */
function partSize(path: string): number {
  try { return statSync(path + '.part').size; } catch { return 0; }
}
function fileDone(root: string, f: { path: string; size: number }): boolean {
  try { return statSync(join(root, f.path)).size === f.size; } catch { return false; }
}

/** 一個元件(連同還沒裝的前置元件與 Python)還要下載多少、裝好大約佔多少空間。 */
export function plan(root: string, lock: Lock, id: VoicePackComponentId): { ids: VoicePackComponentId[]; downloadBytes: number; diskBytes: number; python: boolean; tools: boolean } {
  const ids: VoicePackComponentId[] = [];
  const python = pythonNeeded(root, lock);
  const tools = python || readMarker(root).tools !== toolsDigest(lock);
  const add = (x: VoicePackComponentId): void => {
    const c = lock.components.find(k => k.id === x);
    if (!c || ids.includes(x)) return;
    c.requires.forEach(add);
    if (x === id || python || installedState(root, lock, x) !== 'yes') ids.push(x);
  };
  add(id);
  // 換 Python 時套件都在舊的 Python 裡,已經裝好的元件也要跟著重裝
  if (python) for (const c of lock.components) if (installedState(root, lock, c.id) !== 'no') add(c.id);
  let downloadBytes = (python ? lock.python.size : 0) + (tools ? lock.tools.reduce((s, p) => s + p.size, 0) : 0);
  let diskBytes = python ? lock.python.size * 4 : 0;
  for (const x of ids) {
    const c = lock.components.find(k => k.id === x)!;
    for (const p of c.pip) { downloadBytes += p.size; diskBytes += p.size * PIP_EXPAND; }
    for (const f of c.files) { const left = fileDone(join(root), f) ? 0 : f.size - partSize(join(root, f.path)); downloadBytes += left; diskBytes += left; }
    for (const a of c.archives) { downloadBytes += a.size; diskBytes += a.size * ARCHIVE_EXPAND; }
  }
  return { ids, downloadBytes: Math.round(downloadBytes), diskBytes: Math.round(diskBytes), python, tools };
}

/** 裝語音套件的磁碟還剩多少空間;查不到回傳 null。 */
export function freeBytes(root: string): number | null {
  let p = resolve(root);
  while (!existsSync(p)) { const up = dirname(p); if (up === p) return null; p = up; }
  try { const s = statfsSync(p); return s.bavail * s.bsize; } catch { return null; }
}

/** 下載一個檔案到 dest(先寫 dest.part,有 .part 就從斷點接著下載),比對雜湊後才改名。 */
export async function download(url: string, dest: string, expect: { size: number; sha256?: string; sha512?: string }, onBytes: (n: number) => void, signal: AbortSignal): Promise<void> {
  mkdirSync(dirname(dest), { recursive: true });
  const part = dest + '.part';
  let have = partSize(dest);
  if (have > expect.size) { unlinkSync(part); have = 0; }
  if (have < expect.size) {
    let res: Response;
    try {
      res = await fetch(url, { headers: { 'User-Agent': 'entropy-nexus-voice-pack', ...(have ? { Range: `bytes=${have}-` } : {}) }, redirect: 'follow', signal });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new SourceError(`連不上官方來源 ${hostOf(url)}:${(err as Error).message}`);
    }
    if (res.status === 404 || res.status === 410) throw new SourceError(`官方來源已經下架或搬移了這個檔案:${url}`);
    if (res.status === 416 && have) { unlinkSync(part); return download(url, dest, expect, onBytes, signal); }
    if (!res.ok || !res.body) throw new SourceError(`官方來源回應異常(${res.status}):${url}`);
    if (res.status !== 206 && have) { have = 0; }
    onBytes(have);
    const out = createWriteStream(part, { flags: have ? 'a' : 'w' });
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        have += chunk.length;
        if (have > expect.size) throw new HashError(`下載到的檔案比鎖定的版本大,官方來源的內容可能改變了:${url}`);
        if (!out.write(chunk)) await new Promise<void>(r => out.once('drain', () => r()));
        onBytes(have);
      }
    } finally {
      await new Promise<void>(r => out.end(() => r()));
    }
  }
  if (have !== expect.size) throw new SourceError(`下載沒有完成(${have}/${expect.size} 位元組),可以再按一次繼續:${url}`);
  const ok = expect.sha512 ? await hashOf(part, 'sha512', 'base64') === expect.sha512 : await hashOf(part, 'sha256', 'hex') === expect.sha256;
  if (!ok) {
    unlinkSync(part);
    throw new HashError(`下載的檔案和鎖定的版本不同,為了安全已經刪掉並停止。官方來源的內容可能改變了:${url}`);
  }
  try { unlinkSync(dest); } catch { /* 沒有舊檔 */ }
  renameSync(part, dest);
}

export function hashOf(path: string, algo: 'sha256' | 'sha512', enc: 'hex' | 'base64'): Promise<string> {
  return new Promise((res, rej) => {
    const h = createHash(algo);
    createReadStream(path).on('data', d => h.update(d)).on('error', rej).on('end', () => res(h.digest(enc)));
  });
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** pip 的參數:只裝鎖定版本(每個檔案都要比對雜湊)、不自己找相依套件、不連網抓建置工具;快取放在語音套件資料夾裡。 */
export function pipArgs(root: string, reqFile: string): string[] {
  return ['-I', '-m', 'pip', 'install', '--isolated', '--disable-pip-version-check', '--no-input', '--progress-bar', 'off', '--no-warn-script-location',
    '--require-hashes', '--no-deps', '--no-build-isolation', '--index-url', 'https://pypi.org/simple',
    '--cache-dir', join(root, 'cache', 'pip'), '-r', reqFile];
}

/** 解除安裝的路徑檢查:只刪語音套件資料夾底下的東西。 */
export function insideRoot(root: string, p: string): boolean {
  const r = resolve(root) + sep;
  return resolve(p).toLowerCase().startsWith(r.toLowerCase());
}

/** 路徑欄位(模型、CosyVoice 資料夾)是不是 dir 本身或在它底下;正斜線、反斜線、大小寫都視為相同。 */
export function pointsInto(dir: string, value: string): boolean {
  const v = value.trim().replace(/^"|"$/g, '');
  if (!v) return false;
  return resolve(v).toLowerCase() === resolve(dir).toLowerCase() || insideRoot(dir, v);
}

/** 啟動指令裡有沒有用到 dir 底下的檔案(例如語音套件的 python.exe)。只比對完整的路徑段,voice-pack2 這類名稱不算。 */
export function commandUses(dir: string, cmd: string): boolean {
  const norm = (x: string): string => x.split('\\').join('/').toLowerCase();
  const d = norm(resolve(dir)).replace(/\/+$/, '');
  const c = norm(cmd);
  let at = c.indexOf(d);
  while (at >= 0) {
    const next = c[at + d.length];
    if (next === undefined || next === '/' || next === '"' || next === ' ') return true;
    at = c.indexOf(d, at + 1);
  }
  return false;
}

/**
 * 裝好後要填的語音設定。只填空白或還是預設值的欄位;使用者自己填過的不覆蓋,改用 notes 說明。
 * force=true 時(使用者按「改用語音套件」)全部改成語音套件的路徑。
 */
export function settingsPatch(root: string, cur: VoiceFields, ids: VoicePackComponentId[], force = false): { patch: Partial<VoiceFields>; notes: string[] } {
  const patch: Partial<VoiceFields> = {};
  const notes: string[] = [];
  if (ids.includes('asr')) {
    // 啟動指令只在使用者按「改用語音套件」時清空;自訂的指令(即使用到語音套件的 Python)一律保留
    if (force) { if (cur.command) patch.command = ''; }
    else if (cur.command.trim()) notes.push('你有自訂的語音服務啟動指令,所以沒有改用語音套件;要改用請按「改用語音套件」。');
    if (force || ['', 'large-v3-turbo', 'turbo'].includes(cur.model.trim()) || pointsInto(root, cur.model)) patch.model = whisperDir(root);
    else notes.push(`你指定了辨識模型「${cur.model}」,所以沒有改成語音套件的模型。`);
  }
  if (ids.includes('tts')) {
    if (force || !cur.ttsDir.trim() || pointsInto(root, cur.ttsDir)) { patch.ttsDir = cosyDir(root); if (cur.ttsModel) patch.ttsModel = ''; }
    else notes.push('你已經設定了自己的 CosyVoice 資料夾,所以沒有改成語音套件的;要改用請按「改用語音套件」。');
  }
  return { patch, notes };
}

/** 解除安裝後要清掉的設定:指到被刪掉的資料夾的欄位改回空白。 */
export function clearPatch(root: string, cur: VoiceFields, ids: VoicePackComponentId[]): Partial<VoiceFields> {
  const patch: Partial<VoiceFields> = {};
  for (const id of ids) {
    const dir = id === 'asr' ? root : join(root, 'tts');
    if (commandUses(dir, cur.command)) patch.command = '';
    if (pointsInto(dir, cur.model)) patch.model = '';
    if (pointsInto(dir, cur.ttsDir)) patch.ttsDir = '';
    if (pointsInto(dir, cur.ttsModel)) patch.ttsModel = '';
  }
  return patch;
}

// ---- 安裝工作 ----

interface Job { ids: VoicePackComponentId[]; phase: string; done: number; total: number; log: string[]; running: boolean; error: string; notes: string[]; ctl: AbortController; child: ChildProcess | null }

let lockCache: Lock | null | undefined;
let lockPath: () => string = () => '';
let hooks: VoiceHooks | null = null;
let job: Job | null = null;
/** 解除安裝進行中(停止語音服務要等幾秒):這段期間不接受新的安裝。 */
let uninstalling = false;

export function initVoicePack(findLock: () => string, h: VoiceHooks): void {
  lockPath = findLock;
  hooks = h;
}

export function loadLock(): Lock | null {
  if (lockCache !== undefined) return lockCache;
  try { lockCache = JSON.parse(readFileSync(lockPath(), 'utf8')) as Lock; } catch { lockCache = null; }
  return lockCache;
}

function addLog(j: Job, text: string): void {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trimEnd();
    if (t) j.log.push(t.slice(0, 300));
  }
  if (j.log.length > LOG_LINES) j.log.splice(0, j.log.length - LOG_LINES);
}

export function voicePackView(): VoicePackView {
  const root = packRoot();
  const lock = loadLock();
  const supported = process.platform === 'win32' && !!lock;
  const reason = process.platform !== 'win32' ? '目前只支援 Windows' : !lock ? '找不到語音套件的鎖定檔(voice-pack.lock.json)' : '';
  const cur = hooks?.settings();
  return {
    supported,
    reason,
    root,
    python: lock?.python.version ?? '',
    components: (lock?.components ?? []).map(c => {
      const p = plan(root, lock!, c.id);
      return { id: c.id, state: installedState(root, lock!, c.id), requires: c.requires, downloadBytes: p.downloadBytes, diskBytes: p.diskBytes, packages: c.pip.length, files: c.files.length };
    }),
    freeBytes: freeBytes(root),
    applied: { asr: !!cur && pointsInto(root, cur.model), tts: !!cur && pointsInto(root, cur.ttsDir) },
    job: job ? { ids: [...job.ids], phase: job.phase, done: job.done, total: job.total, log: [...job.log], running: job.running, error: job.error, notes: [...job.notes] } : null,
  };
}

/** 安裝前先確認每個來源都還在、大小沒變(只送 HEAD 或查 PyPI 的公開資料,不下載內容)。回傳問題清單。 */
export async function checkSources(ids: VoicePackComponentId[], signal?: AbortSignal): Promise<string[]> {
  const lock = loadLock();
  if (!lock) return ['找不到語音套件的鎖定檔'];
  const comps = lock.components.filter(c => ids.includes(c.id));
  const problems: string[] = [];
  const head = async (url: string, size: number): Promise<void> => {
    try {
      const r = await fetch(url, { method: 'HEAD', redirect: 'follow', headers: { 'User-Agent': 'entropy-nexus-voice-pack' }, signal: signal ?? AbortSignal.timeout(20000) });
      if (r.status === 404 || r.status === 410) problems.push(`已下架:${url}`);
      else if (!r.ok) problems.push(`回應異常(${r.status}):${url}`);
      else {
        const len = Number(r.headers.get('x-linked-size') ?? r.headers.get('content-length'));
        if (len && len !== size) problems.push(`檔案大小和鎖定的版本不同(${len}/${size}),內容可能改變了:${url}`);
      }
    } catch (err) { if (signal?.aborted) throw err; problems.push(`連不上:${url}`); }
  };
  const pypi = async (p: LockPip): Promise<void> => {
    if (p.req.includes(' @ ')) { await head(p.req.split(' @ ')[1].split(' ')[0], p.size); return; }
    try {
      const r = await fetch(`https://pypi.org/pypi/${p.name}/${p.version}/json`, { headers: { 'User-Agent': 'entropy-nexus-voice-pack' }, signal: signal ?? AbortSignal.timeout(20000) });
      if (r.status === 404) { problems.push(`PyPI 已經沒有 ${p.name}==${p.version}`); return; }
      const j = await r.json() as { urls?: Array<{ digests?: { sha256?: string }; yanked?: boolean; yanked_reason?: string | null }> };
      const want = [...p.req.matchAll(/sha256:([0-9a-f]{64})/g)].map(m => m[1]);
      const live = (j.urls ?? []).filter(u => want.includes(u.digests?.sha256 ?? ''));
      if (!live.length) problems.push(`PyPI 上 ${p.name}==${p.version} 的檔案和鎖定的不同`);
      else if (live.every(u => u.yanked)) problems.push(`PyPI 已撤回 ${p.name}==${p.version}${live[0].yanked_reason ? `(${live[0].yanked_reason})` : ''}`);
    } catch (err) { if (signal?.aborted) throw err; problems.push(`查不到 PyPI 的 ${p.name}`); }
  };
  const tasks: Array<() => Promise<void>> = [
    () => head(lock.python.url, lock.python.size),
    ...lock.tools.map(p => () => pypi(p)),
    ...comps.flatMap(c => [...c.pip.map(p => () => pypi(p)), ...c.files.map(f => () => head(f.url, f.size)), ...c.archives.map(a => () => head(a.url, a.size))]),
  ];
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => { while (next < tasks.length) await tasks[next++](); }));
  return problems;
}

function run(j: Job, file: string, args: string[], cwd: string, onLine: (l: string) => void = () => {}): Promise<void> {
  return new Promise((res, rej) => {
    // 取消可能發生在兩個步驟之間(例如正在比對雜湊時):不要再開新的行程
    if (j.ctl.signal.aborted) { rej(new Error('已取消')); return; }
    const p = spawn(file, args, { cwd, windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONNOUSERSITE: '1', PIP_NO_INPUT: '1' } });
    j.child = p;
    const feed = (d: Buffer): void => { const s = d.toString('utf8'); addLog(j, s); s.split(/\r?\n/).forEach(onLine); };
    p.stdout?.on('data', feed);
    p.stderr?.on('data', feed);
    p.on('error', err => { j.child = null; rej(err); });
    p.on('exit', code => { j.child = null; if (j.ctl.signal.aborted) rej(new Error('已取消')); else if (code === 0) res(); else rej(new Error(`${file.split(/[\\/]/).pop()} 結束代碼 ${code}`)); });
  });
}

function tarExe(): string {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
}

async function stepDownload(j: Job, root: string, url: string, dest: string, expect: { size: number; sha256?: string; sha512?: string }, label: string): Promise<void> {
  if (!insideRoot(root, dest)) throw new Error('下載位置不在語音套件資料夾裡');
  if (j.ctl.signal.aborted) throw new Error('已取消');
  j.phase = `下載 ${label}`;
  j.total = expect.size;
  j.done = 0;
  await download(url, dest, expect, n => { j.done = n; }, j.ctl.signal);
}

async function installPython(j: Job, root: string, lock: Lock): Promise<void> {
  const nupkg = join(root, 'downloads', `python.${lock.python.version}.nupkg`);
  if (!existsSync(nupkg) || await hashOf(nupkg, 'sha512', 'base64') !== lock.python.sha512) await stepDownload(j, root, lock.python.url, nupkg, { size: lock.python.size, sha512: lock.python.sha512 }, `Python ${lock.python.version}`);
  j.phase = `解開 Python ${lock.python.version}`;
  const tmp = join(root, 'downloads', 'python-tmp');
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  await run(j, tarExe(), ['-xf', nupkg, '-C', tmp], root);
  rmSync(join(root, 'python'), { recursive: true, force: true });
  renameSync(join(tmp, 'tools'), join(root, 'python'));
  rmSync(tmp, { recursive: true, force: true });
  rmSync(nupkg, { force: true });
  // 換了 Python,舊 Python 裡的套件都沒了:清掉元件與工具的紀錄,讓它們重新安裝
  writeMarker(root, { python: lock.python.version, components: {} });
}

async function installTools(j: Job, root: string, lock: Lock): Promise<void> {
  await pipInstall(j, root, lock.tools, '安裝 pip 與建置工具');
  const m = readMarker(root);
  m.tools = toolsDigest(lock);
  writeMarker(root, m);
}

/** 元件的封存檔與模型檔放在哪些路徑(解開封存檔前清理舊內容時保留這些)。 */
function lockPaths(lock: Lock): string[] {
  return lock.components.flatMap(c => [...c.files.map(f => f.path), ...c.archives.map(a => a.dest)]);
}

/** 模型檔是不是已經完整而且是鎖定的版本:.ok 記的雜湊相同就不重算;沒有 .ok(例如改名後當機)就重算一次。 */
async function fileVerified(dest: string, f: LockFile): Promise<boolean> {
  try { if (statSync(dest).size !== f.size) return false; } catch { return false; }
  try { if (readFileSync(dest + '.ok', 'utf8').trim() === f.sha256) return true; } catch { /* 沒有 .ok */ }
  if (await hashOf(dest, 'sha256', 'hex') !== f.sha256) return false;
  writeFileSync(dest + '.ok', f.sha256);
  return true;
}

async function pipInstall(j: Job, root: string, pins: LockPip[], phase: string): Promise<void> {
  const req = join(root, 'downloads', `req-${Date.now()}.txt`);
  mkdirSync(dirname(req), { recursive: true });
  writeFileSync(req, pins.map(p => p.req).join('\n') + '\n');
  j.phase = phase;
  j.total = pins.length;
  j.done = 0;
  const seen = new Set<string>();
  try {
    await run(j, packPython(root), pipArgs(root, req), root, line => {
      const m = /^\s*(Collecting|Processing|Using cached|Downloading)\s+(\S+)/.exec(line);
      if (m && m[1] !== 'Downloading') { seen.add(m[2].split(/==| @ /)[0].toLowerCase()); j.done = Math.min(seen.size, pins.length); }
      if (/^\s*Installing collected packages/.test(line)) { j.phase = `${phase}:寫入檔案`; j.done = pins.length; }
    });
  } catch (err) {
    const tail = j.log.slice(-6).join(' ');
    if (/THESE PACKAGES DO NOT MATCH THE HASHES/i.test(tail)) throw new HashError('PyPI 下載的套件和鎖定的版本不同,為了安全已經停止。官方來源的內容可能改變了。');
    if (/No matching distribution|Could not find a version|404/i.test(tail)) throw new SourceError('PyPI 上找不到鎖定版本的套件,可能已經下架。詳細內容見下方紀錄。');
    throw err;
  } finally {
    try { unlinkSync(req); } catch { /* 已經不在 */ }
  }
}

async function installComponent(j: Job, root: string, lock: Lock, c: LockComponent): Promise<void> {
  await pipInstall(j, root, c.pip, `安裝 ${c.id === 'asr' ? '語音辨識' : '語音合成'}的 Python 套件(${c.pip.length} 個)`);
  const keep = lockPaths(lock);
  for (const a of c.archives) {
    const zip = join(root, 'downloads', `${a.commit}.zip`);
    if (!existsSync(zip) || await hashOf(zip, 'sha256', 'hex') !== a.sha256) await stepDownload(j, root, a.url, zip, { size: a.size, sha256: a.sha256 }, a.url.split('/').slice(3, 5).join('/'));
    j.phase = `解開 ${a.url.split('/')[4]}`;
    const dest = join(root, ...a.dest.split('/'));
    if (!insideRoot(root, dest)) throw new Error('解開位置不在語音套件資料夾裡');
    // 先清掉舊版本的原始碼(更新時新版刪掉的檔案才不會留著);模型與其他封存檔的位置保留
    mkdirSync(dest, { recursive: true });
    for (const name of readdirSync(dest)) {
      const rel = `${a.dest}/${name}`;
      if (keep.some(k => k === rel || k.startsWith(rel + '/'))) continue;
      rmSync(join(dest, name), { recursive: true, force: true });
    }
    await run(j, tarExe(), ['-xf', zip, '-C', dest, '--strip-components', String(a.strip)], root);
    rmSync(zip, { force: true });
  }
  for (const [i, f] of c.files.entries()) {
    const dest = join(root, ...f.path.split('/'));
    if (!insideRoot(root, dest)) throw new Error('下載位置不在語音套件資料夾裡');
    if (j.ctl.signal.aborted) throw new Error('已取消');
    j.phase = `檢查模型 ${i + 1}/${c.files.length}`;
    if (await fileVerified(dest, f)) continue;
    await stepDownload(j, root, f.url, dest, f, `模型 ${i + 1}/${c.files.length}:${f.path.split('/').pop()}`);
    writeFileSync(dest + '.ok', f.sha256);
  }
}

/** 開始安裝(背景進行,用 voicePackView 看進度)。confirmed 必須是 true:只有使用者在畫面上按了確認才會下載。 */
export function voicePackInstall(id: VoicePackComponentId, opts: { confirmed?: boolean }): VoicePackView {
  if (opts?.confirmed !== true) throw new Error('要先在畫面上確認下載');
  if (process.platform !== 'win32') throw new Error('語音套件目前只支援 Windows');
  if (process.env.NEXUS_FAKE === '1') throw new Error('測試模式不下載語音套件');
  if (job?.running) throw new Error('已經在安裝了');
  if (uninstalling) throw new Error('正在解除安裝');
  const lock = loadLock();
  if (!lock) throw new Error('找不到語音套件的鎖定檔');
  if (!lock.components.some(c => c.id === id)) throw new Error('沒有這個元件');
  const root = packRoot();
  const p = plan(root, lock, id);
  const free = freeBytes(root);
  if (free !== null && free < p.diskBytes + p.downloadBytes) throw new Error(`磁碟空間不夠:大約需要 ${gb(p.diskBytes + p.downloadBytes)},目前剩 ${gb(free)}。`);
  const j: Job = { ids: p.ids, phase: '檢查官方來源', done: 0, total: 0, log: [], running: true, error: '', notes: [], ctl: new AbortController(), child: null };
  job = j;
  let running = false;
  void (async () => {
    try {
      const problems = await checkSources(p.ids, j.ctl.signal);
      if (problems.length) throw new SourceError(`官方來源有變動,為了安全沒有開始下載:\n${problems.slice(0, 8).join('\n')}${problems.length > 8 ? `\n……還有 ${problems.length - 8} 項` : ''}`);
      // 語音服務正在用語音套件的 Python 時先停下來:Windows 上執行中載入的套件檔案不能被 pip 換掉
      const cur0 = hooks?.settings();
      running = !!cur0 && (commandUses(root, cur0.command) || (!cur0.command.trim() && !!packPythonIfReady(lock, root)));
      if (running && p.ids.some(x => installedState(root, lock, x) !== 'no')) await hooks!.stop();
      if (p.python) await installPython(j, root, lock);
      if (p.tools) await installTools(j, root, lock);
      for (const x of p.ids) {
        const c = lock.components.find(k => k.id === x)!;
        await installComponent(j, root, lock, c);
        const m = readMarker(root);
        m.components[x] = { digest: lockDigest(c), at: Date.now() };
        writeMarker(root, m);
      }
      j.phase = '套用語音設定';
      if (hooks) {
        const cur = hooks.settings();
        const { patch, notes } = settingsPatch(root, cur, p.ids);
        j.notes = notes;
        if (Object.keys(patch).length || running) await hooks.set({ ...patch, restart: cur.enabled });
      }
      j.phase = '完成';
    } catch (err) {
      // 安裝前停掉的語音服務依原本的設定重新啟動(語音模式沒開就不會啟動)
      if (hooks && running) void hooks.set({ restart: hooks.settings().enabled }).catch(() => {});
      j.error = j.ctl.signal.aborted ? '已取消。已經下載的部分會保留,再按一次會接著下載。' : (err as Error).message;
      j.phase = '沒有完成';
    } finally {
      j.running = false;
      j.child = null;
    }
  })();
  return voicePackView();
}

export function voicePackCancel(): VoicePackView {
  if (job?.running) {
    job.ctl.abort();
    const pid = job.child?.pid;
    if (pid) execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  }
  return voicePackView();
}

/** 使用者按「改用語音套件」:把語音設定都指到語音套件。 */
export async function voicePackApply(): Promise<VoicePackView> {
  const lock = loadLock();
  const root = packRoot();
  if (!lock || !hooks) throw new Error('語音套件無法使用');
  const ids = lock.components.map(c => c.id).filter(id => installedState(root, lock, id) !== 'no');
  if (!ids.length) throw new Error('語音套件還沒裝好');
  const cur = hooks.settings();
  const { patch } = settingsPatch(root, cur, ids, true);
  await hooks.set({ ...patch, restart: cur.enabled });
  return voicePackView();
}

/** 解除安裝。tts:移除語音合成的套件、原始碼與模型;all:刪掉整個語音套件資料夾。 */
export async function voicePackUninstall(what: 'tts' | 'all'): Promise<VoicePackView> {
  if (job?.running) throw new Error('安裝進行中,請先取消');
  if (uninstalling) throw new Error('已經在解除安裝了');
  uninstalling = true;
  try { return await uninstall(what); } finally { uninstalling = false; }
}

async function uninstall(what: 'tts' | 'all'): Promise<VoicePackView> {
  const lock = loadLock();
  const root = packRoot();
  const cur = hooks?.settings();
  const ids: VoicePackComponentId[] = what === 'all' ? ['asr', 'tts'] : ['tts'];
  // 語音服務可能正在用這裡的檔案:先停下來,刪完再依新的設定重新啟動(語音模式沒開就不啟動)
  const usesPack = !!cur && (commandUses(root, cur.command) || pointsInto(root, cur.model) || pointsInto(root, cur.ttsDir) || pointsInto(root, cur.ttsModel) || !cur.command.trim());
  if (usesPack) await hooks!.stop();
  const settle = async (): Promise<void> => {
    if (!hooks || !cur) return;
    const patch = clearPatch(root, cur, ids);
    if (Object.keys(patch).length || usesPack) await hooks.set({ ...patch, restart: cur.enabled });
  };
  if (what === 'all') {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
    job = null;
    await settle();
    return voicePackView();
  }
  const tts = lock?.components.find(c => c.id === 'tts');
  const asr = lock?.components.find(c => c.id === 'asr');
  if (tts && existsSync(packPython(root))) {
    const keep = new Set((asr?.pip ?? []).map(p => p.name));
    const names = tts.pip.map(p => p.name).filter(n => !keep.has(n));
    const j: Job = { ids: ['tts'], phase: '移除語音合成的套件', done: 0, total: 0, log: [], running: true, error: '', notes: [], ctl: new AbortController(), child: null };
    job = j;
    try { await run(j, packPython(root), ['-I', '-m', 'pip', 'uninstall', '-y', '--disable-pip-version-check', ...names], root); }
    catch (err) { j.error = `有些套件沒有移除:${(err as Error).message}`; }
    finally { j.running = false; }
  }
  rmSync(join(root, 'tts'), { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  if (tts) for (const a of tts.archives) rmSync(join(root, 'downloads', `${a.commit}.zip`), { force: true });
  const m = readMarker(root);
  delete m.components.tts;
  writeMarker(root, m);
  if (job && !job.error) job = null;
  await settle();
  return voicePackView();
}

function gb(n: number): string {
  return `${(n / 2 ** 30).toFixed(1)} GB`;
}
