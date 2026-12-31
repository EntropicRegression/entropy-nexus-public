import { useEffect, useMemo, useRef, useState } from 'react';
import {
  backendLabel, STATE_LABEL, systemVoiceAllowed, type AgentInfo, type AgentState, type Backend, type BackendUsage, type CallView, type Capability, type ContinuableNode, type CompanionView, type DirInfo, type DispatchEntry, type LinkInfo, type MeetingView, type NexusEvent, type ObservedSession, type PermissionMode, type TaskInfo,
} from '../../shared/types';
import { CliSetup } from './CliSetup';
import { SettingsDrawer, TopbarHelp, type SettingsTab } from './Settings';
import type { DashboardData } from '../../shared/dashboard';
import type { FlowRunView } from '../../shared/flow';
import { Base } from './Base';
import { warningText } from '../../shared/dashboard';
import { compactWindows, Dashboard, DashboardFull, leftPct, usedLevel, useWarnings, winTitle } from './Dashboard';
import { Echelon } from './Echelon';
import { needsYou, useClock, type Page } from './pages';
import { HoverCard } from './Hover';
import { VoiceQuick } from './Voice';
import { OldSessions } from './OldSessions';
import { PersonaEditor } from './PersonaEditor';
import { RemoteQuick } from './Remote';
import { Review } from './Review';
import { History } from './History';
import { TaskPanel } from './Tasks';
import { FlowApply, FlowDetail } from './Flow';
import { Dialog, MeetingDialog } from './Dialog';
import { AgyAllowEditor } from './AgyAllow';
import { BoardDrawer, BoardFull, BoardSide, SideTabs, boardAvailable, useBoard } from './TaskBoard';
import { scheduleTime } from '../../shared/schedule';
import { quotaWarnPercent } from '../../shared/dashboard';
import { ScheduleContext, SchedulePanel, scheduleAvailable, useSchedules } from './Schedule';
import { BoardScene, type BoardMore } from './board';
import { Icon } from './Icons';
import { chime, enqueueSpeech, initSpeech, isMuted, setMuted, setSpeechSystemFallback, stopSpeaking } from './sound';
import { backendColorNum, registerCaps, ZONE_TITLE, hex } from './theme';
import { setPortraitMode, usePortraitMode } from './portrait-mode';
import { nextPortraitMode } from '../../shared/l2d';
import appIcon from './assets/icon-64.png';

const MAX_EVENTS = 80;
// Alt+N 依序跳到需要你的節點:待授權的排最前面
const ATTENTION: Record<AgentState, number> = { awaiting: 0, error: 1, lost: 1, working: 2, planning: 2, idle: 3, sleeping: 4 };

type Drawer = 'overview' | 'tasks' | null;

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
  const [tasks, setTasks] = useState<TaskInfo[]>([]);
  const [usage, setUsage] = useState<Partial<Record<Backend, BackendUsage>>>({});
  const [reviewId, setReviewId] = useState<string | null>(null);
  // git 歷史視窗(#247):哪個節點的工作目錄
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [showOld, setShowOld] = useState(false);
  const [showKeys, setShowKeys] = useState(false);
  // 頂部列的浮動面板(白板 #251):「語音」「遠端」的快速面板、「?」說明,同時只開一個;「設定」抽屜記得上次的分頁
  const [topPop, setTopPop] = useState<'voice' | 'remote' | 'help' | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const lastTab = useRef<SettingsTab>('display');
  const openSettings = (tab: SettingsTab) => { lastTab.current = tab; setTopPop(null); setSettingsTab(tab); };
  // 快速面板蓋在設定抽屜上面,不關抽屜(抽屜裡打到一半的內容留著)
  const togglePop = (pop: 'voice' | 'remote' | 'help') => setTopPop(cur => (cur === pop ? null : pop));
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
  // 主面板的節點在卡片上顯示角色的 Q 版頭像(角色資料夾裡有 avatar 圖檔時);預設開啟,設定會記住
  const [avatarsOn, setAvatarsOn] = useState(() => localStorage.getItem('nexus.avatars') !== '0');
  // 畫面下方的即時紀錄列:預設開啟,設定會記住。關閉時事件照收進 eventsRef(不遺失),但不更新 state、不重繪,打開時再一次補上
  const [logOn, setLogOn] = useState(() => localStorage.getItem('nexus.log') !== '0');
  // 對話視窗(與會議室)左側的立繪:關/靜態/動態(自動),預設動態,設定會記住(portrait-mode.ts)。關閉時對話內容佔滿整個寬度
  const portraitMode = usePortraitMode();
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
  // 中央的頁面(白板 #279):基地、編隊、地圖、白板。白板記得是從哪一頁打開的,收合時回到那一頁
  const [page, setPage] = useState<Page>('base');
  const boardFrom = useRef<Page>('base');
  const boardFull = page === 'board';
  const setBoardFull = (v: boolean) => { if (v === boardFull) return; if (v) boardFrom.current = page; setPage(v ? 'board' : boardFrom.current); };
  // 右側抽屜:總覽(額度、預算、狀態)或任務;預設收合,會記住。推開中央畫面而不是蓋住它
  const [drawer, setDrawerState] = useState<Drawer>(() => { const v = localStorage.getItem('nexus.drawer'); return v === 'overview' || v === 'tasks' ? v : null; });
  const setDrawer = (d: Drawer) => { setDrawerState(d); if (d) localStorage.setItem('nexus.drawer', d); else localStorage.removeItem('nexus.drawer'); };
  // 底部紀錄:平常只有最新一行,點開看全部
  const [logOpen, setLogOpen] = useState(false);
  // 語音播報播之前要用最新的節點狀態確認:授權或提問還在等、故障還沒恢復
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  // 已經處理掉的授權與提問。播報通知可能比節點狀態的更新先到,所以用「是否已處理」判斷,不看畫面上的狀態
  const resolvedRef = useRef(new Set<string>());

  // 語音播報(Phase 2a):主行程判斷什麼時候該念、算好摘要,這裡排隊播放
  useEffect(() => {
    void window.nexus.speechSettings().then(r => setSpeechSystemFallback(systemVoiceAllowed(r.settings))).catch(() => {});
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

  // 頂部的快速面板(語音、遠端、說明)打開時,點它們以外的地方就收起來(打開它們的頂部按鈕、「?」說明與選單不算外面)。
  // 這些面板沒有文字欄位,收起來不會丟掉打到一半的內容。設定抽屜不因點外面而關(和原本的設定面板一樣),只用 ✕、⚙、上限膠囊或 Esc 關
  const quickOpen = topPop !== null;
  useEffect(() => {
    if (!quickOpen) return;
    const close = (e: PointerEvent) => {
      if (e.target instanceof Element && e.target.closest('.quick-pop, .topbar-help, [data-top-toggle], .help-pop, .float-menu')) return;
      setTopPop(null);
    };
    window.addEventListener('pointerdown', close, true);
    return () => window.removeEventListener('pointerdown', close, true);
  }, [quickOpen]);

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
    // 自我檢查用:切換頁面、開關右側抽屜
    dbg.__nexusPage = (p: Page) => { setPage(p); return true; };
    dbg.__nexusDrawer = (d: Drawer) => { setDrawer(d); return true; };
    // 自我檢查用:直接打開某個流程的詳情(任務面板的流程卡可能因為清單太長被收起來)
    dbg.__nexusFlowOpen = (id: string) => { setShowDash(false); setFlowApply(false); setFlowOpen(id); return true; };
    return () => { delete dbg.__nexusPage; delete dbg.__nexusDrawer; delete dbg.__nexusSelect; delete dbg.__nexusFlowOpen; };
  }, []);
  // Alt+N 的順序:需要你的排最前面;子節點緊跟在呼叫它的節點後面
  const roster = useMemo(() => {
    const roots = list.filter(a => !a.parentId || !agents[a.parentId]).sort((a, b) => ATTENTION[a.state] - ATTENTION[b.state] || a.createdAt - b.createdAt);
    return roots.flatMap(r => [r, ...list.filter(a => a.parentId === r.id).sort((a, b) => a.createdAt - b.createdAt)]);
  }, [list, agents]);
  const warnings = useWarnings(list, usage, dash, quotaStop);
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
  // 跳到下一個需要你的節點(Alt+N 與頂部的警示);沒有時回傳 false
  const waitingNodes = roster.filter(needsYou);
  const nextWaiting = () => { if (waitingNodes.length) setSelectedId(waitingNodes[(waitingNodes.findIndex(a => a.id === selectedId) + 1) % waitingNodes.length].id); return waitingNodes.length > 0; };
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
        if (topPop) setTopPop(null); else if (settingsTab) { const f = document.activeElement; if (f instanceof HTMLElement && f.closest('.settings-drawer') && f.matches('input, textarea, select')) f.blur(); else setSettingsTab(null); } else if (showKeys) setShowKeys(false); else if (flowApply) return; else if (flowOpen) { if (!flowPanelBusy()) setFlowOpen(null); } else if (showDash) setShowDash(false); else if (adding) return; else if (selectedId) setSelectedId(null); else if (roomId) closeRoom(); else if (logOpen) setLogOpen(false); else if (boardFull) setBoardFull(false);
        return;
      }
      if (!e.altKey || e.ctrlKey) return;
      if (k === 'n') {
        e.preventDefault();
        nextWaiting();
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
  }, [agents, roster, selectedId, roomId, reviewId, historyId, showOld, showKeys, topPop, settingsTab, showDash, adding, flowApply, flowOpen, page, logOpen]);
  const reviewTask = reviewId ? tasks.find(t => t.id === reviewId) ?? null : null;
  // 對話視窗的「變更」按鈕:這個節點最近一個有變更資料的任務
  const latestTask = (agentId: string) => tasks.filter(t => t.agentId === agentId && t.changes).sort((a, b) => b.startedAt - a.startedAt)[0]?.id ?? null;
  const needYou = waitingNodes.length + sched.pending;
  // 目前開著的就是唯一在等你的節點時,沒有「下一個」可以跳
  const onlyCurrent = waitingNodes.length === 1 && waitingNodes[0].id === selectedId && !sched.pending;
  // 白板卡片的「任務 ↗」:打開承辦節點的對話視窗
  const openAgent = (id: string) => { if (agentsRef.current[id]) setSelectedId(id); };
  // 左側導覽:切換頁面時收起蓋在中央的東西(變更檢視、白板項目、套用流程與新增節點可能有打到一半的內容,不動;對話的草稿會自動保留)
  const goPage = (p: Page) => { if (p === 'board' && page !== 'board') boardFrom.current = page; setPage(p); setHover(null); setSelectedId(null); if (room) closeRoom(); setTopPop(null); setSettingsTab(null); setShowDash(false); if (sched.panel) sched.close(); if (flowOpen && !flowPanelBusy()) setFlowOpen(null); setHistoryId(null); setShowOld(false); };
  const covered = !!selected || !!room;
  const at = (p: Page) => page === p && !covered;
  const sideMode = adding ? 'add' : drawer;
  const openTasks = tasks.filter(t => t.endedAt === null).length;
  const nextSchedule = sched.list.filter(s => s.status === 'pending').sort((x, y) => x.at - y.at)[0];
  const lastEvent = [...events].reverse().find(e => describe(e));
  const warnAt = quotaWarnPercent(quotaStop);
  // 總覽抽屜平常收著:預算、額度的提醒與外部節點的待授權標在「總覽」按鈕上
  const alerts = [...warnings.map(w => warningText(w, backendLabel)), ...(observedList.some(o => o.state === 'awaiting') ? ['外部節點在等授權(到它的終端機處理)'] : [])];
  const openAdd = () => { if (adding) return; setAddingChief(false); setAdding(true); };
  const sideTabs = boardAvailable && page !== 'board' ? <SideTabs tab={sideTab} onTab={setSideTab} taskCount={openTasks} pending={board.pending} /> : undefined;

  return (
    <ScheduleContext.Provider value={scheduleAvailable ? sched : null}>
    <div className={`shell ${sideMode ? `side-${sideMode}` : 'side-off'} at-${page} ${covered ? 'covered' : ''} ${portraitMode === 'off' ? 'portrait-off' : ''}`}>
      {cliOpen && <CliSetup onClose={() => setCliOpen(false)} />}
      <header className="topbar">
        <div className="brand"><img src={appIcon} alt="" aria-hidden />ENTROPY NEXUS</div>
        <div className="caps">
          {caps.map(c => {
            const status = c.simulated ? '模擬' : c.available ? c.version ?? '已連線' : '未安裝';
            // 額度取剩最少的那一種;沒有資料就顯示連線狀態。視窗窄時只留色塊與數字
            const wins = compactWindows(usage[c.backend]?.windows ?? []);
            const worst = wins.length ? wins.reduce((m, w) => (w.used > m.used ? w : m)) : null;
            return (
              <button key={c.backend} disabled={adding} className={`chip ${c.simulated || c.available ? '' : 'off'}`} onClick={() => setDrawer(drawer === 'overview' ? null : 'overview')} title={[`${backendLabel(c.backend)}:${status}`, c.note, ...wins.map(w => winTitle(c.backend, w)), '按一下打開總覽'].filter(Boolean).join('\n')}>
                <i style={{ background: hex(backendColorNum(c.backend)) }} />
                <span className="chip-text">{backendLabel(c.backend)}</span>
                {worst ? <><span className={`chip-bar ${usedLevel(worst.used, warnAt)}`}><span style={{ width: `${leftPct(worst)}%` }} /></span><b>{leftPct(worst)}%</b></> : <em>{c.available && !c.simulated ? '--' : status}</em>}
              </button>
            );
          })}
        </div>
        <div className="spacer" />
        <span className="stat">節點 <b>{list.filter(a => !a.parentId).length}</b></span>
        {/* 待處理警示:對話全畫面時也看得到,按一下跳到下一個 */}
        <button className={`stat need-you ${needYou ? 'warn' : ''}`} disabled={!needYou || onlyCurrent} onClick={() => { const only = waitingNodes.length === 1 && waitingNodes[0].id === selectedId; if ((only || !nextWaiting()) && fullAccess) sched.open(); }} title={needYou ? (onlyCurrent ? '目前開著的就是唯一在等你的節點' : '跳到下一個需要你處理的節點(Alt+N)') : '沒有需要你處理的事'}>{needYou ? '▲ ' : ''}{selected && needYou && !onlyCurrent ? '下一個待處理' : '待處理'} <b>{needYou}</b></button>
        <button className="ghost limit-pill need-full" data-top-toggle onClick={() => (settingsTab === 'exec' ? setSettingsTab(null) : openSettings('exec'))} title="同時執行上限與額度上限;按一下到「設定 → 執行與額度」調整">
          上限 <b>{maxActive}</b> · 額度 <b>{quotaStop === 0 ? '不限' : `${quotaStop}%`}</b>
        </button>
        {speaking && <button className="ghost mute stop-speak" onClick={() => { stopSpeaking(); setSpeaking(false); }} title="停止目前的朗讀(並清空還沒念的)">停止朗讀</button>}
        <button disabled={adding} className={`ghost side-btn ${drawer === 'overview' ? 'on' : ''} ${alerts.length ? 'warn' : ''}`} data-drawer="overview" aria-pressed={drawer === 'overview'} onClick={() => setDrawer(drawer === 'overview' ? null : 'overview')} title={['總覽:額度、預算、各狀態的節點數', ...alerts].join('\n')}>{alerts.length ? '▲ ' : ''}總覽{alerts.length ? ` ${alerts.length}` : ''}</button>
        <button disabled={adding} className={`ghost side-btn ${drawer === 'tasks' ? 'on' : ''}`} data-drawer="tasks" aria-pressed={drawer === 'tasks'} onClick={() => setDrawer(drawer === 'tasks' ? null : 'tasks')} title="任務:進行中與已結束的任務、驗收、協作流程">任務{openTasks ? ` ${openTasks}` : ''}</button>
        <Clock />
        {/* 左側指令軌:主要入口。放在頂部列裡(同一組導覽),位置由 CSS 貼到左側 */}
        <nav className="rail" aria-label="主要功能">
          <button className={page === 'base' ? 'on' : ''} data-nav="base" aria-current={at('base') ? 'page' : undefined} onClick={() => goPage('base')} title="基地:秘書官、待處理事項與各功能的入口"><Icon name="base" />基地</button>
          <button className={page === 'echelon' ? 'on' : ''} data-nav="echelon" aria-current={at('echelon') ? 'page' : undefined} onClick={() => goPage('echelon')} title="編隊:所有節點與編組庫"><Icon name="echelon" />編隊</button>
          <button className={page === 'map' ? 'on' : ''} data-nav="map" aria-current={at('map') ? 'page' : undefined} onClick={() => goPage('map')} title="地圖:節點、派工連線與會議"><Icon name="map" />地圖</button>
          {boardAvailable && <button className={`bd-top ${page === 'board' ? 'on' : ''}`} data-nav="board" aria-current={at('board') ? 'page' : undefined} onClick={() => (at('board') ? setBoardFull(false) : goPage('board'))} title={board.pending ? `總任務白板:${board.pending} 項等你處理(待驗收、卡住);再按一下回到上一頁` : '總任務白板;再按一下回到上一頁'}><Icon name="board" />白板{board.pending ? <b className="bd-badge">{board.pending}</b> : null}</button>}
          {scheduleAvailable && <button className={`need-full sc-top ${sched.panel ? 'on' : ''}`} onClick={() => (sched.panel ? sched.close() : sched.open())} title={sched.pending ? `排程喚醒:${sched.pending} 筆沒有觸發或錯過,等你處理` : '排程喚醒:設定時間,到時喚醒節點並送出提示'}><Icon name="schedule" />排程{sched.pending ? <b className="bd-badge">{sched.pending}</b> : null}</button>}
          <button className={`need-full ${topPop === 'voice' ? 'on' : ''}`} data-top-toggle onClick={() => togglePop('voice')} title="語音:朗讀(語音播報)、語音模式等常用開關;完整設定在「設定」"><Icon name="voice" />語音</button>
          <button className={`need-full ${topPop === 'remote' ? 'on' : ''}`} data-top-toggle onClick={() => togglePop('remote')} title="遠端:允許手機或另一台電腦的瀏覽器連進來、總管來電;配對與外部觀察在「設定」"><Icon name="remote" />遠端</button>
          <span className="rail-gap" aria-hidden />
          <button className={`settings-btn ${settingsTab ? 'on' : ''}`} data-top-toggle onClick={() => (settingsTab ? setSettingsTab(null) : openSettings(lastTab.current))} title="設定:顯示與提示、執行與額度、語音服務、遠端與觀察、整合與後台" aria-label="設定"><Icon name="settings" />設定</button>
          <button className={`help ${topPop === 'help' ? 'on' : ''}`} data-top-toggle onClick={() => togglePop('help')} title="說明:頂部列與上限、額度、閒置休眠等規則" aria-label="說明"><Icon name="help" />說明</button>
        </nav>
      </header>

      {flowApply && flows && fullAccess && flowsAvailable && <FlowApply agents={list} onClose={() => setFlowApply(false)} onStarted={id => { setFlowApply(false); setFlowOpen(id); }} />}
      {!flowApply && flowOpen && flows && fullAccess && flowsAvailable && (() => { const r = flows.find(x => x.id === flowOpen); return r ? <FlowDetail key={r.id} run={r} agents={list} onClose={() => setFlowOpen(null)} /> : null; })()}
      {showDash && <DashboardFull dispatches={dispatches} tasks={tasks} agents={list} caps={caps} usage={usage} data={dash} quotaStop={quotaStop} observed={observedList} onClose={() => setShowDash(false)} onSelect={setSelectedId} />}
      {boardAvailable && <BoardDrawer ctl={board} agents={list} onOpenAgent={openAgent} />}
      {scheduleAvailable && sched.panel && <SchedulePanel key={JSON.stringify(sched.panel)} ctl={sched} agents={list} />}
      {topPop === 'voice' && <VoiceQuick onClose={() => setTopPop(null)} onFull={() => openSettings('voice')} />}
      {topPop === 'remote' && <RemoteQuick onClose={() => setTopPop(null)} onFull={() => openSettings('remote')} />}
      {topPop === 'help' && <TopbarHelp onClose={() => setTopPop(null)} schedule={scheduleAvailable} companion={!!companion && !!window.nexus.setCompanionAllowed && !!window.nexus.setDesktopAssistant} maxActive={maxActive} quotaStop={quotaStop} quotaResume={quotaResume} idleSleep={idleSleep} />}
      {settingsTab && (
        <SettingsDrawer tab={settingsTab} onTab={openSettings} onClose={() => setSettingsTab(null)}
          avatarsOn={avatarsOn} onAvatars={() => { localStorage.setItem('nexus.avatars', avatarsOn ? '0' : '1'); setAvatarsOn(!avatarsOn); }}
          portraitMode={portraitMode} onPortrait={() => setPortraitMode(nextPortraitMode(portraitMode))}
          logOn={logOn} onLog={toggleLog}
          muted={muted} onMuted={() => { setMuted(!muted); setMutedState(!muted); }}
          onKeys={() => { setSettingsTab(null); setShowKeys(v => !v); }}
          maxActive={maxActive} quotaStop={quotaStop} quotaResume={quotaResume} idleSleep={idleSleep}
          sched={scheduleAvailable ? sched : null} simulated={caps.some(c => c.simulated)} autopilot={autopilot}
          companion={companion} agents={list} chiefId={chiefId}
          cliAvailable={cliAvailable} onCli={() => { setSettingsTab(null); setCliOpen(true); }} />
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
        {page === 'base' && <Base agents={list} chiefId={chiefId} links={links} meetings={meetings} covered={covered} muted={muted}
          boardPending={boardAvailable ? board.pending : null} boardOpen={(board.state?.items ?? []).filter(i => i.status !== 'done' && i.status !== 'shelved').length}
          schedPending={scheduleAvailable ? sched.pending : null} schedNext={nextSchedule ? `下一筆 ${scheduleTime(nextSchedule.at)}` : '沒有等待中的排程'}
          onPage={goPage} onSelect={setSelectedId} onSchedule={() => sched.open()} onVoice={() => setTopPop('voice')} onRemote={() => setTopPop('remote')} onSettings={() => openSettings(lastTab.current)} />}
        {page === 'echelon' && <Echelon agents={list} chiefId={chiefId} order={nodeOrder} meetings={meetings} avatarsOn={avatarsOn} onSelect={setSelectedId} onRoom={openRoom} onAdd={openAdd} onOld={() => setShowOld(true)} />}
        {page === 'map' && <Board agents={call ? list.map(a => (a.id === call.agentId && a.state !== 'awaiting' && a.state !== 'error' ? { ...a, detail: `通話中(${call.deviceName})` } : a)) : list} selectedId={selectedId} avatars={avatarsOn} chiefId={chiefId} order={nodeOrder} canReorder={fullAccess} links={links} meetings={meetings} roomId={room ? room.id : null} onRoom={openRoom} onSelect={setSelectedId} onHover={setHover} onAddChief={() => { if (fullAccess) { setAdding(true); setAddingChief(true); } }} />}
        {boardAvailable && boardFull && <BoardFull ctl={board} agents={list} onClose={() => setBoardFull(false)} onOpenAgent={openAgent} />}
        {page === 'map' && hover && agents[hover.id] && <HoverCard agent={agents[hover.id]} usage={usage[agents[hover.id].backend]} x={hover.x} y={hover.y} />}
        {selected && <Dialog key={selected.id} agent={selected} cap={caps.find(c => c.backend === selected.backend)} parentName={selected.parentId ? agents[selected.parentId]?.name ?? '' : ''} reviewTaskId={latestTask(selected.id)} onReview={setReviewId} onHistory={typeof window.nexus.gitHistory === 'function' ? () => setHistoryId(selected.id) : undefined} onClose={() => setSelectedId(null)} onOpen={setSelectedId} isChief={selected.id === chiefId} desktop={companion && companion.allowed && companion.nodeId === selected.id ? { active: companion.active } : null} call={call && call.agentId === selected.id ? call : null} />}
        {room && !selected && <MeetingDialog key={room.id} meeting={room} agents={agents} ended={roomEnded?.id === room.id} onClose={closeRoom} />}
        {reviewTask && <Review key={reviewTask.id} task={reviewTask} agents={list} onClose={() => setReviewId(null)} />}
        {historyId && agents[historyId] && <History key={historyId} agent={agents[historyId]} onClose={() => setHistoryId(null)} />}
        {showOld && <OldSessions onOpened={id => { setShowOld(false); setSelectedId(id); }} onClose={() => setShowOld(false)} />}
      </main>

      {/* 右側抽屜:總覽、任務或新增節點,一次顯示一種(由外殼的 side-* 類別決定);收合時內容仍在,捲動位置與篩選不會不見 */}
      <aside className="sidebar">
        <Dashboard agents={list} caps={caps} usage={usage} data={dash} quotaStop={quotaStop} observed={observedList} selectedId={selectedId} open={showDash} onToggle={() => { setShowDash(v => !v); setFlowOpen(null); setFlowApply(false); }} onSelect={setSelectedId} />
        {!adding && sideTab === 'board' && sideTabs && <BoardSide ctl={board} agents={list} tabs={sideTabs} onExpand={() => goPage('board')} onOpenAgent={openAgent} />}
        {!adding && (sideTab === 'tasks' || !sideTabs) && <TaskPanel tabs={sideTabs} tasks={tasks} chiefId={chiefId} agents={agents} selectedId={selectedId} onSelect={setSelectedId} onReview={setReviewId}
          flows={fullAccess && flowsAvailable ? flows : null} onOpenFlow={id => { setSelectedId(null); setShowDash(false); setFlowApply(false); setFlowOpen(id); }} onApplyFlow={() => { setSelectedId(null); setShowDash(false); setFlowOpen(null); setFlowApply(true); }} />}
        {adding && <AddNode key={addingChief ? 'chief' : 'node'} caps={caps} agents={list} chief={addingChief} onDone={() => { setAdding(false); setAddingChief(false); }} />}
      </aside>

      {/* 底部通訊列:最新一筆紀錄,點開看全部;右邊是新增節點 */}
      <footer className="commbar">
        {logOn && logOpen && (
          <div className="log-full" role="log" aria-label="完整紀錄">
            {[...events].reverse().filter(e => describe(e)).map(e => <LogLine key={e.seq} e={e} name={agents[e.agentId]?.name} />)}
            {!events.length && <p className="empty">還沒有紀錄。</p>}
          </div>
        )}
        {logOn ? (
          <button className={`log ${logOpen ? 'on' : ''}`} aria-expanded={logOpen} onClick={() => setLogOpen(v => !v)} title={logOpen ? '收起紀錄' : '展開完整紀錄'}>
            <strong>COMM</strong>
            {lastEvent ? <LogLine e={lastEvent} name={agents[lastEvent.agentId]?.name} /> : <span className="log-line">還沒有紀錄</span>}
            <em>{logOpen ? '收起 ▼' : '紀錄 ▲'}</em>
          </button>
        ) : <span className="spacer" />}
        <div className="add-row">
          <button className="add old need-full" onClick={() => setShowOld(true)} title="接回終止過的節點,或三家 CLI 留在這台電腦上的舊對話">開啟舊 session</button>
          <button className="add need-full" disabled={adding} onClick={openAdd}>+ 新增節點</button>
        </div>
      </footer>
    </div>
    </ScheduleContext.Provider>
  );
}

function LogLine({ e, name }: { e: NexusEvent; name?: string }) {
  return <span className={`log-line t-${e.type}`}><time>{new Date(e.ts).toLocaleTimeString('zh-TW', { hour12: false })}</time><b title={name}>{name ?? '已移除'}</b><span>{describe(e)}</span></span>;
}

function Clock() {
  return <time className="clock">{new Date(useClock()).toLocaleTimeString('zh-TW', { hour12: false, hour: '2-digit', minute: '2-digit' })}</time>;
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
