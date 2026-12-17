import { useEffect, useState } from 'react';
import type { CustomBackend, CustomBackendView } from '../../shared/types';
import { BACKEND_ID_RE, backendInfos, RISKY_ENV } from '../../shared/backends';

const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** 表單:參數與環境變數一行一個,存檔前才轉回清單。 */
interface Draft { id: string; label: string; color: string; bin: string; args: string; env: string; ask: string; auto: string; defaultModel: string }
const EMPTY: Draft = { id: '', label: '', color: '', bin: '', args: '', env: '', ask: '', auto: '', defaultModel: '' };

const toDraft = (b: CustomBackend): Draft => ({
  id: b.id, label: b.label, color: b.color, bin: b.bin, args: b.args.join('\n'),
  env: Object.entries(b.env).map(([k, v]) => `${k}=${v}`).join('\n'), ask: b.modes.ask ?? '', auto: b.modes.auto ?? '', defaultModel: b.defaultModel,
});
const lines = (t: string) => t.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
function fromDraft(d: Draft): CustomBackend {
  const env: Record<string, string> = {};
  for (const l of lines(d.env)) {
    const i = l.indexOf('=');
    if (i <= 0) throw new Error(`環境變數「${l}」要寫成 名稱=值。`);
    env[l.slice(0, i).trim()] = l.slice(i + 1);
  }
  return { id: d.id.trim(), label: d.label.trim(), color: d.color, bin: d.bin.trim(), args: lines(d.args), env, modes: { ...(d.ask.trim() ? { ask: d.ask.trim() } : {}), ...(d.auto.trim() ? { auto: d.auto.trim() } : {}) }, defaultModel: d.defaultModel.trim() };
}
/** 設定了哪些會改變實際執行程式的環境變數。 */
const riskyEnv = (env: string) => lines(env).map(l => l.split('=')[0].trim().toUpperCase()).filter(k => RISKY_ENV.includes(k));
/** 指令列的樣子(只給人看;參數含空白時加引號)。 */
const commandLine = (b: { bin: string; args: string[] }) => [b.bin, ...b.args].map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ');

/**
 * 後台插件(2.0 白板 #249):新增支援 ACP 的 CLI 當作後台,不必寫程式。
 * 填執行檔、參數(和模式對應),選一個外框顏色;主面板的六角形外框、儀表與清單的色點、會議室都用這個顏色。
 * 匯入的描述檔只會填進表單,看過執行檔與參數、按「儲存」才生效。
 */
export function BackendsPanel() {
  const [view, setView] = useState<CustomBackendView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  /** 正在修改的後台原本的 ID;新增時是 null。 */
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => { void window.nexus.backendList?.().then(setView).catch(e => setErr(clean(e))); }, []);

  const palette = view?.palette ?? [];
  const used = new Set(backendInfos().map(b => b.color));
  const freeColor = () => palette.find(c => !used.has(c)) ?? palette[0] ?? '#ff8fc8';
  const open = (d: Draft, orig: string | null) => { setDraft(d); setEditing(orig); setMsg(''); setErr(''); };
  const set = (patch: Partial<Draft>) => setDraft(d => (d ? { ...d, ...patch } : d));
  const run = async (f: () => Promise<void>) => { setBusy(true); setErr(''); setMsg(''); try { await f(); } catch (e) { setErr(clean(e)); } finally { setBusy(false); } };

  const save = () => run(async () => {
    if (!draft) return;
    const b = fromDraft(draft);
    setView(await window.nexus.backendSave(b, editing ?? undefined));
    setDraft(null); setEditing(null);
    setMsg(`已儲存「${b.label}」。新增節點時就能選這個後台(右上角的後台清單會顯示它能不能啟動)。`);
  });
  const test = () => run(async () => {
    if (!draft) return;
    const r = await window.nexus.backendTest(fromDraft(draft));
    if (r.available) setMsg(`可以啟動:${r.note}`); else setErr(r.note);
  });
  const remove = (b: CustomBackend) => {
    if (!window.confirm(`移除後台「${b.label}」?設定檔會移到「已移除」資料夾留底。`)) return;
    void run(async () => { setView(await window.nexus.backendRemove(b.id)); setMsg(`已移除「${b.label}」。`); });
  };
  const importFile = () => run(async () => {
    const b = await window.nexus.backendImport();
    if (!b) return;
    open(toDraft(b), null);
    setMsg('已讀入描述檔。請先確認執行檔、參數與環境變數是你信任的程式;「試啟動」和「儲存」之後建立節點都會實際執行它。');
  });
  const exportFile = (b: CustomBackend) => run(async () => { if (await window.nexus.backendExport(b.id)) setMsg(`已匯出「${b.label}」的描述檔。${Object.keys(b.env).length ? '環境變數只匯出名稱,值已清空。' : ''}`); });

  const idOk = !draft || editing !== null || BACKEND_ID_RE.test(draft.id.trim());
  return (
    <div className="backends-panel">
      <div className="remote-sub">後台(新增支援 ACP 的 CLI)</div>
      <p className="remote-note">內建 Claude Code、Codex、Antigravity 三家。其他支援 ACP(Agent Client Protocol)的 CLI 可以在這裡新增:填執行檔與啟動 ACP 的參數,選一個外框顏色。新增的後台沒有額度顯示、存點與終端機模式。</p>
      {view && view.items.length > 0 && <ul className="help-list backends-list">
        {view.items.map(b => <li key={b.id} data-backend={b.id}>
          <i className="bk-dot" style={{ background: b.color }} />
          <b>{b.label}</b> <span className="muted">{b.id} · {commandLine(b)}</span>
          <button className="ghost bk-edit" disabled={busy} onClick={() => open(toDraft(b), b.id)}>修改</button>
          <button className="ghost bk-export" disabled={busy} onClick={() => void exportFile(b)}>匯出</button>
          <button className="ghost bk-remove" disabled={busy} onClick={() => remove(b)}>移除</button>
        </li>)}
      </ul>}
      {!draft && <div className="bk-actions">
        <button className="bk-add" disabled={busy || !view} onClick={() => open({ ...EMPTY, color: freeColor() }, null)}>新增後台</button>
        <button className="ghost bk-import" disabled={busy || !view} onClick={() => void importFile()}>匯入描述檔</button>
      </div>}
      {draft && <div className="bk-form">
        <label className="limit">後台ID
          <input className="bk-id" value={draft.id} disabled={editing !== null} placeholder="例如 gemini-acp" onChange={e => set({ id: e.target.value })} title="小寫英文字母開頭,只用小寫英文、數字或連字號,2–32 字。建立後不能改。" />
        </label>
        {!idOk && <p className="remote-note warn">後台ID 只能用小寫英文字母開頭,接小寫英文、數字或連字號,長度 2–32。</p>}
        <label className="limit">顯示名稱<input className="bk-label" value={draft.label} maxLength={32} placeholder="例如 Gemini CLI" onChange={e => set({ label: e.target.value })} /></label>
        <div className="limit bk-colors">外框顏色
          {palette.map(c => <button key={c} type="button" className={`bk-swatch ${draft.color === c ? 'on' : ''}`} style={{ background: c }} title={c} aria-label={`外框顏色 ${c}`} onClick={() => set({ color: c })} />)}
          <input type="color" className="bk-custom-color" value={/^#[0-9a-f]{6}$/i.test(draft.color) ? draft.color : '#ffffff'} title="自訂顏色" onChange={e => set({ color: e.target.value.toLowerCase() })} />
          <span className="bk-hex" style={{ borderColor: draft.color }}>{draft.color}</span>
        </div>
        <label className="limit">執行檔<input className="bk-bin" value={draft.bin} placeholder="指令名稱或完整路徑,例如 gemini" onChange={e => set({ bin: e.target.value })} /></label>
        <label className="limit bk-multi">參數(一行一個)<textarea className="bk-args" rows={2} value={draft.args} placeholder="--experimental-acp" onChange={e => set({ args: e.target.value })} /></label>
        <details className="bk-more" open={!!(draft.env || draft.ask || draft.auto || draft.defaultModel)}>
          <summary>進階設定</summary>
          <label className="limit bk-multi">環境變數(一行一個 名稱=值;不要放權杖)<textarea className="bk-env" rows={2} value={draft.env} onChange={e => set({ env: e.target.value })} /></label>
          <label className="limit">「每次詢問」對應的模式代號<input className="bk-ask" value={draft.ask} placeholder="(不切換)" onChange={e => set({ ask: e.target.value })} /></label>
          <label className="limit">「自動」對應的模式代號<input className="bk-auto" value={draft.auto} placeholder="(不切換)" onChange={e => set({ auto: e.target.value })} /></label>
          <label className="limit">預設模型<input className="bk-model" value={draft.defaultModel} placeholder="(CLI 的預設)" onChange={e => set({ defaultModel: e.target.value })} /></label>
        </details>
        {riskyEnv(draft.env).length > 0 && <p className="remote-note warn bk-risky">注意:環境變數 {riskyEnv(draft.env).join('、')} 會改變實際執行的程式,只有在你確定需要時才設定。</p>}
        <p className="remote-note">指令:<code>{commandLine({ bin: draft.bin || '(執行檔)', args: lines(draft.args) })}</code></p>
        <div className="bk-actions">
          <button className="ghost bk-test" disabled={busy || !draft.bin.trim()} onClick={() => void test()} title="只做 ACP 握手,不建立對話、不花額度">{busy ? '處理中…' : '試啟動'}</button>
          <button className="bk-save" disabled={busy || !idOk || !draft.label.trim() || !draft.bin.trim()} onClick={() => void save()}>儲存</button>
          <button className="ghost" disabled={busy} onClick={() => { setDraft(null); setEditing(null); setErr(''); }}>取消</button>
        </div>
      </div>}
      {msg && <p className="remote-note bk-msg">{msg}</p>}
      {err && <p className="remote-note warn bk-err">{err}</p>}
    </div>
  );
}
