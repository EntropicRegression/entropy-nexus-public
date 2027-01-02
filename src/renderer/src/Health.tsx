import { useEffect, useState } from 'react';
import type { AgentInfo, HealthIssue } from '../../shared/types';

const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

const FIX_LABEL: Record<string, string> = {
  'rebuild-worktree': '重建工作區',
  'restore-savepoint': '從存點還原',
  renew: '換新對話',
  'strip-media': '移除內嵌媒體',
  restart: '重新啟動',
};

/**
 * 節點健康檢查(2.0 白板 #244):打開時檢查一次,列出問題與一鍵修復。修復前一律備份或不動原檔(見 core.healthFix)。
 * 只有桌面完整權限能修復;節點執行中不能修。
 */
export function HealthPanel({ agent: a, busy }: { agent: AgentInfo; busy: boolean }) {
  const [issues, setIssues] = useState<HealthIssue[] | null>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [working, setWorking] = useState('');
  const [sure, setSure] = useState('');
  const check = () => { setErr(''); void window.nexus.healthCheck(a.id).then(r => setIssues(r.issues), e => setErr(clean(e))); };
  useEffect(check, [a.id]);
  const fix = async (i: HealthIssue) => {
    if (!i.fix) return;
    if (sure !== i.kind) { setSure(i.kind); return; }
    setSure(''); setWorking(i.kind); setErr(''); setMsg('');
    try { setMsg((await window.nexus.healthFix(a.id, i.fix)).note); } catch (e) { setErr(clean(e)); }
    setWorking('');
    check();
  };
  return (
    <div className="dlg-settings dlg-health need-full">
      <label>健康檢查</label>
      {issues === null && !err && <span className="muted">檢查中…</span>}
      {issues && issues.length === 0 && <span className="muted">沒有發現問題。</span>}
      {issues && issues.map(i => (
        <div key={i.kind} className="health-issue">
          <b>{i.title}</b>
          <span className="muted">{i.detail}</span>
          {sure === i.kind && <span className="note warn">確定要對「{a.name}」執行「{FIX_LABEL[i.fix ?? ''] ?? i.fix}」嗎?再按一次執行。</span>}
          {i.fix && <button className="primary health-fix" disabled={busy || !!working} title={busy ? '節點正在執行,等它停下來再修復' : ''} onClick={() => void fix(i)}>
            {working === i.kind ? '修復中…' : sure === i.kind ? `確定${FIX_LABEL[i.fix] ?? i.fix}` : FIX_LABEL[i.fix] ?? i.fix}
          </button>}
        </div>
      ))}
      {msg && <span className="note">{msg}</span>}
      {err && <span className="note err">{err}</span>}
      <span className="spacer" />
      <button className="ghost" disabled={!!working} onClick={check}>重新檢查</button>
    </div>
  );
}
