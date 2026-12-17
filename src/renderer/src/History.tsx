import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentInfo, GitCommitDetail, GitCommitInfo, GitHistoryView } from '../../shared/types';
import { patchRows } from '../../shared/review';

const STATUS = { A: '新增', M: '修改', D: '刪除' } as const;
const HOW = { commit: '由變更檢視提交', branch: '在這個節點的獨立工作區分支上', time: '提交時間落在這個節點改檔案的任務期間(只是推測)' } as const;
const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const when = (ms: number) => new Date(ms).toLocaleString('zh-TW', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

function ByTags({ by }: { by: GitCommitInfo['by'] }) {
  return <>{by.map(b => <em key={b.name} className={`gh-by ${b.how}`} title={HOW[b.how]}>{b.how === 'time' ? `可能是 ${b.name}` : b.name}</em>)}</>;
}

/** git 歷史視窗(#247):只讀。左邊是提交清單(可以切換分支),右邊是選取提交的訊息與差異。 */
export function History({ agent, onClose }: { agent: AgentInfo; onClose: () => void }) {
  const [view, setView] = useState<GitHistoryView | null>(null);
  const [commits, setCommits] = useState<GitCommitInfo[]>([]);
  const [ref, setRef] = useState<string | undefined>(undefined);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [index, setIndex] = useState(0);
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [detailErr, setDetailErr] = useState('');
  const [file, setFile] = useState(0);

  // 每次讀取編號,只採用最新一次的結果(快速切換分支時,較慢回來的舊結果不會蓋掉新的)
  const req = useRef(0);
  const load = useCallback((r: string | undefined, skip: number) => {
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
      .catch(e => { if (n === req.current) setError(clean(e)); })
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

  const f = detail?.changes.files[file];
  const rows = useMemo(() => (f && !f.binary && f.patch ? patchRows(f.patch) : []), [f]);
  const repoName = view?.repo ? view.repo.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '';

  return (
    <section className="review history" role="dialog" aria-label="提交歷史">
      <header className="rv-head">
        <b>提交歷史</b>
        <span className="rv-task" title={view?.repo}>{agent.name}{repoName ? ` · ${repoName}` : ''}</span>
        {view && view.branches.length > 0 && (
          <select value={ref ?? ''} onChange={e => setRef(e.target.value || undefined)} aria-label="分支" title="切換要看的分支">
            <option value="">{view.branch ? `目前分支(${view.branch})` : '目前的 HEAD'}</option>
            {view.branches.map(b => <option key={b.name} value={b.name}>{b.name}{b.nodes.length ? ` · ${b.nodes.join('、')}` : ''}</option>)}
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
        <nav className="rv-files gh-list">
          {commits.map((c, i) => (
            <button key={c.hash} className={`rv-file gh-commit ${i === index ? 'on' : ''}`} onClick={() => setIndex(i)} title={`${c.short} · ${c.author} · ${when(c.time)}`}>
              <span>{c.subject || '(沒有訊息)'}</span>
              <small>
                <code>{c.short}</code> {c.author} · {when(c.time)}
                {c.refs.map(r => <b key={r} className="gh-ref">{r}</b>)}
                <ByTags by={c.by} />
              </small>
            </button>
          ))}
          {view && !view.note && commits.length === 0 && !loading && <div className="empty">這個分支還沒有提交。</div>}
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
