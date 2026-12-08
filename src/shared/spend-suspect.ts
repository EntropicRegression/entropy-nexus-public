import type { Backend, Spent, TaskInfo } from './types';

/**
 * 修正前的任務花費紀錄裡,疑似「把整段 session 的累計值記成這一回合」的判斷(白板 #138)。純計算,不依賴 Electron。
 * 舊紀錄不改寫:只在讀取時標「累計?」並排除在統計之外。新版(src/main/spend.ts)記帳的任務帶 `cost.settled`,一律視為可信。
 */

/** Claude:單一任務(一回合)金額超過這個值視為疑似累計。實測 14 天 1731 個任務,正常回合的金額中位數約 0.2 美元,超過 5 美元的 191 個幾乎都是 --resume 後第一回合帶入整段 session 的累計。 */
export const SUSPECT_CLAUDE_USD = 5;
/** Codex、Antigravity:單一任務 token 超過這個值視為疑似累計。實測 Codex 正常回合中位數約 1.4M,Antigravity 的累計值從第一回合就持續增長、多數任務在 10M 以上;5M 是寧可多排除一些回合、也不讓累計值混進統計的保守上限。 */
export const SUSPECT_CUMULATIVE_TOKENS = 5_000_000;

/** 有紀錄的任務花費(settled 表示這筆花費由修正後的記帳算出)。 */
export type TaskCost = Spent & { settled?: boolean };

type CostTask = Pick<TaskInfo, 'backend' | 'cost'>;

/** 這個任務的花費是不是修正前紀錄、而且疑似累計值。沒有花費、或修正後記帳的任務一律是 false。 */
export function suspectCumulative(task: CostTask): boolean {
  const c = task.cost as TaskCost | undefined;
  if (!c || c.settled) return false;
  const tokens = c.tokens || 0, usd = c.usd || 0;
  if (task.backend === 'claude') return usd > SUSPECT_CLAUDE_USD || (usd > 0 && tokens === 0);
  return tokens > SUSPECT_CUMULATIVE_TOKENS;
}

/** 每日花費列需要的欄位(日期是本機時區的 YYYY-MM-DD)。 */
export interface SpendKeyRow { date: string; backend: Backend; agentId: string; tokens: number; usd: number }

/**
 * 從每日花費列扣掉疑似累計任務的花費(同日期、同後台、同節點;以任務開始日算),不低於 0。回傳新陣列,不改輸入。
 * 任務跨日時,扣除的日期以開始日為準,可能與當時入帳日差一天;扣除量以該列的值為上限,所以不會扣成負的。
 */
export function excludeSuspectSpend<R extends SpendKeyRow>(rows: R[], tasks: Array<CostTask & Pick<TaskInfo, 'agentId' | 'startedAt'>>, dateOf: (ms: number) => string): R[] {
  const cut = new Map<string, Spent>();
  for (const t of tasks) {
    if (!suspectCumulative(t)) continue;
    const k = `${dateOf(t.startedAt)}|${t.backend}|${t.agentId}`;
    const c = cut.get(k) ?? { tokens: 0, usd: 0 };
    c.tokens += t.cost?.tokens || 0; c.usd += t.cost?.usd || 0;
    cut.set(k, c);
  }
  if (!cut.size) return rows;
  return rows.map(r => {
    const c = cut.get(`${r.date}|${r.backend}|${r.agentId}`);
    return c ? { ...r, tokens: Math.max(0, r.tokens - c.tokens), usd: Math.max(0, r.usd - c.usd) } : r;
  });
}

/**
 * 把一筆回合花費加進任務的花費。只有任務原本沒有花費、或原本就是修正後記帳(settled)時才標 settled;
 * 升級前就在跑的任務已帶未 settled 的(可能是累計值的)花費,加了新的也維持未標記,疑似判定照舊,不會被漂白。
 */
export function addTaskCost(prev: TaskCost | undefined, add: Spent): TaskCost {
  const clean = !prev || prev.settled === true;
  return { tokens: (prev?.tokens ?? 0) + add.tokens, usd: (prev?.usd ?? 0) + add.usd, ...(clean ? { settled: true } : {}) };
}
