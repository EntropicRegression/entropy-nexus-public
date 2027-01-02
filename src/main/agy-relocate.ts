import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildFields, parseFields } from './agy-media.ts';

/**
 * Antigravity 轉移工作區(實驗功能,2.0 白板 #253;實驗紀錄見 docs/工作區轉移規劃.md W3b)。
 *
 * agy 在對話檔 conversations/<id>.db 的 trajectory_metadata_blob(protobuf)記住建立對話時的所有工作區資料夾
 * (啟動時的資料夾加上每個 --add-dir;主控台會加附件、上傳、互通外掛三個):
 *   欄位 1(每個資料夾一個)= {1: URI, 2: git 根目錄 URI, 3: {遠端版本庫名稱與網址}, 4: 分支};不是 git 版本庫時只有 1 和空的 3。
 *   欄位 7(每個資料夾一個)= 同一個 URI,順序和欄位 1 相同。
 * 續接時 run_command 的預設目錄是清單的「第一個」,和行程的 cwd 無關(agy 1.6.4 實測)。所以換資料夾時:
 *   - 用節點原本的資料夾找出要換的那一項,換成新資料夾並放到第一個;其他附加資料夾的內容與先後不變。
 *   - 舊資料夾的 git 資料一併拿掉(agy 續接時不會更新它們,留著就是錯的;沒有這些欄位可以正常續接)。
 * conversation_summaries.db 的 workspace_uris 由 agy 續接時自己更新。
 *
 * 格式沒有官方文件:解析後重新編碼必須和原本完全一樣、欄位 1 與欄位 7 必須逐項一致、符合原資料夾的必須剛好一項,才會改寫;
 * 否則丟出錯誤、不動檔案。只能在 agy 行程結束後執行(行程還開著時對話在它的記憶體裡,改了也會被蓋回去)。
 */

const SESSION_RE = /^[A-Za-z0-9_-]{8,128}$/;
const pad = (n: number) => String(n).padStart(2, '0');
const stamp = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

/** agy CLI 寫法的工作區 URI:file:///C:/...,磁碟代號大寫,空白與非 ASCII 字元百分比編碼。 */
export function agyWorkspaceUri(dir: string): string {
  const href = pathToFileURL(dir).href;
  // 結尾的斜線去掉,但磁碟根目錄(file:///C:/)要保留,否則變成「C: 的目前目錄」
  return (/^file:\/\/\/[A-Za-z]:\/$/.test(href) ? href : href.replace(/\/+$/, '')).replace(/^file:\/\/\/([a-z]):/, (_m, d: string) => `file:///${d.toUpperCase()}:`);
}

const foldCase = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
const literalKey = (p: string) => foldCase(resolve(p));
const realKey = (p: string): string | null => { try { return foldCase(realpathSync.native(p)); } catch { return null; } };
const uriPath = (uri: string): string | null => { try { return fileURLToPath(uri); } catch { return null; } };

/** 清單裡哪幾項是 dir:先比路徑寫法,都沒有才比實際位置(資料夾改名後留 junction 時,登記的路徑和對話檔記的寫法不同)。 */
function indexesOf(uris: string[], dir: string): number[] {
  const paths = uris.map(uriPath);
  const pick = (key: (p: string) => string | null) => {
    const want = key(dir);
    return want === null ? [] : paths.flatMap((p, i) => (p !== null && key(p) === want ? [i] : []));
  };
  const exact = pick(literalKey);
  return exact.length ? exact : pick(realKey);
}

export interface TrajectoryRewrite { buf: Buffer; oldUri: string }

/**
 * 把 trajectory_metadata_blob 裡 oldDir 對應的工作區換成 newUri,並放到第一個(續接後的預設目錄)。
 * 格式不是預期的樣子、找不到或找到多個符合的項目時丟出錯誤(不猜)。
 */
export function rewriteTrajectoryWorkspace(blob: Buffer, oldDir: string, newUri: string): TrajectoryRewrite {
  const unknown = (why: string) => new Error(`Antigravity 對話檔的格式和預期不同(${why}),可能是 agy 改版了;沒有改動任何檔案。`);
  const top = parseFields(blob);
  if (!top || !buildFields(top).equals(blob)) throw unknown('無法完整解析');
  const f1 = top.filter(f => f.no === 1 && f.wt === 2);
  const f7 = top.filter(f => f.no === 7 && f.wt === 2);
  if (!f1.length || !f7.length) throw unknown('找不到工作區欄位');
  const subs = f1.map(f => {
    const sub = parseFields(f.raw);
    if (!sub || !buildFields(sub).equals(f.raw)) throw unknown('工作區欄位無法解析');
    if (sub.filter(x => x.no === 1 && x.wt === 2).length !== 1) throw unknown('找不到工作區路徑');
    return sub;
  });
  const uris = subs.map(sub => sub.find(x => x.no === 1)!.raw.toString('utf8'));
  if (uris.length !== f7.length || uris.some((u, i) => !/^file:\/\//i.test(u) || f7[i].raw.toString('utf8') !== u)) throw unknown('兩處工作區路徑不一致');

  const hits = indexesOf(uris, oldDir);
  if (hits.length !== 1) {
    throw new Error(`Antigravity 對話檔記住的 ${uris.length} 個工作區裡,${hits.length ? `有 ${hits.length} 個都是` : '沒有'}節點目前的資料夾「${oldDir}」,無法確定要改哪一個;沒有改動任何檔案。`);
  }
  const at = hits[0];
  // 1 路徑、2~4 舊資料夾的 git 資料;有其他沒看過的內容就不改
  if (subs[at].some(x => x.no > 4 || x.wt !== 2)) throw unknown('工作區欄位有沒看過的內容');

  const uri = Buffer.from(newUri, 'utf8');
  const entry = buildFields([{ no: 1, wt: 2, raw: uri }, { no: 3, wt: 2, raw: Buffer.alloc(0) }]);
  // 新資料夾本來就在附加清單裡時不要重複列
  const same = (u: string) => { const p = uriPath(u); const q = uriPath(newUri); return u === newUri || (p !== null && q !== null && literalKey(p) === literalKey(q)); };
  const keep = uris.flatMap((u, i) => (i === at || same(u) ? [] : [i]));
  const next1 = [entry, ...keep.map(i => f1[i].raw)];
  const next7 = [uri, ...keep.map(i => f7[i].raw)];
  const top2 = top.flatMap(f => {
    const next = f.wt !== 2 ? null : f.no === 1 ? next1 : f.no === 7 ? next7 : null;
    if (!next) return [f];
    const raw = next.shift();
    return raw ? [{ ...f, raw }] : [];
  });
  return { buf: buildFields(top2), oldUri: uris[at] };
}

export interface RelocateResult { oldUri: string; newUri: string; backupDir: string }

/**
 * 把一段 Antigravity 對話的工作區從 oldDir(節點目前的資料夾)改到 newDir:先把對話檔(.db 與 -wal、-shm)複製到
 * <agyRoot>/conversations-backup/<id>-move-<時間>/,再改寫 trajectory_metadata_blob。agy 行程必須已經結束。
 */
export function relocateAgyConversation(agyRoot: string, sessionId: string, oldDir: string, newDir: string, now = new Date()): RelocateResult {
  if (!SESSION_RE.test(sessionId)) throw new Error('對話 ID 格式不對');
  const conv = join(agyRoot, 'conversations');
  const file = join(conv, `${sessionId}.db`);
  if (!existsSync(file)) throw new Error('找不到這段 Antigravity 對話的紀錄檔');
  const newUri = agyWorkspaceUri(newDir);
  // 網路路徑(UNC)的寫法沒有實測過
  if (!newUri.startsWith('file:///')) throw new Error('實驗功能還不支援網路路徑(\\\\伺服器\\分享)當工作目錄。');

  // 先唯讀算好新內容:格式不符就在備份、改寫之前停下
  let row: { id: unknown; data: Uint8Array } | undefined;
  {
    const ro = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = ro.prepare('SELECT id, data FROM trajectory_metadata_blob').all() as Array<{ id: unknown; data: Uint8Array }>;
      if (rows.length !== 1) throw new Error(`Antigravity 對話檔的格式和預期不同(工作區紀錄有 ${rows.length} 筆),可能是 agy 改版了;沒有改動任何檔案。`);
      row = rows[0];
    } catch (e) {
      if (/no such table/i.test(String((e as Error)?.message))) throw new Error('Antigravity 對話檔的格式和預期不同(沒有工作區紀錄),可能是 agy 改版了;沒有改動任何檔案。');
      throw e;
    } finally { ro.close(); }
  }
  const { buf, oldUri } = rewriteTrajectoryWorkspace(Buffer.from(row.data), oldDir, newUri);
  // 用原本的 URI 驗證這裡的編碼規則和 agy 一致(例如 ~、括號、IDE 建立的對話是 file:///c%3A/ 寫法):不一致就不改
  let same = false;
  try { same = agyWorkspaceUri(fileURLToPath(oldUri)) === oldUri; } catch { /* 不是合法的路徑 */ }
  if (!same) throw new Error(`Antigravity 對話檔記的工作區路徑寫法(${oldUri})和主控台的寫法不同,無法確認新路徑的寫法;沒有改動任何檔案。`);

  const backupDir = join(agyRoot, 'conversations-backup', `${sessionId}-move-${stamp(now)}`);
  mkdirSync(backupDir, { recursive: true });
  for (const suffix of ['.db', '.db-wal', '.db-shm']) {
    const src = join(conv, `${sessionId}${suffix}`);
    if (existsSync(src)) copyFileSync(src, join(backupDir, `${sessionId}${suffix}`));
  }

  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const cur = db.prepare('SELECT data FROM trajectory_metadata_blob WHERE id = ?').get(row.id as string) as { data: Uint8Array } | undefined;
      // 讀取到寫入之間被別人改過(agy 還開著):放棄
      if (!cur || !Buffer.from(cur.data).equals(Buffer.from(row.data))) throw new Error('Antigravity 對話檔在改寫途中被更動了(agy 可能還開著這段對話);沒有改動。');
      db.prepare('UPDATE trajectory_metadata_blob SET data = ? WHERE id = ?').run(buf, row.id as string);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 交易已結束 */ }
      throw e;
    }
  } finally { db.close(); }
  return { oldUri, newUri, backupDir };
}

/** 把 relocateAgyConversation 的備份放回去(轉移在改寫後失敗時用)。agy 行程必須已經結束。 */
export function restoreAgyConversation(agyRoot: string, sessionId: string, backupDir: string): void {
  if (!SESSION_RE.test(sessionId)) throw new Error('對話 ID 格式不對');
  const conv = join(agyRoot, 'conversations');
  if (!existsSync(join(backupDir, `${sessionId}.db`))) throw new Error('找不到備份');
  for (const suffix of ['.db', '.db-wal', '.db-shm']) {
    const src = join(backupDir, `${sessionId}${suffix}`);
    const dst = join(conv, `${sessionId}${suffix}`);
    if (existsSync(src)) copyFileSync(src, dst);
    else rmSync(dst, { force: true });
  }
}
