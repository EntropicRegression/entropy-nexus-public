import { unlinkSync } from 'node:fs';
import type { AgentInfo } from '../shared/types';
import type { BoardItem } from '../shared/board';
import { atomicWriteJson, StatsWriter } from './vault-stats.ts';
import type { CompanionStatus } from './companion.ts';

/**
 * 桌面狀態檔(白板 #77,評估見 docs/研究/桌面唯讀端點評估.md 方案 B;格式照 project hoshimi 的〈nexus-唯讀端點規格〉第 4 節):
 * 主控台在資料夾寫 desktop-status.json,讓本機的桌面小工具(hoshimi)知道「有幾個節點在忙、有幾件事等使用者處理」,
 * 不必直接讀 nexus.db。
 * - 內容只有計數與狀態代碼(白名單,測試鎖住鍵的集合):沒有節點名稱、id、工作目錄、模型、白板標題、花費或權杖。
 * - 節流 1 秒、內容(不含 ts)沒變就不寫;先寫 .tmp 再改名,讀的一方不會讀到一半;主控台關閉時刪檔(沒有檔案 = 主控台沒開)。
 * 這個檔案不依賴 Electron,可以單獨測試(tests/desktop-status.test.mjs)。
 */

export const DESKTOP_STATUS_FILE = 'desktop-status.json';
export const DESKTOP_STATUS_SCHEMA = 'nexus.desktop.status/1';
export const DESKTOP_STATUS_MIN_MS = 1000;
export const MAX_STATES = 64;
/** 內容沒變時也至少這麼久重寫一次(更新 ts),讀的一方可以用 ts 判斷主控台還活著(例如超過 90 秒沒更新視為離線)。 */
export const DESKTOP_STATUS_HEARTBEAT_MS = 30_000;
/** states 只放已知的狀態代碼(防止日後有人把自由文字塞進狀態)。 */
const STATES = new Set(['idle', 'planning', 'working', 'awaiting', 'error', 'lost', 'sleeping']);

const BUSY = new Set(['planning', 'working', 'awaiting']);

export interface DesktopStatus {
  schema: typeof DESKTOP_STATUS_SCHEMA;
  ts: number;
  nodes: { total: number; busy: number; awaiting: number; error: number; states: string[] };
  board: { review: number; stuck: number; proposal: number; suggestion: number };
  attention: number;
  /** 桌面助手的狀態代碼(選用,docs/桌面助手規格.md 第六節);通道沒啟用時沒有這個區塊。schema 不變。 */
  companion?: CompanionStatus;
}

const COMPANION_STATES = new Set(['idle', 'working', 'awaiting', 'sleeping', 'error']);
const COMPANION_TURNS = new Set(['none', 'queued', 'working', 'awaiting_approval']);

/** 由節點與白板項目組出狀態(純函式)。只算頂層節點;白板只算沒刪除的項目。 */
export function desktopStatus(agents: AgentInfo[], items: BoardItem[], now: number, companion: CompanionStatus | null = null): DesktopStatus {
  const top = agents.filter(a => !a.parentId).sort((a, b) => a.createdAt - b.createdAt);
  const count = (f: (a: AgentInfo) => boolean) => top.filter(f).length;
  const live = items.filter(i => !i.deleted);
  const n = (f: (i: BoardItem) => boolean) => live.filter(f).length;
  const nodes = {
    total: top.length,
    busy: count(a => BUSY.has(a.state)),
    awaiting: count(a => a.state === 'awaiting'),
    error: count(a => a.state === 'error' || a.state === 'lost'),
    states: top.slice(0, MAX_STATES).map(a => (STATES.has(a.state) ? a.state : 'unknown')),
  };
  // 和 shared/board.ts 的 needsUser 一致:提議只算提議;總管建議只算還在待辦的。
  // 例外:回合結束後太久沒回報(白板 #178)沒有列入;格式依 project hoshimi 的〈nexus-唯讀端點規格〉,要加欄位得先和那邊對齊
  const board = {
    review: n(i => i.status === 'review'),
    stuck: n(i => i.status === 'stuck'),
    proposal: n(i => !!i.proposal),
    suggestion: n(i => !!i.suggestion && i.status === 'todo'),
  };
  const out: DesktopStatus = { schema: DESKTOP_STATUS_SCHEMA, ts: now, nodes, board, attention: nodes.awaiting + board.review + board.stuck + board.proposal + board.suggestion };
  // 只放白名單裡的狀態代碼(不放文字或節點名稱)
  if (companion && COMPANION_STATES.has(companion.state) && COMPANION_TURNS.has(companion.turn)) out.companion = { state: companion.state, turn: companion.turn };
  return out;
}

export interface DesktopStatusDeps {
  agents(): AgentInfo[];
  items(): BoardItem[];
  /** 桌面助手的狀態代碼;通道沒啟用時回傳 null。 */
  companion?(): CompanionStatus | null;
  now?(): number;
  /** 寫檔(預設 atomicWriteJson:先寫 .tmp 再改名);測試用。 */
  write?(file: string, data: unknown): Promise<boolean>;
  remove?(file: string): void;
  minMs?: number;
  heartbeatMs?: number;
}

/** 節流寫出桌面狀態檔;內容(不含 ts)和上次寫出的一樣就不寫。 */
export class DesktopStatusWriter {
  private w: StatsWriter;
  private lastKey = '';
  private lastWriteAt = -Infinity;
  private beat: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private d: DesktopStatusDeps;
  readonly file: string;

  constructor(file: string, d: DesktopStatusDeps) {
    this.file = file;
    this.d = d;
    const write = d.write ?? ((f: string, data: unknown) => atomicWriteJson(f, data));
    this.w = new StatsWriter(
      () => desktopStatus(this.d.agents(), this.d.items(), this.d.now?.() ?? Date.now(), this.d.companion?.() ?? null),
      async data => {
        if (this.closed) return true;
        const s = data as DesktopStatus;
        const key = JSON.stringify({ nodes: s.nodes, board: s.board, companion: s.companion ?? null });
        // 內容沒變就不寫,但超過心跳間隔要重寫一次(更新 ts)
        if (key === this.lastKey && s.ts - this.lastWriteAt < this.heartbeatMs) return true;
        const ok = await write(this.file, s);
        // 寫到一半(改名重試中)主控台關了:改名可能晚於刪檔,再刪一次
        if (this.closed) { this.removeFiles(); return true; }
        if (ok) { this.lastKey = key; this.lastWriteAt = s.ts; }
        return ok;
      },
      d.minMs ?? DESKTOP_STATUS_MIN_MS,
      () => this.d.now?.() ?? Date.now(),
    );
  }

  private get heartbeatMs(): number { return this.d.heartbeatMs ?? DESKTOP_STATUS_HEARTBEAT_MS; }

  /** 開始心跳:每隔 heartbeatMs 請求一次(內容沒變也會重寫、更新 ts)。 */
  startHeartbeat(): void {
    if (this.closed || this.beat) return;
    this.beat = setInterval(() => this.request(), this.heartbeatMs);
    this.beat.unref?.();
  }

  /** 節點或白板有變化時呼叫(多次呼叫合併,最多每秒寫一次)。 */
  request(): void { if (!this.closed) this.w.request(); }

  /** 立刻寫一次(啟動時)。 */
  flush(): Promise<boolean> { return this.closed ? Promise.resolve(false) : this.w.flush(); }

  /** 主控台關閉:停止寫入並刪掉檔案(沒有檔案 = 主控台沒開)。 */
  close(): void {
    this.closed = true;
    if (this.beat) { clearInterval(this.beat); this.beat = null; }
    this.w.stop();
    this.removeFiles();
  }

  private removeFiles(): void {
    const rm = this.d.remove ?? ((f: string) => { try { unlinkSync(f); } catch { /* 本來就不在 */ } });
    rm(this.file);
    rm(`${this.file}.tmp`);
  }
}
