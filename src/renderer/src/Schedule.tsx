import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { AgentInfo } from '../../shared/types';
import { PanelHead } from './PanelHead';
import { Help } from './Help';
import { SCHEDULE_STATUS_LABEL, scheduleNeedsUser, scheduleTime, type ScheduleItem } from '../../shared/schedule';

/**
 * 排程喚醒的介面(白板 #179):排程面板(總表或單一節點)、新增表單、白板卡片上的「⏰ 時間」標示。
 * 只在主控台那台電腦的桌面畫面提供(瀏覽器遠端沒有 scheduleState)。
 */
export const scheduleAvailable = typeof window.nexus?.scheduleState === 'function';

export interface SchedulePanelOpts { agentId?: string; itemId?: string; itemSeq?: number }

export interface ScheduleCtl {
  list: ScheduleItem[];
  nodesAllowed: boolean;
  /** 需要你處理的(未觸發、錯過)。 */
  pending: number;
  panel: SchedulePanelOpts | null;
  open(opts?: SchedulePanelOpts): void;
  close(): void;
  /** 表單填到一半時,從別處打開排程被擋下的次數;release 歸零。 */
  held: number;
  release(): void;
}

export const ScheduleContext = createContext<ScheduleCtl | null>(null);
export const useScheduleCtl = (): ScheduleCtl | null => useContext(ScheduleContext);

export function useSchedules(): ScheduleCtl {
  const [list, setList] = useState<ScheduleItem[]>([]);
  const [nodesAllowed, setNodesAllowed] = useState(true);
  const [panel, setPanel] = useState<SchedulePanelOpts | null>(null);
  // 表單填到一半時又從別處打開排程:留著原本的表單,只提醒(held 是被擋下的次數)
  const [held, setHeld] = useState(0);
  useEffect(() => {
    if (!scheduleAvailable) return;
    let alive = true;
    void window.nexus.scheduleState!().then(s => { if (alive) { setList(s.schedules); setNodesAllowed(s.nodesAllowed); } }).catch(() => {});
    const off = window.nexus.onUpdate(u => {
      if (u.schedules) setList(u.schedules);
      if (u.scheduleNodes !== undefined) setNodesAllowed(u.scheduleNodes);
    });
    return () => { alive = false; off(); };
  }, []);
  const pending = list.filter(scheduleNeedsUser).length;
  return useMemo(() => ({
    list, nodesAllowed, pending, panel, held,
    open: (o: SchedulePanelOpts = {}) => { if (document.querySelector('.sc-form[data-dirty]')) setHeld(n => n + 1); else { setHeld(0); setPanel(o); } },
    close: () => { setHeld(0); setPanel(null); },
    release: () => setHeld(0),
  }), [list, nodesAllowed, pending, panel, held]);
}

const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const byLabel = (s: ScheduleItem) => (s.createdBy.kind === 'user' ? '你' : s.createdBy.id === s.agentId ? `${s.createdBy.name || '節點'}自己` : `${s.createdBy.kind === 'chief' ? '總管 ' : ''}${s.createdBy.name || ''}`);
/** datetime-local 的值(本機時間)。 */
const localValue = (ms: number) => { const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };

/** 白板卡片上的標示:這個項目最近一筆待觸發的排程。 */
export function ItemScheduleTag({ itemId }: { itemId: string }) {
  const ctl = useScheduleCtl();
  const next = ctl?.list.filter(s => s.itemId === itemId && s.status === 'pending').sort((a, b) => a.at - b.at)[0];
  if (!next) return null;
  return <span className="sc-tag" title={`排程喚醒:${scheduleTime(next.at)} 喚醒 ${next.agentName}${next.waitingQuota ? '(等額度恢復)' : ''}`}>⏰ {scheduleTime(next.at)}</span>;
}

/** 開啟排程面板的按鈕(對話視窗、白板詳情用)。 */
export function ScheduleButton({ opts, className = 'ghost', label = '排程' }: { opts: SchedulePanelOpts; className?: string; label?: string }) {
  const ctl = useScheduleCtl();
  if (!ctl) return null;
  const n = ctl.list.filter(s => (opts.itemId ? s.itemId === opts.itemId : s.agentId === opts.agentId) && (s.status === 'pending' || scheduleNeedsUser(s))).length;
  return <button className={className} onClick={() => ctl.open(opts)} title="排程喚醒:設定時間,到時喚醒節點並送出提示">{label}{n ? ` ${n}` : ''}</button>;
}

function Row({ s, onEdit }: { s: ScheduleItem; onEdit: (s: ScheduleItem) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const run = (p: () => Promise<unknown>) => { setBusy(true); setErr(''); void p().catch(e => setErr(errText(e))).finally(() => setBusy(false)); };
  const open = s.status === 'pending' || scheduleNeedsUser(s);
  return (
    <li className={`sc-row st-${s.status}`} data-schedule={s.id}>
      <div className="sc-row-head">
        <b className="sc-time">{scheduleTime(s.at)}</b>
        <span className="sc-status">{SCHEDULE_STATUS_LABEL[s.status]}{s.waitingQuota ? ' · 等額度恢復' : ''}</span>
        <span className="sc-who">→ {s.agentName}{s.itemSeq ? ` · #${s.itemSeq}` : ''}</span>
        <span className="sc-by">由{byLabel(s)}設定{s.chain ? ` · 鏈 ${s.chain}` : ''}</span>
      </div>
      <div className="sc-prompt">{s.prompt}</div>
      {s.result && <div className="sc-result">{s.result}</div>}
      {open && (
        <div className="sc-actions">
          {s.status === 'pending' && <button className="ghost" disabled={busy} onClick={() => onEdit(s)}>修改</button>}
          {scheduleNeedsUser(s) && <button className="ghost" disabled={busy} onClick={() => onEdit(s)} title="改一個新的觸發時間,重新排程">改時間</button>}
          <button disabled={busy} onClick={() => run(() => window.nexus.scheduleFire(s.id))} title="現在就觸發一次(不受每小時上限)">補觸發</button>
          <button className="ghost bd-del" disabled={busy} onClick={() => run(() => window.nexus.scheduleCancel(s.id))}>取消排程</button>
        </div>
      )}
      {err && <div className="bd-err">{err}</div>}
    </li>
  );
}

function Form({ agents, opts, edit, onDone }: { agents: AgentInfo[]; opts: SchedulePanelOpts; edit: ScheduleItem | null; onDone: () => void }) {
  const tops = agents.filter(a => !a.parentId);
  const [agentId, setAgentId] = useState(edit?.agentId ?? opts.agentId ?? tops[0]?.id ?? '');
  const [initial] = useState(() => localValue(edit && edit.status === 'pending' ? edit.at : Date.now() + 60 * 60 * 1000));
  const [when, setWhen] = useState(initial);
  const [prompt, setPrompt] = useState(edit?.prompt ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = () => {
    const at = new Date(when).getTime();
    setBusy(true); setErr('');
    const p = edit
      // 時間沒動就只改提示(等額度或延後中的排程時間已經過了,原樣送回會被當成太早)
      ? window.nexus.scheduleUpdate(edit.id, { ...(edit.status !== 'pending' || when !== initial ? { at } : {}), prompt })
      : window.nexus.scheduleCreate({ agentId, at, prompt, ...(opts.itemId ? { itemId: opts.itemId } : {}) });
    void p.then(() => onDone()).catch(e => setErr(errText(e))).finally(() => setBusy(false));
  };
  return (
    <div className="sc-form" data-dirty={prompt !== (edit?.prompt ?? '') || when !== initial || undefined}>
      <div className="sc-form-row">
        <label>節點
          <select value={agentId} disabled={!!edit || !!opts.agentId} onChange={e => setAgentId(e.target.value)}>
            {tops.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <label>時間 <input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} /></label>
        {(opts.itemSeq || edit?.itemSeq) && <span className="sc-item">關聯 #{opts.itemSeq ?? edit?.itemSeq}</span>}
      </div>
      <textarea rows={3} maxLength={2000} placeholder="到時要送給節點的提示,例如:回來確認背景訓練跑完了沒有,跑完就整理結果並回報白板。" value={prompt} onChange={e => setPrompt(e.target.value)} />
      <div className="sc-form-row">
        {err && <span className="bd-err">{err}</span>}
        <span className="spacer" />
        <button className="ghost" onClick={onDone}>取消</button>
        <button className="primary" disabled={busy || !agentId || !prompt.trim()} onClick={save}>{edit ? '儲存' : '新增排程'}</button>
      </div>
    </div>
  );
}

/** 這個 Esc 不是給排程面板的:輸入法選字中、正在面板以外的輸入框或終端機裡打字、正在拖曳地圖上的節點。 */
const escElsewhere = (e: KeyboardEvent): boolean => e.isComposing || !!document.querySelector('.board canvas.dragging')
  || (e.target instanceof Element && e.target.matches('input, textarea, select') && !e.target.closest('.sc-panel'));

/** 排程面板:有 agentId 或 itemId 時只列那個節點(或白板項目)的,否則是總表。 */
export function SchedulePanel({ ctl, agents, front }: { ctl: ScheduleCtl; agents: AgentInfo[]; front: boolean }) {
  const opts = ctl.panel ?? {};
  const [adding, setAdding] = useState(!!opts.itemId);
  const [edit, setEdit] = useState<ScheduleItem | null>(null);
  const [showDone, setShowDone] = useState(false);
  const scoped = ctl.list.filter(s => (opts.itemId ? s.itemId === opts.itemId : opts.agentId ? s.agentId === opts.agentId : true));
  const open = scoped.filter(s => s.status === 'pending' || scheduleNeedsUser(s)).sort((a, b) => Number(scheduleNeedsUser(b)) - Number(scheduleNeedsUser(a)) || a.at - b.at);
  const done = scoped.filter(s => s.status === 'fired' || s.status === 'cancelled').sort((a, b) => b.updatedAt - a.updatedAt);
  // Esc 先關排程面板(捕獲階段攔下,底下的對話視窗不會跟著關);設定或快速面板蓋在上面時讓它們先關
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && front && !escElsewhere(e)) { e.stopImmediatePropagation(); if (adding || edit) { setAdding(false); setEdit(null); } else ctl.close(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [adding, edit, ctl, front]);
  const who = opts.itemId ? `白板 #${opts.itemSeq ?? ''}` : opts.agentId ? agents.find(a => a.id === opts.agentId)?.name ?? '' : '';
  return (
    <section className={`topbar-pop sc-panel ${front ? 'front' : ''}`} role="dialog" aria-label="排程喚醒">
        <PanelHead code="SCHEDULE" title={`排程喚醒${who ? ` · ${who}` : ''}`} onClose={ctl.close}>
          <Help title="排程喚醒規則">
            到時把提示送進節點的佇列(休眠的先喚醒,在忙的等這一回合結束)。額度到上限時等額度恢復後自動觸發;其他原因(鎖定休眠、佇列暫停……)標成「未觸發」,主控台沒開著時到期的標成「錯過」,都不補跑,交給你補觸發或取消。
            節點(含總管)用 schedule_act 設定:每個節點最多 3 筆待觸發、至少 10 分鐘後、最遠 7 天;在排程喚醒的回合裡再排下一次最多連續 3 次;全主控台每小時最多觸發 10 次。
          </Help>
          {!adding && !edit && <button className="primary" onClick={() => setAdding(true)}>+ 新增</button>}
        </PanelHead>
        {ctl.held > 0 && (adding || edit) && <p className="remote-warn" role="alert">這筆排程還沒存。先儲存或取消,再打開別的排程。</p>}
        {(adding || edit) && <Form key={edit?.id ?? 'new'} agents={agents} opts={opts} edit={edit} onDone={() => { setAdding(false); setEdit(null); ctl.release(); }} />}
        {!ctl.nodesAllowed && <p className="muted sc-note">「允許節點自行設定排程喚醒」已關閉:節點與總管不能用 schedule_act,你仍可以在這裡設定。</p>}
        {open.length === 0 && !adding && <p className="muted sc-note">沒有待觸發或需要處理的排程。</p>}
        <ul className="sc-list">{open.map(s => <Row key={s.id} s={s} onEdit={x => { setAdding(false); setEdit(x); }} />)}</ul>
        {done.length > 0 && <button className="ghost sc-more" onClick={() => setShowDone(v => !v)}>{showDone ? '收起' : `已觸發、已取消(${done.length},保留 7 天)`}</button>}
        {showDone && <ul className="sc-list done">{done.map(s => <Row key={s.id} s={s} onEdit={() => {}} />)}</ul>}
        {/* 和「設定 → 執行與額度」是同一個設定(讀同一份狀態,兩邊同步) */}
        <div className="sc-foot">
          <label className="sc-nodes" title="關掉後節點與總管不能用 schedule_act 設定排程;你自己仍可以設定。預設開啟。">
            <input type="checkbox" className="schedule-nodes-on" checked={ctl.nodesAllowed} onChange={e => void window.nexus.setScheduleNodes(e.target.checked)} />
            允許節點自行設定排程喚醒
          </label>
          <Help title="節點排程權限" align="right">關掉後節點與總管不能用 schedule_act 設定排程,你仍可以在這裡手動新增。總管替其他節點設定要開著白板的「總管可以喚醒/休眠節點」。</Help>
        </div>
    </section>
  );
}
