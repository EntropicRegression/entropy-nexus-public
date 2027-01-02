import { useState } from 'react';
import type { AgentInfo } from '../../shared/types';
import { Help } from './Help';

const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/**
 * 原地換新對話、保留節點 ID(2.0 白板 #241):對話太長或想重新開始時用。節點 ID、側寫、統計都不變，經歷多一段。
 * 預設先請節點寫交接摘要(存進記憶庫，帶進新對話的第一則訊息);寫不出來就不換。只有桌面完整權限、節點停下來時能用。
 */
export function RenewPanel({ agent: a, busy, onDone }: { agent: AgentInfo; busy: boolean; onDone: (note: string) => void }) {
  const [handoff, setHandoff] = useState(true);
  const [sure, setSure] = useState(false);
  const [working, setWorking] = useState(false);
  const [err, setErr] = useState('');
  const go = async () => {
    if (!sure) { setSure(true); return; }
    setWorking(true);
    setErr('');
    try {
      const r = await window.nexus.renewSession(a.id, { handoff });
      setSure(false);
      onDone(r.note);
    } catch (e) { setErr(clean(e)); setSure(false); }
    setWorking(false);
  };
  const asleep = !!a.sessionId && a.state === 'sleeping';
  return (
    <div className="dlg-settings dlg-renew need-full">
      <label><span className="lbl">換新對話<Help title="換新對話">結束目前這段對話、開一段新的，節點 ID、側寫與統計都不變。{handoff ? '節點會先花一個回合寫交接摘要，寫不出來就不換。' : '不寫交接摘要時，新對話不會知道之前的內容。'}</Help></span></label>
      <label className="fork-check" title="請節點先整理目前的進度、未完成的事與重要決定，存進記憶庫的 nodes/交接/,並帶進新對話的第一則訊息">
        <span><input type="checkbox" checked={handoff} onChange={e => { setHandoff(e.target.checked); setSure(false); }} /> 先寫交接摘要</span>
      </label>
      {handoff && asleep && <span className="note">節點在休眠，要寫交接摘要請先喚醒。</span>}
      {!a.sessionId && <span className="note">這個節點還沒有對話，不需要換。</span>}
      {sure && <span className="note warn">確定要替「{a.name}」換一段新的對話嗎?再按一次執行。</span>}
      {err && <span className="note err">{err}</span>}
      <span className="spacer" />
      <button className="primary" disabled={busy || working || !a.sessionId} title={busy ? '節點正在執行，等它停下來再換' : ''} onClick={() => void go()}>{working ? (handoff ? '寫交接摘要中…' : '換新對話中…') : sure ? '確定換新對話' : '換新對話'}</button>
    </div>
  );
}
