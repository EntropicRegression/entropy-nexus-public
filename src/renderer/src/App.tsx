import { useEffect, useMemo, useRef, useState } from 'react';
import {
  backendLabel, STATE_LABEL, type AgentInfo, type AgentState, type Backend, type BackendUsage, type CallView, type Capability, type ContinuableNode, type CompanionState, type CompanionView, type DirInfo, type DispatchEntry, type LinkInfo, type MeetingView, type NexusEvent, type ObservedSession, type PermissionMode, type TaskInfo,
} from '../../shared/types';
import { AliasPanel } from './Alias';
import { BackendsPanel } from './Backends';
import { CliSetup } from './CliSetup';

/** 桌面助手職位狀態的說明(設定面板)。 */
const COMPANION_STATE: Record<CompanionState, string> = {
  off: '未允許連線', unassigned: '未指定節點', absent: '沒有偵測到 Hoshimi 桌面', companion_off: 'Hoshimi 的 AI 對話沒有開啟', actor_off: 'Hoshimi 的桌面角色沒有開啟', connected: '已連線',
};
import type { DashboardData } from '../../shared/dashboard';
import type { FlowRunView } from '../../shared/flow';
import { Dashboard, DashboardFull } from './Dashboard';
import { HoverCard } from './Hover';
import { VoicePanel } from './Voice';
import { OldSessions } from './OldSessions';
import { PersonaEditor } from './PersonaEditor';
import { RemoteHub } from './Remote';
import { Review } from './Review';
import { History } from './History';
import { TaskPanel } from './Tasks';
import { FlowApply, FlowDetail } from './Flow';
import { Dialog, MeetingDialog } from './Dialog';
import { AgyAllowEditor } from './AgyAllow';
import { BoardDrawer, BoardFull, BoardSide, SideTabs, boardAvailable, useBoard } from './TaskBoard';
import { ScheduleContext, SchedulePanel, scheduleAvailable, useSchedules } from './Schedule';
import { BoardScene, type BoardMore } from './board';
import { chime, enqueueSpeech, initSpeech, isMuted, setMuted, setSpeechSystemFallback, stopSpeaking } from './sound';
import { backendColorNum, registerCaps, ZONE_TITLE, hex } from './theme';
import appIcon from './assets/icon-64.png';

const MAX_EVENTS = 80;
// Alt+N 依序跳到需要你的節點:待授權的排最前面
const ATTENTION: Record<AgentState, number> = { awaiting: 0, error: 1, lost: 1, working: 2, planning: 2, idle: 3, sleeping: 4 };

/** 瀏覽器版的遠端裝置可能不是完整權限(操作或唯讀);桌面視窗一律是完整。 */
const fullAccess = !window.nexus.access || window.nexus.access.role === 'full';
/** 協作流程只在桌面畫面提供:瀏覽器版的 window.nexus 沒有流程的方法(完整角色的遠端裝置仍會收到流程更新,不能因此顯示流程介面)。 */
const flowsAvailable = typeof window.nexus.flowStart === 'function';

/** 畫面保留的流程:未結束的全部留著,已結束的只留最近 50 筆(主行程仍有完整紀錄)。 */
function capFlows(list: FlowRunView[]): FlowRunView[] {
  const done = list.filter(r => r.status === 'halted' || r.status === 'stopped' || r.status === 'completed');
  if (done.length <= 50) return list;
  const keep = new Set(done.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50).map(r => r.id));
  return list.filter(r => !(r.status === 'halted' || r.status === 'stopped' || r.status === 'completed') || keep.has(r.id));
}

/** 流程詳情裡有正在輸入或還沒送出的內容(手動補報表單、裁示欄、提交訊息):Esc 不要關掉詳情。 */
function flowPanelBusy(): boolean {
  const panel = document.querySelector('.flow-detail');
  if (!panel) return false;
  const active = document.activeElement;
  if (active && panel.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return true;
  if (panel.querySelector('.flow-manual, .flow-force, .flow-reassign')) return true;
  return [...panel.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>('textarea, input[type="text"], input:not([type])')].some(x => x.value.trim() !== '');
}

export function App() {
  const [agents, setAgents] = useState<Record<string, AgentInfo>>({});
  const [events, setEvents] = useState<NexusEvent[]>([]);
  const [caps, setCaps] = useState<Capability[]>([]);
  // CLI 安裝精靈(白板 #245):第一次開啟時自動跳出;只在主控台那台電腦的桌面畫面
  const [cliOpen, setCliOpen] = useState(false);
  // 遠端的瀏覽器版沒有這組方法
  const cliAvailable = typeof (window.nexus as { cliSetup?: unknown }).cliSetup === 'function';
  useEffect(() => { void window.nexus.cliSetup?.().then(v => { if (v.firstRun) setCliOpen(true); }).catch(() => {}); }, []);
  const [autopilot, setAutopilot] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  /** 新增節點面板是不是從總管區塊的「+」打開的(新增後指定為總管,也可以直接指定現有節點)。 */
  const [addingChief, setAddingChief] = useState(false);
  const [chiefId, setChiefId] = useState<string | null>(null);
  /** 桌面助手(只有桌面畫面的快照有;瀏覽器版是 null,不顯示設定)。 */
  const [companion, setCompanion] = useState<CompanionView | null>(null);
  /** 主面板節點的排列順序(白板 #180)。 */
  const [nodeOrder, setNodeOrder] = useState<string[]>([]);
  const [call, setCall] = useState<CallView | null>(null);
  const [links, setLinks] = useState<LinkInfo[]>([]);
  // 進行中的會議(主面板的會議室虛擬節點)、打開旁聽的會議室,以及它散會時最後的樣子(顯示「會議已結束」後關閉)
  const [meetings, setMeetings] = useState<MeetingView[]>([]);
  const [roomId, setRoomId] = useState<string | null>(null);
  const [roomEnded, setRoomEnded] = useState<MeetingView | null>(null);
  const roomLast = useRef<MeetingView | null>(null);
  const [dispatches, setDispatches] = useState<DispatchEntry[]>([]);
  const [maxActive, setMaxActive] = useState(4);
  const [quotaStop, setQuotaStop] = useState(0);
  const [quotaResume, setQuotaResume] = useState(false);
  const [idleSleep, setIdleSleep] = useState({ on: false, minutes: 60 });
  // 分鐘數輸入用本地草稿:打字過程不夾限,失焦或按 Enter 才送出(核心會夾到 60 以上)
  const [idleDraft, setIdleDraft] = useState<string | null>(null);
  // 讀欄位當下的值(輸入後馬上離開欄位時 idleDraft 可能還沒更新);和目前設定相同就不送
  const commitIdleDraft = (value: string) => { setIdleDraft(null); const n = Math.round(Number(value)); if (value.trim() !== '' && Number.isFinite(n) && n !== idleSleep.minutes) void window.nexus.setIdleSleep({ minutes: n }); };
  const [tasks, setTasks] = useState<TaskInfo[]>([]);
  const [usage, setUsage] = useState<Partial<Record<Backend, BackendUsage>>>({});
  const [reviewId, setReviewId] = useState<string | null>(null);
  // git 歷史視窗(#247):哪個節點的工作目錄
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [showOld, setShowOld] = useState(false);
  const [showKeys, setShowKeys] = useState(false);
  const [showRemote, setShowRemote] = useState(false);
  const [showView, setShowView] = useState(false);
  const [showLimitHelp, setShowLimitHelp] = useState(false);
  const [showVoice, setShowVoice] = useState(false);
  // 頂部列的「更多」選單:視窗窄的時候,較少用的按鈕收進這裡(寬度夠時這些按鈕直接排在頂部列,見 styles.css)
  const [showMore, setShowMore] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const [observed, setObserved] = useState<Record<string, ObservedSession>>({});
  // 總覽儀表:需要資料庫才算得出來的部分(預算、花費、任務統計)由主行程推送;showDash 是完整內容有沒有展開
  const [dash, setDash] = useState<DashboardData | null>(null);
  const [showDash, setShowDash] = useState(false);
  const [hover, setHover] = useState<{ id: string; x: number; y: number } | null>(null);
  // 協作流程(M4):只有桌面畫面的快照附上 flows;null 表示這個畫面沒有流程功能(遠端或功能沒啟用),不顯示流程的操作
  const [flows, setFlows] = useState<FlowRunView[] | null>(null);
  const [flowOpen, setFlowOpen] = useState<string | null>(null);
  const [flowApply, setFlowApply] = useState(false);
  const [muted, setMutedState] = useState(isMuted());
  // 主面板的節點在六角形裡顯示角色的 Q 版頭像(角色資料夾裡有 avatar 圖檔時);預設開啟,設定會記住
  const [avatarsOn, setAvatarsOn] = useState(() => localStorage.getItem('nexus.avatars') !== '0');
  // 畫面下方的即時紀錄列:預設開啟,設定會記住。關閉時事件照收進 eventsRef(不遺失),但不更新 state、不重繪,打開時再一次補上
  const [logOn, setLogOn] = useState(() => localStorage.getItem('nexus.log') !== '0');
  // 對話視窗(與會議室)左側的立繪:預設開啟,設定會記住。關閉時對話內容佔滿整個寬度
  const [portraitOn, setPortraitOn] = useState(() => localStorage.getItem('nexus.portrait') !== '0');
  const logOnRef = useRef(logOn);
  const eventsRef = useRef<NexusEvent[]>([]);
  const toggleLog = () => {
    const next = !logOn;
    localStorage.setItem('nexus.log', next ? '1' : '0');
    logOnRef.current = next;
    setLogOn(next);
    if (next) setEvents(eventsRef.current);
  };
  const [speaking, setSpeaking] = useState(false);
  // 總任務白板(只有桌面畫面):右側欄停在哪個分頁、大白板有沒有展開
  const sched = useSchedules();
  const board = useBoard(Object.values(agents).filter(a => !a.parentId).map(a => `${a.id}|${a.cwd}`).sort().join(','));
  const [sideTab, setSideTab] = useState<'tasks' | 'board'>('tasks');
  const [boardFull, setBoardFull] = useState(false);
  // 語音播報播之前要用最新的節點狀態確認:授權或提問還在等、故障還沒恢復
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  // 已經處理掉的授權與提問。播報通知可能比節點狀態的更新先到,所以用「是否已處理」判斷,不看畫面上的狀態
  const resolvedRef = useRef(new Set<string>());

  // 語音播報(Phase 2a):主行程判斷什麼時候該念、算好摘要,這裡排隊播放
  useEffect(() => {
    void window.nexus.speechSettings().then(r => setSpeechSystemFallback(r.settings.systemFallback === true)).catch(() => {});
    initSpeech({
      onChange: setSpeaking,
      isPending: n => {
        const a = agentsRef.current[n.agentId];
        if (n.kind === 'approval' || n.kind === 'question') return !resolvedRef.current.has(n.requestId) && (!a || a.state !== 'sleeping');
        // 故障:剛發生的照念;排了一陣子才輪到的,節點已經恢復就不念
        if (n.kind === 'failed' && n.reason !== 'quota' && n.reason !== 'budget' && Date.now() - n.ts > 3000) return !!a && (a.state === 'error' || a.state === 'lost');
        return true;
      },
    });
    return window.nexus.onSpeech(n => enqueueSpeech(n));
  }, []);

  useEffect(() => {
    let alive = true;
    void window.nexus.getSnapshot().then(s => {
      if (!alive) return;
      setAgents(Object.fromEntries(s.agents.map(a => [a.id, a])));
      eventsRef.current = s.events.slice(-MAX_EVENTS);
      if (logOnRef.current) setEvents(eventsRef.current);
      registerCaps(s.capabilities);
      setCaps(s.capabilities);
      setAutopilot(s.autopilot);
      setMaxActive(s.maxActive);
      setQuotaStop(s.quotaStop);
      setQuotaResume(!!s.quotaResume);
      if (s.idleSleep) setIdleSleep(s.idleSleep);
      setChiefId(s.chiefId ?? null);
      setCompanion(s.companion ?? null);
      setNodeOrder(s.nodeOrder ?? []);
      setCall(s.call ?? null);
      setLinks(s.links ?? []);
      setMeetings(s.meetings ?? []);
      setDispatches(s.dispatches ?? []);
      setTasks(s.tasks);
      setUsage(Object.fromEntries(s.usage.map(u => [u.backend, u])));
      setObserved(Object.fromEntries((s.observed ?? []).map(o => [o.sessionId, o])));
      setDash(prev => prev ?? s.dashboard ?? null);
      if (Array.isArray(s.flows)) setFlows(capFlows(s.flows));
    });
    const off = window.nexus.onUpdate(u => {
      if (u.agent) { const a = u.agent; setAgents(prev => ({ ...prev, [a.id]: a })); }
      if (u.removedId) {
        const id = u.removedId;
        setAgents(prev => { const next = { ...prev }; delete next[id]; return next; });
        setSelectedId(cur => (cur === id ? null : cur));
      }
      if (u.event) {
        const e = u.event;
        eventsRef.current = [...eventsRef.current, e].slice(-MAX_EVENTS);
        if (logOnRef.current) setEvents(eventsRef.current);
        if (e.type === 'approval_resolved' || e.type === 'question_resolved') {
          resolvedRef.current.add(e.requestId);
          if (resolvedRef.current.size > 500) resolvedRef.current = new Set([...resolvedRef.current].slice(-200));
        }
        // 提示音只留給待授權與異常
        if (e.type === 'state' && e.state === 'awaiting') chime('ask');
        else if (e.type === 'state' && (e.state === 'error' || e.state === 'lost')) chime('fault');
      }
      if (u.maxActive !== undefined) setMaxActive(u.maxActive);
      if (u.quotaStop !== undefined) setQuotaStop(u.quotaStop);
      if (u.quotaResume !== undefined) setQuotaResume(u.quotaResume);
      if (u.idleSleep) setIdleSleep(u.idleSleep);
      if (u.task) { const t = u.task; setTasks(prev => (prev.some(x => x.id === t.id) ? prev.map(x => (x.id === t.id ? t : x)) : [...prev, t])); }
      if (u.tasks) setTasks(u.tasks);
      if (u.usage) { const x = u.usage; setUsage(prev => ({ ...prev, [x.backend]: x })); }
      if (u.dashboard) setDash(u.dashboard);
      if (u.flow) { const f = u.flow; setFlows(prev => { const list = prev ?? []; return capFlows(list.some(x => x.id === f.id) ? list.map(x => (x.id === f.id ? f : x)) : [f, ...list]); }); }
      if (u.links) setLinks(u.links);
      if (u.meetings) setMeetings(u.meetings);
      if (u.dispatches) setDispatches(u.dispatches);
      if (u.autopilot !== undefined) setAutopilot(u.autopilot);
      if (u.chiefId !== undefined) setChiefId(u.chiefId);
      if (u.capabilities) { registerCaps(u.capabilities); setCaps(u.capabilities); }
      if (u.companion) setCompanion(u.companion);
      if (u.nodeOrder) setNodeOrder(u.nodeOrder);
      if (u.call !== undefined) setCall(u.call);
      if (u.observed) {
        const o = u.observed;
        // 外部節點進入待授權也響一聲;授權要到外部的終端機處理
        setObserved(prev => { if (o.state === 'awaiting' && prev[o.sessionId]?.state !== 'awaiting') chime('ask'); return { ...prev, [o.sessionId]: o }; });
      }
      if (u.observedRemovedId) { const id = u.observedRemovedId; setObserved(prev => { const next = { ...prev }; delete next[id]; return next; }); }
    });
    return () => { alive = false; off(); };
  }, []);

  // 「更多」選單打開時,點選單以外的地方就收起來
  useEffect(() => {
    if (!showMore) return;
    const close = (e: PointerEvent) => { if (!moreRef.current?.contains(e.target as Node)) setShowMore(false); };
    window.addEventListener('pointerdown', close, true);
    return () => window.removeEventListener('pointerdown', close, true);
  }, [showMore]);

  const list = useMemo(() => Object.values(agents), [agents]);
  const observedList = useMemo(() => Object.values(observed).sort((a, b) => a.startedAt - b.startedAt), [observed]);
  // 自我檢查用:依名稱(或 id)打開節點的對話視窗,效果和在主面板上點那個節點相同
  useEffect(() => {
    const dbg = window as unknown as Record<string, unknown>;
    dbg.__nexusSelect = (key: string) => {
      const a = agentsRef.current[key] ?? Object.values(agentsRef.current).find(x => x.name === key) ?? Object.values(agentsRef.current).find(x => x.name.includes(key));
      if (a) setSelectedId(a.id);
      return !!a;
    };
    // 自我檢查用:直接打開某個流程的詳情(任務面板的流程卡可能因為清單太長被收起來)
    dbg.__nexusFlowOpen = (id: string) => { setShowDash(false); setFlowApply(false); setFlowOpen(id); return true; };
    return () => { delete dbg.__nexusSelect; delete dbg.__nexusFlowOpen; };
  }, []);
  // Alt+N 的順序:需要你的排最前面;子節點緊跟在呼叫它的節點後面
  const roster = useMemo(() => {
    const roots = list.filter(a => !a.parentId || !agents[a.parentId]).sort((a, b) => ATTENTION[a.state] - ATTENTION[b.state] || a.createdAt - b.createdAt);
    return roots.flatMap(r => [r, ...list.filter(a => a.parentId === r.id).sort((a, b) => a.createdAt - b.createdAt)]);
  }, [list, agents]);
  const selected = selectedId ? agents[selectedId] ?? null : null;
  // 會議室和節點的對話視窗同時只開一個:打開節點就關掉會議室
  useEffect(() => { if (selectedId) { setRoomId(null); setRoomEnded(null); } }, [selectedId]);
  // 流程的浮動面板會蓋住對話視窗的右半部:打開節點的對話視窗時關掉流程詳情與套用流程對話框
  useEffect(() => { if (selectedId) { setFlowOpen(null); setFlowApply(false); } }, [selectedId]);
  const openRoom = (id: string) => { setSelectedId(null); setRoomEnded(null); setRoomId(id); };
  const liveRoom = roomId ? meetings.find(m => m.id === roomId) ?? null : null;
  if (liveRoom) roomLast.current = liveRoom;
  // 旁聽中的會議散會了:會議室在面板上立刻消失;旁聽視窗留下最後的內容、顯示「會議已結束」,稍後自動關閉
  useEffect(() => {
    if (!roomId || liveRoom || roomEnded) return;
    if (roomLast.current?.id === roomId) setRoomEnded(roomLast.current); else setRoomId(null);
  }, [roomId, liveRoom, roomEnded]);
  useEffect(() => {
    if (!roomEnded) return;
    const t = setTimeout(() => { setRoomId(cur => (cur === roomEnded.id ? null : cur)); setRoomEnded(null); }, 1800);
    return () => clearTimeout(t);
  }, [roomEnded]);
  const room = liveRoom ?? (roomEnded && roomEnded.id === roomId ? roomEnded : null);
  const closeRoom = () => { setRoomId(null); setRoomEnded(null); };
  // 快捷鍵。終端機模式下按鍵都交給原生 CLI,只保留 F1
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F1') { e.preventDefault(); setShowKeys(v => !v); return; }
      const cur = selectedId ? agents[selectedId] ?? null : null;
      if (cur?.terminal) return;
      const k = e.key.toLowerCase();
      if (e.ctrlKey && !e.altKey && !e.shiftKey && k === 'n') { e.preventDefault(); if (fullAccess) setAdding(true); return; }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && k === 'o') { e.preventDefault(); if (fullAccess) setShowOld(true); return; }
      if (e.key === 'Escape' && !reviewId && !historyId && !showOld) {
        // 新增節點的面板開著時,Esc 不要關掉底下的對話視窗或會議室(面板要按「取消」關)
        // 套用流程的對話框開著時 Esc 不關(避免打到一半的主題不見),要按「取消」或 ✕
        if (showMore) setShowMore(false); else if (showKeys) setShowKeys(false); else if (flowApply) return; else if (flowOpen) { if (!flowPanelBusy()) setFlowOpen(null); } else if (showDash) setShowDash(false); else if (adding) return; else if (selectedId) setSelectedId(null); else if (roomId) closeRoom(); else if (boardFull) setBoardFull(false);
        return;
      }
      if (!e.altKey || e.ctrlKey) return;
      if (k === 'n') {
        e.preventDefault();
        const waiting = roster.filter(a => a.state === 'awaiting' || a.state === 'error' || a.state === 'lost');
        if (waiting.length) setSelectedId(waiting[(waiting.findIndex(a => a.id === selectedId) + 1) % waiting.length].id);
      } else if (cur?.pendingApproval && (k === 'a' || k === 's' || k === 'd')) {
        e.preventDefault();
        if (k === 's' && !cur.pendingApproval.canAllowSession) return;
        void window.nexus.respondApproval(cur.id, cur.pendingApproval.requestId, k === 'a' ? 'allow' : k === 's' ? 'allow_session' : 'deny');
      } else if (k === 'i' && cur && (cur.state === 'planning' || cur.state === 'working' || cur.state === 'awaiting')) {
        e.preventDefault();
        void window.nexus.interrupt(cur.id);
      } else if (k === 'w' && selectedId) {
        e.preventDefault();
        setSelectedId(null);
      } else if (k === 'w' && roomId) {
        e.preventDefault();
        closeRoom();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [agents, roster, selectedId, roomId, reviewId, historyId, showOld, showKeys, showMore, showDash, adding, flowApply, flowOpen, boardFull]);
  const reviewTask = reviewId ? tasks.find(t => t.id === reviewId) ?? null : null;
  // 對話視窗的「變更」按鈕:這個節點最近一個有變更資料的任務
  const latestTask = (agentId: string) => tasks.filter(t => t.agentId === agentId && t.changes).sort((a, b) => b.startedAt - a.startedAt)[0]?.id ?? null;
  const needYou = list.filter(a => a.state === 'awaiting' || a.state === 'error' || a.state === 'lost').length + sched.pending;
  // 白板卡片的「任務 ↗」:打開承辦節點的對話視窗
  const openAgent = (id: string) => { if (agentsRef.current[id]) setSelectedId(id); };
  const sideTabs = boardAvailable ? <SideTabs tab={sideTab} onTab={setSideTab} taskCount={tasks.filter(t => t.endedAt === null).length} pending={board.pending} /> : undefined;

  return (
    <ScheduleContext.Provider value={scheduleAvailable ? sched : null}>
    <div className={`shell ${logOn ? '' : 'log-off'} ${portraitOn ? '' : 'portrait-off'}`}>
      {cliOpen && <CliSetup onClose={() => setCliOpen(false)} />}
      <header className="topbar">
        <div className="brand"><img src={appIcon} alt="" aria-hidden />ENTROPY NEXUS</div>
        <div className="caps">
          {caps.map(c => {
            const status = c.simulated ? '模擬' : c.available ? c.version ?? '已連線' : '未安裝';
            // 視窗窄的時候標籤縮成圓點,名稱與狀態改從提示文字看
            return (
              <span key={c.backend} className={`chip ${c.simulated || c.available ? '' : 'off'}`} title={`${backendLabel(c.backend)}:${status}${c.note ? `
${c.note}` : ''}`}>
                <i style={{ background: hex(backendColorNum(c.backend)) }} />
                <span className="chip-text">{backendLabel(c.backend)}</span>
                <em>{status}</em>
              </span>
            );
          })}
        </div>
        <div className="spacer" />
        <span className="stat">節點 <b>{list.filter(a => !a.parentId).length}</b></span>
        <span className={`stat ${needYou ? 'warn' : ''}`}>需要你 <b>{needYou}</b></span>
        <div className="limits need-full">
          <label className="limit" title="同時執行中的節點數上限(1 到 32)。計入規劃中、執行中、等待授權的頂層節點;子代理不計。已達上限時,新送出的指令會排進節點的佇列,有名額時自動送出。按右邊的「?」看完整說明。">
            <span>同時<span className="tb-long">上限</span></span>
            <input type="number" min={1} max={32} value={maxActive} onChange={e => { const n = Number(e.target.value); if (Number.isInteger(n) && n >= 1 && n <= 32) void window.nexus.setMaxActive(n); }} />
          </label>
          <label className="limit" title="某家後台的額度用到這個百分比,就不再對它的節點送出新指令,排隊中的指令會暫停(0 表示不限制)。按右邊的「?」看完整說明。">
            <span>額度<span className="tb-long">上限</span></span>
            <input type="number" min={0} max={100} value={quotaStop} onChange={e => { const n = Number(e.target.value); if (Number.isInteger(n) && n >= 0 && n <= 100) void window.nexus.setQuotaStop(n); }} />%
          </label>
          <button className={`ghost help ${showLimitHelp ? 'on' : ''}`} onClick={() => setShowLimitHelp(v => !v)} title="說明與設定:同時上限、額度上限、閒置休眠" aria-label="說明與設定:同時上限、額度上限、閒置休眠">?</button>
        </div>
        <span className="topbar-sep" aria-hidden />
        {boardAvailable && <button className={`ghost mute bd-top ${boardFull ? 'on' : ''}`} onClick={() => setBoardFull(v => !v)} title={board.pending ? `總任務白板:${board.pending} 項等你處理(待驗收、卡住);按一下展開或收合` : '總任務白板:展開或收合'}>白板{board.pending ? <b className="bd-badge">{board.pending}</b> : null}</button>}
        {scheduleAvailable && <button className={`ghost mute need-full sc-top ${sched.panel ? 'on' : ''}`} onClick={() => (sched.panel ? sched.close() : sched.open())} title={sched.pending ? `排程喚醒:${sched.pending} 筆沒有觸發或錯過,等你處理` : '排程喚醒:設定時間,到時喚醒節點並送出提示'}>排程{sched.pending ? <b className="bd-badge">{sched.pending}</b> : null}</button>}
        <button className={`ghost mute need-full ${showVoice ? 'on' : ''}`} onClick={() => setShowVoice(v => !v)} title="語音:朗讀(語音播報)開關,以及語音輸入(實驗性)的設定">語音</button>
        <button className={`ghost mute need-full ${showRemote ? 'on' : ''}`} onClick={() => setShowRemote(v => !v)} title="遠端:讓手機或另一台電腦的瀏覽器連進來操作,以及觀察在主控台以外執行的 Claude Code">遠端</button>
        {speaking && <button className="ghost mute stop-speak" onClick={() => { stopSpeaking(); setSpeaking(false); }} title="停止目前的朗讀(並清空還沒念的)">停止朗讀</button>}
        {/* 較少用的按鈕:寬度夠時直接排在頂部列;視窗窄的時候收進「更多」選單(同一組按鈕,只是換位置) */}
        <div className={`topbar-more ${showMore ? 'open' : ''}`} ref={moreRef}>
          <button className={`ghost mute more-btn ${showMore || showKeys || showView ? 'on' : ''}`} onClick={() => setShowMore(v => !v)} title="更多:快捷鍵、顯示與提示" aria-label="更多" aria-haspopup="menu" aria-expanded={showMore}>⋯</button>
          <div className="more-items" role="group" aria-label="更多" onClick={e => { if ((e.target as HTMLElement).closest('button')) setShowMore(false); }}>
            <button className={`ghost mute ${showKeys ? 'on' : ''}`} onClick={() => setShowKeys(v => !v)} title="顯示快捷鍵(F1)">快捷鍵</button>
            <button className={`ghost mute ${showView ? 'on' : ''}`} onClick={() => setShowView(v => !v)} title="顯示與提示:節點頭像、立繪、紀錄列、提示音">顯示</button>
            {caps.some(c => c.simulated) && (
              <label className="toggle need-full" title="假資料節點在待命時自動收到指令">
                <input type="checkbox" checked={autopilot} onChange={e => void window.nexus.setAutopilot(e.target.checked)} />
                模擬自動運作
              </label>
            )}
          </div>
        </div>
      </header>

      {flowApply && flows && fullAccess && flowsAvailable && <FlowApply agents={list} onClose={() => setFlowApply(false)} onStarted={id => { setFlowApply(false); setFlowOpen(id); }} />}
      {!flowApply && flowOpen && flows && fullAccess && flowsAvailable && (() => { const r = flows.find(x => x.id === flowOpen); return r ? <FlowDetail key={r.id} run={r} agents={list} onClose={() => setFlowOpen(null)} /> : null; })()}
      {showDash && <DashboardFull dispatches={dispatches} tasks={tasks} agents={list} caps={caps} usage={usage} data={dash} quotaStop={quotaStop} observed={observedList} onClose={() => setShowDash(false)} onSelect={setSelectedId} />}
      {boardAvailable && <BoardDrawer ctl={board} agents={list} onOpenAgent={openAgent} />}
      {scheduleAvailable && sched.panel && <SchedulePanel key={JSON.stringify(sched.panel)} ctl={sched} agents={list} />}
      {showRemote && <RemoteHub onClose={() => setShowRemote(false)} />}
      {showVoice && <VoicePanel onClose={() => setShowVoice(false)} />}
      {showView && (
        <div className="topbar-pop view-pop">
          <div className="remote-head"><b>顯示與提示</b><span className="spacer" /><button className="ghost" onClick={() => setShowView(false)} aria-label="關閉">✕</button></div>
          <div className="pop-row">
            <button className={`ghost mute ${avatarsOn ? 'on' : ''}`} onClick={() => { localStorage.setItem('nexus.avatars', avatarsOn ? '0' : '1'); setAvatarsOn(!avatarsOn); }} title="在節點的六角形裡顯示角色的 Q 版頭像(角色資料夾裡的 avatar.png);關閉時顯示原本的六角形">{avatarsOn ? '頭像 開' : '頭像 關'}</button>
            <span className="remote-note">節點的六角形裡顯示角色的 Q 版頭像;關閉時顯示原本的六角形。</span>
          </div>
          <div className="pop-row">
            <button className={`ghost mute ${portraitOn ? 'on' : ''}`} onClick={() => { localStorage.setItem('nexus.portrait', portraitOn ? '0' : '1'); setPortraitOn(!portraitOn); }} title="對話視窗與會議室左側的角色立繪">{portraitOn ? '立繪 開' : '立繪 關'}</button>
            <span className="remote-note">對話視窗與會議室左側的角色立繪;關閉時對話內容佔滿整個寬度。</span>
          </div>
          <div className="pop-row">
            <button className={`ghost mute ${logOn ? 'on' : ''}`} onClick={toggleLog} title="畫面下方的即時紀錄列(狀態變化、工具開始與結束)">{logOn ? '紀錄列 開' : '紀錄列 關'}</button>
            <span className="remote-note">畫面下方的即時紀錄列;關閉時不佔空間,紀錄照常保存,打開後看得到。</span>
          </div>
          <div className="pop-row">
            <button className={`ghost mute ${muted ? '' : 'on'}`} onClick={() => { setMuted(!muted); setMutedState(!muted); }} title="待授權與異常時的提示音">{muted ? '提示音 關' : '提示音 開'}</button>
            <span className="remote-note">節點進入待授權或異常時響一聲,其他狀態保持安靜。</span>
          </div>
          <p className="remote-note">朗讀(語音播報)的開關在「語音」面板。</p>
        </div>
      )}
      {showLimitHelp && (
        <div className="topbar-pop limit-pop">
          <div className="remote-head"><b>同時上限、額度上限與閒置休眠</b><span className="spacer" /><button className="ghost" onClick={() => setShowLimitHelp(false)} aria-label="關閉">✕</button></div>
          <div className="remote-sub first">同時上限(目前 {maxActive})</div>
          <p className="remote-note">同時「執行中」的節點最多幾個(1 到 32,預設 4),用來避免一次開太多節點把訂閱額度用完。</p>
          <ul className="help-list">
            <li>計入:規劃中、執行中、等待你授權的頂層節點,以及正在送出第一句的節點。子代理不計;待命、休眠、失聯、出錯的節點不計。</li>
            <li>已達上限時,你再對待命的節點送指令,不會送出,而是排進那個節點的佇列(對話裡會出現「已達同時執行上限」),等有節點停下來空出名額時,依排入時間先後自動送出。</li>
            <li>已在執行的節點中途插話不受影響。模擬自動運作的指令達上限時直接略過,不排隊。</li>
          </ul>
          <div className="remote-sub">額度上限(目前 {quotaStop === 0 ? '不限制' : `${quotaStop}%`})</div>
          <p className="remote-note">某家後台的額度用到這個百分比,主控台就不再對那家後台的節點送出新指令。0 表示不限制(範圍 0 到 100)。</p>
          <ul className="help-list">
            <li>看的是該後台各額度視窗(例如每五小時、每週)裡用量最高的一個;依模型分組的額度只看節點使用的模型所屬的那一組;還沒有額度資料的後台不受限制。</li>
            <li>已達上限時:你直接送出的指令不會送出,對話裡顯示錯誤;排隊中的指令留在佇列並暫停,調高上限或等額度重置後,按佇列的「繼續」才會恢復。</li>
            <li>只擋新指令,已經在執行的回合不會被中斷;其他後台不受影響。</li>
          </ul>
          <div className="remote-sub">額度恢復後自動繼續({quotaResume ? '開啟' : '關閉'})</div>
          <p className="remote-note">開啟後,因為額度停下的節點會在額度重置後自動接著做:被額度上限暫停的佇列自動恢復;回合因為後台額度用完而中斷的,自動送一句「接著剛才中斷的工作繼續」。預設關閉。</p>
          <ul className="help-list">
            <li>重置時間讀自各後台回報的額度資料(或錯誤訊息);讀不到時,等額度資料更新顯示已恢復,最晚 5 小時後試一次。重置後再等 2 分鐘才動作。</li>
            <li>只接續你自己交辦、遠端或白板交辦的任務;協作流程、會議、通話、節點互相呼叫的不接。同一家後台一次只放一個節點,並遵守同時執行上限。</li>
            <li>接續的回合又因額度中斷就不再自動重試。你自己送出下一句、按佇列的「繼續」、鎖定休眠或關掉這個開關,都會取消等待;白板項目已經改派或不在卡住狀態時也不接續。</li>
          </ul>
          <label className="limit quota-resume" title="因為額度停下的節點,在額度重置後自動繼續。預設關閉。">
            <input type="checkbox" className="quota-resume-on" checked={quotaResume} onChange={e => void window.nexus.setQuotaResume(e.target.checked)} />
            <span>額度恢復後自動繼續</span>
          </label>
          {companion && window.nexus.setCompanionAllowed && window.nexus.setDesktopAssistant && <>
            <div className="remote-sub">桌面助手({COMPANION_STATE[companion.state]})</div>
            <p className="remote-note">讓 Hoshimi 的桌面角色跟你指定的一個節點對話:桌面上打字或按住說話,節點的回覆顯示在桌面角色的對話視窗並由它念出來。預設關閉。</p>
            <ul className="help-list">
              <li>要同時符合:這裡允許連線、指定了節點、Hoshimi 桌面正在執行而且開著 AI 對話與桌面角色。偵測不到 Hoshimi 桌面要連續 30 秒才停用。</li>
              <li>桌面助手不能同時是總管;節點刪除時自動解除。桌面上不能核准授權,需要核准時請到主控台處理(提示音照常)。</li>
              <li>啟用時主控台寫出只有你的帳號能讀的連線檔(本機資料夾的 companion.json),停用時刪除;每次啟用都換新的權杖。</li>
            </ul>
            <label className="limit companion-allow" title="允許 Hoshimi 的桌面角色連到主控台的桌面助手。預設關閉。">
              <input type="checkbox" className="companion-allowed" checked={companion.allowed} onChange={e => void window.nexus.setCompanionAllowed?.(e.target.checked)?.catch(err => console.error('桌面助手設定失敗', err))} />
              <span>允許桌面角色連線</span>
            </label>
            <label className="limit companion-node" title="桌面上說的話送給這個節點;總管不能當桌面助手。">
              <span>桌面助手</span>
              <select className="companion-node-pick" value={companion.nodeId ?? ''} onChange={e => void window.nexus.setDesktopAssistant?.(e.target.value || null)?.catch(err => console.error('指定桌面助手失敗', err))}>
                <option value="">(未指定)</option>
                {list.filter(a => !a.parentId && a.id !== chiefId).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </label>
            {companion.allowed && !companion.serviceReady && <p className="remote-note warn">節點互相呼叫的工具服務沒有在聆聽,桌面助手無法啟用。</p>}
          </>}
          {cliAvailable && <>
            <div className="remote-sub">AI CLI 的安裝與登入</div>
            <p className="remote-note">檢查三家 CLI 有沒有裝好;沒裝的可以一鍵執行官方安裝腳本,再開視窗自己登入。<button className="ghost cli-open" onClick={() => setCliOpen(true)}>開啟安裝精靈</button></p>
          </>}
          {typeof window.nexus.backendList === 'function' && <BackendsPanel />}
          <AliasPanel />
          {scheduleAvailable && <>
            <div className="remote-sub">排程喚醒({sched.nodesAllowed ? '節點可以自行設定' : '只有你能設定'})</div>
            <p className="remote-note">在頂部的「排程」、節點對話視窗或白板項目詳情設定時間,到時主控台把提示送進節點的佇列(休眠的先喚醒)。額度到上限時等額度恢復後自動觸發;其他原因(鎖定休眠、佇列暫停……)標成「未觸發」,主控台沒開著時到期的標成「錯過」,都不補跑,交給你補觸發或取消。</p>
            <ul className="help-list">
              <li>節點(含總管)用 schedule_act 設定:每個節點最多 3 筆待觸發、至少 10 分鐘後、最遠 7 天;在排程喚醒的回合裡再排下一次最多連續 3 次;全主控台每小時最多觸發 10 次。總管替其他節點設定要開著「總管可以喚醒/休眠節點」。</li>
              <li>排程回合不會改動白板項目的狀態,節點做完仍要自己回報。關聯的白板項目刪除或完成時,排程自動取消。</li>
            </ul>
            <label className="limit schedule-nodes" title="關掉後節點與總管不能用 schedule_act 設定排程;你自己仍可以設定。預設開啟。">
              <input type="checkbox" className="schedule-nodes-on" checked={sched.nodesAllowed} onChange={e => void window.nexus.setScheduleNodes(e.target.checked)} />
              <span>允許節點自行設定排程喚醒</span>
            </label>
          </>}
          <div className="remote-sub">閒置休眠({idleSleep.on ? `開啟,待命超過 ${idleSleep.minutes} 分鐘` : '關閉'})</div>
          <p className="remote-note">開啟後,待命超過門檻(分鐘,至少 60)的節點自動休眠,省下常駐的行程。總管、通話或開會中、有排隊指令、等授權、有進行中的節點互相呼叫、終端機模式、被鎖定休眠的節點不會;白板派工會自動喚醒休眠的節點。預設關閉。</p>
          <label className="limit idle-sleep" title="開啟後,待命超過這段時間(分鐘,至少 60)的節點會自動休眠;總管、通話或開會中、有排隊指令、等授權、終端機模式、被鎖定休眠的節點不會。白板派工會自動喚醒休眠的節點。預設關閉。">
            <input type="checkbox" className="idle-sleep-on" checked={idleSleep.on} onChange={e => void window.nexus.setIdleSleep({ on: e.target.checked })} />
            <span>閒置休眠</span>
            <input type="number" className="idle-sleep-min" min={60} step={10} value={idleDraft ?? idleSleep.minutes} disabled={!idleSleep.on} onChange={e => setIdleDraft(e.target.value)} onBlur={e => commitIdleDraft(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); else if (e.key === 'Escape') setIdleDraft(null); }} />分
          </label>
        </div>
      )}
      {showKeys && (
        <div className="keys">
          <b>快捷鍵</b>
          <div><span>跳到下一個需要你的節點</span><kbd>Alt+N</kbd></div>
          <div><span>允許</span><kbd>Alt+A</kbd></div>
          <div><span>本次 session 都允許</span><kbd>Alt+S</kbd></div>
          <div><span>拒絕</span><kbd>Alt+D</kbd></div>
          <div><span>中斷</span><kbd>Alt+I</kbd></div>
          <div><span>關閉對話視窗</span><kbd>Esc</kbd> <kbd>Alt+W</kbd></div>
          <div><span>對話視窗展開到滿 / 還原</span><kbd>Alt+F</kbd></div>
          <div><span>輸入框展開 / 收回(展開時 Ctrl+Enter 送出)</span><kbd>Alt+E</kbd></div>
          <div><span>新增節點</span><kbd>Ctrl+N</kbd></div>
          <div><span>開啟舊 session</span><kbd>Ctrl+O</kbd></div>
          <div><span>送出指令 / 換行</span><kbd>Enter</kbd> <kbd>Shift+Enter</kbd></div>
          <div><span>排進佇列(回合完成後自動送出)</span><kbd>Alt+Enter</kbd></div>
          <div><span>顯示這張表</span><kbd>F1</kbd></div>
        </div>
      )}
      <main className={`stage ${selected || room ? 'dim' : ''}`}>
        <Board agents={call ? list.map(a => (a.id === call.agentId && a.state !== 'awaiting' && a.state !== 'error' ? { ...a, detail: `通話中(${call.deviceName})` } : a)) : list} selectedId={selectedId} avatars={avatarsOn} chiefId={chiefId} order={nodeOrder} canReorder={fullAccess} links={links} meetings={meetings} roomId={room ? room.id : null} onRoom={openRoom} onSelect={setSelectedId} onHover={setHover} onAddChief={() => { if (fullAccess) { setAdding(true); setAddingChief(true); } }} />
        {boardAvailable && boardFull && <BoardFull ctl={board} agents={list} onClose={() => setBoardFull(false)} onOpenAgent={openAgent} />}
        {hover && agents[hover.id] && <HoverCard agent={agents[hover.id]} usage={usage[agents[hover.id].backend]} x={hover.x} y={hover.y} />}
        {selected && <Dialog key={selected.id} agent={selected} cap={caps.find(c => c.backend === selected.backend)} parentName={selected.parentId ? agents[selected.parentId]?.name ?? '' : ''} reviewTaskId={latestTask(selected.id)} onReview={setReviewId} onHistory={typeof window.nexus.gitHistory === 'function' ? () => setHistoryId(selected.id) : undefined} onClose={() => setSelectedId(null)} onOpen={setSelectedId} isChief={selected.id === chiefId} desktop={companion && companion.allowed && companion.nodeId === selected.id ? { active: companion.active } : null} call={call && call.agentId === selected.id ? call : null} />}
        {room && !selected && <MeetingDialog key={room.id} meeting={room} agents={agents} ended={roomEnded?.id === room.id} onClose={closeRoom} />}
        {reviewTask && <Review key={reviewTask.id} task={reviewTask} agents={list} onClose={() => setReviewId(null)} />}
        {historyId && agents[historyId] && <History key={historyId} agent={agents[historyId]} onClose={() => setHistoryId(null)} />}
        {showOld && <OldSessions onOpened={id => { setShowOld(false); setSelectedId(id); }} onClose={() => setShowOld(false)} />}
      </main>

      {/* 右側欄:最上面是常駐的總覽儀表(原本節點清單的位置),下面是任務面板與新增節點 */}
      <aside className="sidebar">
        <Dashboard agents={list} caps={caps} usage={usage} data={dash} quotaStop={quotaStop} observed={observedList} selectedId={selectedId} open={showDash} onToggle={() => { setShowDash(v => !v); setFlowOpen(null); setFlowApply(false); }} onSelect={setSelectedId} />
        {!adding && sideTab === 'board' && sideTabs && <BoardSide ctl={board} agents={list} tabs={sideTabs} onExpand={() => setBoardFull(true)} onOpenAgent={openAgent} />}
        {!adding && (sideTab === 'tasks' || !sideTabs) && <TaskPanel tabs={sideTabs} tasks={tasks} chiefId={chiefId} agents={agents} selectedId={selectedId} onSelect={setSelectedId} onReview={setReviewId}
          flows={fullAccess && flowsAvailable ? flows : null} onOpenFlow={id => { setSelectedId(null); setShowDash(false); setFlowApply(false); setFlowOpen(id); }} onApplyFlow={() => { setSelectedId(null); setShowDash(false); setFlowOpen(null); setFlowApply(true); }} />}
        {adding ? <AddNode key={addingChief ? 'chief' : 'node'} caps={caps} agents={list} chief={addingChief} onDone={() => { setAdding(false); setAddingChief(false); }} /> : (
          <div className="add-row">
            <button className="add need-full" onClick={() => setAdding(true)}>+ 新增節點</button>
            <button className="add old need-full" onClick={() => setShowOld(true)} title="接回終止過的節點,或三家 CLI 留在這台電腦上的舊對話">開啟舊 session</button>
          </div>
        )}
      </aside>

      {logOn && <footer className="log">
        {events.slice(-5).map(e => (
          <div key={e.seq} className={`log-line t-${e.type}`}>
            <time>{new Date(e.ts).toLocaleTimeString('zh-TW', { hour12: false })}</time>
            <b>{agents[e.agentId]?.name ?? '已移除'}</b>
            <span>{describe(e)}</span>
          </div>
        ))}
      </footer>}
    </div>
    </ScheduleContext.Provider>
  );
}

function describe(e: NexusEvent): string {
  switch (e.type) {
    case 'state': return `狀態 → ${STATE_LABEL[e.state]}${e.detail ? `(${e.detail})` : ''}`;
    case 'message': return `${e.role === 'user' ? '指令' : '回覆'}:${e.text.replace(/\s+/g, ' ').slice(0, 160)}`;
    case 'tool': return `工具${e.phase === 'start' ? '開始' : '結束'}:${e.name} · ${e.summary}`;
    case 'approval_request': return `請求授權:${e.tool} · ${e.summary}`;
    case 'approval_resolved': return `授權結果:${e.decision === 'deny' ? '拒絕' : '允許'}`;
    case 'session': return `session ${e.sessionId}`;
    case 'usage': return '用量更新';
    case 'note': return e.text;
    case 'image': return `圖片:${e.caption || e.path}`;
    case 'delta': return '';
    case 'question': return `提問:${e.questions[0]?.question ?? ''}`;
    case 'question_resolved': return e.answers ? `已回答:${Object.values(e.answers).flat().join('、')}` : '略過提問';
    case 'plan': return `更新計畫:${e.steps.filter(s => s.status === 'done').length}/${e.steps.length} 個步驟完成`;
    case 'subagent': return e.phase === 'start' ? `啟動子代理:${e.name}` : `子代理結束:${e.name}${e.failed ? '(失敗)' : ''}`;
    case 'error': return `錯誤:${e.message}`;
  }
}

/** PixiJS 主面板的 React 外殼。 */
/** 存節點順序(白板 #180);存不進去(例如權限不足)時把畫面改回主行程的順序。 */
function saveOrder(ids: string[], revert?: () => void): void {
  void window.nexus.setNodeOrder(ids).catch(e => { console.error('節點順序存不進去', e); revert?.(); });
}

function Board({ agents, selectedId, avatars, chiefId, order, canReorder, links, meetings, roomId, onRoom, onSelect, onHover, onAddChief }: { agents: AgentInfo[]; selectedId: string | null; avatars: boolean; chiefId: string | null; order: string[]; canReorder: boolean; links: LinkInfo[]; meetings: MeetingView[]; roomId: string | null; onRoom: (meetingId: string) => void; onSelect: (id: string | null) => void; onHover: (h: { id: string; x: number; y: number } | null) => void; onAddChief: () => void }) {
  const hoverRef = useRef(onHover);
  hoverRef.current = onHover;
  const addChiefRef = useRef(onAddChief);
  addChiefRef.current = onAddChief;
  const roomRef = useRef(onRoom);
  roomRef.current = onRoom;
  const latestRooms = useRef({ meetings, roomId });
  latestRooms.current = { meetings, roomId };
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<BoardScene | null>(null);
  const latest = useRef({ agents, selectedId, avatars, chiefId });
  const latestOrder = useRef({ order, canReorder });
  latestOrder.current = { order, canReorder };
  const latestLinks = useRef(links);
  latestLinks.current = links;
  latest.current = { agents, selectedId, avatars, chiefId };
  // 區塊排不下時「另外 N 個」的清單:點面板上的標記打開,列出被收起來的節點
  const [more, setMore] = useState<BoardMore | null>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!more) return;
    const close = () => scene.current?.closeMore();
    // 點清單和面板以外的地方、或按 Esc 就關掉(面板上的點擊由面板自己處理)
    const onDown = (e: PointerEvent) => { if (e.target instanceof Node && !moreRef.current?.contains(e.target) && !host.current?.contains(e.target)) close(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('pointerdown', onDown, true); document.removeEventListener('keydown', onKey, true); };
  }, [more !== null]);

  useEffect(() => {
    let dead = false;
    const s = new BoardScene(id => { s.closeMore(); onSelect(id); }, h => hoverRef.current(h), () => addChiefRef.current(), setMore, id => roomRef.current(id), ids => saveOrder(ids, () => s.setOrder(latestOrder.current.order, true)));
    void s.init(host.current!).then(() => {
      if (dead) { s.destroy(); return; }
      scene.current = s;
      s.setOrder(latestOrder.current.order);
      s.setReorder(latestOrder.current.canReorder);
      s.setAvatars(latest.current.avatars);
      s.setLinks(latestLinks.current);
      s.setMeetings(latestRooms.current.meetings, latestRooms.current.roomId);
      s.sync(latest.current.agents, latest.current.selectedId, latest.current.chiefId);
    });
    return () => { dead = true; scene.current?.destroy(); scene.current = null; };
  }, [onSelect]);

  useEffect(() => { scene.current?.sync(agents, selectedId, chiefId); }, [agents, selectedId, chiefId]);
  useEffect(() => { scene.current?.setAvatars(avatars); }, [avatars]);
  useEffect(() => { scene.current?.setOrder(order); }, [order]);
  useEffect(() => { scene.current?.setReorder(canReorder); }, [canReorder]);
  useEffect(() => { scene.current?.setLinks(links); }, [links]);
  useEffect(() => { scene.current?.setMeetings(meetings, roomId); }, [meetings, roomId]);

  // 「另外 N 個」清單裡的「移到最前面」(白板 #180)
  const toFront = (id: string) => scene.current?.moveToFront(id);

  // 清單放在標記的上方或下方(看哪邊空間大),不超出面板
  const box = host.current?.parentElement;
  const zoneName = more ? ZONE_TITLE[more.zone].split(' ')[0] : '';
  const moreStyle = (() => {
    if (!more || !box) return undefined;
    const W = box.clientWidth, H = box.clientHeight, width = Math.min(232, W - 16);
    const top = more.y - 34 * more.zoom, bottom = more.y + 64 * more.zoom;
    const left = Math.max(8, Math.min(more.x - width / 2, W - width - 8));
    return H - bottom >= top
      ? { left, width, top: bottom + 4, maxHeight: Math.max(96, Math.min(360, H - bottom - 12)) }
      : { left, width, bottom: `calc(100% - ${Math.round(top - 4)}px)`, maxHeight: Math.max(96, Math.min(360, top - 12)) };
  })();
  return (
    <>
      <div className="board" ref={host} />
      {more && moreStyle && (
        <div className="board-more" ref={moreRef} style={moreStyle} role="dialog" aria-label={`${zoneName}區塊的其他節點`}>
          <div className="bm-head">
            <b>{zoneName}</b><span>另外 {more.ids.length + more.rooms.length} 個</span>
            <button className="ghost" aria-label="關閉清單" onClick={() => scene.current?.closeMore()}>×</button>
          </div>
          <div className="bm-list">
            {more.rooms.map(id => meetings.find(m => m.id === id)).filter((m): m is MeetingView => !!m).map(m => (
              <button key={m.id} className="bm-row bm-room" onClick={() => { scene.current?.closeMore(); onRoom(m.id); }} title={`旁聽會議「${m.topic}」`}>
                <i />
                <span className="bm-name">會議室 · {m.topic}</span>
                <span className="bm-state">{m.round > 0 ? `第 ${m.round}/${m.rounds} 輪` : '開場'}</span>
              </button>
            ))}
            {more.ids.map(id => agents.find(a => a.id === id)).filter((a): a is AgentInfo => !!a).map(a => (
              <div key={a.id} className="bm-item">
                <button className={`bm-row s-${a.state}`} onClick={() => { scene.current?.closeMore(); onSelect(a.id); }} title={`打開「${a.name}」的對話視窗`}>
                  <i style={{ background: hex(backendColorNum(a.backend)) }} />
                  <span className="bm-name">{a.parentId ? '↳ ' : ''}{a.name}</span>
                  <span className="bm-state">{a.detail || STATE_LABEL[a.state]}</span>
                </button>
                {canReorder && !a.parentId && (
                  <button className="ghost bm-front" onClick={() => toFront(a.id)} title={`把「${a.name}」移到最前面:在每個區塊都排在最前面,不會再被收進「另外 N 個」`} aria-label={`把「${a.name}」移到最前面`}>⤒</button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

function AddNode({ caps, agents, chief = false, onDone }: { caps: Capability[]; agents: AgentInfo[]; chief?: boolean; onDone: () => void }) {
  // 總管的預設建議(tests/chief-real 的實測:Claude Code 的 sonnet 最快、回覆最精簡):有就預選,沒有就照一般節點
  const chiefClaude = chief ? caps.find(c => c.backend === 'claude' && c.available) : undefined;
  const firstUsable = chiefClaude?.backend ?? caps.find(c => c.available)?.backend ?? 'claude';
  const [name, setName] = useState('');
  const [character, setCharacter] = useState('');
  const [characters, setCharacters] = useState<string[]>([]);
  // 每次打開面板都重新讀取立繪資料夾,剛放進去的角色馬上選得到
  useEffect(() => { void window.nexus.getSnapshot().then(s => setCharacters(s.characters)); }, []);
  const [backend, setBackend] = useState<Backend>(firstUsable);
  const [cwd, setCwd] = useState('');
  const [mode, setMode] = useState<PermissionMode>('ask');
  const [model, setModel] = useState(chiefClaude?.models.includes('sonnet') ? 'sonnet' : '');
  const [isolate, setIsolate] = useState(false);
  const [dir, setDir] = useState<DirInfo | null>(null);
  // 資料夾改變後查一下它是不是 git 版本庫,決定能不能用獨立工作區
  useEffect(() => {
    if (!cwd.trim()) { setDir(null); setIsolate(false); return; }
    let alive = true;
    const t = setTimeout(() => { void window.nexus.inspectDir(cwd.trim()).then(d => { if (alive) { setDir(d); if (!d.isRepo || !d.hasCommit) setIsolate(false); } }); }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [cwd]);
  const [error, setError] = useState('');
  // 名稱對得上封存的記憶時問要不要接回(刪除節點時歸檔的工作履歷)。只比對節點名稱:角色可以被好幾個節點共用,
  // 舊節點剛好以角色命名時會把不相干的新節點配上(2026-11-24 新開的「可用的CLAUDE」因為角色是 claude 被接上舊 claude 的封存)
  const [archive, setArchive] = useState<{ path: string; date: string; name: string } | null>(null);
  const [attach, setAttach] = useState(true);
  useEffect(() => {
    let alive = true;
    const names = [name.trim()].filter(Boolean);
    if (!names.length) { setArchive(null); return; }
    const t = setTimeout(() => { void window.nexus.findMemoryArchive(names).then(r => { if (alive) setArchive(r); }).catch(() => { if (alive) setArchive(null); }); }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [name]);
  // 同名的已終止節點(2.0 白板 #240):可以選「延續這個角色」(沿用節點 ID)或「開新角色」(預設，和以前一樣)
  const [prevNodes, setPrevNodes] = useState<ContinuableNode[]>([]);
  const [continueId, setContinueId] = useState('');
  useEffect(() => {
    let alive = true;
    const n = name.trim();
    if (!n) { setPrevNodes([]); setContinueId(''); return; }
    const t = setTimeout(() => { void window.nexus.findContinuable(n).then(r => { if (alive) { setPrevNodes(r); setContinueId(id => (r.some(p => p.id === id) ? id : '')); } }).catch(() => { if (alive) { setPrevNodes([]); setContinueId(''); } }); }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [name]);
  const cap = caps.find(c => c.backend === backend);
  // 同一個資料夾已有節點時提醒:它們會互相覆寫,變更檢視也分不出是誰改的
  const norm = (p: string) => p.trim().replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
  const sameDir = cwd.trim() ? agents.filter(a => !a.parentId && norm(a.cwd) === norm(cwd)) : [];
  const create = async () => {
    try {
      const made = await window.nexus.createAgent({ isolate, name, character, model, backend, cwd, permissionMode: mode, ...(chief ? { chief: true } : {}), ...(continueId ? { continueFrom: continueId } : {}) });
      // 接回封存的記憶失敗不影響節點建立;延續角色時側寫本來就是同一份，不必接回
      if (archive && attach && !continueId) await window.nexus.attachMemoryArchive(made.id, archive.path).catch(() => null);
      onDone();
    } catch (e) {
      setError(String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
  };
  const pickChief = async (id: string) => {
    try { await window.nexus.setChief(id); onDone(); } catch (e) { setError(String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
  };
  const candidates = agents.filter(a => !a.parentId);
  return (
    <div className={`addform ${chief ? 'chief' : ''}`}>
      <div className="panel-title">{chief ? '指定總管節點' : '新增節點'}</div>
      {/* 欄位放在自己的捲動區;標題、錯誤訊息和「取消、新增」固定在外面,視窗再矮也按得到 */}
      <div className="addform-body">
      {chief && <>
        <p className="note">總管負責接收你交代的事(可以在它的對話視窗用語音說),判斷交給哪個節點,再用節點互相呼叫分派出去。建議用「每次詢問」模式:每次分派前會先問你。</p>
        <p className="note">預設建議:Claude Code 搭配 sonnet 模型。實測(tests/chief-real)它是反應最快、回覆最精簡的組合,適合只負責判斷與分派的總管;已為你預選,可以自行更換。</p>
        {candidates.length > 0 && <div className="chief-pick">
          <span className="note">直接指定現有節點:</span>
          {candidates.map(a => <button key={a.id} onClick={() => void pickChief(a.id)} title={`${backendLabel(a.backend)}${a.model ? ` · ${a.model}` : ''}`}>{a.name}</button>)}
        </div>}
        <div className="note">或新增一個節點當總管:</div>
      </>}
      <label>名稱<input value={name} onChange={e => setName(e.target.value)} placeholder="例如 Sirius" autoFocus /></label>
      <label>角色
        <span className="pick">
          <select value={character} onChange={e => setCharacter(e.target.value)}>
            <option value="">預設([REDACTED])</option>
            {characters.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <button onClick={() => void window.nexus.openPortraitsFolder()} title="開啟立繪資料夾,放入自己的角色圖檔">資料夾</button>
        </span>
        {characters.length === 0 && <span className="note">還沒有自訂立繪。按「資料夾」看放置方式。</span>}
      </label>
      {character && <PersonaEditor character={character} />}
      {prevNodes.length > 0 && <div className="addform-continue">
        <span className="note">之前有叫「{prevNodes[0].name}」的節點，已終止。要延續它，還是開一個新角色?</span>
        {prevNodes.map(p => <label key={p.id} className="check" title={`節點 ID ${p.id}`}>
          <span><input type="radio" name="addform-continue" checked={continueId === p.id} onChange={() => setContinueId(p.id)} /> 延續這個角色({backendLabel(p.backend)},{new Date(p.removedAt).toLocaleDateString()} 終止):沿用原本的節點 ID,統計、側寫與經歷接著累計;對話是新的一段</span>
        </label>)}
        <label className="check">
          <span><input type="radio" name="addform-continue" checked={!continueId} onChange={() => setContinueId('')} /> 開新角色：新的節點 ID</span>
        </label>
      </div>}
      {archive && !continueId && <label className="check addform-archive" title="封存是刪除節點時存進記憶庫的工作履歷">
        <span><input type="checkbox" checked={attach} onChange={e => setAttach(e.target.checked)} /> 找到之前也叫「{archive.name}」的節點的封存記憶({archive.date}),要接回嗎?</span>
        <span className="note">接回後,那個舊節點封存裡的特長與解決問題的流程會複製進新節點的側寫。不是同一個節點延續下來的話,請取消勾選。</span>
      </label>}
      <label>後台 CLI
        <select value={backend} onChange={e => { setBackend(e.target.value as Backend); setModel(''); }}>
          {caps.map(c => (
            <option key={c.backend} value={c.backend} disabled={!c.available}>
              {backendLabel(c.backend)}{c.simulated ? '(模擬)' : c.available ? '' : '(無法使用)'}
            </option>
          ))}
        </select>
        {cap && <span className="note">{cap.note}</span>}
      </label>
      {backend === 'antigravity' && <AgyAllowEditor />}
      <label>模型
        <input list="model-options" value={model} onChange={e => setModel(e.target.value)} placeholder="預設(使用 CLI 的設定)" />
        <datalist id="model-options">{(cap?.models ?? []).map(m => <option key={m} value={m} />)}</datalist>
        <span className="note">留空用 CLI 的預設;可從清單選或自行輸入模型代號。</span>
      </label>
      <label>工作目錄
        <span className="pick">
          <input value={cwd} onChange={e => setCwd(e.target.value)} placeholder="選擇資料夾" />
          <button onClick={async () => { const d = await window.nexus.pickDirectory(); if (d) setCwd(d); }}>瀏覽</button>
        </span>
      </label>
      <label className="check" title="每個節點在自己的 git worktree 與分支上工作,互不覆寫">
        <span><input type="checkbox" checked={isolate} disabled={!dir?.isRepo || !dir.hasCommit} onChange={e => setIsolate(e.target.checked)} /> 獨立工作區(git worktree)</span>
        <span className="note">{!cwd.trim() ? '先選工作目錄。' : !dir ? '檢查資料夾中…' : !dir.exists ? '資料夾不存在。' : !dir.isRepo ? '這個資料夾不是 git 版本庫,無法使用。' : !dir.hasCommit ? '版本庫還沒有任何提交,無法使用。' : isolate ? `會從 ${dir.branch} 建立新分支,在另一個資料夾工作。新的工作區只有已提交的檔案,沒有 node_modules 與 .env。` : `目前分支 ${dir.branch}。勾選後節點不會直接改這個資料夾。`}</span>
      </label>
      {sameDir.length > 0 && !isolate && <div className="form-warn">這個資料夾已有節點「{sameDir.map(a => a.name).join('、')}」。多個節點同時修改同一個資料夾會互相覆寫,變更檢視也會混在一起。</div>}
      {cap?.approvals === false
        ? (
          <label>呼叫節點與開會
            <select value={mode} onChange={e => setMode(e.target.value as PermissionMode)}>
              <option value="ask">每次詢問</option>
              <option value="auto">自動(不先問你)</option>
            </select>
            <span className="note warn">這個後台不支援在視窗內授權:它自己的動作照「允許的工具」白名單,其餘自動拒絕。這裡只決定它呼叫其他節點或召開會議前要不要先問你。</span>
            {chief && mode === 'auto' && <span className="note warn">總管會在不問你的情況下,把工作交給其他節點執行。建議維持「每次詢問」,分派前先由你確認。</span>}
          </label>
        )
        : (
          <label>權限模式
            <select value={mode} onChange={e => setMode(e.target.value as PermissionMode)}>
              <option value="ask">每次詢問</option>
              <option value="auto">自動執行</option>
            </select>
            {mode === 'auto' && <span className="note warn">修改檔案與一般指令不會再詢問,只有判斷為有風險或超出工作目錄的動作才會擋下或詢問。節點上會標示 AUTO。</span>}
            {chief && mode === 'auto' && <span className="note warn">總管會在不問你的情況下,把工作交給其他節點執行。建議維持「每次詢問」,分派前先由你確認。</span>}
          </label>
        )}
      </div>
      {error && <div className="form-error">{error}</div>}
      <div className="addform-actions">
        <button onClick={onDone}>取消</button>
        <button className="primary" disabled={!name.trim() || !cwd.trim() || !cap?.available} onClick={() => void create()}>{chief ? '新增並指定為總管' : '新增'}</button>
      </div>
    </div>
  );
}
