import { useEffect, useState } from 'react';
import type { Backend, CliSetupView } from '../../shared/types';

const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/**
 * CLI 安裝精靈(2.0 白板 #245):第一次開啟主控台時跳出,之後可以從設定再打開。
 * 列出三家 CLI 的狀態;沒裝的可以一鍵執行官方安裝腳本(先列出完整指令與來源,按下才執行;使用者層級,不需要系統管理員);
 * 裝好後開新視窗讓使用者自己登入(主控台不碰憑證),再按「重新檢查」。
 */
export function CliSetup({ onClose }: { onClose: () => void }) {
  const [view, setView] = useState<CliSetupView | null>(null);
  const [busy, setBusy] = useState<Backend | 'recheck' | null>(null);
  const [sure, setSure] = useState<Backend | null>(null);
  const [logs, setLogs] = useState<Partial<Record<Backend, { ok: boolean; text: string }>>>({});
  const [err, setErr] = useState('');
  useEffect(() => { void window.nexus.cliSetup().then(setView, e => setErr(clean(e))); }, []);
  const install = async (b: Backend) => {
    if (sure !== b) { setSure(b); return; }
    setSure(null); setBusy(b); setErr('');
    try {
      const r = await window.nexus.cliInstall(b);
      setView(r.view);
      setLogs(l => ({ ...l, [b]: { ok: r.ok, text: r.log } }));
    } catch (e) { setErr(clean(e)); }
    setBusy(null);
  };
  const recheck = async () => {
    setBusy('recheck'); setErr('');
    try { setView(await window.nexus.cliRecheck()); } catch (e) { setErr(clean(e)); }
    setBusy(null);
  };
  const close = () => { void window.nexus.cliSetupDone().catch(() => {}); onClose(); };
  const ready = view?.items.filter(i => i.available).length ?? 0;
  return (
    <div className="modal-backdrop cli-setup-backdrop">
      <div className="modal cli-setup">
        <h2>安裝與登入 AI CLI</h2>
        <p className="remote-note">主控台透過三家官方的命令列工具(CLI)工作,至少要裝好並登入一家。沒裝的可以在這裡一鍵安裝:執行的是各家官方的安裝腳本(裝在你的使用者資料夾,不需要系統管理員,也不需要 Node.js)。登入一定由你自己在 CLI 裡完成,主控台不會碰你的帳號或憑證。</p>
        {!view && !err && <p className="muted">檢查中…</p>}
        {view && view.items.map(i => (
          <div key={i.backend} className={`cli-item ${i.available ? 'ok' : 'missing'}`}>
            <div className="cli-head">
              <b>{i.label}</b>
              <span className={i.available ? 'note' : 'note warn'}>{i.available ? `已安裝${i.version ? ` ${i.version}` : ''}` : '沒有找到'}</span>
            </div>
            {!i.available && <>
              <span className="muted">安裝指令(官方來源:<a href={i.docs} target="_blank" rel="noreferrer">{i.docs}</a>):</span>
              <code className="cli-command">{i.command}</code>
              {i.installedPath && <span className="note warn">已經在 {i.installedPath} 找到執行檔,但還不能用;可能需要重新開啟主控台,或先完成登入。</span>}
              {sure === i.backend && <span className="note warn">會在背景執行上面這行指令(從 {i.script} 下載官方安裝腳本),大約需要一到數分鐘。確定要安裝嗎?再按一次執行。</span>}
              <button className="primary cli-install" disabled={!!busy || !!view.installing} onClick={() => void install(i.backend)}>
                {busy === i.backend ? '安裝中…(請稍候)' : sure === i.backend ? `確定安裝 ${i.label}` : `安裝 ${i.label}`}
              </button>
            </>}
            {logs[i.backend] && <details open={!logs[i.backend]!.ok}>
              <summary className={logs[i.backend]!.ok ? 'note' : 'note err'}>{logs[i.backend]!.ok ? '安裝完成' : '安裝沒有成功(展開看輸出;可以改用上面的指令在 PowerShell 手動安裝,或到官方說明頁查看)'}</summary>
              <pre className="cli-log">{logs[i.backend]!.text}</pre>
            </details>}
            {i.available && <>
              <span className="muted">{i.installNote}</span>
              <button className="cli-login" disabled={!!busy} onClick={() => void window.nexus.cliLogin(i.backend).catch(e => setErr(clean(e)))}>開啟視窗登入({i.loginCommand})</button>
            </>}
          </div>
        ))}
        {err && <p className="note err">{err}</p>}
        <div className="cli-actions">
          <span className="muted">{view ? `${ready} / ${view.items.length} 家可以使用。已經登入過的不必再登入;登入完按「重新檢查」。` : ''}</span>
          <span className="spacer" />
          <button disabled={!!busy} onClick={() => void recheck()}>{busy === 'recheck' ? '檢查中…' : '重新檢查'}</button>
          <button className="primary" disabled={!!busy && busy !== 'recheck'} onClick={close}>{ready ? '完成' : '之後再說'}</button>
        </div>
      </div>
    </div>
  );
}
