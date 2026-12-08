/** 閒置自動休眠(白板 #136)的純判斷:門檻的範圍,以及某個節點此刻該不該被自動休眠。 */

/** 閒置門檻的下限與預設(分鐘)。 */
export const IDLE_SLEEP_MIN = 60;
export const IDLE_SLEEP_DEFAULT = 60;
/** 上限一週,免得輸入太離譜的數字。 */
export const IDLE_SLEEP_MAX = 7 * 24 * 60;

/** 把輸入的分鐘數夾進允許範圍;不是有限數字就用預設。 */
export function clampIdleMinutes(n: unknown): number {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return IDLE_SLEEP_DEFAULT;
  return Math.min(IDLE_SLEEP_MAX, Math.max(IDLE_SLEEP_MIN, v));
}

/** 節點有沒有進行中的節點互相呼叫(ask_node 或會議,它是呼叫方或對象);有就回傳原因。 */
export function linkBlocker(links: ReadonlyArray<{ from: string; to: string[]; active: boolean }>, id: string): string | null {
  return links.some(l => l.active && (l.from === id || l.to.includes(id))) ? '有進行中的節點互相呼叫' : null;
}

export interface IdleSleepAgent {
  state: string;
  /** 目前這個狀態是從什麼時候開始的(毫秒時間戳)。 */
  stateSince?: number;
  sleepLock?: boolean;
  parentId?: string | null;
}

export interface IdleSleepContext {
  now: number;
  thresholdMs: number;
  /** 是不是總管。 */
  isChief: boolean;
  /** 核心的 sleepBlocker 結果(通話、開會、協作流程、排隊、待授權、終端機模式等);null 表示沒有阻擋。 */
  blocker: string | null;
}

/**
 * 該不該自動休眠:頂層、待命、不是總管、沒被使用者鎖休眠、沒有任何 sleepBlocker,
 * 而且「進入待命」到現在已超過門檻。沒有 stateSince 就不動(量不出閒置多久)。
 */
export function shouldAutoSleep(agent: IdleSleepAgent, ctx: IdleSleepContext): boolean {
  if (agent.parentId || agent.state !== 'idle') return false;
  if (ctx.isChief || agent.sleepLock || ctx.blocker) return false;
  if (typeof agent.stateSince !== 'number') return false;
  return ctx.now - agent.stateSince > ctx.thresholdMs;
}
