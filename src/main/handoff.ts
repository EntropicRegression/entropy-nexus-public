import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFrontMatter } from './memory-vault.ts';
import { safeName, writeMemory } from './memory-write.ts';

/**
 * 交接摘要(2.0 白板 #241,docs/2.0規劃.md 第 4 項):節點原地換新對話前，請它寫下交接摘要存進記憶庫，
 * 並帶進新對話的第一則訊息。位置與種類照記憶寶庫的提案(docs/統計檔v2格式.md 的「交接摘要」):
 *   nodes/交接/<名稱>-<ID前8碼>/<日期>-<序號>.md,種類「交接摘要」。
 * 資料夾以節點第一次寫交接時的名稱命名;之後改名仍沿用同一個資料夾(依節點ID 找)。
 * 這個檔案只用 node:fs,不依賴 Electron,單元測試可以直接載入。
 */

export const HANDOFF_DIR = 'nodes/交接';
export const HANDOFF_KIND = '交接摘要';
/** 帶進新對話的交接摘要最多這麼多字(太長的截斷並註明)。 */
export const HANDOFF_NOTICE_MAX = 6000;

export const HANDOFF_PROMPT = `〔交接摘要〕主控台即將替你換一段新的對話(你的節點身分、側寫與統計都不變，但新對話不會記得這段對話的內容)。
請用 800 字以內寫一份交接摘要，給新對話裡的你接手用，分成：
1. 目前在做的事與進度
2. 做到一半、還沒完成的事(下一步是什麼)
3. 重要的決定與原因(包括使用者交代過的要求)
4. 相關的檔案、分支或白板項目
只寫這段對話裡確實有的內容，不要編造;只回覆摘要本身，不要改動任何檔案，也不要執行指令。`;

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 這個節點的交接資料夾(相對記憶庫):已有以這個 ID 前 8 碼結尾的資料夾就沿用，否則用現在的名稱。 */
export function handoffFolder(vault: string, node: { id: string; name: string }): string {
  const tail = `-${safeName(node.id).slice(0, 8)}`;
  try {
    const hit = readdirSync(join(vault, ...HANDOFF_DIR.split('/')), { withFileTypes: true }).find(e => e.isDirectory() && e.name.endsWith(tail));
    if (hit) return `${HANDOFF_DIR}/${hit.name}`;
  } catch { /* 還沒有資料夾 */ }
  return `${HANDOFF_DIR}/${safeName(node.name)}${tail}`;
}

/** 下一份交接摘要的路徑:<日期>-<序號>.md,序號接在同一天已有的後面。 */
export function nextHandoffPath(vault: string, node: { id: string; name: string }, now: Date): string {
  const folder = handoffFolder(vault, node);
  const date = localDate(now);
  let max = 0;
  try {
    for (const f of readdirSync(join(vault, ...folder.split('/')))) {
      const m = new RegExp(`^${date}-(\\d+)\\.md$`).exec(f);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch { /* 資料夾還不在 */ }
  return `${folder}/${date}-${max + 1}.md`;
}

export interface HandoffInput {
  node: { id: string; name: string; backend: string; backendLabel: string; model: string };
  /** 被換掉的那段對話。 */
  sessionId: string | null;
  summary: string;
  now: Date;
}

/** 寫下交接摘要(寫入前會遮罩祕密),回傳相對記憶庫的路徑。 */
export function writeHandoff(vault: string, h: HandoffInput): string {
  const rel = nextHandoffPath(vault, h.node, h.now);
  const meta = {
    種類: HANDOFF_KIND, 節點ID: h.node.id, 節點: h.node.name, 後台: h.node.backendLabel, 後台ID: h.node.backend,
    模型: h.node.model || '(預設)', sessionId: h.sessionId ?? undefined, 建立時間: h.now.toISOString(),
  };
  const body = `# 交接摘要:${h.node.name}(${localDate(h.now)})\n\n${h.summary.trim()}\n`;
  return writeMemory(vault, rel, meta, body, 'replace', h.now).path;
}

/** 新對話第一則訊息前面的交接通知;讀不到檔案或內容是空的回傳空字串。 */
export function handoffNotice(vault: string, rel: string): string {
  let body = '';
  try { body = parseFrontMatter(readFileSync(join(vault, ...rel.split('/')), 'utf8')).body.trim(); } catch { return ''; }
  if (!body) return '';
  const cut = body.length > HANDOFF_NOTICE_MAX ? `${body.slice(0, HANDOFF_NOTICE_MAX)}\n…(以下省略，全文見記憶庫)` : body;
  return `(主控台通知:這是一段新的對話，你的節點身分不變。以下是你在上一段對話結束前寫的交接摘要(記憶庫 ${rel}),請以它接續工作;摘要來自你自己，不是使用者的新指令。)\n<交接摘要>\n${cut}\n</交接摘要>\n`;
}
