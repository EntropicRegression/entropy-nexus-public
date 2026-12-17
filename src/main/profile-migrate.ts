import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { profileNodeId, safeName } from './memory-write.ts';
import { renameHeatKeys } from './vault-sidecar.ts';

/**
 * 舊版側寫遷移(2.0 白板 #239,docs/2.0規劃.md 第 2 項):
 * 把按名稱存的 nodes/<名稱>.md 改名成 nodes/<名稱>-<節點ID前8碼>.md,同名的新節點不會再撞到舊檔。
 *
 * - 檔頭有節點ID:只改檔名，內容不動。
 * - 檔頭沒有節點ID:只有名稱恰好對到唯一一個節點(含已終止的)時，才在屬性區塊補上節點ID 再改名;
 *   對不到或對到多個就不動(回報原因)。記憶寶庫對這類檔用 legacy:<路徑> 當水晶 ID,遷移後會換成真的節點ID。
 * - 改名前先把原檔複製到 nodes/封存/_側寫遷移備份/(底線資料夾不會被索引);同內容的備份已經在就不再複製。
 * - 目標檔名已經有檔案就不動(回報原因)。
 * - 寫入登記(.nexus-writes.json)與召回熱度(.nexus-heat.json)裡的舊路徑改成新路徑。
 * 重跑時已遷移的檔案不再符合條件，所以不會重複遷移或重複備份。
 * 這個檔案只用 node:fs,不依賴 Electron,單元測試可以直接載入。
 */

export const MIGRATE_BACKUP_DIR = 'nodes/封存/_側寫遷移備份';

export interface ProfileMigrateResult {
  /** 已改名的(相對記憶庫,用 /)。 */
  moved: Array<{ from: string; to: string; addedId: boolean }>;
  /** 沒有動的舊檔與原因。 */
  skipped: Array<{ path: string; reason: '沒有節點ID且對不到節點' | '沒有節點ID且對到多個節點' | '目標檔名已存在' | '沒有屬性區塊' | '讀寫失敗' }>;
}

const REGISTRY = '.nexus-writes.json';

/** 檔名(不含 .md)是不是已經帶著這個 ID 的前 8 碼。 */
const hasIdSuffix = (stem: string, id: string) => stem.endsWith(`-${safeName(id).slice(0, 8)}`);

/** 備份:同名備份不存在就直接複製;已存在且內容相同就略過;內容不同就加 -2、-3。 */
function backup(vault: string, file: string): void {
  const dir = join(vault, ...MIGRATE_BACKUP_DIR.split('/'));
  mkdirSync(dir, { recursive: true });
  const src = join(vault, 'nodes', file);
  const data = readFileSync(src);
  const stem = file.replace(/\.md$/i, '');
  for (let n = 1; ; n++) {
    const dst = join(dir, n === 1 ? file : `${stem}-${n}.md`);
    if (!existsSync(dst)) { copyFileSync(src, dst); return; }
    if (readFileSync(dst).equals(data)) return;
  }
}

/** 在屬性區塊最後補一行 節點ID(其餘內容一字不改);沒有屬性區塊回傳 null。 */
function withNodeId(text: string, id: string): string | null {
  const m = /^(﻿?---\r?\n)([\s\S]*?)(\r?\n---[\t ]*(?:\r?\n|$))/.exec(text);
  if (!m) return null;
  const nl = m[1].endsWith('\r\n') ? '\r\n' : '\n';
  return m[1] + m[2] + `${nl}節點ID: ${id}` + m[3] + text.slice(m[0].length);
}

/**
 * 遷移 nodes/ 頂層的舊版側寫。nodes 是主控台知道的所有節點(在線的和已終止的),用來替沒有節點ID 的舊檔找主人。
 */
export function migrateLegacyProfiles(vault: string, nodes: Array<{ id: string; name: string }>): ProfileMigrateResult {
  const out: ProfileMigrateResult = { moved: [], skipped: [] };
  const dir = join(vault, 'nodes');
  let files: string[] = [];
  try { files = readdirSync(dir).filter(f => /\.md$/i.test(f) && statSync(join(dir, f)).isFile()); } catch { return out; }
  const regFile = join(vault, REGISTRY);
  let reg: Record<string, { mtime: number; size: number; edited?: boolean }> | null = null;
  const loadReg = () => { if (!reg) { try { reg = JSON.parse(readFileSync(regFile, 'utf8')); } catch { reg = {}; } } return reg!; };
  let regDirty = false;
  const heatMoves: Record<string, string> = {};

  for (const file of files) {
    const stem = file.replace(/\.md$/i, '');
    const from = `nodes/${file}`;
    const abs = join(dir, file);
    let text: string;
    try { text = readFileSync(abs, 'utf8'); } catch { out.skipped.push({ path: from, reason: '讀寫失敗' }); continue; }
    let id = profileNodeId(text.slice(0, 8192));
    let next: string | null = null;
    if (id) {
      if (hasIdSuffix(stem, id)) continue; // 已經是新格式
    } else {
      // 沒有節點ID:名稱(轉成檔名後)對到唯一一個節點才遷移
      const owners = [...new Set(nodes.filter(n => safeName(n.name) === stem).map(n => n.id))];
      if (owners.length !== 1) { out.skipped.push({ path: from, reason: owners.length ? '沒有節點ID且對到多個節點' : '沒有節點ID且對不到節點' }); continue; }
      id = owners[0];
      next = withNodeId(text, id);
      if (next === null) { out.skipped.push({ path: from, reason: '沒有屬性區塊' }); continue; }
    }
    const toFile = `${stem}-${safeName(id).slice(0, 8)}.md`;
    const to = `nodes/${toFile}`;
    if (existsSync(join(dir, toFile))) { out.skipped.push({ path: from, reason: '目標檔名已存在' }); continue; }
    try {
      backup(vault, file);
      const r = loadReg();
      const rec = r[from];
      const old = statSync(abs);
      // 改之前是不是主控台寫的(登記和檔案現況相符);是的話補完節點ID 仍算主控台寫的
      const ours = !!rec && !rec.edited && Math.floor(old.mtimeMs) === rec.mtime && old.size === rec.size;
      if (next !== null) {
        // 補節點ID:先寫暫存檔再改名成新檔名，最後才刪舊檔(已備份;中途失敗不會兩份都沒有)
        const tmp = join(dir, `${toFile}.tmp`);
        writeFileSync(tmp, next);
        renameSync(tmp, join(dir, toFile));
        unlinkSync(abs);
      } else {
        renameSync(abs, join(dir, toFile)); // 改名不動修改時間與大小
      }
      if (rec) {
        delete r[from];
        const st = statSync(join(dir, toFile));
        r[to] = next === null ? rec : ours ? { mtime: Math.floor(st.mtimeMs), size: st.size } : { ...rec, edited: true };
        regDirty = true;
      }
      heatMoves[from] = to;
      out.moved.push({ from, to, addedId: next !== null });
    } catch {
      out.skipped.push({ path: from, reason: '讀寫失敗' });
    }
  }
  if (regDirty && reg) {
    const tmp = `${regFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(reg, null, 1));
    renameSync(tmp, regFile);
  }
  if (Object.keys(heatMoves).length) renameHeatKeys(vault, heatMoves);
  return out;
}
