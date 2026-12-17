import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildFields, parseFields } from './agy-media.ts';

/**
 * Antigravity 轉移工作區(實驗功能,2.0 白板 #253;實驗紀錄見 docs/工作區轉移規劃.md W3b)。
 *
 * agy 在對話檔 conversations/<id>.db 的 trajectory_metadata_blob(protobuf)記住建立對話時的資料夾:
 *   欄位 1 = {1: 工作區 URI, ...}(主要工作區)、欄位 7 = 同一個 URI。
 * 換資料夾續接時,run_command 的預設目錄就是取這裡;把兩處換成新資料夾的 URI 再續接,shell 就會在新資料夾執行
 * (agy 1.5.32 實測:記憶保留、舊資料夾刪掉也沒問題;conversation_summaries.db 的 workspace_uris 由 agy 續接時自己更新)。
 *
 * 格式沒有官方文件:解析後重新編碼必須和原本完全一樣、兩處 URI 必須一致,才會改寫;不符就丟出錯誤、不動檔案。
 * 只能在 agy 行程結束後執行(行程還開著時對話在它的記憶體裡,改了也會被蓋回去)。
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

export interface TrajectoryRewrite { buf: Buffer; oldUri: string }

/**
 * 把 trajectory_metadata_blob 的工作區 URI(欄位 1 的子欄位 1、欄位 7)換成 newUri。
 * 格式不是預期的樣子時丟出錯誤(不猜)。
 */
export function rewriteTrajectoryWorkspace(blob: Buffer, newUri: string): TrajectoryRewrite {
  const unknown = (why: string) => new Error(`Antigravity 對話檔的格式和預期不同(${why}),可能是 agy 改版了;沒有改動任何檔案。`);
  const top = parseFields(blob);
  if (!top || !buildFields(top).equals(blob)) throw unknown('無法完整解析');
  const f7 = top.filter(f => f.no === 7 && f.wt === 2);
  const f1 = top.filter(f => f.no === 1 && f.wt === 2);
  if (f7.length !== 1 || f1.length !== 1) throw unknown('找不到工作區欄位');
  const sub = parseFields(f1[0].raw);
  if (!sub || !buildFields(sub).equals(f1[0].raw)) throw unknown('工作區欄位無法解析');
  const s1 = sub.filter(f => f.no === 1 && f.wt === 2);
  if (s1.length !== 1) throw unknown('找不到工作區路徑');
  const oldUri = f7[0].raw.toString('utf8');
  if (!/^file:\/\//i.test(oldUri) || s1[0].raw.toString('utf8') !== oldUri) throw unknown('兩處工作區路徑不一致');
  const uri = Buffer.from(newUri, 'utf8');
  const sub2 = sub.map(f => (f === s1[0] ? { ...f, raw: uri } : f));
  const top2 = top.map(f => (f === f7[0] ? { ...f, raw: uri } : f === f1[0] ? { ...f, raw: buildFields(sub2) } : f));
  return { buf: buildFields(top2), oldUri };
}

export interface RelocateResult { oldUri: string; newUri: string; backupDir: string }

/**
 * 把一段 Antigravity 對話的工作區改到 newDir:先把對話檔(.db 與 -wal、-shm)複製到
 * <agyRoot>/conversations-backup/<id>-move-<時間>/,再改寫 trajectory_metadata_blob。agy 行程必須已經結束。
 */
export function relocateAgyConversation(agyRoot: string, sessionId: string, newDir: string, now = new Date()): RelocateResult {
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
  const { buf, oldUri } = rewriteTrajectoryWorkspace(Buffer.from(row.data), newUri);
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
