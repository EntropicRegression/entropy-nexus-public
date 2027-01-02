import { useEffect, useMemo, useRef, useState } from 'react';
import { backendLabel, STATE_LABEL, type AgentInfo, type Backend, type BackendUsage, type LinkInfo, type MeetingView, type TaskInfo } from '../../shared/types';
import { BoardScene, type BoardMore, type MapPins } from './board';
import { useAvatar } from './Echelon';
import { ago, HoverCard } from './Hover';
import { Markdown } from './Markdown';
import { markSeen, useReports, type ReportView } from './reports';
import { StateTag } from './StateTag';
import { askText, folderOf, inTeam, needsYou, useClock } from './pages';
import { backendColorNum, hex } from './theme';

const PINS_KEY = 'nexus.mapPins';
const BRIEF_KEY = 'nexus.mapBrief';
/** 節點在地圖上的位置只存在這個畫面(和節點的排列順序無關)。壞掉的資料當成沒有。 */
function loadPins(): MapPins {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(PINS_KEY) ?? '{}');
    if (!raw || typeof raw !== 'object') return {};
    return Object.fromEntries(Object.entries(raw as MapPins).filter(([, p]) => p && [p.x, p.y, p.at].every(Number.isFinite)));
  } catch { return {}; }
}

const since = (now: number, ts: number): string => {
  const m = Math.max(0, Math.floor((now - ts) / 60000));
  return m < 1 ? '不到 1 分鐘' : m < 60 ? `${m} 分鐘` : `${Math.floor(m / 60)} 小時 ${m % 60} 分`;
};

/** 選取節點的詳情卡:狀態、最近一次回報的全文與基本資料。 */
function Brief({ a, report, chief, parent, task, now, avatarsOn, pinned, onOpen, onUnpin }: { a: AgentInfo; report: ReportView | null; chief: boolean; parent: string; task: TaskInfo | null; now: number; avatarsOn: boolean; pinned: boolean; onOpen: () => void; onUnpin: () => void }) {
  const url = useAvatar(a.character, avatarsOn);
  const ctx = a.context && a.context.max > 0 ? Math.min(100, Math.round((a.context.used / a.context.max) * 100)) : null;
  const ask = askText(a);
  // 游標停在卡片上時進來的回報也算看過
  const inside = useRef(false);
  useEffect(() => { if (inside.current && report?.fresh) markSeen(a.id); }, [a.id, report?.seq, report?.fresh]);
  return (
    <article className={`mp-card s-${a.state}`} data-node={a.id} onPointerEnter={() => { inside.current = true; markSeen(a.id); }} onPointerLeave={() => { inside.current = false; }}>
      <div className="mp-top"><StateTag state={a.state} terminal={a.terminal} />{chief && <em className="op-chief">總管</em>}{a.stateSince ? <time title="維持目前狀態的時間">{since(now, a.stateSince)}</time> : null}</div>
      <div className="mp-id">
        <span className="rs-pic" style={{ borderColor: hex(backendColorNum(a.backend)) }}>{url ? <img src={url} alt="" /> : a.name.slice(0, 1)}</span>
        <span><b>{a.name}</b><small>{a.parentId ? `子代理${parent ? ` · ${parent}` : ''}` : backendLabel(a.backend)}{a.model ? ` · ${a.model}` : ''}</small></span>
      </div>
      {(ask || !report) && <p className="mp-now">{ask || STATE_LABEL[a.state]}</p>}
      {report && (
        <section className={`mp-report ${report.fresh ? 'fresh' : ''}`} aria-label="最近一次回報">
          <header><b>{a.state === 'idle' ? '最近回報' : '最近說的話'}</b>{report.fresh && <em>新</em>}<time>{ago(report.ts)}</time></header>
          <div className="md" tabIndex={0}><Markdown text={report.text} agentId={a.id} /></div>
        </section>
      )}
      <dl>
        {task && <><dt>任務</dt><dd>{task.title}</dd></>}
        <dt>專案</dt><dd title={a.cwd}>{folderOf(a.cwd)}</dd>
        <dt>權限</dt><dd>{a.permissionMode === 'auto' ? '自動執行' : '每次詢問'}</dd>
        {a.queued.length > 0 && <><dt>排隊</dt><dd>{a.queued.length} 則指令</dd></>}
        <dt>記憶空間</dt><dd>{ctx === null ? '還沒有資料' : `已用 ${ctx}%`}</dd>
      </dl>
      <button className={needsYou(a) ? 'primary mp-open' : 'mp-open'} onClick={onOpen}>進入對話</button>
      {pinned && <button className="ghost mp-unpin" onClick={onUnpin} title="拿掉你拖放的位置,回到自動排列">這個節點恢復自動排列</button>}
    </article>
  );
}

/**
 * 地圖:醒著的節點,可以拖到任何位置;右側是還沒看的回報、選取節點的詳情與進行中的連線。
 * 點一下選取、再點一下打開對話;詳情收起來或對話已經開著時,點一下就直接打開。
 */
export function MapPage({ agents, tasks, usage, selectedId, avatarsOn, chiefId, order, canReorder, links, meetings, roomId, onRoom, onSelect, onEchelon, onAddChief }: {
  agents: AgentInfo[]; tasks: TaskInfo[]; usage: Partial<Record<Backend, BackendUsage>>; selectedId: string | null; avatarsOn: boolean; chiefId: string | null; order: string[]; canReorder: boolean;
  links: LinkInfo[]; meetings: MeetingView[]; roomId: string | null;
  onRoom: (id: string) => void; onSelect: (id: string | null) => void; onEchelon: () => void; onAddChief: () => void;
}) {
  const now = useClock();
  const [hover, setHover] = useState<{ id: string; x: number; y: number } | null>(null);
  const [focusId, setFocusId] = useState<string | null>(selectedId);
  const [pins, setPins] = useState(loadPins);
  const [brief, setBrief] = useState(() => { const v = localStorage.getItem(BRIEF_KEY); return v ? v === '1' : window.innerWidth >= 1100; });
  useEffect(() => { if (selectedId) setFocusId(selectedId); }, [selectedId]);
  const team = useMemo(() => agents.filter(inTeam), [agents]);
  const reports = useReports(team);
  const news = team.filter(a => reports[a.id]?.fresh).sort((x, y) => reports[y.id].ts - reports[x.id].ts);
  const nameOf = (id: string) => agents.find(a => a.id === id)?.name ?? '已移除';
  const covered = !!selectedId || !!roomId;
  const focus = team.find(a => a.id === focusId) ?? null;
  const asks = links.filter(l => l.kind === 'ask' && l.active);
  const savePins = (next: MapPins) => { setPins(next); localStorage.setItem(PINS_KEY, JSON.stringify(next)); };
  // 存的時候順便清掉已經移除的節點(休眠的留著,喚醒後還在原位)
  const pin = (id: string, at: { x: number; y: number }) => savePins({ ...Object.fromEntries(Object.entries(pins).filter(([k]) => agents.some(a => a.id === k))), [id]: { ...at, at: Date.now() } });
  const unpin = (id: string) => { const next = { ...pins }; delete next[id]; savePins(next); };
  const pick = (id: string | null) => {
    if (id) markSeen(id);
    if (id && !covered && brief && focus?.id !== id) { setFocusId(id); return; }
    setFocusId(id);
    onSelect(id);
  };
  const toggleBrief = () => { localStorage.setItem(BRIEF_KEY, brief ? '0' : '1'); setBrief(!brief); };
  // 游標停在節點上一會兒,資訊卡裡的回報就算看過
  const hoverId = hover?.id ?? null, hoverNew = !!hoverId && !!reports[hoverId]?.fresh;
  useEffect(() => {
    if (!hoverId || !hoverNew) return;
    const t = setTimeout(() => markSeen(hoverId), 1200);
    return () => clearTimeout(t);
  }, [hoverId, hoverNew]);
  const resting = agents.filter(a => !a.parentId && !inTeam(a)).length;
  const hovered = hover ? team.find(a => a.id === hover.id) ?? null : null;
  return (
    <div className={`page map ${brief && !covered ? 'with-brief' : ''}`} data-page="map">
      <div className="map-field">
        <Board agents={team} reports={reports} selectedId={selectedId ?? focusId} avatars={avatarsOn} chiefId={chiefId} order={order} pins={pins} canReorder={canReorder} links={links} meetings={meetings} roomId={roomId} onRoom={onRoom} onSelect={pick} onHover={setHover} onAddChief={onAddChief} onPin={pin} />
        {hovered && hover && <HoverCard agent={hovered} report={reports[hovered.id] ?? null} usage={usage[hovered.backend]} x={hover.x} y={hover.y} />}
      </div>
      {!covered && (
        <div className="map-bar">
          <button onClick={onEchelon} title="休眠中的節點不顯示在地圖上;按一下到「節點」喚醒">休眠中 <b>{resting}</b></button>
          <span className="spacer" />
          {team.some(a => pins[a.id]) && <button className="map-reset" onClick={() => savePins({})} title="拿掉所有拖放過的位置">恢復自動排列</button>}
          <button className="map-toggle" aria-expanded={brief} onClick={toggleBrief} title={brief ? '收起詳情與連線;收起時點節點會直接打開對話' : '顯示新回報、選取節點的詳情與進行中的連線'}>{brief ? '收起詳情' : ['詳情', news.length && `新回報 ${news.length}`, asks.length + meetings.length && `連線 ${asks.length + meetings.length}`].filter(Boolean).join(' · ')}</button>
        </div>
      )}
      {brief && !covered && (
        <aside className="map-brief" aria-label="回報、詳情與連線">
          {news.length > 0 && (
            <>
              <h3>新回報 <b>{news.length}</b></h3>
              <div className="mp-links">
                {news.map(a => (
                  <button key={a.id} className="mp-link news" data-report={a.id} onClick={() => { setFocusId(a.id); markSeen(a.id); }} title={`看「${a.name}」的回報全文`}>
                    <span><b>{a.name}</b><em>{ago(reports[a.id].ts)}</em></span>
                    <small>{reports[a.id].line}</small>
                  </button>
                ))}
              </div>
            </>
          )}
          <h3>選取的節點</h3>
          {focus ? <Brief key={focus.id} a={focus} report={reports[focus.id] ?? null} chief={focus.id === chiefId} parent={focus.parentId ? nameOf(focus.parentId) : ''} task={tasks.filter(t => t.agentId === focus.id && t.endedAt === null).sort((x, y) => y.startedAt - x.startedAt)[0] ?? null} now={now} avatarsOn={avatarsOn} pinned={!!pins[focus.id]} onOpen={() => onSelect(focus.id)} onUnpin={() => unpin(focus.id)} />
            : <p className="mp-none">點節點看最近的回報與詳情,再點一下打開對話。節點可以拖到任何位置(子代理除外)。</p>}
          <h3>進行中的連線 <b>{asks.length + meetings.length}</b></h3>
          <div className="mp-links">
            {asks.map(l => (
              <button key={l.id} className="mp-link" data-link={l.id} onClick={() => setFocusId(l.to[0])} title={`${l.label ? `${l.label}\n` : ''}按一下選取「${nameOf(l.to[0])}」`}>
                <span><b>{nameOf(l.from)} → {l.to.map(nameOf).join('、')}</b><em>派工</em></span>
                <small>{l.label ? `${l.label} · ` : ''}{since(now, l.startedAt)}</small>
              </button>
            ))}
            {meetings.map(m => (
              <button key={m.id} className="mp-link meet" data-link={m.id} onClick={() => onRoom(m.id)} title="旁聽這場會議">
                <span><b>{m.hostName} ↔ {m.participants.map(p => p.name).join('、')}</b><em>會議</em></span>
                <small>{m.topic} · {m.round > 0 ? `第 ${m.round}/${m.rounds} 輪` : '開場'}</small>
              </button>
            ))}
            {!asks.length && !meetings.length && <p className="mp-none">沒有進行中的派工或會議。</p>}
          </div>
        </aside>
      )}
    </div>
  );
}

/** 存節點順序(白板 #180);存不進去(例如權限不足)時把畫面改回主行程的順序。 */
function saveOrder(ids: string[], revert?: () => void): void {
  void window.nexus.setNodeOrder(ids).catch(e => { console.error('節點順序存不進去', e); revert?.(); });
}

/** PixiJS 場景的 React 外殼。 */
function Board({ agents, reports, selectedId, avatars, chiefId, order, pins, canReorder, links, meetings, roomId, onRoom, onSelect, onHover, onAddChief, onPin }: { reports: Record<string, ReportView>; pins: MapPins; onPin: (id: string, at: { x: number; y: number }) => void; agents: AgentInfo[]; selectedId: string | null; avatars: boolean; chiefId: string | null; order: string[]; canReorder: boolean; links: LinkInfo[]; meetings: MeetingView[]; roomId: string | null; onRoom: (meetingId: string) => void; onSelect: (id: string | null) => void; onHover: (h: { id: string; x: number; y: number } | null) => void; onAddChief: () => void }) {
  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;
  const pinRef = useRef(onPin);
  pinRef.current = onPin;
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
  const latestOrder = useRef({ order, pins });
  latestOrder.current = { order, pins };
  const latestReports = useRef(reports);
  latestReports.current = reports;
  const latestLinks = useRef(links);
  latestLinks.current = links;
  latest.current = { agents, selectedId, avatars, chiefId };
  // 排不下時「另外 N 個」的清單:點面板上的標記打開,列出被收起來的節點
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
    const s = new BoardScene(id => { s.closeMore(); selectRef.current(id); }, h => hoverRef.current(h), () => addChiefRef.current(), setMore, id => roomRef.current(id), ids => saveOrder(ids, () => s.setOrder(latestOrder.current.order, true)), (id, at) => pinRef.current(id, at));
    void s.init(host.current!).then(() => {
      if (dead) { s.destroy(); return; }
      scene.current = s;
      s.setOrder(latestOrder.current.order);
      s.setPins(latestOrder.current.pins);
      s.setAvatars(latest.current.avatars);
      s.setLinks(latestLinks.current);
      s.setReports(latestReports.current);
      s.setMeetings(latestRooms.current.meetings, latestRooms.current.roomId);
      s.sync(latest.current.agents, latest.current.selectedId, latest.current.chiefId);
    });
    return () => { dead = true; scene.current?.destroy(); scene.current = null; };
  }, []);

  // 要在 sync 之前:節點剛做完時,場景才知道有新回報
  useEffect(() => { scene.current?.setReports(reports); }, [reports]);
  useEffect(() => { scene.current?.sync(agents, selectedId, chiefId); }, [agents, selectedId, chiefId]);
  useEffect(() => { scene.current?.setAvatars(avatars); }, [avatars]);
  useEffect(() => { scene.current?.setOrder(order); }, [order]);
  useEffect(() => { scene.current?.setPins(pins); }, [pins]);
  useEffect(() => { scene.current?.setLinks(links); }, [links]);
  useEffect(() => { scene.current?.setMeetings(meetings, roomId); }, [meetings, roomId]);

  // 「另外 N 個」清單裡的「移到最前面」(白板 #180)
  const toFront = (id: string) => scene.current?.moveToFront(id);

  // 清單放在標記的上方或下方(看哪邊空間大),不超出面板
  const box = host.current?.parentElement;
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
        <div className="board-more" ref={moreRef} style={moreStyle} role="dialog" aria-label="地圖上放不下的節點">
          <div className="bm-head">
            <b>放不下的節點</b><span>另外 {more.ids.length + more.rooms.length} 個</span>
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
                <button className={`bm-row s-${a.state}`} onClick={() => { scene.current?.closeMore(); onSelect(a.id); }} title={`選取「${a.name}」`}>
                  <i style={{ background: hex(backendColorNum(a.backend)) }} />
                  <span className="bm-name">{a.parentId ? '↳ ' : ''}{a.name}</span>
                  <span className="bm-state">{a.detail || STATE_LABEL[a.state]}</span>
                </button>
                {canReorder && !a.parentId && (
                  <button className="ghost bm-front" onClick={() => toFront(a.id)} title={`把「${a.name}」移到最前面:排不下時優先顯示`} aria-label={`把「${a.name}」移到最前面`}>⤒</button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
