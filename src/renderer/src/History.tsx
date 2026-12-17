import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentInfo, GitCommitDetail, GitCommitInfo, GitHistoryView } from '../../shared/types';
import { patchRows } from '../../shared/review';
import { layoutGraph, type GraphRow } from '../../shared/git-graph';

const STATUS = { A: '新增', M: '修改', D: '刪除' } as const;
const HOW = { commit: '由變更檢視提交', branch: '在這個節點的獨立工作區分支上', time: '提交時間落在這個節點改檔案的任務期間(只是推測)' } as const;
const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const when = (ms: number) => new Date(ms).toLocaleString('zh-TW', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

function ByTags({ by }: { by: GitCommitInfo['by'] }) {
  return <>{by.map(b => <em key={b.name} className={`gh-by ${b.how}`} title={HOW[b.how]}>{b.how === 'time' ? `可能是 ${b.name}` : b.name}</em>)}</>;
}

/** 分支樹:每條線道的寬度、最多畫幾條(再多就截掉,不讓清單被擠掉)與線的顏色。 */
const LANE_W = 12;
const MAX_LANES = 14;
const LANE_COLORS = ['#3fd8e6', '#f0a04b', '#4be08a', '#c792ea', '#ff6b8b', '#ffd166', '#6ea8fe', '#a3e35a'];
const laneColor = (n: number) => LANE_COLORS[n % LANE_COLORS.length];
/** 第 MAX_LANES 條以後的線道都畫在最後一格(虛線、空心點),不會跑出畫面外。 */
const laneX = (lane: number) => Math.min(lane, MAX_LANES - 1) * LANE_W + LANE_W / 2;
const over = (lane: number) => lane >= MAX_LANES;

/**
 * 一列的分支樹。外層 SVG 跟著列高伸縮;線畫在 viewBox 高度 1 的內層 SVG(不等比拉伸、線寬不變),
 * 所以列高不一樣時線還是頭尾相接;點畫在外層,不會被拉扁。
 */
function GraphCell({ row, width, head }: { row: GraphRow; width: number; head: boolean }) {
  const cx = laneX(row.lane);
  const hidden = over(row.lane);
  const color = laneColor(row.color);
  return (
    <svg className="gh-graph" width={width}>
      <svg viewBox={`0 0 ${width} 1`} preserveAspectRatio="none" width="100%" height="100%" aria-hidden="true">
        {row.lines.map((l, i) => {
          const x1 = laneX(l.from), x2 = laneX(l.to), ym = (l.fromY + l.toY) / 2;
          const d = x1 === x2 ? `M${x1} ${l.fromY} L${x2} ${l.toY}` : `M${x1} ${l.fromY} C${x1} ${ym} ${x2} ${ym} ${x2} ${l.toY}`;
          return <path key={i} d={d} stroke={laneColor(l.color)} className={over(l.from) || over(l.to) ? 'over' : undefined} />;
        })}
      </svg>
      {head && <circle className="gh-head-ring" cx={cx} cy="50%" r={5.5} stroke={color} />}
      {hidden
        ? <circle className="gh-dot gh-overflow" cx={cx} cy="50%" r={4} stroke={color}><title>{`第 ${row.lane + 1} 條線道(超過 ${MAX_LANES} 條,畫在最右邊)`}</title></circle>
        : <circle className="gh-dot" cx={cx} cy="50%" r={head ? 3 : 3.5} fill={color}><title>{`第 ${row.lane + 1} 條線道`}</title></circle>}
    </svg>
  );
}

/** 指向提交的分支與標籤:HEAD 與目前分支特別標出來,遠端分支淡一點。 */
function RefPills({ c, view }: { c: GitCommitInfo; view: GitHistoryView | null }) {
  const local = new Map((view?.branches ?? []).map(b => [b.name, b.nodes]));
  return (
    <>
      {c.head && <b className="gh-ref head" title={view?.branch ? `HEAD(目前簽出的是 ${view.branch})` : 'HEAD(分離狀態)'}>HEAD</b>}
      {c.refs.map(r => {
        if (r.startsWith('tag: ')) return <b key={r} className="gh-ref tag" title={`標籤 ${r.slice(5)}`}>{r.slice(5)}</b>;
        const nodes = local.get(r);
        const cls = r === view?.branch ? 'cur' : nodes ? 'local' : 'other';
        const tip = r === view?.branch ? `目前分支 ${r}` : nodes ? `分支 ${r}` : r;
        return <b key={r} className={`gh-ref ${cls}`} title={nodes?.length ? `${tip} · ${nodes.join('、')}` : tip}>{r}</b>;
      })}
    </>
  );
}

/** git 歷史視窗(#247):只讀。左邊是分支樹與提交清單(預設全部本機分支,可以只看一條),右邊是選取提交的訊息與差異。 */
export function History({ agent, onClose }: { agent: AgentInfo; onClose: () => void }) {
  const [view, setView] = useState<GitHistoryView | null>(null);
  const [commits, setCommits] = useState<GitCommitInfo[]>([]);
  /** 空字串是全部本機分支;HEAD 或分支名稱只看那一條。 */
  const [ref, setRef] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [index, setIndex] = useState(0);
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [detailErr, setDetailErr] = useState('');
  const [file, setFile] = useState(0);

  // 每次讀取編號,只採用最新一次的結果(快速切換分支時,較慢回來的舊結果不會蓋掉新的)
  const req = useRef(0);
  const load = useCallback((r: string, skip: number) => {
    const n = ++req.current;
    setLoading(true); setError('');
    window.nexus.gitHistory(agent.id, { ...(r ? { ref: r } : {}), skip })
      .then(v => {
        if (n !== req.current) return;
        setView(v);
        // 兩頁之間有新提交時,offset 分頁會重複:依雜湊去掉重複的
        setCommits(cs => (skip ? [...cs, ...v.commits.filter(c => !cs.some(x => x.hash === c.hash))] : v.commits));
        if (!skip) setIndex(0);
      })
      .catch(e => {
        if (n !== req.current) return;
        setError(clean(e));
        // 換分支或重新整理失敗時,不要留著上一份清單讓人以為是這次的結果
        if (!skip) { setCommits([]); setView(v => (v ? { ...v, more: false } : v)); }
      })
      .finally(() => { if (n === req.current) setLoading(false); });
  }, [agent.id]);
  useEffect(() => { load(ref, 0); }, [load, ref]);

  const selected = commits[index];
  useEffect(() => {
    if (!selected) { setDetail(null); return; }
    let alive = true;
    setDetail(null); setDetailErr(''); setFile(0);
    // 按住上下鍵連續換提交時,停下來才讀差異
    const t = setTimeout(() => {
      window.nexus.gitCommit(agent.id, selected.hash).then(d => { if (alive) setDetail(d); }, e => { if (alive) setDetailErr(clean(e)); });
    }, 150);
    return () => { alive = false; clearTimeout(t); };
  }, [agent.id, selected?.hash]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement | null)?.closest?.('textarea, input, select')) return;
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowDown') setIndex(i => Math.max(0, Math.min(i + 1, commits.length - 1)));
      if (e.key === 'ArrowUp') setIndex(i => Math.max(i - 1, 0));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, commits.length]);

  // 上下鍵換提交時,選取的那列捲進畫面
  const listRef = useRef<HTMLElement>(null);
  useEffect(() => { listRef.current?.querySelectorAll('.gh-commit')[index]?.scrollIntoView({ block: 'nearest' }); }, [index]);

  // 載入更多頁時,線道只會變多(前面的列排法不變),所以寬度只會變寬、最多 MAX_LANES 條
  const graph = useMemo(() => layoutGraph(commits), [commits]);
  const graphW = Math.min(Math.max(graph.lanes, 1), MAX_LANES) * LANE_W;

  const f = detail?.changes.files[file];
  const rows = useMemo(() => (f && !f.binary && f.patch ? patchRows(f.patch) : []), [f]);
  const repoName = view?.repo ? view.repo.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '';

  return (
    <section className="review history" role="dialog" aria-label="提交歷史">
      <header className="rv-head">
        <b>提交歷史</b>
        <span className="rv-task" title={view?.repo}>{agent.name}{repoName ? ` · ${repoName}` : ''}</span>
        {view && view.branches.length > 0 && (
          <select value={ref} onChange={e => setRef(e.target.value)} aria-label="分支" title="預設看全部本機分支;也可以只看一條">
            <option value="">全部分支</option>
            <option value="HEAD">{view.branch ? `目前分支(${view.branch})` : '目前的 HEAD'}</option>
            {view.branches.filter(b => !b.current).map(b => <option key={b.name} value={b.name}>{b.name}{b.nodes.length ? ` · ${b.nodes.join('、')}` : ''}</option>)}
          </select>
        )}
        <span className="spacer" />
        <span className="rv-sum">只讀</span>
        <button onClick={() => load(ref, 0)} disabled={loading}>重新整理</button>
        <button className="ghost" onClick={onClose} aria-label="關閉">✕</button>
      </header>
      {view?.note && <div className="rv-note">{view.note}</div>}
      {error && <div className="rv-note err">讀取失敗:{error}</div>}
      <div className="rv-body">
        <nav className="rv-files gh-list" ref={listRef}>
          {commits.map((c, i) => (
            <button key={c.hash} className={`rv-file gh-commit ${i === index ? 'on' : ''}`} style={{ paddingLeft: graphW + 6 }} onClick={() => setIndex(i)} title={`${c.short} · ${c.author} · ${when(c.time)}${c.parents.length > 1 ? ' · 合併提交' : ''}`}>
              {graph.rows[i] && <GraphCell row={graph.rows[i]} width={graphW} head={c.head} />}
              <span><RefPills c={c} view={view} />{c.subject || '(沒有訊息)'}</span>
              <small>
                <code>{c.short}</code> <ByTags by={c.by} /> {c.author} · {when(c.time)}
              </small>
            </button>
          ))}
          {view && !view.note && commits.length === 0 && !loading && <div className="empty">{ref ? '這個分支還沒有提交。' : '還沒有提交。'}</div>}
          {!view && !error && <div className="empty">讀取中…</div>}
          {view?.more && <button className="ghost gh-more" disabled={loading} onClick={() => load(ref, commits.length)}>{loading ? '讀取中…' : '載入更早的提交'}</button>}
        </nav>
        <div className="rv-diff">
          {detailErr && <div className="rv-note err">{detailErr}</div>}
          {selected && !detail && !detailErr && <div className="empty">讀取中…</div>}
          {detail && (
            <>
              <div className="gh-meta">
                <div className="gh-subject">{detail.subject}</div>
                <div className="remote-note"><code>{detail.hash.slice(0, 12)}</code> · {detail.author} · {when(detail.time)}{detail.parents.length > 1 ? ' · 合併提交' : ''} <ByTags by={detail.by} /></div>
                {detail.body && <pre className="gh-body">{detail.body}</pre>}
                {detail.changes.note && <div className="rv-note">{detail.changes.note}</div>}
                <div className="gh-files">
                  {detail.changes.files.map((x, i) => (
                    <button key={`${x.path}-${i}`} className={`rv-file st-${x.status} ${i === file ? 'on' : ''}`} onClick={() => setFile(i)} title={x.path}>
                      <em>{STATUS[x.status]}</em><span>{x.path}</span>
                      <small>{x.binary ? '二進位' : <><i className="plus">+{x.added}</i> <i className="minus">−{x.removed}</i></>}</small>
                    </button>
                  ))}
                  {detail.changes.files.length === 0 && <div className="empty">這個提交沒有改動檔案。</div>}
                  {detail.changes.truncated && <div className="empty">檔案太多,只顯示前 300 個。</div>}
                </div>
              </div>
              {f && <div className="rv-path"><span>{f.path}</span></div>}
              {f && (f.binary ? <div className="empty">二進位檔案,無法顯示內容。</div>
                : f.patch ? <pre>{rows.map((r, i) => <span key={i} className={`ln ${r.kind === 'ctx' ? '' : r.kind}`}><i className="ln-no">{r.old ?? ''}</i><i className="ln-no">{r.new ?? ''}</i>{r.text || ' '}{'\n'}</span>)}</pre>
                  : <div className="empty">{f.status === 'D' ? '檔案已刪除。' : '沒有可顯示的文字差異。'}</div>)}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
