/** 打開主控台時自動接回節點的純判斷:讀回上次的清單,以及這次要喚醒哪些、依什麼順序。 */

export interface StartupSettings {
  /** 接回上次關閉時還開著的節點。 */
  team: boolean;
  /** 直接喚醒基地的秘書官。 */
  adjutant: boolean;
}

export interface StartupAgent {
  id: string;
  state: string;
  parentId?: string | null;
  terminal?: boolean;
  sleepLock?: boolean;
}

/** 在編隊裡(還開著):醒著的,以及終端機模式的(主行程把它記成休眠,但其實正在使用)。子代理不算。 */
export const isOpen = (a: StartupAgent): boolean => !a.parentId && (a.state !== 'sleeping' || a.terminal === true);

/**
 * 上次關閉時還開著的節點。saved 是設定裡的清單;還沒有這個設定(剛升級)時用資料庫裡留下的狀態。
 * 已經不在的節點略過。
 */
export function lastOpen(saved: string | null, agents: readonly StartupAgent[]): string[] {
  if (saved === null) return agents.filter(isOpen).map(a => a.id);
  let list: unknown;
  try { list = JSON.parse(saved); } catch { return []; }
  if (!Array.isArray(list)) return [];
  const known = new Set(agents.filter(a => !a.parentId).map(a => a.id));
  return [...new Set(list.filter((x): x is string => typeof x === 'string' && known.has(x)))];
}

/**
 * 這次要喚醒的節點,秘書官排第一個,其餘照面板順序;已經開著的不列。
 * 「鎖定休眠」只擋秘書官:上次還開著的節點是使用者自己打開的,接回時恢復原狀。
 */
export function startupPlan(agents: readonly StartupAgent[], open: ReadonlySet<string>, adjutantId: string | null, on: StartupSettings): string[] {
  const team = agents.filter(a => on.team && open.has(a.id) && !a.parentId && !isOpen(a));
  const adj = agents.find(a => a.id === adjutantId && !a.parentId && !isOpen(a));
  const first = adj && (team.includes(adj) || (on.adjutant && !adj.sleepLock)) ? [adj.id] : [];
  return [...first, ...team.map(a => a.id).filter(id => id !== first[0])];
}
