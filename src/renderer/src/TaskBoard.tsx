import { uiSound } from './sound';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { ItemScheduleTag, ScheduleButton } from './Schedule';
import { backendLabel, STATE_LABEL, type AgentInfo, type BoardOptions } from '../../shared/types';
import {
  BOARD_PRIORITY_LABEL, BOARD_STATUS_LABEL, DEFAULT_PROJECT, autoDispatchOn, blockedBy, needsUser, sortItems,
  type BoardActor, type BoardItem, type BoardPriority, type BoardProject, type BoardProjectSettings, type BoardState, type BoardStatus,
  closeBlockers,
} from '../../shared/board';
import { backendColorNum, hex } from './theme';
import { Help, MenuButton } from './Help';
import './taskboard.css';

/**
 * 總任務白板的畫面(docs/總任務白板設計.md)。第一階段:使用者手動指派;第二階段:總管接手 ——
 * 專案標題列的管理模式、暫停、進行上限與成員,提議卡(虛線橘框)、總管建議卡(派出/換人/略過)、總管派/總管驗小標,
 * 以及大白板工具列的全域選項(總管可以喚醒/休眠節點、通知總管被暫停時恢復)。
 * - 右側欄「白板」分頁:精簡的直向清單(BoardSide)。
 * - 展開的大白板:蓋住左側主面板,每個專案一區,4 個主欄加上可收合的「完成」(BoardFull)。
 * - 詳情抽屜與新增項目抽屜(BoardDrawer)。
 * 資料全部來自主行程的白板服務;能不能做某個動作照 src/main/board.ts 的規則先停用,錯誤訊息照原文顯示。
 * 檔名不叫 Board.tsx:同一個資料夾已經有主面板的 board.ts(Windows 不分大小寫,會撞名)。
 */

/** 白板只有桌面畫面提供:瀏覽器版的 window.nexus 沒有白板的方法。 */
export const boardAvailable = typeof window.nexus.boardState === 'function';

export type BoardDrawerState = { kind: 'detail'; id: string } | { kind: 'new'; projectId?: string };

export interface BoardCtl {
  state: BoardState | null;
  /** 等你處理的筆數(待驗收、卡住、提議、總管建議)。 */
  pending: number;
  drawer: BoardDrawerState | null;
  setDrawer: (d: BoardDrawerState | null) => void;
  /** 每 30 秒更新一次,讓「幾分鐘前」跟著走。 */
  now: number;
}

/**
 * 白板的資料:打開時讀一次,之後套用主行程推送的變化(單筆項目、整份專案清單)。
 * agentsKey 是最上層節點的 id 與工作目錄:節點新增、移除或搬家時,專案清單與成員會變,重新讀一次專案。
 */
export function useBoard(agentsKey = ''): BoardCtl {
  const [state, setState] = useState<BoardState | null>(null);
  const [drawer, setDrawer] = useState<BoardDrawerState | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!boardAvailable) return;
    let alive = true;
    // 第一次載入:載入完成前若已經收到推送的項目,依 id 合併、留較新的那份;專案清單一律用載入的(推送的只有單筆項目)
    void window.nexus.boardState().then(s => {
      if (!alive) return;
      setState(prev => {
        if (!prev) return s;
        const byId = new Map(s.items.map(i => [i.id, i]));
        for (const i of prev.items) { const o = byId.get(i.id); if (!o || i.updatedAt > o.updatedAt) byId.set(i.id, i); }
        return { items: [...byId.values()].filter(i => !i.deleted), projects: s.projects };
      });
    }).catch(() => {});
    const off = window.nexus.onUpdate(u => {
      if (u.board) {
        const it = u.board;
        setState(prev => {
          const s = prev ?? { items: [], projects: [] };
          const rest = s.items.filter(x => x.id !== it.id);
          return { ...s, items: it.deleted ? rest : s.items.some(x => x.id === it.id) ? s.items.map(x => (x.id === it.id ? it : x)) : [...s.items, it] };
        });
      }
      if (u.boardProjects) { const ps = u.boardProjects; setState(prev => ({ items: prev?.items ?? [], projects: ps })); }
    });
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => { alive = false; off(); clearInterval(t); };
  }, []);
  useEffect(() => {
    if (!boardAvailable || !agentsKey) return;
    let alive = true;
    const t = setTimeout(() => { void window.nexus.boardState().then(s => { if (alive) setState(prev => ({ items: prev?.items ?? s.items, projects: s.projects })); }).catch(() => {}); }, 400);
    return () => { alive = false; clearTimeout(t); };
  }, [agentsKey]);
  // 詳情打開的項目被刪掉了:關掉抽屜
  useEffect(() => {
    if (drawer?.kind === 'detail' && state && !state.items.some(i => i.id === drawer.id)) setDrawer(null);
  }, [drawer, state]);
  const pending = state ? state.items.filter(needsUser).length : 0;
  return { state, pending, drawer, setDrawer, now };
}

const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

function ago(ts: number, now: number): string {
  const m = Math.floor(Math.max(0, now - ts) / 60000);
  if (m < 1) return '剛剛';
  if (m < 60) return `${m} 分鐘前`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} 小時前` : `${Math.floor(h / 24)} 天前`;
}

const PRIO_MARK: Record<BoardPriority, string> = { high: '▲', mid: '●', low: '▽' };

/** 承辦節點顯示的狀態文字(已指派時是「排隊中」)。 */
function statusText(item: BoardItem): string {
  if (item.proposal) return '提議';
  if (item.suggestion) return '總管建議待派出';
  if (item.status === 'assigned') return '已指派 · 排隊中';
  // 回合結束、等承辦節點回報完成(白板 #178)
  if (item.status === 'doing' && item.awaitingReport !== undefined) return item.reportOverdue ? '進行中 · 太久沒回報' : '進行中 · 等回報';
  return BOARD_STATUS_LABEL[item.status];
}

/** 手動標成待驗收的說明(白板 #178)。 */
const MARK_REVIEW_HINT = '承辦節點沒回報完成(忘了或已經不在)時,確認做完了就手動轉成待驗收;承辦節點的回合還在執行時不能標';

/** 誰的名字(紀錄裡的人):使用者、總管、節點。 */
const whoName = (a: BoardActor) => (a.kind === 'user' ? '使用者' : a.name || (a.kind === 'chief' ? '總管' : '節點'));

/** 總管派/總管驗的小標:最近一次分派(已指派、進行中)或驗收(完成)是總管做的。 */
function chiefTag(item: BoardItem): string {
  const last = (kind: string) => [...item.log].reverse().find(l => l.kind === kind);
  if ((item.status === 'assigned' || item.status === 'doing') && last('assigned')?.actor.kind === 'chief') return '總管派';
  if (item.status === 'done' && last('accepted')?.actor.kind === 'chief') return '總管驗';
  return '';
}

/** 可以由使用者指派(或改派)的狀態:src/main/board.ts 的 assign 不接受完成與進行中(回合已結束、等回報的進行中可以,白板 #178)。 */
const canAssign = (i: BoardItem) => !i.proposal && (i.status === 'todo' || i.status === 'stuck' || i.status === 'assigned' || i.status === 'shelved' || (i.status === 'doing' && i.awaitingReport !== undefined));

/** 方形頭像:外框是後台色,右下角方點是即時狀態。 */
export function Hex({ name, backend, state, size = 22, title }: { name: string; backend?: string; state?: string; size?: number; title?: string }) {
  const color = backend ? hex(backendColorNum(backend)) : '#8a939c';
  return (
    <span className="bd-hex" style={{ width: size, height: size, ['--hc' as string]: color }} title={title ?? name}>
      <span className="bd-hex-in" style={{ fontSize: Math.round(size * 0.46) }}>{[...name.trim()][0] ?? '?'}</span>
      {state && <i className={`bd-hex-dot s-${state}`} />}
    </span>
  );
}

/** 指派的選單(原地展開):專案成員在前,其他最上層節點在後。 */
function AssignPicker({ item, project, agents, onDone, onPick }: { item: BoardItem; project?: BoardProject; agents: AgentInfo[]; onDone: (err?: string) => void; onPick?: (agentId: string) => Promise<unknown> }) {
  const tops = agents.filter(a => !a.parentId);
  const memberIds = new Set(project?.members.map(m => m.id) ?? []);
  const members = tops.filter(a => memberIds.has(a.id));
  const others = tops.filter(a => !memberIds.has(a.id)).sort((a, b) => a.name.localeCompare(b.name));
  const pick = async (id: string) => {
    try { await (onPick ? onPick(id) : window.nexus.boardAssign(item.id, id)); onDone(); } catch (e) { onDone(errText(e)); }
  };
  const row = (a: AgentInfo) => (
    <button key={a.id} className={`bd-pick-row ${a.id === item.assigneeId ? 'on' : ''}`} onClick={e => { e.stopPropagation(); void pick(a.id); }} title={`排進「${a.name}」的佇列(待命時自動送出)`}>
      <Hex name={a.name} backend={a.backend} state={a.state} size={18} />
      <span className="bd-pick-name">{a.name}</span>
      <span className={`bd-pick-state s-${a.state}`}>{STATE_LABEL[a.state]}</span>
    </button>
  );
  return (
    <div className="bd-pick" onClick={e => e.stopPropagation()}>
      {members.length > 0 && <div className="bd-pick-sub">專案成員</div>}
      {members.map(row)}
      {others.length > 0 && <div className="bd-pick-sub">{members.length ? '其他節點' : '節點'}</div>}
      {others.map(row)}
      {tops.length === 0 && <div className="bd-pick-sub">面板上還沒有節點</div>}
    </div>
  );
}

/** 退回意見的輸入列(原地展開):Enter 送出、Esc 取消。 */
function RejectBox({ item, onDone }: { item: BoardItem; onDone: (err?: string) => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try { await window.nexus.boardReject(item.id, text.trim()); onDone(); } catch (e) { setBusy(false); onDone(errText(e)); }
  };
  return (
    <div className="bd-reject" onClick={e => e.stopPropagation()}>
      <input ref={ref} value={text} onChange={e => setText(e.target.value)} placeholder={`輸入退回意見(會直接送回 ${item.assigneeName || '承辦節點'})…`}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onDone(); }
        }} />
      <div className="bd-reject-act">
        <button onClick={() => onDone()}>取消</button>
        <button className="danger" disabled={!text.trim() || busy} onClick={() => void send()}>送出退回</button>
      </div>
    </div>
  );
}

/** 提議的標示:「⬢ X 提議」。 */
function ProposalBy({ item, agents }: { item: BoardItem; agents: AgentInfo[] }) {
  if (!item.proposal) return null;
  const by = item.proposal.by, a = by.id ? agents.find(x => x.id === by.id) : undefined;
  return <div className="bd-proposal-by"><Hex name={whoName(by)} backend={a?.backend} state={a?.state} size={18} /><span>{whoName(by)}{by.kind === 'chief' ? '(總管)' : ''} 提議</span></div>;
}

/** 總管建議的內框:「⬢ 總管 建議 → ⬢ X(狀態)」與理由。 */
function SuggestBox({ item, agents }: { item: BoardItem; agents: AgentInfo[] }) {
  const sg = item.suggestion;
  if (!sg) return null;
  const chief = sg.by.id ? agents.find(x => x.id === sg.by.id) : undefined, to = agents.find(x => x.id === sg.agentId);
  return (
    <div className="bd-suggest">
      <div className="bd-suggest-line">
        <Hex name={whoName(sg.by)} backend={chief?.backend} state={chief?.state} size={18} /><span className="bd-suggest-who">{whoName(sg.by)}</span><span className="bd-suggest-arrow">建議 →</span>
        <Hex name={sg.agentName} backend={to?.backend} state={to?.state} size={18} /><span className="bd-suggest-who">{sg.agentName}</span>
        <span className={`bd-suggest-state s-${to?.state ?? 'gone'}`}>({to ? STATE_LABEL[to.state] : '已不在面板上'})</span>
      </div>
      {sg.reason && <div className="bd-suggest-reason">理由:{sg.reason}</div>}
    </div>
  );
}

/** 剛驗收通過(待驗收 → 完成)的項目編號,短暫保留後清掉:完成欄平常收合,所以蓋章蓋在專案的看板上。 */
function useCleared(items: BoardItem[]): number | null {
  const [seq, setSeq] = useState<number | null>(null);
  const was = useRef(new Map<string, BoardItem['status']>());
  useEffect(() => {
    const hit = items.find(i => i.status === 'done' && was.current.get(i.id) === 'review');
    was.current = new Map(items.map(i => [i.id, i.status]));
    if (hit) { setSeq(hit.seq); uiSound('clear'); }
  }, [items]);
  useEffect(() => {
    if (seq === null) return;
    const t = setTimeout(() => setSeq(null), 1200);
    return () => clearTimeout(t);
  }, [seq]);
  return seq;
}

/** 白板卡片:左側 3px 狀態色條;依狀態提供指派、驗收、退回等動作。點空白處打開詳情。 */
function Card({ item, all, project, agents, now, ctl, onOpenAgent, compact = false }: {
  item: BoardItem; all: BoardItem[]; project?: BoardProject; agents: AgentInfo[]; now: number; ctl: BoardCtl; onOpenAgent: (id: string) => void; compact?: boolean;
}) {
  const [mode, setMode] = useState<'' | 'assign' | 'reassign' | 'reject'>('');
  const [err, setErr] = useState('');
  const blocked = blockedBy(item, all);
  const assignee = item.assigneeId ? agents.find(a => a.id === item.assigneeId) : undefined;
  const run = async (fn: () => Promise<unknown>) => { setErr(''); try { await fn(); } catch (e) { setErr(errText(e)); } };
  const done = (e?: string) => { setMode(''); setErr(e ?? ''); };
  const tag = chiefTag(item);
  const special = item.proposal ? 'proposal' : item.suggestion ? 'suggest' : '';
  const stop = (fn: () => void) => (e: { stopPropagation(): void }) => { e.stopPropagation(); fn(); };
  const report = item.lastReport && (item.status === 'review' ? `回報:${item.lastReport}` : item.status === 'stuck' ? `卡住原因:${item.lastReport}` : item.lastReport);
  const live = item.status === 'doing' && assignee?.detail ? `目前:${assignee.detail}` : '';
  return (
    <div className={`bd-card st-${item.status} ${special} ${compact ? 'compact' : ''} ${ctl.drawer?.kind === 'detail' && ctl.drawer.id === item.id ? 'on' : ''}`} data-item={item.id} role="button" tabIndex={0}
      onClick={() => ctl.setDrawer({ kind: 'detail', id: item.id })}
      onKeyDown={e => { if (e.key === 'Enter' && e.target === e.currentTarget) ctl.setDrawer({ kind: 'detail', id: item.id }); }}
      title="打開詳情">
      <div className="bd-card-head">
        <span className={`bd-prio p-${item.priority}`} title={`優先度:${BOARD_PRIORITY_LABEL[item.priority]}`}>{PRIO_MARK[item.priority]}{BOARD_PRIORITY_LABEL[item.priority]}</span>
        <span className="bd-status">{statusText(item)}</span>
        <span className="bd-seq">#{item.seq}</span>
        {blocked.length > 0 && <span className="bd-lock" title={`要先完成:${blocked.map(b => `#${b.seq} ${b.title}`).join('、')}`}>🔒 等 {blocked.map(b => `#${b.seq}`).join(' ')}</span>}
        {tag && <span className="bd-chief-tag" title={tag === '總管派' ? '這次是總管派出的' : '這次是總管驗收的(可以在詳情裡退回重做)'}>{tag}</span>}
        <ItemScheduleTag itemId={item.id} />
        <span className="bd-time">{ago(item.updatedAt, now)}</span>
      </div>
      <div className="bd-title">{item.title}</div>
      <ProposalBy item={item} agents={agents} />
      <SuggestBox item={item} agents={agents} />
      {item.assigneeId && (
        <div className="bd-who">
          <Hex name={item.assigneeName} backend={assignee?.backend} state={assignee?.state} size={compact ? 18 : 20} />
          <span className="bd-who-name">{item.assigneeName}{assignee ? '' : '(已不在面板上)'}</span>
          {item.taskIds.length > 0 && assignee && <span className="bd-link" role="button" tabIndex={0} title={`打開「${item.assigneeName}」的對話視窗`} onClick={stop(() => onOpenAgent(assignee.id))} onKeyDown={e => { if (e.key === 'Enter') { e.stopPropagation(); onOpenAgent(assignee.id); } }}>任務 ↗</span>}
        </div>
      )}
      {(live || report) && <div className="bd-report">{live || report}</div>}
      {mode === '' && special && (
        <div className="bd-actions">
          {item.proposal && <>
            <button className="bd-go" onClick={stop(() => void run(() => window.nexus.boardAcceptProposal(item.id)))} title="接受提議,正式放上白板(成為待辦)">✓ 上白板</button>
            <button className="bd-no" onClick={stop(() => void run(() => window.nexus.boardDeclineProposal(item.id)))} title="婉拒這個提議(從白板移除,紀錄保留)">✕ 婉拒</button>
          </>}
          {!item.proposal && item.suggestion && <>
            <button className="bd-go" disabled={blocked.length > 0} onClick={stop(() => void run(() => window.nexus.boardDispatchSuggestion(item.id)))} title={`照總管的建議派給 ${item.suggestion.agentName}`}>▶ 派出</button>
            <button className="bd-assign" onClick={stop(() => setMode('reassign'))} title="改派給別的節點(直接派出)">換人 ▾</button>
            <button onClick={stop(() => void run(() => window.nexus.boardSkipSuggestion(item.id)))} title="不採用這次建議,留在待辦">略過</button>
          </>}
        </div>
      )}
      {mode === '' && !special && (
        <div className="bd-actions">
          {item.status === 'review' && <>
            <button className="bd-ok" onClick={stop(() => void run(() => window.nexus.boardAccept(item.id)))} title="結果符合要求:移到完成">✓ 驗收</button>
            <button className="bd-no" onClick={stop(() => setMode('reject'))} title="結果不對:寫意見送回承辦節點">✕ 退回</button>
          </>}
          {(item.status === 'todo' || item.status === 'stuck') && (
            <button className="bd-assign" disabled={blocked.length > 0} onClick={stop(() => setMode('assign'))} title={blocked.length ? '前置項目還沒完成,不能派出' : '選一個節點,排進它的佇列'}>{item.status === 'stuck' ? '換人重派 ▾' : '指派 ▾'}</button>
          )}
          {item.status === 'assigned' && <>
            <button className="bd-assign" onClick={stop(() => setMode('assign'))} title="改派給別的節點(會取消原本排隊中的交辦)">改派 ▾</button>
            <button onClick={stop(() => void run(() => window.nexus.boardSetStatus(item.id, 'todo')))} title="取消排隊中的交辦,退回待辦">取消指派</button>
          </>}
          {item.status === 'stuck' && <button onClick={stop(() => void run(() => window.nexus.boardSetStatus(item.id, 'shelved')))} title="先擱置,之後可以恢復成待辦">擱置</button>}
          {item.status === 'doing' && item.awaitingReport !== undefined && <button onClick={stop(() => void run(() => window.nexus.boardSetStatus(item.id, 'review')))} title={MARK_REVIEW_HINT}>標成待驗收</button>}
          {item.status === 'shelved' && <button onClick={stop(() => void run(() => window.nexus.boardSetStatus(item.id, 'todo')))} title="恢復成待辦">恢復待辦</button>}
        </div>
      )}
      {(mode === 'assign' || mode === 'reassign') && <>
        <AssignPicker item={item} project={project} agents={agents} onDone={done} onPick={mode === 'reassign' ? id => window.nexus.boardDispatchSuggestion(item.id, id) : undefined} />
        <div className="bd-actions"><button onClick={stop(() => setMode(''))}>取消</button></div>
      </>}
      {mode === 'reject' && <RejectBox item={item} onDone={done} />}
      {err && <div className="bd-err">{err}</div>}
    </div>
  );
}

/** 右側欄清單裡同一個專案內的順序:等你處理的在前,其次進行中、已指派、待辦。 */
const SIDE_RANK: Record<BoardStatus, number> = { review: 0, stuck: 0, doing: 1, assigned: 2, todo: 3, shelved: 4, done: 5 };
const sideRank = (i: BoardItem) => (i.proposal || i.suggestion ? 0 : SIDE_RANK[i.status]);

/** 右側欄「白板」分頁的內容(分頁列由外面傳進來)。 */
export function BoardSide({ ctl, agents, tabs, onExpand, onOpenAgent }: { ctl: BoardCtl; agents: AgentInfo[]; tabs: ReactNode; onExpand: () => void; onOpenAgent: (id: string) => void }) {
  const [filter, setFilter] = useState<'pending' | 'all'>('all');
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const items = ctl.state?.items ?? [];
  const projects = ctl.state?.projects ?? [];
  const closedIds = new Set(projects.filter(p => p.closed).map(p => p.id));
  const open = items.filter(i => i.status !== 'done' && i.status !== 'shelved' && !closedIds.has(i.projectId));
  const shown = filter === 'pending' ? items.filter(needsUser) : open;
  const groups = useMemo(() => {
    const ids = [...new Set(shown.map(i => i.projectId))];
    return ids.map(id => ({
      id, name: projects.find(p => p.id === id)?.name ?? shown.find(i => i.projectId === id)!.projectName, project: projects.find(p => p.id === id),
      items: sortItems(shown.filter(i => i.projectId === id)).sort((a, b) => sideRank(a) - sideRank(b)),
    })).sort((a, b) => a.name.localeCompare(b.name));
  }, [shown, projects]);
  const rest = items.length - open.length;
  return (
    <section className="tasks bd-side">
      <div className="panel-title tasks-title">
        {tabs}
        <button className="ghost" onClick={() => ctl.setDrawer({ kind: 'new' })} title="新增白板項目">+ 新增</button>
        <button className="ghost" onClick={onExpand} title="在左側主區展開大白板">⤢ 展開</button>
      </div>
      <div className="bd-filter">
        <button className={filter === 'pending' ? 'on' : ''} onClick={() => setFilter('pending')}>待處理 <b className={ctl.pending ? 'warn' : ''}>{ctl.pending}</b></button>
        <button className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>全部 <b>{open.length}</b></button>
      </div>
      <div className="tasks-list">
        {!ctl.state && <div className="empty">讀取中…</div>}
        {groups.map(g => (
          <div key={g.id} className="bd-side-group">
            <button className="bd-side-proj" onClick={() => setFolded(f => ({ ...f, [g.id]: !f[g.id] }))} title={folded[g.id] ? '展開' : '收合'}>
              <span className="bd-fold">{folded[g.id] ? '▸' : '▾'}</span>
              <span className="bd-proj-name">{g.name}</span>
              <span className="bd-proj-count">{g.items.length}</span>
              {g.project && g.project.members.length > 0 && (
                <span className="bd-side-members">{g.project.members.slice(0, 4).map(m => <Hex key={m.id} name={m.name} backend={m.backend} state={agents.find(a => a.id === m.id)?.state ?? m.state} size={16} />)}</span>
              )}
            </button>
            {!folded[g.id] && g.items.map(i => <Card key={i.id} item={i} all={items} project={g.project} agents={agents} now={ctl.now} ctl={ctl} onOpenAgent={onOpenAgent} compact />)}
          </div>
        ))}
        {ctl.state && groups.length === 0 && (
          <div className="empty">{filter === 'pending' ? '目前沒有等你處理的項目。' : '白板上還沒有進行中的項目。按「+ 新增」發布一項工作,再指派給節點。'}</div>
        )}
        {ctl.state && filter === 'all' && rest > 0 && <button className="ghost bd-side-more" onClick={onExpand}>另有 {rest} 項已完成或擱置,在展開的白板裡看</button>}
      </div>
    </section>
  );
}

/** 展開大白板的 4 個主欄;卡住置頂在進行中。 */
/** 提議置頂在待辦;總管建議(狀態還是待辦)移到已指派欄並置頂。 */
const COLUMNS: Array<{ key: string; label: string; en: string; match: (i: BoardItem) => boolean; pin?: (i: BoardItem) => boolean }> = [
  { key: 'todo', label: '待辦', en: 'TODO', match: i => i.status === 'todo' && !(i.suggestion && !i.proposal), pin: i => !!i.proposal },
  { key: 'assigned', label: '已指派', en: 'QUEUED', match: i => i.status === 'assigned' || (i.status === 'todo' && !!i.suggestion && !i.proposal), pin: i => !!i.suggestion },
  { key: 'doing', label: '進行中', en: 'ACTIVE', match: i => i.status === 'doing' || i.status === 'stuck' },
  { key: 'review', label: '待驗收', en: 'REVIEW', match: i => i.status === 'review' },
];

function ProjectSection({ project, items, all, agents, ctl, onlyPending, onOpenAgent }: {
  project: BoardProject; items: BoardItem[]; all: BoardItem[]; agents: AgentInfo[]; ctl: BoardCtl; onlyPending: boolean; onOpenAgent: (id: string) => void;
}) {
  const [folded, setFolded] = useState(items.length === 0);
  const [doneOpen, setDoneOpen] = useState(false);
  const [doneAll, setDoneAll] = useState(false);
  const [shelfOpen, setShelfOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [err, setErr] = useState('');
  const setProject = (patch: Partial<BoardProjectSettings>) => { setErr(''); window.nexus.boardSetProject(project.id, patch).catch(e => setErr(errText(e))); };
  const active = items.filter(i => i.status === 'assigned' || i.status === 'doing').length;
  const full = active >= project.limit;
  const live = onlyPending ? items.filter(needsUser) : items;
  const done = items.filter(i => i.status === 'done').sort((a, b) => b.updatedAt - a.updatedAt);
  const cleared = useCleared(items);
  const shelved = items.filter(i => i.status === 'shelved');
  const stuck = items.filter(i => i.status === 'stuck').length;
  const count = (s: BoardStatus) => items.filter(i => i.status === s).length;
  const card = (i: BoardItem) => <Card key={i.id} item={i} all={all} project={project} agents={agents} now={ctl.now} ctl={ctl} onOpenAgent={onOpenAgent} />;
  return (
    <section className={`bd-proj ${folded ? 'folded' : ''} ${project.paused ? 'paused' : ''}`} data-project={project.id}>
      {cleared !== null && <div key={cleared} className="bd-cleared" aria-hidden>#{cleared} CLEARED</div>}
      <header className="bd-proj-head">
        <button className="ghost bd-fold" onClick={() => setFolded(v => !v)} title={folded ? '展開這個專案' : '收合這個專案'} aria-expanded={!folded}>{folded ? '▸' : '▾'}</button>
        <span className="bd-proj-title" title={project.id}>{project.name}</span>
        {stuck > 0 && <span className="bd-pill bad">卡住 {stuck}</span>}
        {folded && <span className="bd-proj-sum">待辦 {count('todo')} · 已指派 {count('assigned')} · 進行 {count('doing')} · 驗收 {count('review')}</span>}
        <span className={`bd-pill load ${full ? 'full' : ''}`} title={`同時進行(已指派 + 進行中)${active} 項,上限 ${project.limit}${full ? ':已滿,總管不會再派新的' : ''}`}>進行 {active}/{project.limit}</span>
        <span className="bd-proj-members">
          {project.members.map(m => {
            const a = agents.find(x => x.id === m.id);
            return <Hex key={m.id} name={m.name} backend={m.backend} state={a?.state ?? m.state} size={24} title={`${m.name}|${backendLabel(m.backend)}|${STATE_LABEL[(a?.state ?? m.state) as keyof typeof STATE_LABEL] ?? m.state}|${m.source === 'auto' ? '工作目錄自動納入' : '手動加入'}`} />;
          })}
          <button className={`bd-members-btn ${membersOpen ? 'on' : ''}`} onClick={() => setMembersOpen(v => !v)} title="管理專案成員(總管只會在成員裡挑人)" aria-expanded={membersOpen}>+</button>
        </span>
        <span className="spacer" />
        <span className="bd-mode" role="group" aria-label="管理模式">
          <button className={`m-user ${project.mode === 'user' ? 'on' : ''}`} onClick={() => { if (project.mode !== 'user') setProject({ mode: 'user' }); }} title="使用者管理:總管只提建議(提議、建議派給誰),新增、派出、驗收由你按">使用者管理</button>
          <button className={`m-shared ${project.mode === 'shared' ? 'on' : ''}`} onClick={() => { if (project.mode !== 'shared') setProject({ mode: 'shared' }); }} title="共同管理:總管和你權限相同,可以直接新增、派出、驗收(你隨時可以推翻)">共同管理</button>
        </span>
        <button className={`bd-pause ${project.paused ? 'on' : ''}`} onClick={() => setProject(project.paused ? { paused: false } : { paused: true, pauseReason: '' })} title={project.paused ? '恢復運作' : '暫停這個專案的白板:總管不分派、不收到通知'}>{project.paused ? '▶ 已暫停' : '⏸ 暫停'}</button>
        <button className="bd-add" onClick={() => ctl.setDrawer({ kind: 'new', projectId: project.id })} title={`在「${project.name}」新增項目`}>+ 新增</button>
        {/* 較少用的專案操作收進「⋯」(白板 #251) */}
        <MenuButton className="bd-pause bd-proj-more" menuClass="bd-proj-menu" width={260} title="更多專案操作" ariaLabel={`「${project.name}」的更多操作`} label="⋯">
          {(() => {
            // 關閉專案(白板 #265):只有沒有未完成項目才能關,資料都保留,從工具列「已關閉的專案」叫回
            const blockers = closeBlockers(project.id, all);
            const why = blockers.length ? `還有 ${blockers.length} 項沒完成(含提議、待驗收),完成、擱置或婉拒後才能關閉` : '';
            return <>
              <button role="menuitem" className="bd-close-proj" data-close-project disabled={blockers.length > 0} onClick={() => setProject({ closed: true })} title={why || '關閉這個專案:不顯示在白板、總管不能再發布;項目都保留,可以從「已關閉的專案」叫回'}>關閉專案<em>保留資料</em></button>
              {why && <p className="menu-note bd-close-why">{why}</p>}
            </>;
          })()}
        </MenuButton>
      </header>
      {project.paused && (
        <div className={`bd-banner ${project.pauseReason ? 'auto' : ''}`}>
          <span>{project.pauseReason ? `⚠ 已自動暫停:${project.pauseReason},請確認後恢復` : '⏸ 本專案白板已暫停(不分派、不通知總管)'}</span>
          <button onClick={() => setProject({ paused: false })}>恢復運作</button>
        </div>
      )}
      {membersOpen && <MembersPanel project={project} agents={agents} onSet={setProject} onClose={() => setMembersOpen(false)} />}
      {err && <div className="bd-err bd-proj-err">{err}</div>}
      {!folded && (
        <>
          <div className={`bd-cols ${doneOpen ? 'done-open' : ''}`}>
            {COLUMNS.map(c => {
              const list = sortItems(live.filter(c.match)).sort((a, b) => Number(!!c.pin?.(b)) - Number(!!c.pin?.(a)));
              return (
                <div key={c.key} className={`bd-col c-${c.key}`} data-col={c.key}>
                  <div className="bd-col-head"><span>{c.label}</span><em>{c.en}</em><b>{list.length}</b></div>
                  <div className="bd-col-body">{list.map(card)}</div>
                </div>
              );
            })}
            {doneOpen ? (
              <div className="bd-col c-done" data-col="done">
                <div className="bd-col-head"><span>完成</span><em>DONE</em><b>{done.length}</b><button className="ghost" onClick={() => setDoneOpen(false)} title="收成窄條">◂</button></div>
                <div className="bd-col-body">
                  {(doneAll ? done : done.slice(0, 5)).map(card)}
                  {done.length > 5 && <button className="ghost bd-more" onClick={() => setDoneAll(v => !v)}>{doneAll ? '只看最近 5 筆' : `顯示全部 ${done.length} 筆`}</button>}
                </div>
              </div>
            ) : (
              <button className="bd-col-strip" data-col="done" onClick={() => setDoneOpen(true)} title="展開完成的項目(最近 5 筆)">
                <span>完</span><span>成</span><b>{done.length}</b><i>▸</i>
              </button>
            )}
          </div>
          {shelved.length > 0 && !onlyPending && (
            <div className="bd-shelf">
              <button className="ghost bd-shelf-bar" onClick={() => setShelfOpen(v => !v)} aria-expanded={shelfOpen}>
                {shelfOpen ? '▾' : '▸'} 擱置({shelved.length}):{shelved.map(i => i.title).join('、')}
              </button>
              {shelfOpen && <div className="bd-shelf-list">{shelved.map(card)}</div>}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * 專案成員管理(原地展開在標題列下方):列出面板上所有最上層節點。
 * 工作目錄自動納入的標「自動」,取消勾選就記進移出名單;其他節點勾選就手動加入。
 */
function MembersPanel({ project, agents, onSet, onClose }: { project: BoardProject; agents: AgentInfo[]; onSet: (p: Partial<BoardProjectSettings>) => void; onClose: () => void }) {
  const tops = agents.filter(a => !a.parentId).sort((a, b) => a.name.localeCompare(b.name));
  const toggle = (a: AgentInfo) => {
    const member = project.members.find(m => m.id === a.id);
    // 勾選:從移出清單拿掉,也加進手動成員(工作目錄已經不在這個專案的節點,光拿掉移出清單是加不回來的)
    if (!member) { onSet({ removeMembers: project.removeMembers.filter(x => x !== a.id), addMembers: [...new Set([...project.addMembers, a.id])] }); return; }
    // 取消:自動算進來的加進移出清單;手動加的從手動清單拿掉
    // 只改需要改的那份清單:連續快速勾選時,畫面上的專案資料可能還沒更新,一起送出舊的手動清單會把剛加的成員蓋掉
    if (member.source === 'auto') onSet({ removeMembers: [...new Set([...project.removeMembers, a.id])], ...(project.addMembers.includes(a.id) ? { addMembers: project.addMembers.filter(x => x !== a.id) } : {}) });
    else onSet({ addMembers: project.addMembers.filter(x => x !== a.id) });
  };
  return (
    <div className="bd-members">
      <div className="bd-members-head"><b>專案成員</b><span className="bd-note">總管只會在成員裡挑人;自動 = 工作目錄在這個專案裡</span><span className="spacer" /><button className="ghost" onClick={onClose} aria-label="關閉成員管理">✕</button></div>
      <div className="bd-members-list">
        {tops.map(a => {
          const member = project.members.find(m => m.id === a.id);
          const auto = member?.source === 'auto' || project.removeMembers.includes(a.id);
          return (
            <label key={a.id} className={`bd-member ${member ? 'on' : ''}`} data-agent={a.id}>
              <input type="checkbox" checked={!!member} onChange={() => toggle(a)} />
              <Hex name={a.name} backend={a.backend} state={a.state} size={18} />
              <span className="bd-member-name">{a.name}</span>
              {auto && <em>自動</em>}
              <span className={`bd-pick-state s-${a.state}`}>{STATE_LABEL[a.state]}</span>
            </label>
          );
        })}
        {tops.length === 0 && <span className="bd-note">面板上還沒有節點</span>}
      </div>
    </div>
  );
}

/** 展開的大白板:蓋住左側主面板,保留頂部列、右側欄與底部紀錄。 */
export function BoardFull({ ctl, agents, onClose, onOpenAgent }: { ctl: BoardCtl; agents: AgentInfo[]; onClose: () => void; onOpenAgent: (id: string) => void }) {
  const [onlyPending, setOnlyPending] = useState(false);
  const [closedOpen, setClosedOpen] = useState(false);
  // 全域選項:打開大白板時讀一次(主行程不推送,改了以回傳值為準)
  const [opts, setOpts] = useState<BoardOptions | null>(null);
  const [optErr, setOptErr] = useState('');
  // 大白板開著時每 10 秒重讀一次(「通知總管已暫停」是主行程自己改的,沒有推送)
  useEffect(() => {
    const load = () => void window.nexus.boardOptions().then(setOpts).catch(() => {});
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, []);
  const setOptions = (patch: { chiefPower?: boolean; notifyQuiet?: boolean; resumeNotify?: boolean; caseLegacy?: boolean; autoDispatchDefault?: boolean }) => { setOptErr(''); window.nexus.boardSetOptions(patch).then(o => { setOpts(o); window.dispatchEvent(new CustomEvent('nexus:board-options', { detail: o })); }).catch(e => setOptErr(errText(e))); };
  const items = ctl.state?.items ?? [];
  // 只列出有任務(沒刪除的項目)的專案;沒有任務的專案(歷史上用過的工作目錄)不佔版面,要發布第一件時從「+ 新增」選專案
  const projects = allProjects(ctl.state).filter(p => !p.closed && items.some(i => i.projectId === p.id));
  const closed = allProjects(ctl.state).filter(p => p.closed).sort((a, b) => b.closedAt - a.closedAt);
  const reopen = (id: string) => { setOptErr(''); window.nexus.boardSetProject(id, { closed: false }).catch(e => setOptErr(errText(e))); };
  const ordered = [...projects].sort((a, b) => a.name.localeCompare(b.name));
  const shown = onlyPending ? ordered.filter(p => items.some(i => i.projectId === p.id && needsUser(i))) : ordered;
  return (
    <div className="bd-full" role="region" aria-label="總任務白板">
      <div className="bd-toolbar">
        <span className="bd-full-title">總任務白板 <em>BOARD</em></span>
        <button className={`bd-toggle ${onlyPending ? 'on' : ''}`} onClick={() => setOnlyPending(v => !v)} title="只顯示等你處理的項目(提議、總管建議、待驗收、卡住)">只看待處理{ctl.pending ? ` ${ctl.pending}` : ''}</button>
        {closed.length > 0 && <button className={`bd-toggle ${closedOpen ? 'on' : ''}`} data-closed-toggle onClick={() => setClosedOpen(v => !v)} aria-expanded={closedOpen} title="已關閉的專案:不顯示在白板、總管不能發布;可以在這裡叫回">已關閉的專案 {closed.length}</button>}
        <span className="spacer" />
        {opts?.notifySilenced && (
          <span className="bd-silenced">通知總管已暫停<button onClick={() => setOptions({ resumeNotify: true })}>恢復通知總管</button></span>
        )}
        {/* 全域選項收進「⚙ 白板設定」(白板 #251);長說明在各項旁邊的「?」 */}
        {opts && (
          <MenuButton className="bd-toggle bd-opts-btn" menuClass="bd-opts-pop" width={320} closeOnClick={false} kind="panel" title="白板的全域選項:總管權限、判例規則、自動派下游預設、精簡通知" label="⚙ 白板設定">
            <div className="menu-head">白板全域設定</div>
            <div className="bd-opt-row">
              <label className="bd-option"><input type="checkbox" checked={opts.chiefPower} onChange={e => setOptions({ chiefPower: e.target.checked })} />總管可以喚醒/休眠節點</label>
              <Help title="總管可以喚醒/休眠節點" align="right">開啟時,總管可以為了派工作喚醒休眠的節點、讓閒置的節點休眠(有防呆:執行中、待授權的節點不會被休眠)。</Help>
            </div>
            <div className="bd-opt-row">
              <label className="bd-option"><input type="checkbox" checked={opts.caseLegacy} onChange={e => setOptions({ caseLegacy: e.target.checked })} />判例沿用舊的自動觸發規則</label>
              <Help title="判例的自動觸發規則" align="right">預設:任務耗時超過 30 分鐘、或節點回覆至少 15 則,還要真的改了檔案(或中途失敗後成功)才自動請節點寫判例,其餘改在任務卡顯示「建議記成判例」。開啟時回到舊規則:只憑耗時或回覆數就自動請節點寫。</Help>
            </div>
            <div className="bd-opt-row">
              <label className="bd-option"><input type="checkbox" data-auto-dispatch-default checked={opts.autoDispatchDefault} onChange={e => setOptions({ autoDispatchDefault: e.target.checked })} />自動派下游預設開啟</label>
              <Help title="自動派下游" align="right">開啟時,設了「預定承辦」的項目在前置項目都完成後自動派給它(只在共同管理的專案;項目上明確勾選或取消的照項目的設定)。關掉時只有在項目上明確勾選「解鎖後自動派出」的才會自動派出。</Help>
            </div>
            <div className="bd-opt-row">
              <label className="bd-option"><input type="checkbox" checked={opts.notifyQuiet} onChange={e => setOptions({ notifyQuiet: e.target.checked })} />精簡通知總管</label>
              <Help title="精簡通知總管" align="right">開啟時,承辦節點的純進度回報不叫醒總管、同樣的變化不重複通知,待驗收與卡住會更快通知(最新回報仍可在白板與 board_view 看到)。關掉就回到每個變化都通知。</Help>
            </div>
          </MenuButton>
        )}
        {optErr && <span className="bd-err">{optErr}</span>}
        <button className="bd-add" onClick={() => ctl.setDrawer({ kind: 'new' })} title="新增白板項目">+ 新增</button>
        <button className="ghost bd-close" onClick={onClose} title="收合大白板(Esc)" aria-label="收合大白板">✕</button>
      </div>
      {closedOpen && closed.length > 0 && (
        <div className="bd-closed-list" data-closed-list>
          {closed.map(p => {
            const n = items.filter(i => i.projectId === p.id && !i.deleted).length;
            return (
              <span key={p.id} className="bd-closed-item" data-project={p.id}>
                <b title={p.id}>{p.name}</b><em>{n ? `${n} 項已保留` : '沒有項目'}{p.closedAt ? ` · ${new Date(p.closedAt).toLocaleDateString()} 關閉` : ''}</em>
                <button onClick={() => reopen(p.id)} title={`叫回「${p.name}」:重新顯示在白板,總管可以再發布`}>叫回</button>
              </span>
            );
          })}
        </div>
      )}
      <div className="bd-full-body">
        {!ctl.state && <div className="empty">讀取中…</div>}
        {shown.map(p => <ProjectSection key={p.id} project={p} items={items.filter(i => i.projectId === p.id)} all={items} agents={agents} ctl={ctl} onlyPending={onlyPending} onOpenAgent={onOpenAgent} />)}
        {ctl.state && shown.length === 0 && <div className="empty">{onlyPending ? '目前沒有等你處理的項目。' : '白板上還沒有任務。按右上角的「+ 新增」發布第一件(可以選任何專案)。'}</div>}
      </div>
    </div>
  );
}

/** 白板上的專案,加上只出現在項目裡的(專案清單還沒更新時,例如節點剛移除)。 */
function allProjects(state: BoardState | null): BoardProject[] {
  if (!state) return [];
  const list = [...state.projects];
  for (const i of state.items) {
    if (!list.some(p => p.id === i.projectId)) list.push({ id: i.projectId, name: i.projectName, ...DEFAULT_PROJECT, members: [] });
  }
  return list;
}

const actorName = (a: BoardActor) => (a.kind === 'user' ? '使用者' : a.kind === 'chief' ? `總管${a.name ? ` ${a.name}` : ''}` : a.name ?? '節點');

/** 右側滑出的抽屜:項目詳情或新增項目。 */
export function BoardDrawer({ ctl, agents, onOpenAgent }: { ctl: BoardCtl; agents: AgentInfo[]; onOpenAgent: (id: string) => void }) {
  const d = ctl.drawer;
  // Esc 關掉抽屜(先於主畫面的 Esc:不要連對話視窗或大白板一起關);輸入框裡有 Esc 處理的(退回意見)自己會攔下
  useEffect(() => {
    if (!d) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || (e.target instanceof Element && e.target.closest('.bd-reject'))) return;
      e.stopPropagation(); ctl.setDrawer(null);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [d !== null]);
  if (!d || !ctl.state) return null;
  if (d.kind === 'new') return <NewItem key={d.projectId ?? ''} ctl={ctl} state={ctl.state} agents={agents} projectId={d.projectId} />;
  const item = ctl.state.items.find(i => i.id === d.id);
  return item ? <Detail key={item.id} ctl={ctl} item={item} state={ctl.state} agents={agents} onOpenAgent={onOpenAgent} /> : null;
}

function PriorityPick({ value, onChange }: { value: BoardPriority; onChange: (p: BoardPriority) => void }) {
  return (
    <span className="bd-seg">
      {(['high', 'mid', 'low'] as const).map(p => <button key={p} className={`p-${p} ${value === p ? 'on' : ''}`} onClick={() => onChange(p)}>{PRIO_MARK[p]}{BOARD_PRIORITY_LABEL[p]}</button>)}
    </span>
  );
}

/** 前置項目:列出已選的(可移除),下拉加入同一面白板上的其他項目。 */
function DependsPick({ value, onChange, all, self }: { value: string[]; onChange: (ids: string[]) => void; all: BoardItem[]; self?: string }) {
  const options = all.filter(i => i.id !== self && !value.includes(i.id) && i.status !== 'done').sort((a, b) => a.seq - b.seq);
  return (
    <div className="bd-deps">
      {value.map(id => all.find(i => i.id === id)).filter((i): i is BoardItem => !!i).map(i => (
        <span key={i.id} className={`bd-dep ${i.status === 'done' ? 'ok' : ''}`}>{i.status === 'done' ? '✓' : '🔒'} #{i.seq} {i.title}<button className="ghost" onClick={() => onChange(value.filter(x => x !== i.id))} aria-label="移除前置項目">✕</button></span>
      ))}
      {options.length > 0 && (
        <select value="" onChange={e => { if (e.target.value) onChange([...value, e.target.value]); }}>
          <option value="">+ 加入前置項目…</option>
          {options.map(i => <option key={i.id} value={i.id}>#{i.seq} {i.title}({i.projectName})</option>)}
        </select>
      )}
      {!value.length && !options.length && <span className="bd-note">沒有可選的項目</span>}
    </div>
  );
}

/**
 * 預定承辦節點與「解鎖後自動派出」(白板 #135):最後一個前置項目完成時自動派給預定承辦節點。
 * 只在共同管理的專案生效,預定承辦節點要是專案成員;下方提示目前會不會觸發。被擋下(暫停、到上限)的不會自動重試。
 */
function AutoDispatchPick({ item, project, agents, onChange }: { item: BoardItem; project?: BoardProject; agents: AgentInfo[]; onChange: (p: { plannedAssigneeId?: string | null; autoDispatch?: boolean }) => void }) {
  // 白板預設(白板 #151):項目沒有明確設定時,有預定承辦節點就依這個預設
  const [defaultOn, setDefaultOn] = useState(true);
  useEffect(() => {
    void window.nexus.boardOptions().then(o => setDefaultOn(o.autoDispatchDefault)).catch(() => {});
    // 抽屜開著時在選項列切換預設,跟著更新(選項不從主行程推送,由選項列改完後發這個事件)
    const on = (e: Event) => { const o = (e as CustomEvent<BoardOptions>).detail; if (o) setDefaultOn(o.autoDispatchDefault); };
    window.addEventListener('nexus:board-options', on);
    return () => window.removeEventListener('nexus:board-options', on);
  }, []);
  const on = autoDispatchOn(item, defaultOn);
  const tops = agents.filter(a => !a.parentId);
  const memberIds = new Set(project?.members.map(m => m.id) ?? []);
  const sorted = [...tops.filter(a => memberIds.has(a.id)), ...tops.filter(a => !memberIds.has(a.id)).sort((a, b) => a.name.localeCompare(b.name))];
  const gone = !!item.plannedAssigneeId && !tops.some(a => a.id === item.plannedAssigneeId);
  const byDefault = item.autoDispatch === undefined;
  const hint = !on ? ''
    : project?.mode !== 'shared' ? `只在共同管理的專案生效;這個專案是使用者管理,不會自動派出${byDefault ? '(依白板預設開啟)' : ''}。`
    : !item.plannedAssigneeId ? '請先選預定承辦節點。'
    : !memberIds.has(item.plannedAssigneeId) ? '預定承辦節點不是專案成員,不會自動派出(請先把它加進成員)。'
    : !item.dependsOn.length ? '沒有前置項目,不會觸發。'
    : `最後一個前置項目完成時,自動派給 ${item.plannedAssigneeName}${byDefault ? '(依白板預設開啟)' : ''}。`;
  return (
    <div className="bd-deps bd-auto">
      <select data-planned value={item.plannedAssigneeId ?? ''} onChange={e => onChange({ plannedAssigneeId: e.target.value || null })}>
        <option value="">(不指定)</option>
        {gone && <option value={item.plannedAssigneeId}>{item.plannedAssigneeName}(已不在面板上)</option>}
        {sorted.map(a => <option key={a.id} value={a.id}>{a.name}{memberIds.has(a.id) ? '' : '(非成員)'}</option>)}
      </select>
      <label className="bd-auto-check"><input type="checkbox" data-auto-dispatch checked={on} onChange={e => onChange({ autoDispatch: e.target.checked })} />解鎖後自動派出{byDefault && item.plannedAssigneeId ? <em className="bd-note">(依白板預設)</em> : null}</label>
      {hint && <span className="bd-note">{hint}</span>}
    </div>
  );
}

function Detail({ ctl, item, state, agents, onOpenAgent }: { ctl: BoardCtl; item: BoardItem; state: BoardState; agents: AgentInfo[]; onOpenAgent: (id: string) => void }) {
  const [title, setTitle] = useState(item.title);
  const [body, setBody] = useState(item.body);
  const [err, setErr] = useState('');
  const [mode, setMode] = useState<'' | 'assign' | 'reassign' | 'reject'>('');
  const [confirmDel, setConfirmDel] = useState(false);
  const project = state.projects.find(p => p.id === item.projectId);
  const assignee = item.assigneeId ? agents.find(a => a.id === item.assigneeId) : undefined;
  const blocked = blockedBy(item, state.items);
  // 和主行程一樣整理空白再比對,否則標題裡有連續空白時會一直被當成改過
  const dirty = title.replace(/\s+/g, ' ').trim() !== item.title || body.replace(/\r\n?/g, '\n').trim() !== item.body;
  const run = async (fn: () => Promise<unknown>) => { setErr(''); try { await fn(); } catch (e) { setErr(errText(e)); } };
  const save = () => { if (dirty) void run(() => window.nexus.boardUpdate(item.id, { title, body })); };
  // 回合已經結束、只是在等回報的(白板 #178)可以擱置、改派或刪除;承辦節點還在跑時主行程會擋
  const doing = item.status === 'doing' && item.awaitingReport === undefined;
  return (
    <aside className={`bd-drawer st-${item.status} ${item.proposal ? 'proposal' : item.suggestion ? 'suggest' : ''}`} role="dialog" aria-label={`白板項目 #${item.seq}`}>
      <div className="bd-drawer-head">
        <span className="bd-seq">#{item.seq}</span>
        <span className="bd-status">{statusText(item)}</span>
        <span className="bd-drawer-proj" title={item.projectId}>{project?.name ?? item.projectName}</span>
        <span className="spacer" />
        <button className="ghost" onClick={() => ctl.setDrawer(null)} aria-label="關閉">✕</button>
      </div>
      <div className="bd-drawer-body">
        {(item.proposal || item.suggestion) && (
          <div className="bd-drawer-pending">
            <ProposalBy item={item} agents={agents} />
            {!item.proposal && <SuggestBox item={item} agents={agents} />}
            <div className="bd-actions">
              {item.proposal && <>
                <button className="bd-go" onClick={() => void run(() => window.nexus.boardAcceptProposal(item.id))}>✓ 上白板</button>
                <button className="bd-no" onClick={() => void run(async () => { await window.nexus.boardDeclineProposal(item.id); ctl.setDrawer(null); })}>✕ 婉拒</button>
              </>}
              {!item.proposal && item.suggestion && <>
                <button className="bd-go" disabled={blocked.length > 0} onClick={() => void run(() => window.nexus.boardDispatchSuggestion(item.id))}>▶ 派出</button>
                <button className="bd-assign" onClick={() => setMode('reassign')}>換人 ▾</button>
                <button onClick={() => void run(() => window.nexus.boardSkipSuggestion(item.id))}>略過</button>
              </>}
            </div>
            {mode === 'reassign' && <><AssignPicker item={item} project={project} agents={agents} onPick={id => window.nexus.boardDispatchSuggestion(item.id, id)} onDone={e => { setMode(''); setErr(e ?? ''); }} /><div className="bd-actions"><button onClick={() => setMode('')}>取消</button></div></>}
          </div>
        )}
        <label className="bd-field">標題
          <input value={title} onChange={e => setTitle(e.target.value)} onBlur={save} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); save(); } }} maxLength={120} />
        </label>
        <label className="bd-field">說明(要做什麼、怎樣算完成)
          <textarea value={body} onChange={e => setBody(e.target.value)} onBlur={save} onKeyDown={e => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); save(); } }} rows={5} placeholder="還沒有說明" />
        </label>
        {dirty && <div className="bd-note">離開欄位或按 Ctrl+Enter 儲存。</div>}
        <div className="bd-row"><span className="bd-k">優先度</span><PriorityPick value={item.priority} onChange={p => void run(() => window.nexus.boardUpdate(item.id, { priority: p }))} /></div>
        <div className="bd-row">
          <span className="bd-k">承辦</span>
          {item.assigneeId ? <span className="bd-who"><Hex name={item.assigneeName} backend={assignee?.backend} state={assignee?.state} size={20} /><span className="bd-who-name">{item.assigneeName}{assignee ? ` · ${STATE_LABEL[assignee.state]}` : '(已不在面板上)'}</span></span> : <span className="bd-note">還沒有指派</span>}
          {canAssign(item) && mode !== 'assign' && <button className="bd-assign" disabled={blocked.length > 0} onClick={() => setMode('assign')} title={blocked.length ? '前置項目還沒完成,不能派出' : '選一個節點,排進它的佇列'}>{item.assigneeId ? '改派 ▾' : '指派 ▾'}</button>}
          {item.taskIds.length > 0 && assignee && <button className="ghost bd-link" onClick={() => onOpenAgent(assignee.id)}>任務 ↗</button>}
        </div>
        {mode === 'assign' && <><AssignPicker item={item} project={project} agents={agents} onDone={e => { setMode(''); setErr(e ?? ''); }} /><div className="bd-actions"><button onClick={() => setMode('')}>取消</button></div></>}
        <div className="bd-row top"><span className="bd-k">前置項目</span><DependsPick value={item.dependsOn} onChange={ids => void run(() => window.nexus.boardUpdate(item.id, { dependsOn: ids }))} all={state.items} self={item.id} /></div>
        <div className="bd-row top"><span className="bd-k">預定承辦</span><AutoDispatchPick item={item} project={project} agents={agents} onChange={p => void run(() => window.nexus.boardUpdate(item.id, p))} /></div>
        {item.lastReport && <div className="bd-last"><span className="bd-k">最新回報</span><p>{item.lastReport}</p></div>}
        <div className="bd-k bd-tl-title">進度紀錄</div>
        <ol className="bd-timeline">
          {[...item.log].reverse().map((l, n) => (
            <li key={`${l.ts}-${n}`} className={`k-${l.kind}`}>
              <time>{new Date(l.ts).toLocaleString('zh-TW', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>
              <b>{actorName(l.actor)}</b>
              <span className="bd-tl-text">{l.text}</span>
              {l.taskId && l.actor.kind === 'node' && l.actor.id && agents.some(a => a.id === l.actor.id) && <button className="ghost bd-link" onClick={() => onOpenAgent(l.actor.id!)}>對話 ↗</button>}
            </li>
          ))}
        </ol>
      </div>
      {mode === 'reject' && <RejectBox item={item} onDone={e => { setMode(''); setErr(e ?? ''); }} />}
      {err && <div className="bd-err">{err}</div>}
      <div className="bd-drawer-foot">
        {item.status !== 'shelved' && item.status !== 'done' && <button className="ghost" disabled={doing} onClick={() => void run(() => window.nexus.boardSetStatus(item.id, 'shelved'))} title={doing ? '進行中的項目要先在節點的對話中斷' : '先擱置,之後可以恢復成待辦'}>擱置</button>}
        {(item.status === 'shelved' || item.status === 'done') && <button className="ghost" onClick={() => void run(() => window.nexus.boardSetStatus(item.id, 'todo'))} title="改回待辦(清掉承辦節點)">恢復待辦</button>}
        {confirmDel
          ? <button className="ghost bd-del" onClick={() => void run(async () => { await window.nexus.boardRemove(item.id); ctl.setDrawer(null); })}>再按一次確認刪除</button>
          : <button className="ghost bd-del" disabled={doing} onClick={() => setConfirmDel(true)} title={doing ? '進行中的項目要先在節點的對話中斷' : '刪除(紀錄保留)'}>刪除</button>}
        <span className="spacer" />
        {item.assigneeId && item.status !== 'done' && !item.proposal && <ScheduleButton opts={{ agentId: item.assigneeId, itemId: item.id, itemSeq: item.seq }} label="排程喚醒" />}
        {(item.status === 'doing' || item.status === 'stuck') && item.assigneeId && !item.proposal && <button onClick={() => void run(() => window.nexus.boardSetStatus(item.id, 'review'))} title={MARK_REVIEW_HINT}>標成待驗收</button>}
        {item.status !== 'done' && item.status !== 'review' && !item.proposal && <button onClick={() => void run(() => window.nexus.boardSetStatus(item.id, 'done'))} title="不經驗收,直接標成完成">標成完成</button>}
        {item.status === 'review' && <button className="bd-ok" onClick={() => void run(() => window.nexus.boardAccept(item.id))}>✓ 驗收</button>}
        {(item.status === 'review' || item.status === 'done') && item.assigneeId && mode !== 'reject' && <button className="bd-no" onClick={() => setMode('reject')}>{item.status === 'done' ? '✕ 退回重做' : '✕ 退回'}</button>}
      </div>
    </aside>
  );
}

function NewItem({ ctl, state, agents, projectId }: { ctl: BoardCtl; state: BoardState; agents: AgentInfo[]; projectId?: string }) {
  const [title, setTitle] = useState('');
  const [project, setProject] = useState(projectId ?? (state.projects.length === 1 ? state.projects[0].id : ''));
  const [body, setBody] = useState('');
  const [priority, setPriority] = useState<BoardPriority>('mid');
  const [deps, setDeps] = useState<string[]>([]);
  const [assignee, setAssignee] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const proj = state.projects.find(p => p.id === project);
  const tops = agents.filter(a => !a.parentId);
  const memberIds = new Set(proj?.members.map(m => m.id) ?? []);
  const ready = !!title.trim() && !!project && !busy;
  const submit = async () => {
    if (!ready) return;
    setBusy(true); setErr('');
    try {
      await window.nexus.boardCreate({ projectId: project, title, body, priority, dependsOn: deps, ...(assignee ? { assigneeId: assignee } : {}) });
      ctl.setDrawer(null);
    } catch (e) { setErr(errText(e)); setBusy(false); }
  };
  const onKey = (e: ReactKeyboardEvent) => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); void submit(); } };
  return (
    <aside className="bd-drawer bd-new" role="dialog" aria-label="新增白板項目" onKeyDown={onKey}>
      <div className="bd-drawer-head">
        <span className="bd-drawer-name">新增白板項目</span>
        <span className="spacer" />
        <button className="ghost" onClick={() => ctl.setDrawer(null)} aria-label="關閉">✕</button>
      </div>
      <div className="bd-drawer-body">
        <label className="bd-field"><span>標題 <em>必填</em></span>
          <input value={title} onChange={e => setTitle(e.target.value)} maxLength={120} autoFocus placeholder="例如:修正匯出 PSD 圖層順序" />
        </label>
        <label className="bd-field"><span>專案 <em>必填</em></span>
          <select value={project} onChange={e => { setProject(e.target.value); setDeps([]); }}>
            <option value="">選擇專案…</option>
            {state.projects.filter(p => !p.closed || p.id === project).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          {state.projects.length === 0 && <span className="bd-note">還沒有專案:先新增節點,它的工作目錄就是一個專案。</span>}
        </label>
        <label className="bd-field">說明(要做什麼、怎樣算完成)
          <textarea value={body} onChange={e => setBody(e.target.value)} rows={5} placeholder="交辦時會整段送給承辦節點" />
        </label>
        <div className="bd-row"><span className="bd-k">優先度</span><PriorityPick value={priority} onChange={setPriority} /></div>
        <div className="bd-row top"><span className="bd-k">前置項目</span><DependsPick value={deps} onChange={d => { setDeps(d); if (d.length) setAssignee(''); }} all={state.items} /></div>
        <label className="bd-field">直接指派給
          <select value={assignee} onChange={e => setAssignee(e.target.value)} disabled={deps.length > 0}>
            <option value="">先放在待辦(稍後再指派)</option>
            {tops.filter(a => memberIds.has(a.id)).map(a => <option key={a.id} value={a.id}>{a.name}(專案成員 · {STATE_LABEL[a.state]})</option>)}
            {tops.filter(a => !memberIds.has(a.id)).map(a => <option key={a.id} value={a.id}>{a.name}({STATE_LABEL[a.state]})</option>)}
          </select>
          {deps.length > 0 && <span className="bd-note">有前置項目時要等它們完成才能派出。</span>}
        </label>
      </div>
      {err && <div className="bd-err">{err}</div>}
      <div className="bd-drawer-foot">
        <span className="bd-note">Ctrl+Enter 直接上白板</span>
        <span className="spacer" />
        <button onClick={() => ctl.setDrawer(null)}>取消</button>
        <button className="primary" disabled={!ready} onClick={() => void submit()}>上白板</button>
      </div>
    </aside>
  );
}

/** 右側欄的分頁列:[任務 n] [白板 ●n]。 */
export function SideTabs({ tab, onTab, taskCount, pending }: { tab: 'tasks' | 'board'; onTab: (t: 'tasks' | 'board') => void; taskCount: number; pending: number }) {
  return (
    <span className="bd-tabs" role="tablist">
      <button role="tab" aria-selected={tab === 'tasks'} className={tab === 'tasks' ? 'on' : ''} onClick={() => onTab('tasks')} title="主控台的任務(每句指令一筆)">任務{taskCount ? <em>{taskCount}</em> : null}</button>
      <button role="tab" aria-selected={tab === 'board'} className={`bd-tab-board ${tab === 'board' ? 'on' : ''}`} onClick={() => onTab('board')} title={pending ? `總任務白板:${pending} 項等你處理(提議、總管建議、待驗收、卡住)` : '總任務白板'}>白板{pending ? <b className="bd-badge">●{pending}</b> : null}</button>
    </span>
  );
}
