import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parseFrontMatter } from './memory-vault.ts';
import { safeName } from './memory-write.ts';

/**
 * 合併現役側寫(2.0 白板 #243,docs/2.0規劃.md 第 5 項):同一個角色拆成兩個 ID、兩份現役側寫都在 nodes/ 頂層時，
 * 使用者逐筆確認後把舊的那份合進新的那份。這是別名表裡唯一會動到檔案的地方。
 * - 先把兩份原檔複製到 nodes/封存/_合併備份/<舊ID前8碼>-<時間>/。
 * - 新的側寫最後附加「## 合併自「<舊名稱>」(舊 ID …)」一段(舊側寫的內文，不含屬性區塊),其餘內容一字不改。
 * - 舊的側寫移到 nodes/封存/<原檔名>-合併入-<新ID前8碼>.md,屬性區塊加 `合併入: <新ID>` 與 `狀態: 已合併`
 *   (不是「封存」,統計檔讀封存檔時不會把它當成舊節點的封存紀錄)。
 * - 回傳的紀錄存在別名表;撤銷別名時用 undoMerge 還原:新的側寫在合併後沒被改過才還原，被改過就保留並說明。
 * 這個檔案只用 node:fs,不依賴 Electron,單元測試可以直接載入。
 */

export const MERGE_BACKUP_DIR = 'nodes/封存/_合併備份';
const REGISTRY = '.nexus-writes.json';

export interface MergeRecord {
  /** 合併前兩份側寫的位置(相對記憶庫)。 */
  oldRel: string; newRel: string;
  /** 舊側寫合併後移去的位置。 */
  archivedRel: string;
  /** 備份資料夾(相對記憶庫),裡面是 old.md、new.md。 */
  backupDir: string;
  /** 合併後新側寫的大小與修改時間(撤銷時判斷有沒有被改過)。 */
  newSize: number; newMtime: number;
  /** 合併後新側寫內容的 sha256(撤銷時判斷有沒有被改過;舊紀錄沒有時改比大小與修改時間)。 */
  newSha256?: string;
  /** 合併時從舊側寫移到新側寫的熱度(撤銷時拆回去)。 */
  heat?: { 召回次數: number; 最後召回: string } | null;
  at: string;
}

const abs = (vault: string, rel: string) => join(vault, ...rel.split('/'));
const pad = (n: number) => String(n).padStart(2, '0');
const stamp = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/** 在屬性區塊最後加幾個欄位(已有同名欄位就換掉);沒有屬性區塊就補一個。 */
function setFields(text: string, fields: Record<string, string>): string {
  const m = /^(﻿?---\r?\n)([\s\S]*?)(\r?\n---[\t ]*(?:\r?\n|$))/.exec(text);
  const nl = m && m[1].endsWith('\r\n') ? '\r\n' : '\n';
  const keys = Object.keys(fields);
  const lines = m ? m[2].split(/\r?\n/).filter(l => !keys.some(k => l.startsWith(`${k}:`))) : [];
  for (const [k, v] of Object.entries(fields)) lines.push(`${k}: ${v}`);
  const head = `---${nl}${lines.join(nl)}${nl}---${nl}`;
  return m ? (m[1].startsWith('﻿') ? '﻿' : '') + head + text.slice(m[0].length) : head + text;
}

/** 登記檔:主控台寫過的檔案的修改時間與大小(和 memory-write.ts 相同的格式)。 */
function readReg(vault: string): Record<string, { mtime: number; size: number; edited?: boolean }> {
  try { return JSON.parse(readFileSync(join(vault, REGISTRY), 'utf8')); } catch { return {}; }
}
function saveReg(vault: string, reg: Record<string, unknown>): void { writeAtomic(join(vault, REGISTRY), JSON.stringify(reg, null, 1)); }

/** 舊側寫內文的標題降一級(## 特長 → ### 特長),合進新側寫後不會和新側寫自己的章節同層。 */
const demote = (body: string) => body.replace(/^(#{1,5})(?=[ \t])/gm, '#$1');

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * 把舊側寫合進新側寫。兩份都要在、路徑不能相同;失敗時丟出說明。
 * 順序:備份 → 寫封存的那份 → 附加到新側寫 → 刪舊檔 → 登記檔。中途失敗就用備份把新側寫放回去、刪掉封存的那份,
 * 不會留下半套(再按一次合併也不會重複附加)。
 */
export function mergeProfiles(vault: string, m: { oldRel: string; newRel: string; oldId: string; newId: string; oldName: string; now: Date }): MergeRecord {
  if (m.oldRel === m.newRel) throw new Error('兩份側寫是同一個檔案。');
  const oldAbs = abs(vault, m.oldRel), newAbs = abs(vault, m.newRel);
  if (!existsSync(oldAbs) || !existsSync(newAbs)) throw new Error('找不到要合併的側寫。');
  let backupDir = `${MERGE_BACKUP_DIR}/${safeName(m.oldId).slice(0, 8)}-${stamp(m.now)}`;
  for (let k = 2; existsSync(abs(vault, backupDir)); k++) backupDir = `${MERGE_BACKUP_DIR}/${safeName(m.oldId).slice(0, 8)}-${stamp(m.now)}-${k}`;
  mkdirSync(abs(vault, backupDir), { recursive: true });
  copyFileSync(oldAbs, abs(vault, `${backupDir}/old.md`));
  copyFileSync(newAbs, abs(vault, `${backupDir}/new.md`));

  const oldText = readFileSync(oldAbs, 'utf8');
  const newText = readFileSync(newAbs, 'utf8');
  const reg = readReg(vault);

  const nl = newText.includes('\r\n') ? '\r\n' : '\n';
  const body = demote(parseFrontMatter(oldText).body.trim());
  const section = `${newText.endsWith('\n') ? '' : nl}${nl}## 合併自「${m.oldName}」(舊 ID ${m.oldId},${localDate(m.now)})${nl}${nl}${body ? body.replace(/\r?\n/g, nl) : '(舊側寫沒有內文)'}${nl}`;
  const merged = newText + section;

  const file = m.oldRel.split('/').pop()!.replace(/\.md$/i, '');
  let archivedRel = `nodes/封存/${file}-合併入-${safeName(m.newId).slice(0, 8)}.md`;
  for (let k = 2; existsSync(abs(vault, archivedRel)); k++) archivedRel = `nodes/封存/${file}-合併入-${safeName(m.newId).slice(0, 8)}-${k}.md`;
  let wroteArchive = false, wroteNew = false;
  try {
    mkdirSync(abs(vault, 'nodes/封存'), { recursive: true });
    writeAtomic(abs(vault, archivedRel), setFields(oldText, { 合併入: m.newId, 狀態: '已合併' }));
    wroteArchive = true;
    writeAtomic(newAbs, merged);
    wroteNew = true;
    unlinkSync(oldAbs);
  } catch (e) {
    // 回到合併前:新側寫從備份放回、刪掉封存的那份(舊檔還沒刪掉)
    const undo: string[] = [];
    if (wroteNew) { try { writeAtomic(newAbs, newText); } catch { undo.push(`${m.newRel} 沒能放回合併前的內容`); } }
    if (wroteArchive) { try { unlinkSync(abs(vault, archivedRel)); } catch { undo.push(`${archivedRel} 沒能刪掉`); } }
    const why = String((e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message ?? e);
    throw new Error(`合併側寫失敗(${why}),${undo.length ? `而且${undo.join('、')};` : '已經回到合併前的樣子;'}合併前的兩份備份在 ${backupDir}。檔案可能被其他程式開著,關掉後再試一次。`);
  }

  // 登記:新側寫合併後一律標成被改過,主控台之後只附加、不整份覆蓋(合併進來的段落不會被蓋掉);舊側寫的登記拿掉
  const st = statSync(newAbs);
  if (reg[m.newRel]) reg[m.newRel] = { mtime: Math.floor(st.mtimeMs), size: st.size, edited: true };
  delete reg[m.oldRel];
  try { saveReg(vault, reg); } catch { /* 登記檔寫不進去:之後主控台會把新側寫當成使用者的檔,只附加 */ }
  return { oldRel: m.oldRel, newRel: m.newRel, archivedRel, backupDir, newSize: st.size, newMtime: Math.floor(st.mtimeMs), newSha256: sha(merged), at: m.now.toISOString() };
}

/**
 * 撤銷合併：新側寫在合併後沒被改過(大小與修改時間相同)才把兩份都從備份還原、刪掉封存的那份;
 * 被改過或備份不在時不動，回傳原因(備份資料夾留著，使用者可以手動處理)。
 */
export function undoMerge(vault: string, r: MergeRecord): { ok: true } | { ok: false; reason: string } {
  const newAbs = abs(vault, r.newRel), oldAbs = abs(vault, r.oldRel);
  const bOld = abs(vault, `${r.backupDir}/old.md`), bNew = abs(vault, `${r.backupDir}/new.md`);
  if (!existsSync(bOld) || !existsSync(bNew)) return { ok: false, reason: `合併前的備份不在了(${r.backupDir}),側寫沒有還原。` };
  if (existsSync(newAbs)) {
    // 比內容的檢查碼(鏈狀別名先撤銷後面那條時,新側寫會從備份放回、修改時間會變,但內容和合併後一樣)
    const text = readFileSync(newAbs, 'utf8');
    const same = r.newSha256 ? sha(text) === r.newSha256 : (() => { const st = statSync(newAbs); return st.size === r.newSize && Math.floor(st.mtimeMs) === r.newMtime; })();
    if (!same) return { ok: false, reason: `合併後 ${r.newRel} 又被改過，為了不蓋掉新的內容，側寫沒有還原;合併前的兩份在 ${r.backupDir}。` };
  }
  if (existsSync(oldAbs)) return { ok: false, reason: `${r.oldRel} 已經有別的檔案，側寫沒有還原;合併前的兩份在 ${r.backupDir}。` };
  // 舊的先放回(失敗時新側寫還沒動);新的放回失敗就把剛放回的舊檔刪掉,維持合併後的樣子
  writeAtomic(oldAbs, readFileSync(bOld, 'utf8'));
  try { writeAtomic(newAbs, readFileSync(bNew, 'utf8')); } catch (e) { try { unlinkSync(oldAbs); } catch { /* 留著也不會遺失內容 */ } throw e; }
  // 封存的那份只有在合併後沒被改過才刪,改過就留著
  try {
    const arch = abs(vault, r.archivedRel);
    const expect = setFields(readFileSync(bOld, 'utf8'), { 合併入: '', 狀態: '' });
    const now = readFileSync(arch, 'utf8');
    if (setFields(now, { 合併入: '', 狀態: '' }) === expect) unlinkSync(arch);
  } catch { /* 已經不在 */ }
  // 還原後的兩份算使用者的檔案(登記拿掉):主控台之後寫入只會附加，不會整份覆蓋
  const reg = readReg(vault);
  delete reg[r.newRel]; delete reg[r.oldRel];
  saveReg(vault, reg);
  return { ok: true };
}
