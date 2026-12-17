import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Antigravity 對話歷史裡的內嵌媒體(白板外的維修:timi 節點,2026-12-17)。
 *
 * agy 的 read_file 讀到音訊或影片時,會把整個檔案內嵌進工具結果,存在對話檔 conversations/<id>.db 的 steps 表裡。
 * 之後每個回合都會重送整段歷史,內嵌媒體累積超過上限(24 MiB)時,這段對話每次都失敗:
 *   agent executor error: ... resolving message[N] media: mediaresolve: request inline media budget exceeded
 * 而且錯誤不可重試(retryable false),只能開新對話,或把歷史裡的媒體拿掉。
 *
 * 這裡做後者:先備份對話檔,再把歷史裡內嵌的音訊、影片(protobuf 的 {1: MIME 字串, 2: 位元組} 訊息)移除,
 * 並把同一則工具結果的「Showing binary file of type ...」改成一段說明。路徑、工具呼叫與其他對話內容不變,session 照常續接。
 * 圖片保留(通常不大,模型也需要它們)。只能在 agy 行程結束後執行(行程還開著時對話在它的記憶體裡,改了也會被蓋回去)。
 *
 * 對話檔的格式沒有官方文件:這裡只依線格式解析 protobuf,不依賴欄位編號,找不到就什麼都不改。
 */

/** agy 回報的錯誤是不是「內嵌媒體超過上限」。 */
export const isMediaBudgetError = (text: string): boolean => /inline media budget exceeded|request media exceeds limit/i.test(text);

/** 要移除的內嵌媒體類型。 */
const STRIP_MIME = /^(audio|video)\/[\w.+-]{1,60}$/i;
/** 小於這個大小的欄位不往下解析(媒體與包著它的訊息都遠大於這個值)。 */
const MIN_SCAN = 1024;
const MAX_DEPTH = 16;

interface Field { no: number; wt: number; raw: Buffer }

function readVarint(b: Buffer, i: number): [bigint, number] {
  let r = 0n;
  let s = 0n;
  for (;;) {
    if (i >= b.length) throw new Error('eof');
    const x = b[i++];
    r |= BigInt(x & 0x7f) << s;
    s += 7n;
    if (!(x & 0x80)) return [r, i];
    if (s > 63n) throw new Error('varint');
  }
}

function encVarint(n: number | bigint): Buffer {
  let v = BigInt(n);
  const out: number[] = [];
  do {
    let x = Number(v & 0x7fn);
    v >>= 7n;
    if (v) x |= 0x80;
    out.push(x);
  } while (v);
  return Buffer.from(out);
}

/** 解析一段 protobuf;不是合法的線格式時回傳 null。 */
export function parseFields(b: Buffer): Field[] | null {
  const fields: Field[] = [];
  let i = 0;
  try {
    while (i < b.length) {
      let key: bigint;
      [key, i] = readVarint(b, i);
      const no = Number(key >> 3n);
      const wt = Number(key & 7n);
      if (no <= 0 || no > 536870911) return null;
      const start = i;
      if (wt === 0) { [, i] = readVarint(b, i); fields.push({ no, wt, raw: b.subarray(start, i) }); }
      else if (wt === 1) { i += 8; if (i > b.length) return null; fields.push({ no, wt, raw: b.subarray(start, i) }); }
      else if (wt === 5) { i += 4; if (i > b.length) return null; fields.push({ no, wt, raw: b.subarray(start, i) }); }
      else if (wt === 2) {
        let len: bigint;
        [len, i] = readVarint(b, i);
        const end = i + Number(len);
        if (len > BigInt(b.length) || end > b.length) return null;
        fields.push({ no, wt, raw: b.subarray(i, end) });
        i = end;
      } else return null;
    }
  } catch {
    return null;
  }
  return fields.length ? fields : null;
}

export function buildFields(fields: Field[]): Buffer {
  const parts: Buffer[] = [];
  for (const f of fields) {
    parts.push(encVarint((BigInt(f.no) << 3n) | BigInt(f.wt)));
    if (f.wt === 2) parts.push(encVarint(f.raw.length));
    parts.push(f.raw);
  }
  return Buffer.concat(parts);
}

/** 這個欄位是不是一則要移除的內嵌媒體:{1: 音訊或影片的 MIME, 2: 夠大的位元組}。是的話回傳 MIME 與大小。 */
function mediaOf(f: Field): { mime: string; bytes: number } | null {
  if (f.wt !== 2 || f.raw.length < MIN_SCAN) return null;
  const inner = parseFields(f.raw);
  if (!inner) return null;
  const mime = inner.find(x => x.no === 1 && x.wt === 2);
  const data = inner.find(x => x.no === 2 && x.wt === 2);
  if (!mime || !data || data.raw.length < MIN_SCAN) return null;
  const type = mime.raw.toString('utf8');
  return STRIP_MIME.test(type) ? { mime: type.toLowerCase(), bytes: data.raw.length } : null;
}

const note = (m: { mime: string; bytes: number }) =>
  `Showing binary file of type ${m.mime} (${m.bytes} bytes). The inline ${m.mime.split('/')[0]} content was removed from this conversation history by Entropy Nexus because the request exceeded the inline media limit. Do not read audio or video files with read_file; analyze them with a script and read only its text output.`;

export interface StrippedMedia { mime: string; bytes: number }

/**
 * 從一段 protobuf 裡移除內嵌的音訊、影片。沒有找到時回傳 null(呼叫端不必改寫)。
 * 被移除媒體的上一層訊息,若有「Showing binary file」開頭的欄位 1,改成說明文字。
 */
export function stripMessage(buf: Buffer, depth = 0): { buf: Buffer; removed: StrippedMedia[] } | null {
  if (depth > MAX_DEPTH || buf.length < MIN_SCAN) return null;
  const fields = parseFields(buf);
  if (!fields) return null;
  const removed: StrippedMedia[] = [];
  const direct: StrippedMedia[] = [];
  const out: Field[] = [];
  let changed = false;
  for (const f of fields) {
    const media = mediaOf(f);
    if (media) { removed.push(media); direct.push(media); changed = true; continue; }
    if (f.wt === 2 && f.raw.length >= MIN_SCAN) {
      const sub = stripMessage(f.raw, depth + 1);
      if (sub) { out.push({ ...f, raw: sub.buf }); removed.push(...sub.removed); changed = true; continue; }
    }
    out.push(f);
  }
  if (!changed) return null;
  const own = direct.length ? direct[direct.length - 1] : null;
  if (own) {
    const i = out.findIndex(f => f.no === 1 && f.wt === 2 && f.raw.toString('utf8').startsWith('Showing binary file'));
    if (i >= 0) out[i] = { ...out[i], raw: Buffer.from(note(own), 'utf8') };
  }
  return { buf: buildFields(out), removed };
}

export interface StripResult {
  /** 移除了幾則內嵌媒體;0 表示沒有可移除的,對話檔沒有改動。 */
  removed: number;
  bytes: number;
  /** 備份資料夾(有改動時才建立)。 */
  backupDir: string | null;
}

const pad = (n: number) => String(n).padStart(2, '0');
const stamp = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const SESSION_RE = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * 唯讀數一下這段 Antigravity 對話的歷史裡有幾則可以移除的內嵌音訊、影片(健康檢查用,白板 #244)。不改任何檔案;
 * agy 行程還開著時也能讀(唯讀開啟)。找不到對話檔時丟出錯誤。
 */
export function countAgyConversationMedia(agyRoot: string, sessionId: string): number {
  if (!SESSION_RE.test(sessionId)) throw new Error('對話 ID 格式不對');
  const file = join(agyRoot, 'conversations', `${sessionId}.db`);
  if (!existsSync(file)) throw new Error('找不到這段對話的紀錄檔');
  const ro = new DatabaseSync(file, { readOnly: true });
  let n = 0;
  try {
    const rows = ro.prepare('SELECT step_payload AS p FROM steps WHERE length(step_payload) >= ?').all(MIN_SCAN) as Array<{ p: Uint8Array }>;
    for (const r of rows) n += stripMessage(Buffer.from(r.p))?.removed.length ?? 0;
  } finally { ro.close(); }
  return n;
}

/**
 * 修復一段 Antigravity 對話:先把對話檔(.db 與 -wal、-shm)複製到 <agyRoot>/conversations-backup/<id>-<時間>/,
 * 再移除歷史裡內嵌的音訊、影片。agy 行程必須已經結束。找不到對話檔或沒有可移除的媒體時不改動、不備份。
 */
export function stripAgyConversationMedia(agyRoot: string, sessionId: string, now = new Date()): StripResult {
  if (!SESSION_RE.test(sessionId)) throw new Error('對話 ID 格式不對');
  const conv = join(agyRoot, 'conversations');
  const file = join(conv, `${sessionId}.db`);
  if (!existsSync(file)) throw new Error('找不到這段對話的紀錄檔');

  // 先唯讀掃一遍:沒有可移除的就不動檔案
  const plan: Array<{ idx: number; buf: Buffer; removed: StrippedMedia[] }> = [];
  {
    const ro = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = ro.prepare('SELECT idx, step_payload AS p FROM steps WHERE length(step_payload) >= ?').all(MIN_SCAN) as Array<{ idx: number; p: Uint8Array }>;
      for (const r of rows) {
        const res = stripMessage(Buffer.from(r.p));
        if (res && res.removed.length) plan.push({ idx: r.idx, ...res });
      }
    } finally { ro.close(); }
  }
  if (!plan.length) return { removed: 0, bytes: 0, backupDir: null };

  const backupDir = join(agyRoot, 'conversations-backup', `${sessionId}-${stamp(now)}`);
  mkdirSync(backupDir, { recursive: true });
  for (const suffix of ['.db', '.db-wal', '.db-shm']) {
    const src = join(conv, `${sessionId}${suffix}`);
    if (existsSync(src)) copyFileSync(src, join(backupDir, `${sessionId}${suffix}`));
  }

  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const up = db.prepare('UPDATE steps SET step_payload = ? WHERE idx = ?');
      for (const p of plan) up.run(p.buf, p.idx);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    try { db.exec('VACUUM'); } catch { /* 空間沒收回不影響修復 */ }
  } finally { db.close(); }
  const all = plan.flatMap(p => p.removed);
  return { removed: all.length, bytes: all.reduce((n, m) => n + m.bytes, 0), backupDir };
}
