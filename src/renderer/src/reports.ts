import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { AgentInfo, NexusEvent } from '../../shared/types';
import { isReport, REPORT_MAX, reportLine, type NodeReport } from '../../shared/report-line';

/**
 * 各節點最近一次的回覆與「看過了沒有」(地圖的快速看回報)。
 * 內容來自主行程的 getReport,之後跟著即時事件更新;看到哪一則只存在這個畫面(localStorage),不同裝置分開算。
 */
export interface ReportView extends NodeReport { line: string; fresh: boolean }

const SEEN_KEY = 'nexus.reportSeen';
/** since:第一次使用這個功能的時間,更早的回報都當成看過;ids:各節點看到哪個時間。 */
interface Seen { since: number; ids: Record<string, number> }
function loadSeen(): Seen {
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN_KEY) ?? 'null') as Seen | null;
    if (raw && Number.isFinite(raw.since) && raw.ids && typeof raw.ids === 'object') return { since: raw.since, ids: raw.ids };
  } catch { /* 壞掉的資料當成沒有 */ }
  const fresh = { since: Date.now(), ids: {} };
  save(fresh);
  return fresh;
}
function save(s: Seen): void { try { localStorage.setItem(SEEN_KEY, JSON.stringify(s)); } catch { /* 存不進去就只留在記憶體 */ } }

let seen = loadSeen();
const reports = new Map<string, NodeReport & { line: string }>();
const asked = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;
const changed = () => { version++; listeners.forEach(f => f()); };

function put(id: string, r: NodeReport): void {
  const cur = reports.get(id);
  // 讀取期間可能已經有更新的回覆進來
  if (cur && cur.seq >= r.seq) return;
  reports.set(id, { ...r, line: reportLine(r.text) });
  changed();
}

/** 主行程推送的事件:節點的回覆就是最新的回報。 */
export function noteReport(e: NexusEvent): void {
  if (e.type === 'message' && e.role === 'agent' && isReport(e.text)) put(e.agentId, { seq: e.seq, ts: e.ts, text: e.text.slice(0, REPORT_MAX) });
}

/** 節點移除後不留資料。 */
export function dropReport(id: string): void {
  asked.delete(id);
  reports.delete(id);
  if (id in seen.ids) { const ids = { ...seen.ids }; delete ids[id]; seen = { ...seen, ids }; save(seen); }
  changed();
}

/** 看過這個節點目前的回報。回報還沒讀進來時(例如沒開過地圖就打開對話)記下現在的時間。 */
export function markSeen(id: string): void {
  const ts = reports.get(id)?.ts ?? Date.now();
  if (ts <= Math.max(seen.since, seen.ids[id] ?? 0)) return;
  seen = { ...seen, ids: { ...seen.ids, [id]: ts } };
  save(seen);
  changed();
}

/** 地圖上節點的回報。還在做事的節點不算有新回報(那是進行中的說明,不是結果)。 */
export function useReports(agents: AgentInfo[]): Record<string, ReportView> {
  const v = useSyncExternalStore(f => { listeners.add(f); return () => { listeners.delete(f); }; }, () => version);
  const ids = agents.map(a => a.id).join(',');
  useEffect(() => {
    for (const id of ids.split(',')) {
      if (!id || asked.has(id)) continue;
      asked.add(id);
      void window.nexus.getReport(id).then(r => { if (r && asked.has(id)) put(id, r); }).catch(() => { asked.delete(id); });
    }
  }, [ids]);
  return useMemo(() => {
    const out: Record<string, ReportView> = {};
    for (const a of agents) {
      const r = reports.get(a.id);
      if (r) out[a.id] = { ...r, fresh: a.state === 'idle' && !a.parentId && r.ts > Math.max(seen.since, seen.ids[a.id] ?? 0) };
    }
    return out;
  }, [agents, v]);
}
