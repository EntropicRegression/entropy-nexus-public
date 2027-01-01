import { uiSound } from './sound';
import { memo, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { ATTACHMENT_LABEL, attachmentKind, backendLabel, STATE_LABEL, type AgentInfo, type ApprovalDecision, type CallView, type Capability, type MeetingView, type NexusEvent, type PermissionMode, type WorktreeStatus } from '../../shared/types';
import { Markdown, MdImage } from './Markdown';
import { PersonaEditor } from './PersonaEditor';
import { Portrait } from './Portrait';
import { TerminalView } from './Terminal';
import { QuestionPanel } from './Question';
import { AgyAllowEditor } from './AgyAllow';
import { ForkPanel } from './Fork';
import { MovePanel } from './Move';
import { RenewPanel } from './Renew';
import { HealthPanel } from './Health';
import { MicButton } from './Voice';
import { accumulatedChars, shouldOfferDraft } from '../../shared/memory-draft';
import { resetLabel } from '../../shared/reset-label';
import { ScheduleButton } from './Schedule';
import { Help, MenuButton } from './Help';

type Item =
  | { kind: 'user'; seq: number; text: string }
  | { kind: 'agent'; seq: number; text: string }
  | { kind: 'image'; seq: number; path: string; caption: string }
  | { kind: 'tool'; seq: number; name: string; summary: string; input: string; output: string; status: 'running' | 'done' | 'failed' }
  | { kind: 'approval'; seq: number; requestId: string; tool: string; summary: string; decision: ApprovalDecision | null }
  | { kind: 'error'; seq: number; text: string }
  | { kind: 'sub'; seq: number; text: string };

const DECISION: Record<ApprovalDecision, string> = { allow: '已允許', allow_session: '已允許(本次 session)', deny: '已拒絕' };

/** 把事件紀錄整理成對話視窗要顯示的項目。 */
function toItems(events: NexusEvent[]): Item[] {
  const items: Item[] = [];
  for (const e of events) {
    if (e.type === 'message') items.push({ kind: e.role, seq: e.seq, text: e.text });
    else if (e.type === 'image') items.push({ kind: 'image', seq: e.seq, path: e.path, caption: e.caption ?? '' });
    else if (e.type === 'error') items.push({ kind: 'error', seq: e.seq, text: e.message });
    else if (e.type === 'subagent') items.push({ kind: 'sub', seq: e.seq, text: e.phase === 'start' ? `啟動子代理:${e.name}(已加入面板)` : `子代理結束:${e.name}${e.failed ? '(失敗)' : ''}` });
    else if (e.type === 'note') items.push({ kind: 'sub', seq: e.seq, text: e.text });
    else if (e.type === 'question') items.push({ kind: 'sub', seq: e.seq, text: `提問:${e.questions.map(q => q.question).join(' / ')}` });
    else if (e.type === 'question_resolved') items.push({ kind: 'sub', seq: e.seq, text: e.answers ? `你的回答:${Object.values(e.answers).flat().join('、')}` : '你略過了這個提問' });
    else if (e.type === 'approval_request') items.push({ kind: 'approval', seq: e.seq, requestId: e.requestId, tool: e.tool, summary: e.summary, decision: null });
    else if (e.type === 'approval_resolved') {
      const it = items.findLast(i => i.kind === 'approval' && i.requestId === e.requestId);
      if (it?.kind === 'approval') it.decision = e.decision;
    } else if (e.type === 'tool') {
      if (e.phase === 'start') items.push({ kind: 'tool', seq: e.seq, name: e.name, summary: e.summary, input: e.detail ?? '', output: '', status: 'running' });
      else {
        const it = items.findLast(i => i.kind === 'tool' && i.status === 'running' && i.name === e.name && i.summary === e.summary);
        if (it?.kind === 'tool') { it.status = e.failed ? 'failed' : 'done'; it.output = e.detail ?? ''; }
      }
    }
  }
  return items;
}

/** 逐字打出最新的回覆。 */
function Typed({ text }: { text: string }) {
  const [n, setN] = useState(0);
  useEffect(() => {
    setN(0);
    const step = Math.max(2, Math.ceil(text.length / 120));
    const t = setInterval(() => setN(v => { if (v >= text.length) { clearInterval(t); return v; } return v + step; }), 16);
    return () => clearInterval(t);
  }, [text]);
  return <>{text.slice(0, n)}{n < text.length && <span className="caret" />}</>;
}

/**
 * 輸入框的暫存:每個節點各一份,切換到別的節點再切回來時接著寫。
 * 文字另外存進 localStorage,重開主控台後還在;附加的檔案與展開狀態只在這次開啟期間保留。送出或排隊後清掉。
 */
type Draft = { text: string; files: string[]; tall: boolean };
const drafts = new Map<string, Draft>();
const DRAFT_KEY = (id: string) => `nexus.draft.${id}`;
function loadDraft(id: string): Draft {
  const hit = drafts.get(id);
  if (hit) return hit;
  let text = '';
  try { text = localStorage.getItem(DRAFT_KEY(id)) ?? ''; } catch { /* 讀不到就從空白開始 */ }
  return { text, files: [], tall: false };
}
/** 清掉已經不在面板上的節點留下的暫存文字(開啟主控台後第一次打開對話視窗時做一次)。 */
let pruned = false;
function pruneDrafts(alive: string[]): void {
  if (pruned) return;
  pruned = true;
  try {
    const keep = new Set(alive.map(DRAFT_KEY));
    for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k?.startsWith('nexus.draft.') && !keep.has(k)) localStorage.removeItem(k); }
  } catch { /* 讀不到就略過 */ }
}
function saveDraft(id: string, d: Draft): void {
  const empty = !d.text && !d.files.length;
  if (empty) drafts.delete(id); else drafts.set(id, d);
  try { if (d.text) localStorage.setItem(DRAFT_KEY(id), d.text.slice(0, 20000)); else localStorage.removeItem(DRAFT_KEY(id)); } catch { /* 存不進去就只留在記憶體 */ }
}

/** 對話視窗:左側立繪,右側對話紀錄、工具活動、授權選項與輸入欄。 */
export function Dialog({ agent: a, cap, parentName, reviewTaskId, onReview, onHistory, onClose, onOpen, isChief = false, desktop = null, call = null }: { agent: AgentInfo; cap?: Capability; parentName: string; reviewTaskId: string | null; onReview: (taskId: string) => void; onHistory?: () => void; onClose: () => void; onOpen?: (agentId: string) => void; isChief?: boolean; desktop?: { active: boolean } | null; call?: CallView | null }) {
  const [hanging, setHanging] = useState(false);
  const forceHangup = async (): Promise<void> => {
    if (!call || hanging) return;
    setHanging(true);
    try { await window.nexus.callHangup(call.callId); } catch (e) { console.error('強制掛斷失敗', e); } finally { setHanging(false); }
  };
  const isSub = a.parentId !== null;
  const [events, setEvents] = useState<NexusEvent[]>([]);
  const [liveFrom, setLiveFrom] = useState(Number.MAX_SAFE_INTEGER);
  const [raw, setRaw] = useState(false);
  const [text, setText] = useState(() => loadDraft(a.id).text);
  // 生成中的回覆片段;整段回覆到齊後清掉
  const [live, setLive] = useState('');
  const streamed = useRef(false);
  // 對話視窗預設佔滿中央畫面,可以縮成下半部(設定會記住);輸入框展開成多行編輯(送出後收回)
  const [full, setFull] = useState(() => localStorage.getItem('nexus.dlgHalf') !== '1');
  const [tall, setTall] = useState(() => loadDraft(a.id).tall);
  const toggleFull = () => setFull(v => { localStorage.setItem('nexus.dlgHalf', v ? '1' : '0'); return !v; });
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const k = e.key.toLowerCase();
      if (k === 'f') { e.preventDefault(); toggleFull(); }
      else if (k === 'e') { e.preventDefault(); setTall(v => !v); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let alive = true;
    setEvents([]);
    setLiveFrom(Number.MAX_SAFE_INTEGER);
    const buffered: NexusEvent[] = [];
    let loaded = false;
    setLive('');
    const off = window.nexus.onUpdate(u => {
      if (u.delta && u.delta.agentId === a.id) { const piece = u.delta.text; streamed.current = true; setLive(v => v + piece); }
      const e = u.event;
      if (!e || e.agentId !== a.id) return;
      if ((e.type === 'message' && e.role === 'agent') || (e.type === 'state' && (e.state === 'idle' || e.state === 'error' || e.state === 'lost'))) setLive('');
      if (!loaded) buffered.push(e);
      else setEvents(prev => (prev.length && prev[prev.length - 1].seq >= e.seq ? prev : [...prev, e]));
    });
    void window.nexus.getHistory(a.id).then(h => {
      if (!alive) return;
      const last = h.length ? h[h.length - 1].seq : 0;
      setLiveFrom(last);
      setEvents([...h, ...buffered.filter(e => e.seq > last)]);
      loaded = true;
    });
    return () => { alive = false; off(); };
  }, [a.id]);

  const items = useMemo(() => toItems(events), [events]);
  // 儲存這段記憶:上次儲存之後累積的對話夠多才出現按鈕;按下後記下涵蓋到哪一筆事件,按鈕消失到下一個門檻(進度存在主控台,換視窗不會重來)
  const [draft, setDraft] = useState<{ lastSeq: number; threshold: number; memoirBusy: boolean; removing: boolean } | null>(null);
  const [draftMsg, setDraftMsg] = useState('');
  const refreshDraft = () => { if (!isSub) void window.nexus.draftInfo(a.id).then(setDraft, () => setDraft(null)); };
  useEffect(() => { setDraft(null); setDraftMsg(''); refreshDraft(); }, [a.id]);
  // 回憶錄請求進行中、刪除流程中由主控台判斷:節點狀態或佇列變了就重新問(回合結束後按鈕恢復;對話視窗關掉再開也維持停用)
  useEffect(() => { refreshDraft(); }, [a.state, a.queued.length]);
  const draftChars = useMemo(() => (draft ? accumulatedChars(events, draft.lastSeq) : 0), [events, draft]);
  const offerDraft = !isSub && !a.terminal && draft !== null && shouldOfferDraft(draftChars, draft.threshold);
  const requestDraft = () => {
    setDraftMsg('');
    window.nexus.requestDraft(a.id).then(msg => { setDraftMsg(msg); void window.nexus.draftInfo(a.id).then(setDraft); }, e => setDraftMsg(clean(e)));
  };
  // 寫回憶錄:不看累積字數,最上層的對話模式節點都可以按;節點用第一人稱寫一章(未確認),每天最多 3 份由主控台把關
  const offerMemoir = !isSub && !a.terminal;
  const requestMemoir = () => {
    setDraftMsg('');
    window.nexus.requestMemoir(a.id).then(msg => { setDraftMsg(msg); refreshDraft(); }, e => setDraftMsg(clean(e)));
  };
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items, raw, live]);
  // 圖片載入後高度才確定;原本停在底部的話跟著捲到底
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onLoad = () => { if (stick.current) el.scrollTop = el.scrollHeight; };
    el.addEventListener('load', onLoad, true);
    return () => el.removeEventListener('load', onLoad, true);
  }, [a.terminal]);

  const busy = a.state === 'planning' || a.state === 'working' || a.state === 'awaiting';
  const offline = a.state === 'sleeping' || a.state === 'lost';
  // 附加的檔案:路徑一律寫進指令,後台能內嵌的類型(cap.attachments)另外直接交給模型看
  const [files, setFiles] = useState<string[]>(() => loadDraft(a.id).files);
  useEffect(() => { saveDraft(a.id, { text, files, tall }); }, [a.id, text, files, tall]);
  useEffect(() => { void window.nexus.getSnapshot().then(s => pruneDrafts(s.agents.map(x => x.id))).catch(() => { /* 下次再清 */ }); }, []);
  // 送出前的縮圖:經主行程讀取,只限這次選取、貼上或拖放的圖片
  const [previews, setPreviews] = useState<Record<string, string | null>>({});
  const addFiles = (paths: string[]) => setFiles(cur => [...cur, ...paths.filter(p => p && !cur.includes(p))]);
  useEffect(() => {
    for (const f of files) {
      if (f in previews || attachmentKind(f) !== 'image') continue;
      setPreviews(v => ({ ...v, [f]: null }));
      void window.nexus.attachmentPreview(f).then(url => setPreviews(v => ({ ...v, [f]: url })));
    }
  }, [files]);
  const embeds = (f: string) => (cap?.attachments ?? []).includes(attachmentKind(f));
  // 執行中送出 = 插話(併進正在跑的回合),只有實測過可以的後台開放;等待授權或回答時不插話
  const interject = busy && a.state !== 'awaiting' && !isSub && !!cap?.interject;
  const canSend = (!busy || interject) && !offline && (text.trim().length > 0 || files.length > 0);
  const send = () => {
    if (!canSend) return;
    const list = files.length ? `\n\n附加的檔案:\n${files.map(f => `- ${f}`).join('\n')}` : '';
    uiSound('send');
    void window.nexus.send(a.id, (text.trim() || '請看附加的檔案。') + list, files);
    setText('');
    setTall(false);
    setFiles([]);
    stick.current = true;
  };
  // 排隊:忙碌時先把下一句排進佇列,節點待命後依序自動送出(附件的處理和送出相同)
  const canQueue = !isSub && (text.trim().length > 0 || files.length > 0);
  const queue = () => {
    if (!canQueue) return;
    const list = files.length ? `\n\n附加的檔案:\n${files.map(f => `- ${f}`).join('\n')}` : '';
    const id = a.id;
    // 排進去之前就切到別的節點時,元件已經卸下、setState 不會生效:直接清掉這個節點的暫存,免得切回來又看到已經排隊的文字
    window.nexus.enqueue(id, (text.trim() || '請看附加的檔案。') + list, files).then(() => { saveDraft(id, { text: '', files: [], tall: false }); setText(''); setTall(false); setFiles([]); }, e => setNote(clean(e)));
  };
  const [qEdit, setQEdit] = useState<{ id: string; text: string } | null>(null);
  const saveQueued = () => {
    if (!qEdit || !qEdit.text.trim()) return;
    window.nexus.editQueued(a.id, qEdit.id, qEdit.text).then(() => setQEdit(null), e => { setNote(clean(e)); setQEdit(null); });
  };
  // 瀏覽器版:檔案在使用者那台電腦上,先上傳到主控台再附加
  const uploadAll = (list: File[]) => {
    for (const f of list) void window.nexus.uploadFile!(f).then(path => { setNote(''); addFiles([path]); }, err => setNote(String((err as Error).message ?? err)));
  };
  // 貼上:有路徑的檔案直接附加;剪貼簿裡的截圖之類沒有路徑的圖片,由主行程存成暫存檔再附加
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const list = [...e.clipboardData.files];
    if (!list.length) return;
    e.preventDefault();
    if (window.nexus.uploadFile) { uploadAll(list); return; }
    for (const f of list) {
      const p = window.nexus.pathForFile(f);
      if (p) { addFiles([p]); continue; }
      if (!f.type.startsWith('image/')) { setNote(`貼上的「${f.name || '檔案'}」沒有路徑,無法附加;請改用「附加」或拖放。`); continue; }
      void f.arrayBuffer().then(buf => window.nexus.savePastedImage(f.type, buf)).then(path => { setNote(''); addFiles([path]); }, err => setNote(clean(err)));
    }
  };
  // 節點設定:名稱、角色、模型
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<{ name: string; character: string; model: string; permissionMode: PermissionMode; sleepLock: boolean }>({ name: a.name, character: a.character, model: a.model, permissionMode: a.permissionMode, sleepLock: !!a.sleepLock });
  const [characters, setCharacters] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const clean = (e: unknown) => String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const openSettings = () => {
    setForm({ name: a.name, character: a.character, model: a.model, permissionMode: a.permissionMode, sleepLock: !!a.sleepLock });
    setNote('');
    setEditing(v => !v);
    void window.nexus.getSnapshot().then(s => setCharacters(s.characters));
  };
  const save = async () => {
    try { await window.nexus.updateAgent(a.id, form); setEditing(false); setNote(''); } catch (e) { setNote(clean(e)); }
  };
  const toggleTerminal = async () => {
    setNote('');
    try { if (a.terminal) await window.nexus.closeTerminal(a.id); else await window.nexus.openTerminal(a.id, 100, 28); } catch (e) { setNote(clean(e)); }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文輸入法選字時的 Enter 不送出;Alt+Enter 排進佇列
    if (e.key === 'Enter' && e.altKey && !e.nativeEvent.isComposing) { e.preventDefault(); queue(); return; }
    // 輸入框展開時是多行編輯:Enter 換行,Ctrl+Enter 才送出
    if (tall) { if (e.key === 'Enter' && e.ctrlKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
  };
  // 獨立工作區的狀態:節點停下來時重新查一次
  const [wt, setWt] = useState<WorktreeStatus | null>(null);
  const [wtMsg, setWtMsg] = useState('');
  const [wtBusy, setWtBusy] = useState(false);
  useEffect(() => {
    if (!a.worktree) { setWt(null); return; }
    let alive = true;
    void window.nexus.worktreeStatus(a.id).then(s => { if (alive) setWt(s); });
    return () => { alive = false; };
  }, [a.id, a.worktree, a.state, wtMsg]);
  const wtAction = async (fn: () => Promise<string>, done: (r: string) => string) => {
    setWtBusy(true);
    setWtMsg('');
    try { setWtMsg(done(await fn())); } catch (e) { setWtMsg(String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
    setWtBusy(false);
  };
  // 分支對話:需要後台支援,而且節點已經有 session
  const [forking, setForking] = useState(false);
  // 終止最上層節點:先確認要不要請它寫工作總結再歸檔進記憶庫(ask = 等使用者選,busy = 正在寫總結)
  // memoir = 選好總結方式後,再問一次要不要先寫回憶錄(節點離線、異常或在終端機模式時寫不了,不問)
  const [rm, setRm] = useState<null | 'ask' | 'memoir' | 'busy'>(null);
  const [rmNote, setRmNote] = useState('');
  const [rmMode, setRmMode] = useState<'summary' | 'stats'>('summary');
  const chooseRemove = (mode: 'summary' | 'stats') => {
    // 離線、終端機模式、異常狀態的節點寫不了回憶錄,不多問
    if (offline || a.terminal || a.state === 'error') { void removeWith(mode, false); return; }
    setRmMode(mode);
    setRm('memoir');
  };
  const removeWith = async (mode: 'summary' | 'stats', memoir: boolean) => {
    setRm('busy');
    setDraft(d => (d ? { ...d, removing: true } : d));
    setRmNote(memoir
      // 和主控台的上限一致:回憶錄最多 3 分鐘(逾時中斷後再等回合結束最多 15 秒);工作總結節點自己最多 3 分鐘,寫不出來改請總管代寫再最多 3 分鐘
      ? (mode === 'summary' ? '正在請它寫回憶錄與工作總結:回憶錄最多等約 3 分鐘,工作總結最多等 3 分鐘(寫不出來改請總管代寫,再等最多 3 分鐘),合計最多約 9 分鐘…' : '正在請它寫回憶錄(最多等約 3 分鐘),之後歸檔統計…')
      : (mode === 'summary' ? '正在請它寫工作總結,最多等 3 分鐘(寫不出來改請總管代寫,再等最多 3 分鐘)…' : '正在歸檔統計…'));
    try { await window.nexus.removeAgentArchived(a.id, mode, memoir); }
    catch (e) { setRmNote(`終止失敗:${String((e as Error).message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`); setRm('ask'); refreshDraft(); }
  };
  const forkWhy = !cap?.fork ? `${backendLabel(a.backend)} 不支援分支對話。` : !a.sessionId ? '這個節點還沒有 session(先對話一次),沒有可以分支的內容。' : '';
  const lastAgentSeq = items.findLast(i => i.kind === 'agent')?.seq ?? -1;
  const p = a.pendingApproval;

  return (
    <section className={`dialog s-${a.state} ${full ? 'full' : ''}`}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
      onDrop={e => { if (!e.dataTransfer.files.length) return; e.preventDefault(); const dropped = [...e.dataTransfer.files]; if (window.nexus.uploadFile) uploadAll(dropped); else addFiles(dropped.map(f => window.nexus.pathForFile(f))); }}>
      <div className="dlg-portrait">
        <Portrait backend={a.backend} state={a.state} character={a.character} agentId={a.id} />
      </div>
      <div className="dlg-main">
        <header className="dlg-id">
          <b>{a.name}</b>
          <span className="state">{STATE_LABEL[a.state]}</span>
          {isChief && <span className="tag-chief" title="總管節點:你交代的事由它判斷交給哪個節點(對它用語音說話就等於全域語音)">總管</span>}
          {desktop && <span className={`tag-desktop ${desktop.active ? 'on' : ''}`} title={desktop.active ? '桌面助手:已和 Hoshimi 的桌面角色連線,桌面上說的話會送給這個節點' : '桌面助手:目前沒有連線(要允許連線、Hoshimi 桌面正在執行並開著 AI 對話與桌面角色)'}>{desktop.active ? '桌面助手' : '桌面助手・未連線'}</span>}
          {call && <span className="tag-call" title="手機正在和總管通話;通話期間其他指令會先排隊,掛斷後送出">{call.phase === 'waking' ? '來電・喚醒中' : call.phase === 'ending' ? '掛斷中' : '通話中'}({call.deviceName})</span>}
          {call && <button className="ghost need-full" disabled={hanging || call.phase === 'ending'} onClick={() => void forceHangup()} title="結束這通電話:總管的回合還在跑會先中斷(最多等 30 秒),之後排隊的指令繼續送出">{hanging || call.phase === 'ending' ? '掛斷中…' : '強制掛斷'}</button>}
          <span className="muted">{isSub ? `子代理 · 由 ${parentName || '上層節點'} 呼叫` : `${backendLabel(a.backend)}${a.simulated ? ' · 模擬' : ''}`}</span>
          {!isSub && a.model && <span className="tag-model" title="這個節點指定的模型">{a.model}</span>}
          <span className="muted path" title={a.cwd}>{a.cwd}</span>
          {a.permissionMode === 'auto' && (cap?.approvals === false
            ? <span className="tag-auto" title="呼叫其他節點或召開會議前不先問你">呼叫節點不詢問</span>
            : <span className="tag-auto" title="檔案修改與一般指令不會詢問,有風險的動作才會擋下或詢問">自動執行</span>)}
          {cap && !cap.approvals && <span className="tag-auto" title={cap.note}>不詢問權限</span>}
          {!isSub && a.sleepLock && <span className="tag-auto" title="白板派工不會自動喚醒,總管也不能喚醒;你自己按喚醒不受影響。到「設定」解除">鎖定休眠</span>}
          <span className="spacer" />
          {/* 常用操作直接放在標題列(休眠/喚醒在最左邊);較少用的收進「⋯ 更多」,會刪東西的放在選單最下面(白板 #251) */}
          {isSub ? null : offline
            ? (a.terminal ? null : <button className="primary need-op" onClick={() => void window.nexus.wake(a.id)}>{a.state === 'lost' ? '重新連線' : '喚醒'}</button>)
            : <button className="need-op" onClick={() => void window.nexus.sleep(a.id)} disabled={busy} title="結束行程並保留 session">休眠</button>}
          {reviewTaskId && <button className="ghost" onClick={() => onReview(reviewTaskId)} title="檢視最近一個任務改了哪些檔案">變更</button>}
          {!isSub && <ScheduleButton opts={{ agentId: a.id }} className="ghost need-full" />}
          {!isSub && <button className={`ghost need-full ${editing ? 'on' : ''}`} onClick={openSettings} title="修改名稱、角色或模型">設定</button>}
          <MenuButton className="ghost dlg-more-btn" menuClass="dlg-more-menu" width={200} title="更多:歷史、分支對話、終端機、原始輸出…" label={<>⋯ 更多{raw && <i className="active-dot" aria-label="原始輸出開啟中" />}</>}>
            {onHistory && !isSub && <button role="menuitem" onClick={onHistory} title="看這個節點工作目錄的 git 提交歷史(只讀)">歷史<em>只讀</em></button>}
            {!isSub && <span role="none" className="need-full" title={forkWhy || '從目前的對話分支出新節點,之後兩邊各自發展'}><button role="menuitem" className={forking ? 'on' : ''} disabled={forkWhy !== ''} onClick={() => setForking(v => !v)}>分支對話</button></span>}
            {!isSub && !a.simulated && <button role="menuitem" className={`need-full ${a.terminal ? 'on' : ''}`} disabled={busy} onClick={() => void toggleTerminal()} title="切換到原生 CLI 的終端機畫面,或回到對話模式">{a.terminal ? '回到對話' : '終端機'}</button>}
            <button role="menuitem" className={raw ? 'on' : ''} onClick={() => setRaw(v => !v)} title="切換原始輸出">原始輸出{raw && <i className="active-dot" />}</button>
            {isChief && <button role="menuitem" className="need-full" onClick={() => void window.nexus.setChief(null)} title="不再把這個節點當總管;它會收到通知,不再套用總管守則">解除總管</button>}
            <div className="menu-sep need-full" role="separator" />
            {isSub
              ? <button role="menuitem" className="danger-item need-full" onClick={() => void window.nexus.removeAgent(a.id)} title="只從面板移除,不會停止子代理">從面板移除</button>
              : <button role="menuitem" className="danger-item dlg-terminate need-full" onClick={() => setRm(r => r ?? 'ask')} disabled={rm === 'busy'}>終止…</button>}
          </MenuButton>
          <span className="dlg-sep" aria-hidden />
          <button className={`ghost dlg-full ${full ? 'on' : ''}`} onClick={toggleFull} title={full ? '縮成下半部,上方看得到原本的頁面(Alt+F)' : '展開成全畫面(Alt+F)'} aria-label={full ? '縮小對話視窗' : '展開對話視窗'}>{full ? '▼ 縮小' : '▲ 全畫面'}</button>
          <button className="ghost" onClick={onClose} aria-label="關閉">✕</button>
        </header>

        {rm && !isSub && (
          <div className="dlg-settings dlg-remove need-full">
            {rm === 'memoir'
              ? <span className="muted">刪除前,要不要也請「{a.name}」用第一人稱寫一章回憶錄,存進記憶庫(未確認,在記憶庫管理 app 確認)?</span>
              : <span className="muted">終止「{a.name}」前,要先請它寫一份工作總結,和任務統計一起封存進記憶庫嗎?之後建立同名節點時可以接回。</span>}
            <span className="spacer" />
            {rmNote && <span className="muted">{rmNote}</span>}
            {rm === 'memoir'
              ? <>
                <button className="primary" onClick={() => void removeWith(rmMode, true)}>寫回憶錄再刪除</button>
                <button className="ghost" onClick={() => void removeWith(rmMode, false)}>不用寫回憶錄</button>
              </>
              : <>
                <button className="primary" disabled={rm === 'busy'} onClick={() => chooseRemove('summary')}>先請它寫工作總結再刪除</button>
                <button className="danger" disabled={rm === 'busy'} onClick={() => chooseRemove('stats')}>直接刪除(只存統計)</button>
              </>}
            <button className="ghost" disabled={rm === 'busy'} onClick={() => { setRm(null); setRmNote(''); }}>取消</button>
          </div>
        )}

        {/* 設定、分支、轉移工作區、角色卡與聲音:放在一個可以捲動的區塊,展開再多也不會壓到下面的對話紀錄。
            設定分成三張卡片(白板 #251):基本設定與權限、角色卡與聲音、工作區與維護;長說明收進「?」 */}
        {(editing || (forking && !forkWhy)) && <div className="dlg-panels">
        {editing && (
          <div className="dlg-cards">
            <section className="s-card s-basic">
              <div className="s-card-head">
                <span>基本設定與權限</span>
                <Help title="重新啟動" align="right">{cap?.approvals === false ? '換模型會重新啟動 session' : '換模型或權限模式會重新啟動 session'},對話內容保留(節點要先停下來)。要換工作目錄請用「工作區與維護」的「轉移工作區」。</Help>
              </div>
              <div className="dlg-settings dlg-basic">
                <label>名稱<input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} /></label>
                <label>角色
                  <select value={form.character} onChange={e => setForm(f => ({ ...f, character: e.target.value }))}>
                    <option value="">預設([REDACTED])</option>
                    {characters.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </label>
                <label>模型
                  <input list="dlg-models" value={form.model} onChange={e => setForm(f => ({ ...f, model: e.target.value }))} placeholder="預設" />
                  <datalist id="dlg-models">{(cap?.models ?? []).map(m => <option key={m} value={m} />)}</datalist>
                </label>
                {cap?.approvals !== false ? (
                  <label>權限模式
                    <select value={form.permissionMode} onChange={e => setForm(f => ({ ...f, permissionMode: e.target.value as PermissionMode }))}>
                      <option value="ask">每次詢問</option>
                      <option value="auto">自動執行</option>
                    </select>
                  </label>
                ) : (
                  <label><span className="lbl">呼叫節點與開會<Help title="呼叫節點與開會">這個後台自己的動作照「允許的工具」白名單,不受這個設定影響;這裡只決定它呼叫其他節點或召開會議前要不要先問你。切換不必重新啟動。</Help></span>
                    <select value={form.permissionMode} onChange={e => setForm(f => ({ ...f, permissionMode: e.target.value as PermissionMode }))}>
                      <option value="ask">每次詢問</option>
                      <option value="auto">自動(不先問你)</option>
                    </select>
                  </label>
                )}
                <div className="fork-check sleep-lock">
                  <label title="鎖定時,白板派給它的工作不會自動喚醒它(項目上會寫原因),總管也不能用 node_power 喚醒;你自己按「喚醒」不受影響"><span><input type="checkbox" checked={form.sleepLock} onChange={e => setForm(f => ({ ...f, sleepLock: e.target.checked }))} /> 鎖定休眠</span></label>
                  <Help title="鎖定休眠">鎖定時,白板派給它的工作不會自動喚醒它(項目上會寫原因),總管也不能用 node_power 喚醒;你自己按「喚醒」不受影響。</Help>
                </div>
                {form.permissionMode === 'auto' && a.permissionMode !== 'auto' && <span className="note warn">{isChief ? '總管會在不問你的情況下,把工作交給其他節點執行。建議維持「每次詢問」,分派前先由你確認。' : cap?.approvals === false ? '它呼叫其他節點或召開會議時不會先問你;被呼叫的節點仍照自己的權限模式執行。' : '修改檔案與一般指令不會再詢問,只有判斷為有風險或超出工作目錄的動作才會擋下或詢問。'}</span>}
              </div>
              {a.backend === 'antigravity' && <AgyAllowEditor />}
              <div className="dlg-settings s-card-foot">
                <span className="spacer" />
                <button onClick={() => setEditing(false)}>取消</button>
                <button className="primary" disabled={!form.name.trim()} onClick={() => void save()}>儲存</button>
              </div>
            </section>
            <div className="s-col">
              <section className="s-card s-persona">
                <div className="s-card-head"><span>角色卡與聲音</span></div>
                {form.character ? <PersonaEditor character={form.character} /> : <span className="muted">預設角色沒有角色卡與聲音;在「角色」選一個角色後可以檢視與編輯。</span>}
              </section>
              <section className="s-card s-maint">
                <div className="s-card-head"><span>工作區與維護</span></div>
                <MovePanel agent={a} busy={busy} onDone={n => { setEditing(false); setNote(''); void n; }} />
                <RenewPanel agent={a} busy={busy} onDone={n => { setEditing(false); setNote(''); void n; }} />
                <HealthPanel agent={a} busy={busy} />
              </section>
            </div>
          </div>
        )}
        {forking && !forkWhy && (
          <ForkPanel source={{ kind: 'agent', agentId: a.id }} cwd={a.cwd} defaultName={`${a.name}-分支`} model={a.model} models={cap?.models ?? []}
            warn={busy ? '節點正在執行:分支點是目前已寫入紀錄的對話,進行中的這一回合可能不完整或沒有包含在內。' : undefined}
            onCancel={() => setForking(false)} onDone={n => { setForking(false); onOpen?.(n.id); }} />
        )}
        </div>}
        {note && <div className="line err">{note}</div>}

        {a.worktree && (
          <div className="dlg-worktree">
            <span className="tag-model">獨立工作區</span>
            <span>分支 <b>{a.worktree.branch}</b>(基於 {a.worktree.base})</span>
            {wt && <span className="muted">{wt.exists ? `${wt.ahead} 筆提交${wt.dirty ? ' · 有未提交的修改' : ''}` : '工作區資料夾已不存在'}</span>}
            <span className="spacer" />
            {wtMsg && <span className="wt-msg" title={wtMsg}>{wtMsg}</span>}
            <button className="need-full" disabled={wtBusy || busy || !wt?.exists || (!wt.dirty && wt.ahead === 0)} title="先提交工作區裡的修改,再合併回原本的分支;有衝突會自動取消"
              onClick={() => void wtAction(() => window.nexus.mergeWorktree(a.id), sha => `已合併回 ${a.worktree!.base}(${sha})`)}>合併回 {a.worktree.base}</button>
            <button className="need-full" disabled={wtBusy || busy || !wt?.exists || (!wt.dirty && wt.ahead === 0)} title="推送這個分支並用 GitHub CLI 開 PR"
              onClick={() => void wtAction(() => window.nexus.openPullRequest(a.id), url => `PR 已建立:${url}`)}>開 PR</button>
          </div>
        )}

        {a.terminal ? <TerminalView agentId={a.id} /> : <>
        <div className="dlg-stream" ref={scroller} onScroll={e => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
          {raw
            ? <pre className="raw">{events.slice(-300).map(e => JSON.stringify(e)).join('\n')}</pre>
            : items.length === 0 && !live
              ? <div className="muted hint">{isSub ? '子代理還沒有回報任何活動。' : offline ? '節點目前沒有在執行。' : '在下方輸入指令開始。'}</div>
              : <>{items.map(it => {
                if (it.kind === 'user') return <div key={it.seq} className="msg user"><span className="who">你</span><p>{it.text}</p></div>;
                if (it.kind === 'agent') return <div key={it.seq} className="msg agent"><span className="who">{a.name}</span><Markdown text={it.text} agentId={a.id} /></div>;
                if (it.kind === 'image') return <div key={it.seq} className="msg agent image"><span className="who">{a.name}</span><div className="md"><MdImage src={it.path} agentId={a.id} />{it.caption && <div className="md-caption">{it.caption}</div>}</div></div>;
                if (it.kind === 'sub') return <div key={it.seq} className="line sub">{it.text}</div>;
                if (it.kind === 'error') return <div key={it.seq} className="line err">錯誤:{it.text}</div>;
                if (it.kind === 'approval') return <div key={it.seq} className="line appr">請求授權:{it.tool} · {it.summary}{it.decision ? ` → ${DECISION[it.decision]}` : ''}</div>;
                return (
                  <details key={it.seq} className={`tool ${it.status}`}>
                    <summary><i />{it.name}<span>{it.summary}</span><em>{it.status === 'running' ? '執行中' : it.status === 'failed' ? '失敗' : '完成'}</em></summary>
                    {it.input && <pre>{it.input}</pre>}
                    {it.output && <pre className="out">{it.output}</pre>}
                  </details>
                );
              })}{live && <div className="msg agent live"><span className="who">{a.name}</span><Markdown text={live} tail={<span className="caret" />} agentId={a.id} /></div>}</>}
        </div>

        {a.pendingQuestion && <QuestionPanel key={a.pendingQuestion.requestId} agentId={a.id} pending={a.pendingQuestion} />}

        {p && (
          <div className="dlg-approval">
            <div className="appr-text">
              <b>需要你的授權</b>
              <span>{p.tool} · {p.summary}</span>
              {p.detail && <details><summary>檢視完整內容</summary><pre>{p.detail}</pre></details>}
            </div>
            <button className="primary warn need-op" onClick={() => { uiSound('send'); void window.nexus.respondApproval(a.id, p.requestId, 'allow'); }}>允許</button>
            {p.canAllowSession && <button className="need-op" onClick={() => { uiSound('send'); void window.nexus.respondApproval(a.id, p.requestId, 'allow_session'); }}>本次 session 都允許</button>}
            <button className="need-op" onClick={() => { uiSound('back'); void window.nexus.respondApproval(a.id, p.requestId, 'deny'); }}>拒絕</button>
          </div>
        )}

        {isSub ? <div className="dlg-readonly">子代理由上層節點指揮,這裡只能觀看它的進度。要下指令請到 {parentName || '上層節點'}。</div> : (
        <div className="dlg-inputwrap">
        {a.quotaHold && (
          <div className="queue-paused quota-hold">
            <span>等額度恢復:{a.quotaHold.resetsAt ? `約 ${resetLabel(a.quotaHold.resetsAt)} 重置後自動繼續` : '讀不到重置時間,額度資料顯示恢復後(最晚 5 小時後試一次)自動繼續'}。自己送出下一句就不再自動繼續。</span>
          </div>
        )}
        {a.queued.length > 0 && (
          <div className="dlg-queue">
            {a.queuePaused && (
              <div className="queue-paused">
                <span>佇列已暫停:{a.queuePaused}。手動送出下一句或按「繼續」後恢復。</span>
                <button className="primary" onClick={() => void window.nexus.resumeQueue(a.id)}>繼續</button>
              </div>
            )}
            {a.queued.map((q, i) => (
              <div key={q.id} className="queue-item">
                <span className="queue-no">排隊 {i + 1}</span>
                {qEdit?.id === q.id
                  ? <>
                    <input autoFocus value={qEdit.text} onChange={e => setQEdit({ id: q.id, text: e.target.value })}
                      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); saveQueued(); } else if (e.key === 'Escape') { e.stopPropagation(); setQEdit(null); } }} />
                    <button className="ghost" disabled={!qEdit.text.trim()} onClick={saveQueued}>儲存</button>
                    <button className="ghost" onClick={() => setQEdit(null)}>取消編輯</button>
                  </>
                  : <>
                    <span className="queue-text" title={q.text}>{q.text}</span>
                    <button className="ghost" onClick={() => setQEdit({ id: q.id, text: q.text })}>編輯</button>
                    <button className="ghost" onClick={() => void window.nexus.cancelQueued(a.id, q.id)}>取消</button>
                  </>}
              </div>
            ))}
          </div>
        )}
        {files.length > 0 && (
          <div className="dlg-files">
            {files.map(f => {
              const name = f.split(/[\\/]/).pop() ?? f;
              const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toUpperCase() ?? '?';
              return (
                <span key={f} className="file-chip" title={`${ATTACHMENT_LABEL[attachmentKind(f)]} · ${f}`}>
                  {previews[f] ? <img className="file-thumb" src={previews[f]!} alt="" /> : <i className="file-ext">{ext}</i>}
                  <span className="file-name">{name}</span>
                  <em className={embeds(f) ? 'embed' : 'pathonly'} title={embeds(f) ? '會直接交給模型看' : '這個後台不能內嵌這種檔案,只會把路徑寫進指令'}>{embeds(f) ? '內嵌' : '僅路徑'}</em>
                  <button className="ghost" onClick={() => setFiles(cur => cur.filter(x => x !== f))} aria-label="移除">✕</button>
                </span>
              );
            })}
          </div>
        )}
        {(offerDraft || offerMemoir || draftMsg) && (
          <div className="dlg-draft need-op">
            {offerDraft && <button className="ghost need-op" disabled={offline || rm === 'busy' || !!draft?.removing} onClick={requestDraft} title={`上次儲存之後已累積約 ${draftChars} 字的對話。請這個節點整理成記憶草稿(未確認),之後在記憶庫管理 app 確認`}>儲存這段記憶</button>}
            {offerMemoir && <button className="ghost need-op" disabled={offline || rm === 'busy' || !!draft?.removing || !!draft?.memoirBusy} onClick={requestMemoir} title="請這個節點用第一人稱寫一章回憶錄(未確認,每天最多 3 份),之後在記憶庫管理 app 確認">寫回憶錄</button>}
            {draftMsg && <span className="muted">{draftMsg}</span>}
          </div>
        )}
        <div className={`dlg-input ${tall ? 'tall' : ''}`}>
          <button className="ghost attach" disabled={offline} onClick={() => void window.nexus.pickFiles().then(addFiles)} title="附加檔案或圖片(也可以把檔案拖進來,或在輸入框貼上截圖)">附加</button>
          <MicButton disabled={offline} onText={t => setText(cur => (cur.trim() ? `${cur.trimEnd()} ${t}` : t))} onNote={setNote} />
          <textarea
            rows={1}
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={onKey}
            onPaste={onPaste}
            disabled={offline}
            placeholder={offline ? '節點沒有在執行,請先喚醒' : interject ? (tall ? '執行中:Ctrl+Enter 插話(併進這個回合),Alt+Enter 排隊' : '執行中:Enter 插話(併進這個回合),Alt+Enter 排到回合完成後') : busy ? '執行中,可輸入下一句按「排隊」(Alt+Enter),或按右側中斷' : tall ? '多行編輯:Enter 換行,Ctrl+Enter 送出' : '輸入指令,Enter 送出,Shift+Enter 換行'}
            autoFocus
          />
          <button className={`ghost dlg-tall ${tall ? 'on' : ''}`} onClick={() => setTall(v => !v)} title={tall ? '收回成單行(Alt+E)' : '展開輸入框,方便寫多行的指令(Alt+E)'} aria-label={tall ? '收回輸入框' : '展開輸入框'}>{tall ? '收回' : '展開'}</button>
          {interject && <button className="primary" disabled={!canSend} onClick={send} title="併進正在執行的這個回合,節點會在目前的工作中一起處理(Enter)">插話</button>}
          {busy && <button className={interject ? '' : 'primary'} disabled={!canQueue} onClick={queue} title="排進佇列,這個回合完成後自動送出(Alt+Enter)">排隊</button>}
          {busy
            ? <button className="danger" onClick={() => void window.nexus.interrupt(a.id)}>中斷</button>
            : <button className="primary" disabled={!canSend} onClick={send}>送出</button>}
        </div>
        </div>
        )}
        </>}
      </div>
    </section>
  );
}

/**
 * 會議室的旁聽視窗(任務清單 2-7):沿用對話視窗的外框、立繪區、對話串與輸入列的樣式。
 * 內容是整場會議的逐字發言(標明發言者與第幾輪;第 0 輪是主控台的說明,用系統訊息的樣式),立繪換成正在發言的節點。
 * 唯讀:會議只由主持節點控制,這裡不能插話、不能結束會議,也沒有設定、休眠、終止等節點操作。
 */
export function MeetingDialog({ meeting: m, agents, ended, onClose }: { meeting: MeetingView; agents: Record<string, AgentInfo>; ended: boolean; onClose: () => void }) {
  const [full, setFull] = useState(() => localStorage.getItem('nexus.dlgHalf') !== '1');
  const toggleFull = () => setFull(v => { localStorage.setItem('nexus.dlgHalf', v ? '1' : '0'); return !v; });
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'f') { e.preventDefault(); toggleFull(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [m.transcript.length, m.speakerId, ended]);

  const nameOf = (id: string) => (id === m.hostId ? m.hostName : m.participants.find(p => p.id === id)?.name ?? agents[id]?.name ?? '');
  const speakerId = ended ? null : m.speakerId;
  const speakerName = speakerId ? nameOf(speakerId) : '';
  // 立繪:正在發言的節點;換人之間(還沒有人在發言)留在最後一位發言的節點,再不然是主持人
  const shownId = speakerId ?? m.transcript.findLast(t => t.nodeId)?.nodeId ?? m.hostId;
  const shown = agents[shownId];
  const isHost = shownId === m.hostId;
  const progress = ended ? '會議已結束' : `${m.round > 0 ? `第 ${m.round}/${m.rounds} 輪` : `開場 · 共 ${m.rounds} 輪`} · 正在發言:${speakerName || '(換人中)'}`;
  const spoke = m.transcript.some(t => t.round > 0);

  return (
    <section className={`dialog meeting-dialog ${full ? 'full' : ''} ${ended ? 'ended' : ''}`} data-meeting={m.id} aria-label={`會議室:${m.topic}`}>
      <div className="dlg-portrait meeting-portrait" data-speaker={shownId}>
        {/* 換發言者時重新掛載,沒有立繪就退回預設圖 */}
        <Portrait key={shownId} backend={shown?.backend ?? 'claude'} state={shown?.state ?? 'idle'} character={shown?.character ?? ''} place="meeting" agentId={shownId} />
        <div className="mp-caption">
          <span className={`mp-role ${isHost ? 'host' : ''}`}>{isHost ? '主持人' : '與會節點'}</span>
          <b title={nameOf(shownId)}>{nameOf(shownId)}</b>
        </div>
      </div>
      <div className="dlg-main">
        <header className="dlg-id">
          <span className="tag-meeting" title="會議室:進行中的會議,不是節點,只能旁聽"><i className="live-dot" />{ended ? 'MEETING · 已結束' : 'MEETING · LIVE'}</span>
          <b title={m.topic}>會議室 · {m.topic.replace(/\s+/g, ' ')}</b>
          <span className="muted meeting-who" title={[m.hostName, ...m.participants.map(p => p.name)].join('、')}>主持 {m.hostName} · 與會 {m.participants.map(p => p.name).join('、')}</span>
          <span className="spacer" />
          <span className="state meeting-progress">{progress}</span>
          <button className={`ghost dlg-full ${full ? 'on' : ''}`} onClick={toggleFull} title={full ? '縮成下半部,上方看得到原本的頁面(Alt+F)' : '展開成全畫面(Alt+F)'} aria-label={full ? '縮小對話視窗' : '展開對話視窗'}>{full ? '▼ 縮小' : '▲ 全畫面'}</button>
          <button className="ghost" onClick={onClose} aria-label="關閉">✕</button>
        </header>
        <div className="dlg-stream" ref={scroller} onScroll={e => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
          {m.transcript.length === 0 && !speakerId && <div className="muted hint">會議剛開始,還沒有人發言。</div>}
          {m.transcript.map((t, i) => <MeetingLine key={i} line={t} hostId={m.hostId} hostName={m.hostName} />)}
          {speakerId && <div className="line sub meeting-typing">{speakerName} 正在發言…<span className="caret" /></div>}
        </div>
        <div className="dlg-inputwrap">
          {ended && <div className="meeting-ended" role="status">{spoke ? '會議已結束,紀錄已存進記憶庫。' : '會議已結束(沒有人發言,不留紀錄)。'}</div>}
          <div className="dlg-input meeting-readonly">
            <textarea rows={1} disabled readOnly value="" placeholder="會議由主持節點主持,這裡只能旁聽" aria-label="會議由主持節點主持,這裡只能旁聽" />
            <button className="primary" disabled title="會議室是唯讀的:不能插話或結束會議">送出</button>
          </div>
        </div>
      </div>
    </section>
  );
}

type MeetingLineData = MeetingView['transcript'][number];

/**
 * 逐字紀錄的一則(主控台的說明或一則發言)。每次推送都是新的物件,所以依內容比較:
 * 內容沒變就不重畫,長會議時只有新增的那則要跑 Markdown。
 */
const MeetingLine = memo(function MeetingLine({ line: t, hostId, hostName }: { line: MeetingLineData; hostId: string; hostName: string }) {
  if (t.round === 0) return <div className="line sub meeting-note">主控台:{t.name === '主控台' ? '' : `${t.name} `}{t.text}{t.inRound ? `(第 ${t.inRound} 輪)` : ''}</div>;
  const host = t.nodeId === hostId;
  return (
    <div className={`msg agent meeting-msg ${host ? 'host' : ''}`} data-node={t.nodeId ?? ''} data-round={t.round}>
      {/* 主持人的發言在紀錄裡叫「名稱(主持人)」;這裡另外標「主持人」,名稱欄只放名稱 */}
      <span className="who" title={t.name}>{host ? hostName : t.name}</span>
      <div className="mm-body">
        <div className="mm-meta">第 {t.round} 輪{host ? ' · 主持人' : ''}</div>
        <Markdown text={t.text} agentId={t.nodeId ?? hostId} />
      </div>
    </div>
  );
}, (a, b) => a.hostId === b.hostId && a.hostName === b.hostName && a.line.round === b.line.round && a.line.name === b.line.name
  && a.line.nodeId === b.line.nodeId && a.line.text === b.line.text && a.line.inRound === b.line.inRound);
