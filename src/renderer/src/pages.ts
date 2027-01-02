import { useEffect, useState } from 'react';
import type { AgentInfo, AgentState } from '../../shared/types';

/** 中央畫面的四個頁面。沒有網址路由,只是畫面的狀態;打開主控台一律從首頁開始。 */
export type Page = 'base' | 'echelon' | 'map' | 'board';

export const isBusy = (s: AgentState): boolean => s === 'planning' || s === 'working' || s === 'awaiting';
export const isFault = (s: AgentState): boolean => s === 'error' || s === 'lost';
/** 需要使用者處理:等授權或回答,以及出錯、失聯。 */
export const needsYou = (a: AgentInfo): boolean => a.state === 'awaiting' || isFault(a.state);

/** 在面板上:醒著的,以及正在用終端機模式的(主行程把它記成休眠,但其實正在使用)。 */
export const inTeam = (a: AgentInfo): boolean => a.state !== 'sleeping' || a.terminal;

/** 節點目前在等什麼(一句話)。 */
export const askText = (a: AgentInfo): string =>
  a.terminal ? '終端機模式'
    : a.pendingApproval ? `請求授權:${a.pendingApproval.tool} · ${a.pendingApproval.summary}`
    : a.pendingQuestion ? `提問:${a.pendingQuestion.questions[0]?.question ?? ''}`
      : a.detail;

/** 工作目錄的最後一段,當成專案名稱顯示。 */
export const folderOf = (cwd: string): string => cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;

/** 目前時間,每 5 秒更新一次。 */
export function useClock(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(t); }, []);
  return now;
}

const ADJUTANT_KEY = 'nexus.adjutant';
export const loadAdjutant = (): string => localStorage.getItem(ADJUTANT_KEY) ?? '';
export const saveAdjutant = (id: string): void => { if (id) localStorage.setItem(ADJUTANT_KEY, id); else localStorage.removeItem(ADJUTANT_KEY); };

// 沒有指定也沒有總管時選到的節點;記下來,重開後還是同一個
const FALLBACK_KEY = 'nexus.adjutantAuto';
let fallbackId = localStorage.getItem(FALLBACK_KEY) ?? '';
/**
 * 首頁秘書是哪個節點:使用者指定的 → 總管 → 最近活動的節點。
 * 最近活動的節點選定後就固定,直到它從面板移除(不自動輪換)。
 */
export function adjutantOf(tops: AgentInfo[], picked: string, chiefId: string | null): AgentInfo | null {
  const find = (id: string | null) => (id ? tops.find(a => a.id === id) ?? null : null);
  const fixed = find(picked) ?? find(chiefId) ?? find(fallbackId);
  if (fixed) return fixed;
  const recent = [...tops].sort((a, b) => Number(a.state === 'sleeping') - Number(b.state === 'sleeping') || (b.stateSince ?? b.createdAt) - (a.stateSince ?? a.createdAt))[0] ?? null;
  // 節點還沒載入時不要蓋掉上次選的
  if (recent) { fallbackId = recent.id; localStorage.setItem(FALLBACK_KEY, recent.id); }
  return recent;
}
