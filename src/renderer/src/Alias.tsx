import { useEffect, useState } from 'react';
import { NEEDS_KEEP_PROFILES, type AliasView } from '../../shared/types';

const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const short = (id: string) => id.slice(0, 8);

/**
 * 節點別名(2.0 白板 #243):同一個角色拆成兩個節點 ID 時，把舊 ID 併進現在的 ID。
 * 舊檔(判例、會議、回憶錄)不改寫，只記別名;統計檔的 合計 與記憶寶庫會把兩者合在一起。撤銷別名就還原。
 * 兩份現役側寫都在時另外問要不要合併(先備份;撤銷時新側寫沒被改過就還原)。
 */
export function AliasPanel() {
  const [view, setView] = useState<AliasView | null>(null);
  const [oldId, setOldId] = useState('');
  const [newId, setNewId] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [mergeAsk, setMergeAsk] = useState<{ oldId: string; oldRel: string; newRel: string } | null>(null);
  const load = () => { void window.nexus.aliasView().then(setView).catch(e => setErr(clean(e))); };
  useEffect(load, []);
  const run = async (f: () => Promise<string>) => { setErr(''); setMsg(''); try { setMsg(await f()); } catch (e) { setErr(clean(e)); } load(); };
  const add = () => run(async () => {
    const r = await window.nexus.addAlias(oldId, newId);
    setMergeAsk(r.mergeable ? { oldId, ...r.mergeable } : null);
    setOldId(''); setNewId('');
    return r.note;
  });
  // 撤銷:合併過的側寫還原不了時,問要不要只撤銷別名(側寫維持合併後的樣子)
  const remove = (a: AliasView['aliases'][number]) => {
    if (!window.confirm(`撤銷「${a.oldName}」→「${a.newName}」的別名?${a.merged ? '合併過的側寫會在沒被改過時還原。' : ''}`)) return;
    setErr(''); setMsg('');
    void window.nexus.removeAlias(a.oldId).then(r => setMsg(r.note), e => {
      const m = clean(e);
      const i = m.indexOf(NEEDS_KEEP_PROFILES);
      if (i < 0) { setErr(m); return; }
      if (window.confirm(`${m.slice(i + NEEDS_KEEP_PROFILES.length)}

要只撤銷別名、側寫維持合併後的樣子嗎?`)) return window.nexus.removeAlias(a.oldId, { keepProfiles: true }).then(r => setMsg(r.note), e2 => setErr(clean(e2)));
      setErr(m.slice(i + NEEDS_KEEP_PROFILES.length));
    }).finally(load);
  };
  const label = (id: string) => { const n = view?.nodes.find(x => x.id === id); return n ? `${n.name}(${n.status},${short(id)})` : short(id); };
  const aliased = new Set(view?.aliases.map(a => a.oldId) ?? []);
  const nodes = [...(view?.nodes ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="alias-panel">
      <div className="remote-sub">節點別名(合併拆成兩個 ID 的同一個角色)</div>
      <p className="remote-note">同一個角色因為重開而有了兩個節點 ID 時，把舊 ID 併進現在的 ID。判例、會議、回憶錄等舊檔都不改寫;統計檔的「合計」與記憶寶庫會把兩者算在一起。撤銷別名就還原。</p>
      <label className="limit">舊 ID(已終止)
        <select className="alias-old" value={oldId} onChange={e => { setOldId(e.target.value); if (e.target.value === newId) setNewId(''); }}>
          <option value="">(選擇)</option>
          {nodes.filter(n => n.status === '封存' && !aliased.has(n.id)).map(n => <option key={n.id} value={n.id}>{label(n.id)}</option>)}
        </select>
      </label>
      <label className="limit">併進
        <select className="alias-new" value={newId} onChange={e => setNewId(e.target.value)}>
          <option value="">(選擇)</option>
          {nodes.filter(n => n.id !== oldId).map(n => <option key={n.id} value={n.id}>{label(n.id)}</option>)}
        </select>
      </label>
      <button className="alias-add" disabled={!oldId || !newId} onClick={() => void add()}>加入別名</button>
      {mergeAsk && <div className="alias-merge note warn">
        兩個節點都有現役側寫({mergeAsk.oldRel}、{mergeAsk.newRel})。要把舊的合進新的嗎?會先備份;舊的移到封存並標「合併入」。撤銷別名時，新側寫沒被改過就會還原。
        <button className="alias-merge-yes" onClick={() => { const id = mergeAsk.oldId; setMergeAsk(null); void run(async () => (await window.nexus.mergeAliasProfiles(id)).note); }}>合併側寫</button>
        <button onClick={() => setMergeAsk(null)}>先不要</button>
      </div>}
      {msg && <p className="remote-note">{msg}</p>}
      {err && <p className="remote-note warn">{err}</p>}
      {view && view.aliases.length > 0 && <ul className="help-list alias-list">
        {view.aliases.map(a => <li key={a.oldId}>
          {a.oldName}({short(a.oldId)})→ {a.newName}({short(a.newId)}){a.merged ? ',側寫已合併' : ''}
          {a.mergeable && <button className="ghost alias-merge-row" onClick={() => setMergeAsk({ oldId: a.oldId, oldRel: '舊節點的側寫', newRel: `「${a.newName}」的側寫` })}>合併側寫</button>}
          <button className="ghost alias-remove" onClick={() => remove(a)}>撤銷</button>
        </li>)}
      </ul>}
    </div>
  );
}
