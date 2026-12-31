import { useState, type ReactNode } from 'react';
import { backendLabel, STATE_LABEL, type AgentInfo, type LinkInfo, type MeetingView } from '../../shared/types';
import { Portrait } from './Portrait';
import { usePortraitMode } from './portrait-mode';
import { STATE_CODE } from './theme';
import { adjutantOf, askText, folderOf, inTeam, isBusy, isFault, loadAdjutant, needsYou, saveAdjutant, type Page } from './pages';

const pad = (n: number) => String(n).padStart(2, '0');

function Tile({ cls = '', code, title, count, note, onClick, children }: { cls?: string; code: string; title: string; count?: number; note?: string; onClick: () => void; children?: ReactNode }) {
  return (
    <button className={`hq-tile ${cls}`} onClick={onClick}>
      <small aria-hidden>{code}</small>
      <b>{title}</b>
      {count !== undefined && <strong>{pad(count)}</strong>}
      {children}
      {note && <span className="hq-note">{note}</span>}
    </button>
  );
}

/** 基地首頁:左邊是秘書官,右邊是待處理事項與各功能的入口。covered 表示對話視窗蓋在上面,這時不畫立繪,把動態立繪的名額讓給對話視窗。 */
export function Base({ agents, chiefId, links, meetings, boardPending, boardOpen, schedPending, schedNext, muted, covered, onPage, onSelect, onSchedule, onVoice, onRemote, onSettings }: {
  agents: AgentInfo[]; chiefId: string | null; links: LinkInfo[]; meetings: MeetingView[];
  /** 沒有白板功能時是 null。 */ boardPending: number | null; boardOpen: number;
  /** 沒有排程功能時是 null。 */ schedPending: number | null; schedNext: string;
  muted: boolean; covered: boolean;
  onPage: (p: Page) => void; onSelect: (id: string) => void; onSchedule: () => void; onVoice: () => void; onRemote: () => void; onSettings: () => void;
}) {
  const [picked, setPicked] = useState(loadAdjutant);
  const mode = usePortraitMode();
  const tops = agents.filter(a => !a.parentId);
  const adj = adjutantOf(tops, picked, chiefId);
  const waiting = agents.filter(needsYou).sort((a, b) => Number(isFault(a.state)) - Number(isFault(b.state)) || (a.stateSince ?? 0) - (b.stateSince ?? 0));
  const awake = tops.filter(inTeam);
  const running = tops.filter(a => a.state === 'planning' || a.state === 'working').length;
  const asking = tops.filter(a => a.state === 'awaiting').length;
  const faults = tops.filter(a => isFault(a.state)).length;
  const total = waiting.length + (boardPending ?? 0) + (schedPending ?? 0);
  const active = links.filter(l => l.active && l.kind === 'ask').length;

  // 固定句型,只用畫面上已有的狀態,不呼叫模型
  const extra = [boardPending ? `白板有 ${boardPending} 項待處理` : '', schedPending ? `排程有 ${schedPending} 筆要看` : ''].filter(Boolean).join(',');
  const first = waiting[0];
  const line = first
    ? `${first.name} ${isFault(first.state) ? '出了狀況' : first.pendingApproval ? '正在等你授權' : '正在等你回答'}${waiting.length > 1 ? `,另外還有 ${waiting.length - 1} 個節點` : ''}${extra ? `;${extra}` : ''}。`
    : extra ? `${extra}。` : running ? `${running} 個節點執行中,目前沒有需要你處理的事。` : awake.length ? '全員待命,隨時可以下指令。' : tops.length ? '所有節點都在編組庫休眠。' : '還沒有節點,從右下角「新增節點」開始。';

  return (
    <div className="page hq" data-page="base">
      <section className="hq-adj" aria-label="秘書官">
        <div className="hq-stage">
          <i className="hq-ring" aria-hidden />
          {adj && !covered && mode !== 'off' && <div className="hq-portrait"><Portrait key={adj.id} backend={adj.backend} state={adj.state} character={adj.character} agentId={adj.id} /></div>}
        </div>
        <header className="hq-id">
          <small aria-hidden>ADJUTANT</small>
          <b title={adj?.name}>{adj?.name ?? '尚無節點'}</b>
          {adj && <span>{backendLabel(adj.backend)} · {folderOf(adj.cwd)}</span>}
          {adj && <em className={`st s-${adj.state}`}>{STATE_CODE[adj.state]} {STATE_LABEL[adj.state]}</em>}
        </header>
        {tops.length > 0 && (
          <label className="hq-pick">秘書官
            <select value={tops.some(a => a.id === picked) ? picked : ''} onChange={e => { setPicked(e.target.value); saveAdjutant(e.target.value); }} title="更換秘書官;「預設」是總管,沒有總管時是最近活動的節點">
              <option value="">預設</option>
              {tops.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </label>
        )}
        <button className="hq-line" disabled={!adj} onClick={() => adj && onSelect(adj.id)} title={adj ? `打開「${adj.name}」的對話` : undefined}>
          <small>{adj ? `${adj.name} · 點擊對話` : 'COMM'}</small>
          <span>{line}</span>
        </button>
      </section>
      <div className="hq-tiles">
        <section className={`hq-tile hq-wait ${total ? 'alert' : ''}`} aria-label="待你處理">
          <small aria-hidden>PRIORITY</small>
          <b>待你處理</b>
          <strong>{pad(total)}</strong>
          <div className="hq-list">
            {waiting.slice(0, 3).map((a, i) => (
              <button key={a.id} className={`hq-row s-${a.state} ${i ? '' : 'first'}`} onClick={() => onSelect(a.id)} title={`打開「${a.name}」的對話`}>
                <b>{a.name}</b><span>{askText(a) || STATE_LABEL[a.state]}</span><em>{isFault(a.state) ? '查看' : '回應'}</em>
              </button>
            ))}
            {waiting.length > 3 && <button className="hq-row" onClick={() => onPage('echelon')}><span>另外 {waiting.length - 3} 個節點</span><em>看編隊</em></button>}
            {!!boardPending && <button className={`hq-row ${waiting.length ? '' : 'first'}`} onClick={() => onPage('board')}><b>任務白板</b><span>{boardPending} 項等你驗收或處理</span><em>前往</em></button>}
            {!!schedPending && <button className="hq-row need-full" onClick={onSchedule}><b>排程</b><span>{schedPending} 筆沒有觸發或錯過</span><em>查看</em></button>}
            {!total && <p className="hq-clear">目前沒有需要你處理的事。</p>}
          </div>
        </section>
        <Tile cls="wide" code="ECHELON" title="節點編隊" count={awake.length} onClick={() => onPage('echelon')} note={awake.map(a => a.name).join(' · ') || '所有節點都在編組庫'}>
          <span className="hq-tags"><i>執行 {running}</i>{asking > 0 && <i className="warn">待處理 {asking}</i>}{faults > 0 && <i className="bad">異常 {faults}</i>}<i>待命 {awake.filter(a => a.state === 'idle').length}</i><i>編組庫 {tops.length - awake.length}</i></span>
        </Tile>
        <Tile code="SECTOR MAP" title="作戰地圖" count={active + meetings.length} onClick={() => onPage('map')} note={active + meetings.length ? `派工 ${active} · 會議 ${meetings.length}` : '沒有進行中的派工或會議'} />
        {boardPending !== null && <Tile code="BOARD" title="任務白板" count={boardOpen} onClick={() => onPage('board')} note={boardPending ? `${boardPending} 項等你處理` : '未完成的項目'} />}
        {schedPending !== null && <Tile cls="need-full" code="SCHEDULE" title="排程" onClick={onSchedule} note={schedNext} />}
        <Tile cls="need-full" code="COMMS" title="語音" onClick={onVoice} note={muted ? '朗讀關閉' : '朗讀開啟'} />
        <Tile cls="need-full" code="LINK" title="遠端" onClick={onRemote} note="手機與瀏覽器連線" />
        <Tile code="SYSTEM" title="設定" onClick={onSettings} note="顯示、額度、整合" />
      </div>
    </div>
  );
}

/** 節點能不能收進編組庫(休眠):執行中、等授權與終端機模式不行,和對話視窗的「休眠」相同。 */
export const canReserve = (a: AgentInfo): boolean => !isBusy(a.state) && !a.terminal && a.state !== 'sleeping';
