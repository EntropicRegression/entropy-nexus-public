/**
 * 主面板節點的排列順序(白板 #180):使用者在待命區拖動調換順序,存成一份最上層節點的 id 清單(設定 nodeOrder)。
 * 這份順序套用到所有區塊;清單裡沒有的節點(新加入的)依建立時間接在後面,子代理緊跟在呼叫它的節點後面。
 */

/** 排序需要的節點欄位。 */
export interface OrderAgent { id: string; parentId: string | null; createdAt: number }

/** 清單最多記幾個節點(防止傳來異常大的資料)。 */
export const NODE_ORDER_MAX = 500;

/** 整理成合法的順序:只留字串、去掉重複;給了 known 時只留存在的最上層節點。 */
export function normalizeOrder(input: unknown, known?: ReadonlySet<string>): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of input) {
    if (typeof v !== 'string' || !v || seen.has(v)) continue;
    if (known && !known.has(v)) continue;
    seen.add(v);
    out.push(v);
    if (out.length >= NODE_ORDER_MAX) break;
  }
  return out;
}

/**
 * 依使用者的順序排好所有節點:最上層節點先照 order 的位置,不在 order 裡的依建立時間接在後面;
 * 每個子代理緊跟在它的上層節點後面(子代理之間依建立時間),找不到上層的子代理當成最上層節點處理。
 */
export function orderAgents<T extends OrderAgent>(agents: readonly T[], order: readonly string[]): T[] {
  const byId = new Map(agents.map(a => [a.id, a]));
  const rank = new Map(order.map((id, i) => [id, i]));
  const isTop = (a: T) => !a.parentId || !byId.has(a.parentId);
  const tops = agents.filter(isTop).sort((p, q) => {
    const rp = rank.get(p.id), rq = rank.get(q.id);
    if (rp !== undefined && rq !== undefined) return rp - rq;
    if (rp !== undefined) return -1;
    if (rq !== undefined) return 1;
    return p.createdAt - q.createdAt;
  });
  const subs = new Map<string, T[]>();
  for (const a of agents) {
    if (isTop(a)) continue;
    const list = subs.get(a.parentId!) ?? [];
    list.push(a);
    subs.set(a.parentId!, list);
  }
  const out: T[] = [];
  for (const t of tops) {
    out.push(t);
    for (const s of (subs.get(t.id) ?? []).sort((p, q) => p.createdAt - q.createdAt)) out.push(s);
  }
  return out;
}

/** 目前畫面上的最上層節點順序(拖動、移到最前面都從這份清單改起)。 */
export const topOrder = (agents: readonly OrderAgent[], order: readonly string[]): string[] => orderAgents(agents, order).filter(a => !a.parentId || !agents.some(x => x.id === a.parentId)).map(a => a.id);

/** 把 id 移到 ref 的前面或後面;ref 不在清單裡(或就是自己)時清單不變。 */
export function moveRelative(ids: readonly string[], id: string, ref: string, where: 'before' | 'after'): string[] {
  if (id === ref || !ids.includes(id) || !ids.includes(ref)) return [...ids];
  const rest = ids.filter(x => x !== id);
  const at = rest.indexOf(ref) + (where === 'after' ? 1 : 0);
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/** 把 id 移到最前面。 */
export const moveToFront = (ids: readonly string[], id: string): string[] => (ids.includes(id) ? [id, ...ids.filter(x => x !== id)] : [...ids]);

/**
 * 拖動放開時算出新的順序。zoneList 是拖動預覽中那個區塊的節點(含子代理,已經把被拖的節點放在新位置)。
 * 被拖的節點放到它後面第一個最上層節點的前面;後面沒有就放到它前面最後一個最上層節點的後面;區塊裡只有它自己時不變。
 */
export function dropOrder(all: readonly string[], zoneList: readonly OrderAgent[], id: string): string[] {
  const at = zoneList.findIndex(a => a.id === id);
  if (at < 0) return [...all];
  const top = (a: OrderAgent) => a.id !== id && all.includes(a.id);
  const next = zoneList.slice(at + 1).find(top);
  if (next) return moveRelative(all, id, next.id, 'before');
  const prev = [...zoneList.slice(0, at)].reverse().find(top);
  if (prev) return moveRelative(all, id, prev.id, 'after');
  return [...all];
}

/** 兩份順序是否相同。 */
export const sameOrder = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
