import { useEffect, useState } from 'react';
import type { VoicePackComponentId, VoicePackView } from '../../shared/types';

const NAMES: Record<VoicePackComponentId, { title: string; note: string; sources: string }> = {
  asr: {
    title: '語音辨識',
    note: '語音模式的「說話」按鈕需要它。沒有 NVIDIA 顯示卡也能用(改用 CPU,較慢)。',
    sources: 'Python(NuGet 上 Python Software Foundation 發布的版本)、PyPI 的套件、Hugging Face 上的 faster-whisper large-v3-turbo 模型',
  },
  tts: {
    title: '語音合成',
    note: '讓語音播報用各角色自己的聲音念。需要 NVIDIA 顯示卡(建議 6 GB 以上顯示卡記憶體);會一併裝好語音辨識。',
    sources: 'PyTorch 官方套件庫(CUDA 12.1 版)、PyPI 的套件、GitHub 上 CosyVoice 與 Matcha-TTS 的原始碼、Hugging Face 上的 CosyVoice2-0.5B 模型',
  },
};

function gb(n: number): string {
  return n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 2 ** 20))} MB`;
}

const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/**
 * 語音套件一鍵下載(#246)。絕不自動下載:每次安裝都要先按「下載並安裝」看清楚大小與來源,再按「確認下載」。
 */
export function VoicePack() {
  const [v, setV] = useState<VoicePackView | null>(null);
  const [ask, setAsk] = useState<VoicePackComponentId | 'remove-all' | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => { void window.nexus.voicePack().then(setV, e => setErr(clean(e))); };
  useEffect(load, []);
  const running = !!v?.job?.running;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(load, 1000);
    return () => clearInterval(t);
  }, [running]);
  const act = (p: Promise<VoicePackView>) => {
    setErr(''); setBusy(true);
    void p.then(setV, e => setErr(clean(e))).finally(() => { setBusy(false); setAsk(null); });
  };
  if (!v) return null;
  if (!v.supported) return <p className="remote-note">語音套件:{v.reason}</p>;
  const job = v.job;
  const anyInstalled = v.components.some(c => c.state !== 'no');
  const comp = (id: VoicePackComponentId) => v.components.find(c => c.id === id);
  const pct = job && job.total > 0 ? Math.min(100, Math.round(job.done / job.total * 100)) : 0;

  return (
    <div className="vpack">
      <div className="remote-sub">語音套件(一鍵下載)</div>
      <p className="remote-note">還沒有自己準備 Python 與模型的話,可以在這裡下載。只有你按下「確認下載」才會開始,只從官方來源下載鎖定的版本,每個檔案都會比對雜湊;中斷了再按一次會接著下載。裝在 {v.root},不會動到這台電腦原本的 Python。</p>
      {v.components.map(c => {
        const n = NAMES[c.id];
        const stateText = c.state === 'yes' ? '已安裝' : c.state === 'outdated' ? '有新的鎖定版本(可以再裝一次更新)' : '尚未安裝';
        return (
          <div key={c.id} className="vpack-item">
            <div><b>{n.title}</b> · <span className={c.state === 'yes' ? 'remote-ok' : 'remote-note'}>{stateText}</span></div>
            <div className="remote-note">{n.note}</div>
            {c.state !== 'yes' && <div className="remote-note">還要下載約 {gb(c.downloadBytes)},裝好約佔 {gb(c.diskBytes)}{v.freeBytes !== null ? `(磁碟剩 ${gb(v.freeBytes)})` : ''}。</div>}
            {ask === c.id ? (
              <div className="vpack-confirm">
                <div>確定要下載{n.title}嗎?</div>
                <ul>
                  <li>下載約 {gb(c.downloadBytes)},裝好約佔 {gb(c.diskBytes)}{v.freeBytes !== null ? `;磁碟剩 ${gb(v.freeBytes)}` : ''}。</li>
                  <li>來源:{n.sources}。開始前會先確認來源都還在、內容沒有改變。</li>
                  <li>{c.packages} 個 Python 套件、{c.files} 個模型檔{c.requires.some(r => comp(r)?.state !== 'yes') ? ',並一併安裝語音辨識' : ''}。視網路速度可能要數十分鐘。</li>
                </ul>
                <div className="observe-actions">
                  <button className="primary" disabled={busy || running} onClick={() => act(window.nexus.voicePackInstall(c.id, { confirmed: true }))}>確認下載</button>
                  <button className="ghost" onClick={() => setAsk(null)}>先不要</button>
                </div>
              </div>
            ) : (
              <div className="observe-actions">
                {c.state !== 'yes' && <button className="ghost" disabled={busy || running} onClick={() => setAsk(c.id)}>{c.state === 'outdated' ? '更新…' : '下載並安裝…'}</button>}
                {c.id === 'tts' && c.state !== 'no' && <button className="ghost" disabled={busy || running} onClick={() => act(window.nexus.voicePackUninstall('tts'))}>移除語音合成</button>}
              </div>
            )}
          </div>
        );
      })}
      {job && (
        <div className="vpack-job">
          <div className={job.error ? 'remote-warn' : job.running ? 'remote-note' : 'remote-ok'}>
            {job.running ? `進行中:${job.phase}` : job.error ? `沒有完成:${job.error}` : '安裝完成,語音設定已經填好。'}
          </div>
          {job.running && job.total > 0 && (
            <div className="vpack-progress">
              <div className="vpack-bar"><span style={{ width: `${pct}%` }} /></div>
              <span className="remote-note">{job.total > 10000 ? `${gb(job.done)} / ${gb(job.total)}` : `${job.done} / ${job.total}`}</span>
            </div>
          )}
          {job.notes.map(t => <div key={t} className="remote-note">{t}</div>)}
          {job.running && <div className="observe-actions"><button className="ghost" onClick={() => act(window.nexus.voicePackCancel())}>取消</button></div>}
          {job.log.length > 0 && <pre className="observe-preview voice-log">{job.log.join('\n')}</pre>}
        </div>
      )}
      {anyInstalled && !running && (
        <div className="observe-actions">
          {(!v.applied.asr || (comp('tts')?.state !== 'no' && !v.applied.tts)) && <button className="ghost" disabled={busy} onClick={() => act(window.nexus.voicePackApply())} title="把啟動指令、辨識模型與 CosyVoice 資料夾都改成語音套件的(會覆蓋你自訂的設定)">改用語音套件</button>}
          {ask === 'remove-all'
            ? <><span className="remote-warn">會刪掉整個語音套件資料夾,並清掉指到這裡的語音設定。</span><button className="primary" disabled={busy} onClick={() => act(window.nexus.voicePackUninstall('all'))}>確認移除</button><button className="ghost" onClick={() => setAsk(null)}>先不要</button></>
            : <button className="ghost" disabled={busy} onClick={() => setAsk('remove-all')}>全部移除…</button>}
        </div>
      )}
      {err && <div className="remote-warn">{err}</div>}
    </div>
  );
}
