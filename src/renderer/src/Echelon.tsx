import { uiSound } from './sound';
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { backendLabel, STATE_LABEL, type AgentInfo, type MeetingView } from '../../shared/types';
import { moveRelative, topOrder } from '../../shared/node-order';
import { canReserve } from './Base';
import { Portrait } from './Portrait';
import { usePortraitMode } from './portrait-mode';
import { backendColorNum, hex } from './theme';
import { StateTag } from './StateTag';
import { askText, folderOf, inTeam, isFault } from './pages';

type Filter = 'all' | 'wait' | 'plan' | 'run' | 'idle' | 'fault';
const FILTERS: Array<{ id: Filter; label: string; test: (a: AgentInfo) => boolean }> = [
  { id: 'all', label: '全部', test: () => true },
  { id: 'wait', label: '等你處理', test: a => a.state === 'awaiting' },
  { id: 'plan', label: '規劃中', test: a => a.state === 'planning' },
  { id: 'run', label: '執行中', test: a => a.state === 'working' },
  { id: 'idle', label: '待命', test: a => a.state === 'idle' },
  { id: 'fault', label: '異常', test: a => isFault(a.state) },
];
const fullAccess = !window.nexus.access || window.nexus.access.role === 'full';
const canOperate = !window.nexus.access || window.nexus.access.role !== 'viewer';
/** 拖曳用自己的資料類型,不和檔案、文字的拖放混在一起。 */
const MIME = 'application/x-nexus-node';

/** 角色的 Q 版頭像(主控台內的圖檔);沒有就是 null。讀過的留著。 */
const avatars = new Map<string, Promise<string | null>>();
export function useAvatar(character: string, on: boolean): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    if (!on || !character) return;
    let alive = true;
    const p = avatars.get(character) ?? window.nexus.getAvatar(character).catch(() => null);
    avatars.set(character, p);
    void p.then(u => { if (alive) setUrl(u); if (!u) avatars.delete(character); });
    return () => { alive = false; };
  }, [character, on]);
  return url;
}

function Reserve({ a, avatarsOn, chief, onDeploy, onOpen, onDrag }: { a: AgentInfo; avatarsOn: boolean; chief: boolean; onDeploy: () => void; onOpen: () => void; onDrag: (id: string | null) => void }) {
  const url = useAvatar(a.character, avatarsOn);
  return (
    <div className="rs-card" data-node={a.id} draggable={canOperate}
      onDragStart={e => { e.dataTransfer.setData(MIME, a.id); e.dataTransfer.effectAllowed = 'move'; onDrag(a.id); }} onDragEnd={() => onDrag(null)}>
      <button className="rs-main" onClick={canOperate ? onDeploy : onOpen} title={canOperate ? `把「${a.name}」編入編隊(喚醒節點,接回原本的對話;不會送出指令)` : `打開「${a.name}」的對話`}>
        <span className="rs-pic" style={{ borderColor: hex(backendColorNum(a.backend)) }}>{url ? <img src={url} alt="" draggable={false} /> : a.name.slice(0, 1)}</span>
        <span className="rs-text"><b>{a.name}</b><small>{chief ? '總管 · ' : ''}{backendLabel(a.backend)}{a.sleepLock ? ' · 鎖定休眠' : ''}</small></span>
      </button>
      <button className="ghost rs-open" onClick={onOpen} title={`看「${a.name}」的對話,不喚醒`}>對話</button>
    </div>
  );
}

/**
 * 節點編隊:醒著的節點排成直式卡片,休眠的放在下方的編組庫。
 * 編入編隊就是既有的「喚醒」,收進編組庫就是既有的「休眠」,沒有另外一份編組名單;
 * 排列順序用既有的節點順序(nodeOrder),總管固定排第一。
 */
export function Echelon({ agents, chiefId, order, meetings, avatarsOn, onSelect, onRoom, onAdd, onOld }: { agents: AgentInfo[]; chiefId: string | null; order: string[]; meetings: MeetingView[]; avatarsOn: boolean; onSelect: (id: string) => void; onRoom: (id: string) => void; onAdd: () => void; onOld: () => void }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; side: 'before' | 'after' } | 'team' | 'bank' | null>(null);
  const [error, setError] = useState('');
  const portraits = usePortraitMode() !== 'off';
  // 送出後到狀態回來之前先用新的順序畫,放開時卡片才不會跳回去
  const [local, setLocal] = useState<string[] | null>(null);
  useEffect(() => setLocal(null), [order]);
  const errTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(errTimer.current), []);
  const fail = (what: string) => (e: unknown) => {
    setError(`${what}:${String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`);
    clearTimeout(errTimer.current);
    errTimer.current = setTimeout(() => setError(''), 8000);
  };

  const ids = useMemo(() => topOrder(agents, local ?? order), [agents, order, local]);
  const { team, bank, subs } = useMemo(() => {
    const byId = new Map(agents.map(a => [a.id, a]));
    const tops = ids.map(id => byId.get(id)!);
    const chiefFirst = [...tops].sort((a, b) => Number(b.id === chiefId) - Number(a.id === chiefId));
    const kids = new Map<string, AgentInfo[]>();
    for (const a of agents) if (a.parentId && byId.has(a.parentId)) kids.set(a.parentId, [...(kids.get(a.parentId) ?? []), a]);
    return { team: chiefFirst.filter(inTeam), bank: chiefFirst.filter(a => !inTeam(a)), subs: kids };
  }, [agents, ids, chiefId]);
  // 這次打開頁面之後才上來的節點:進場動作和一般換頁不同(改篩選條件不算)
  const known = useRef<Set<string> | null>(null);
  const deployed = useRef(new Set<string>());
  const inNow = new Set(team.map(a => a.id));
  if (known.current) for (const id of inNow) if (!known.current.has(id)) deployed.current.add(id);
  for (const id of deployed.current) if (!inNow.has(id)) deployed.current.delete(id);
  known.current = inNow;
  const shown = team.filter(FILTERS.find(f => f.id === filter)!.test);

  const dragged = dragId ? agents.find(a => a.id === dragId) ?? null : null;
  const fromBank = !!dragged && !inTeam(dragged);
  // 拖到一半節點換了狀態:卡片會搬到另一區,瀏覽器不會再送 dragend,自己收掉標示
  const dragState = useRef('');
  useEffect(() => { if (dragged && dragState.current !== dragged.state) end(); }, [dragged?.state]);
  const startDrag = (id: string | null) => { dragState.current = agents.find(a => a.id === id)?.state ?? ''; setDragId(id); };
  // 只有「全部」時能調整順序:篩選後看不到其他卡片,放下的位置會和看到的不同
  const canSort = fullAccess && filter === 'all';
  const wake = (id: string) => void window.nexus.wake(id).then(() => uiSound('deploy')).catch(fail('編入編隊失敗'));
  const rest = (id: string) => void window.nexus.sleep(id).catch(fail('收進編組庫失敗'));
  const place = (id: string, ref: string, side: 'before' | 'after') => {
    if (!canSort || id === chiefId || ref === id) return;
    // 總管只是畫面上固定排第一,實際順序可能在後面:放到它後面就是排到其他節點的最前面
    const lead = ref === chiefId ? ids.find(x => x !== chiefId && x !== id) : undefined;
    if (ref === chiefId && !lead) return;
    const next = lead ? moveRelative(ids, id, lead, 'before') : moveRelative(ids, id, ref, side);
    setLocal(next);
    window.nexus.setNodeOrder(next).catch(e => { setLocal(null); fail('順序存不進去')(e); });
  };
  const end = () => { setDragId(null); setOver(null); };
  const isNode = (e: DragEvent) => e.dataTransfer.types.includes(MIME);
  const sideOf = (e: DragEvent<HTMLElement>): 'before' | 'after' => { const r = e.currentTarget.getBoundingClientRect(); return e.clientX < r.left + r.width / 2 ? 'before' : 'after'; };
  const dropTeam = (e: DragEvent, ref?: string, side: 'before' | 'after' = 'after') => {
    if (!isNode(e)) return;
    e.preventDefault(); e.stopPropagation();
    const a = agents.find(x => x.id === e.dataTransfer.getData(MIME));
    end();
    if (!a) return;
    if (ref) place(a.id, ref, side);
    if (!inTeam(a)) wake(a.id);
  };

  return (
    <div className="page ech" data-page="echelon">
      <div className="ech-bar">
        <div className="ech-filters" role="group" aria-label="依狀態篩選">
          {FILTERS.map(f => { const n = team.filter(f.test).length; return <button key={f.id} data-filter={f.id} className={`${filter === f.id ? 'on' : ''} ${f.id === 'wait' && n ? 'warn' : f.id === 'fault' && n ? 'bad' : ''}`} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label} <b>{n}</b></button>; })}
        </div>
        <span className="spacer" />
        {error && <span className="ech-err" role="alert">{error}</span>}
      </div>
      {meetings.map(m => (
        <button key={m.id} className="ech-meeting" onClick={() => onRoom(m.id)} title="旁聽這場會議">
          <i className="live-dot" /><b>會議中</b><span>{m.topic}</span><em>主持 {m.hostName} · {m.round > 0 ? `第 ${m.round}/${m.rounds} 輪` : '開場'}</em>
        </button>
      ))}
      <div className={`ech-team ${over === 'team' ? 'drop' : ''} ${fromBank ? 'can-drop' : ''}`}
        onDragOver={e => { if (isNode(e) && fromBank) { e.preventDefault(); if (over !== 'team') setOver('team'); } }} onDrop={e => dropTeam(e)}>
        {shown.map((a, i) => {
          const kids = subs.get(a.id) ?? [];
          const mark = over && typeof over === 'object' && over.id === a.id ? `mark-${over.side}` : '';
          const ctx = a.context ? Math.min(100, Math.round((a.context.used / a.context.max) * 100)) : null;
          return (
            <article key={a.id} data-node={a.id} className={`op-card s-${a.state} ${deployed.current.has(a.id) ? 'deployed' : ''} ${a.id === chiefId ? 'chief' : ''} ${mark} ${dragId === a.id ? 'dragging' : ''}`}
              draggable={canOperate && a.id !== chiefId ? true : canOperate && canReserve(a)}
              onDragStart={e => { e.dataTransfer.setData(MIME, a.id); e.dataTransfer.effectAllowed = 'move'; startDrag(a.id); }} onDragEnd={end}
              onDragOver={e => { if (!isNode(e) || (!fromBank && !canSort)) return; e.preventDefault(); e.stopPropagation(); if (dragId === a.id || !canSort) return; const side = a.id === chiefId ? 'after' : sideOf(e); if (!(typeof over === 'object' && over?.id === a.id && over.side === side)) setOver({ id: a.id, side }); }}
              onDrop={e => dropTeam(e, a.id, a.id === chiefId ? 'after' : sideOf(e))}>
              <button className="op-main" onClick={() => onSelect(a.id)} title={`打開「${a.name}」的對話`}>
                <span className="op-top"><i>{String(i + 1).padStart(2, '0')}</i>{a.id === chiefId && <em className="op-chief">總管</em>}<StateTag state={a.state} terminal={a.terminal} /></span>
                <span className="op-pic">{portraits && <Portrait backend={a.backend} state={a.state} character={a.character} agentId={a.id} still />}</span>
                <span className="op-name">{a.name}</span>
                <span className="op-sub"><i style={{ background: hex(backendColorNum(a.backend)) }} />{backendLabel(a.backend)} · {folderOf(a.cwd)}</span>
                <span className="op-now">{askText(a) || STATE_LABEL[a.state]}</span>
                <span className="op-ctx" title={a.context ? `記憶空間已用 ${ctx}%` : '還沒有記憶空間的用量資料'}><small>記憶空間</small><span><i style={{ width: `${ctx ?? 0}%` }} /></span><small>{ctx === null ? '--' : `${ctx}%`}</small></span>
              </button>
              {kids.length > 0 && <div className="op-subs">{kids.map(k => <button key={k.id} className={`s-${k.state}`} onClick={() => onSelect(k.id)} title={`子代理:${k.name}(${STATE_LABEL[k.state]})`}>↳ {k.name}</button>)}</div>}
              <div className="op-foot need-op">
                {a.queued.length > 0 && <span>排隊 {a.queued.length}</span>}
                {a.permissionMode === 'auto' && <span>自動執行</span>}
                <button className="ghost" disabled={!canReserve(a)} onClick={() => rest(a.id)} title={canReserve(a) ? '收進編組庫:讓節點休眠,對話會保留' : '執行中、等你處理或終端機模式時不能收進編組庫'}>收進編組庫</button>
              </div>
            </article>
          );
        })}
        {!shown.length && filter !== 'all' && <p className="ech-empty">沒有符合的節點。</p>}
        {filter === 'all' && (
          <div className="op-card op-new need-full">
            <button className="op-add" onClick={onAdd}><b aria-hidden>+</b>編入新節點</button>
            <button className="op-old" onClick={onOld} title="接回終止過的節點,或三家 CLI 留在這台電腦上的舊對話">開啟舊 session</button>
          </div>
        )}
      </div>
      <section className={`ech-bank ${over === 'bank' ? 'drop' : ''} ${dragged && !fromBank && canReserve(dragged) ? 'can-drop' : ''}`} aria-label="編組庫"
        onDragOver={e => { if (isNode(e) && dragged && canReserve(dragged)) { e.preventDefault(); if (over !== 'bank') setOver('bank'); } }}
        onDrop={e => { if (!isNode(e)) return; e.preventDefault(); const a = agents.find(x => x.id === e.dataTransfer.getData(MIME)); end(); if (a && canReserve(a)) rest(a.id); }}>
        <header><b>編組庫</b><span>{bank.length}</span><em>{canOperate ? '休眠中的節點。點一下或拖到上方就編入編隊;把待命的卡片拖下來就收回。' : '休眠中的節點。'}</em></header>
        <div className="rs-list">
          {bank.map(a => <Reserve key={a.id} a={a} avatarsOn={avatarsOn} chief={a.id === chiefId} onDeploy={() => wake(a.id)} onOpen={() => onSelect(a.id)} onDrag={id => { startDrag(id); if (!id) setOver(null); }} />)}
          {!bank.length && <p className="ech-empty">編組庫是空的,所有節點都在編隊裡。</p>}
        </div>
      </section>
    </div>
  );
}
