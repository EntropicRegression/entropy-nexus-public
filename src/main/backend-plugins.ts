import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_ID_RE, parseCustomBackend, type CustomBackend } from '../shared/backends.ts';

/**
 * 使用者新增的後台(白板 #249,設定型插件)存放在資料夾裡,一個後台一個檔案:`<資料夾>/<後台ID>.json`。
 * 同一份檔案也是分享用的描述檔(匯出就是複製這份內容,匯入會先讓使用者看過再存)。
 * 檔案格式見 docs/後台插件.md。這個檔案不依賴 Electron,可以單獨測試(tests/backend-plugins.test.mjs)。
 */

export const BACKEND_FILE_FORMAT = 'nexus.backend/1';
/** 描述檔大小上限(讀取匯入檔與資料夾裡的檔案都用)。 */
export const BACKEND_FILE_MAX = 64 * 1024;
const REMOVED_DIR = '已移除';

export function backendsDir(userData: string): string { return join(userData, 'backends'); }

/** 描述檔內容(匯出與存檔都用這份)。 */
export function descriptorOf(b: CustomBackend, opts: { envValues?: boolean } = {}): Record<string, unknown> {
  // 匯出分享時(envValues: false)環境變數只帶名稱、值清空,避免使用者填過的權杖跟著外流
  const env = opts.envValues === false ? Object.fromEntries(Object.keys(b.env).map(k => [k, ''])) : b.env;
  return {
    format: BACKEND_FILE_FORMAT, id: b.id, label: b.label, color: b.color, bin: b.bin, args: b.args,
    ...(Object.keys(env).length ? { env } : {}),
    ...(b.modes.ask || b.modes.auto ? { modes: b.modes } : {}),
    ...(b.defaultModel ? { defaultModel: b.defaultModel } : {}),
  };
}

/** 讀一份描述檔的文字(不檢查 ID 是否重複);格式不對丟出說明原因的錯誤。 */
export function parseDescriptor(text: string, taken: Iterable<string> = []): CustomBackend {
  if (text.length > BACKEND_FILE_MAX) throw new Error('描述檔太大。');
  let raw: unknown;
  try { raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text); } catch { throw new Error('描述檔不是正確的 JSON。'); }
  const format = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).format : undefined;
  if (format !== undefined && format !== BACKEND_FILE_FORMAT) throw new Error(`不認得的描述檔格式「${String(format)}」。`);
  return parseCustomBackend(raw, taken);
}

/** 讀資料夾裡的全部後台。壞掉或檔名和 ID 對不上的檔案略過,原因放在 errors。 */
export function loadCustomBackends(dir: string): { list: CustomBackend[]; errors: string[] } {
  const list: CustomBackend[] = [];
  const errors: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir).filter(n => n.toLowerCase().endsWith('.json')).sort(); } catch { return { list, errors }; }
  for (const name of names) {
    const file = join(dir, name);
    try {
      if (!statSync(file).isFile()) continue;
      if (statSync(file).size > BACKEND_FILE_MAX) throw new Error('檔案太大');
      const b = parseDescriptor(readFileSync(file, 'utf8'), list.map(x => x.id));
      if (`${b.id}.json` !== name) throw new Error(`檔名要是 ${b.id}.json`);
      list.push(b);
    } catch (err) {
      errors.push(`${name}:${(err as Error).message}`);
    }
  }
  return { list, errors };
}

/** 存一個後台(先寫暫存檔再改名)。 */
export function saveCustomBackend(dir: string, b: CustomBackend): void {
  if (!BACKEND_ID_RE.test(b.id)) throw new Error('後台ID 不正確。');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${b.id}.json`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(descriptorOf(b), null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

/** 移除一個後台:檔案移到「已移除」資料夾留底,不直接刪掉。回傳有沒有找到。 */
export function removeCustomBackend(dir: string, id: string, now: number = Date.now()): boolean {
  if (!BACKEND_ID_RE.test(id)) return false;
  const file = join(dir, `${id}.json`);
  if (!existsSync(file)) return false;
  const bin = join(dir, REMOVED_DIR);
  mkdirSync(bin, { recursive: true });
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const kept = join(bin, `${id}-${stamp}.json`);
  // 改名失敗(例如防毒或同步程式暫時鎖住)時改成先複製留底再刪;複製也失敗就丟出錯誤,不刪原檔
  try { renameSync(file, kept); } catch {
    try { copyFileSync(file, kept); } catch (err) { throw new Error(`無法把設定檔留底,沒有移除:${(err as Error).message}`); }
    unlinkSync(file);
  }
  return true;
}
