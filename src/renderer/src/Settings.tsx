import { setUiSoundOn, useUiSoundOn } from './sound';
import { MOTION_LABEL, nextMotion, useMotionMode } from './motion-mode';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AgentInfo, CompanionState, CompanionView } from '../../shared/types';
import { PORTRAIT_MODE_LABEL, type PortraitMode } from '../../shared/l2d';
import { PanelHead } from './PanelHead';
import { AliasPanel } from './Alias';
import { BackendsPanel } from './Backends';
import { Help } from './Help';
import { RemoteSettings } from './Remote';
import type { ScheduleCtl } from './Schedule';
import { VoicePanel } from './Voice';

/**
 * 頂部「設定」抽屜(白板 #251 介面重製):原本散在左側「說明」、「顯示」、「⋯ 更多」、「語音」、「遠端」裡的設定,依頻率分成五個分頁。
 * 只是換位置:每個控制項的呼叫、顯示條件與原本相同。顯示與提示以外的分頁只有完整權限看得到(need-full)。
 */
export type SettingsTab = 'display' | 'exec' | 'voice' | 'remote' | 'integ';

const TABS: Array<{ id: SettingsTab; label: string; full: boolean }> = [
  { id: 'display', label: '顯示與提示', full: false },
  { id: 'exec', label: '執行與額度', full: true },
  { id: 'voice', label: '語音服務與播報', full: true },
  { id: 'remote', label: '遠端與觀察', full: true },
  { id: 'integ', label: '整合與後台', full: true },
];

/** 桌面助手職位狀態的說明(設定面板)。 */
const COMPANION_STATE: Record<CompanionState, string> = {
  off: '未允許連線', unassigned: '未指定節點', absent: '沒有偵測到 Hoshimi 桌面', companion_off: 'Hoshimi 的 AI 對話沒有開啟', actor_off: 'Hoshimi 的桌面角色沒有開啟', connected: '已連線',
};

export interface SettingsProps {
  tab: SettingsTab;
  onTab: (t: SettingsTab) => void;
  onClose: () => void;
  // 顯示與提示
  avatarsOn: boolean; onAvatars: () => void;
  portraitMode: PortraitMode; onPortrait: () => void;
  logOn: boolean; onLog: () => void;
  muted: boolean; onMuted: () => void;
  onKeys: () => void;
  // 執行與額度
  maxActive: number; quotaStop: number; quotaResume: boolean; idleSleep: { on: boolean; minutes: number }; startup: { team: boolean; adjutant: boolean };
  sched: ScheduleCtl | null; simulated: boolean; autopilot: boolean;
  // 整合與後台
  companion: CompanionView | null; agents: AgentInfo[]; chiefId: string | null;
  cliAvailable: boolean; onCli: () => void;
}

export function SettingsDrawer(p: SettingsProps) {
  // 分鐘數輸入用本地草稿:打字過程不夾限,失焦或按 Enter 才送出(核心會夾到 60 以上)
  const [idleDraft, setIdleDraft] = useState<string | null>(null);
  // 讀欄位當下的值(輸入後馬上離開欄位時 idleDraft 可能還沒更新);和目前設定相同就不送
  const minutesRef = useRef(p.idleSleep.minutes);
  minutesRef.current = p.idleSleep.minutes;
  const sendIdle = (value: string) => { const n = Math.round(Number(value)); if (value.trim() !== '' && Number.isFinite(n) && n !== minutesRef.current) void window.nexus.setIdleSleep({ minutes: n }); };
  const commitIdleDraft = (value: string) => { setIdleDraft(null); sendIdle(value); };
  // 抽屜關掉(元件卸載)時欄位不會失焦:還沒送出的分鐘數草稿在這裡補送,和失焦時一樣
  const draftRef = useRef<string | null>(null);
  draftRef.current = idleDraft;
  useEffect(() => () => { if (draftRef.current !== null) sendIdle(draftRef.current); }, []);
  // 分頁切換時不卸載:看過的分頁留著、只是藏起來,打到一半的欄位(語音服務的指令與路徑、後台表單、別名、遠端配對名稱)不會不見
  const [seen, setSeen] = useState<Set<SettingsTab>>(() => new Set([p.tab]));
  useEffect(() => { setSeen(cur => (cur.has(p.tab) ? cur : new Set(cur).add(p.tab))); }, [p.tab]);
  const motion = useMotionMode();
  const uiSoundOn = useUiSoundOn();
  const pane = (id: SettingsTab, body: () => ReactNode) => ((seen.has(id) || p.tab === id) ? <div className="d-pane" data-tab-pane={id} hidden={p.tab !== id}>{body()}</div> : null);
  const { companion } = p;
  return (
    <div className="topbar-pop settings-drawer" role="dialog" aria-label="設定"
      // 打過字的抽屜標起來:切換頁面時不關,免得還沒存的內容不見(關掉抽屜就重新算)
      onInput={e => { if (e.target instanceof Element && e.target.matches('textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="range"])')) e.currentTarget.dataset.touched = '1'; }}>
      <PanelHead code="SYSTEM" title="設定" onClose={p.onClose} />
      <div className="drawer-tabs" role="tablist">
        {TABS.map(t => (
          <button key={t.id} role="tab" data-tab={t.id} aria-selected={p.tab === t.id} className={`ghost d-tab ${t.full ? 'need-full' : ''} ${p.tab === t.id ? 'on' : ''}`} onClick={() => p.onTab(t.id)}>{t.label}</button>
        ))}
      </div>
      <div className="drawer-body" data-pane={p.tab}>
        {pane('display', () => <>
          <div className="pop-row">
            <button className={`ghost mute ${p.avatarsOn ? 'on' : ''}`} onClick={p.onAvatars} title="在節點卡片上顯示角色的 Q 版頭像(角色資料夾裡的 avatar.png);關閉時顯示名稱的第一個字">{p.avatarsOn ? '頭像 開' : '頭像 關'}</button>
            <span className="set-label">節點頭像(Q 版)</span>
            <Help title="節點頭像">節點卡片上顯示角色的 Q 版頭像;關閉時顯示名稱的第一個字。</Help>
          </div>
          <div className="pop-row">
            <button className={`ghost mute portrait-mode ${p.portraitMode === 'off' ? '' : 'on'}`} data-mode={p.portraitMode} onClick={p.onPortrait} title="對話視窗與會議室左側的角色立繪;按一下依序切換 動態(自動)→ 靜態 → 關">立繪 {PORTRAIT_MODE_LABEL[p.portraitMode]}</button>
            <span className="set-label">對話視窗的角色立繪</span>
            <Help title="角色立繪">對話視窗與會議室左側的角色立繪,按鈕依序切換三段。動態(自動):角色資料夾有 l2d 模型時,目前開著的對話視窗或會議室的發言者播放動畫(同時只有一個),載入失敗時顯示靜態圖。靜態:只顯示圖檔。關:不顯示立繪;關閉時對話內容佔滿整個寬度。動態立繪的放法與 manifest.json 的寫法,見立繪資料夾裡的「L2D立繪匯入說明.md」(新增節點面板「角色」旁的「資料夾」按鈕會打開立繪資料夾)。</Help>
          </div>
          <div className="pop-row">
            <button className={`ghost mute motion-mode ${motion === 'off' ? '' : 'on'}`} data-mode={motion} onClick={nextMotion} title="按一下依序切換 完整 → 簡潔 → 關">動態 {MOTION_LABEL[motion]}</button>
            <span className="set-label">轉場與動態效果</span>
            <Help title="動態效果">完整:開機畫面、切換頁面與進出對話都有轉場。簡潔:只留卡片落定、狀態改變等小動作。關:都不播。系統設定「減少動態」時一律不播。</Help>
          </div>
          <div className="pop-row">
            <button className={`ghost mute ${p.logOn ? 'on' : ''}`} onClick={p.onLog} title="畫面下方的即時紀錄列(狀態變化、工具開始與結束)">{p.logOn ? '紀錄列 開' : '紀錄列 關'}</button>
            <span className="set-label">底部即時紀錄列</span>
            <Help title="即時紀錄列">畫面下方的即時紀錄列;關閉時不佔空間,紀錄照常保存,打開後看得到。</Help>
          </div>
          <div className="pop-row">
            <button className={`ghost mute ${p.muted ? '' : 'on'}`} onClick={p.onMuted} title="待授權與異常時的提示音">{p.muted ? '提示音 關' : '提示音 開'}</button>
            <span className="set-label">待授權與異常提示音</span>
            <Help title="提示音">節點進入待授權或異常時響一聲,其他狀態保持安靜。</Help>
          </div>
          <div className="pop-row">
            <button className={`ghost mute ui-sound ${uiSoundOn ? 'on' : ''}`} onClick={() => setUiSoundOn(!uiSoundOn)} title="切換頁面、進出對話、送出指令等操作的短促音效">{uiSoundOn ? '介面音效 開' : '介面音效 關'}</button>
            <span className="set-label">操作時的介面音效</span>
            <Help title="介面音效">你自己操作時的短促回饋:切換頁面、進出對話、送出指令、回覆授權、編入節點、白板驗收通過。預設關閉,和待授權的提示音分開;節點之間的派工不出聲。</Help>
          </div>
          <div className="pop-row">
            <button className="ghost mute keys-open" onClick={p.onKeys} title="顯示快捷鍵(F1)">快捷鍵</button>
            <span className="set-label">快捷鍵一覽(F1)</span>
          </div>
          <p className="remote-note">朗讀(語音播報)的開關在左側的「語音」。</p>
        </>)}

        {pane('exec', () => <div className="need-full">
          <div className="set-row">
            <label className="limit" title="同時執行中的節點數上限(1 到 32)">
              <span>同時上限</span>
              <input type="number" min={1} max={32} value={p.maxActive} onChange={e => { const n = Number(e.target.value); if (Number.isInteger(n) && n >= 1 && n <= 32) void window.nexus.setMaxActive(n); }} />
            </label>
            <Help title="同時上限(1 到 32,預設 4)">計入規劃中、執行中、等待你授權的頂層節點;子代理不計。已達上限時,新送出的指令會排進節點的佇列,有名額時依排入時間先後自動送出。左側「說明」有完整說明。</Help>
          </div>
          <div className="set-row">
            <label className="limit" title="某家後台的額度用到這個百分比,就不再對它的節點送出新指令(0 表示不限制)">
              <span>額度上限</span>
              <input type="number" min={0} max={100} value={p.quotaStop} onChange={e => { const n = Number(e.target.value); if (Number.isInteger(n) && n >= 0 && n <= 100) void window.nexus.setQuotaStop(n); }} />%
            </label>
            <Help title="額度上限(0 到 100%)">某家後台的額度用到這個百分比,主控台就不再對那家後台的節點送出新指令,排隊中的指令會暫停;0 表示不限制。只擋新指令,已經在執行的回合不會被中斷。左側「說明」有完整說明。</Help>
          </div>
          <div className="set-row">
            <label className="limit quota-resume" title="因為額度停下的節點,在額度重置後自動繼續。預設關閉。">
              <input type="checkbox" className="quota-resume-on" checked={p.quotaResume} onChange={e => void window.nexus.setQuotaResume(e.target.checked)} />
              <span>額度恢復後自動繼續</span>
            </label>
            <Help title="額度恢復後自動繼續">開啟後,因為額度停下的節點會在額度重置後自動接著做:被額度上限暫停的佇列自動恢復;回合因為後台額度用完而中斷的,自動送一句「接著剛才中斷的工作繼續」。預設關閉。左側「說明」有完整說明。</Help>
          </div>
          <div className="set-row">
            <label className="limit idle-sleep" title="開啟後,待命超過這段時間(分鐘,至少 60)的節點會自動休眠。預設關閉。">
              <input type="checkbox" className="idle-sleep-on" checked={p.idleSleep.on} onChange={e => void window.nexus.setIdleSleep({ on: e.target.checked })} />
              <span>閒置休眠</span>
              <input type="number" className="idle-sleep-min" min={60} step={10} value={idleDraft ?? p.idleSleep.minutes} disabled={!p.idleSleep.on} onChange={e => setIdleDraft(e.target.value)} onBlur={e => commitIdleDraft(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); else if (e.key === 'Escape') { e.stopPropagation(); setIdleDraft(null); } }} />分
            </label>
            <Help title="閒置休眠">待命超過門檻(分鐘,至少 60)的節點自動休眠,省下常駐的行程。總管、通話或開會中、有排隊指令、等授權、有進行中的節點互相呼叫、終端機模式、被鎖定休眠的節點不會;白板派工會自動喚醒休眠的節點。預設關閉。</Help>
          </div>
          <div className="set-row">
            <label className="limit startup-team" title="打開主控台時,自動喚醒上次關閉時還開著的節點。預設開啟。">
              <input type="checkbox" className="startup-team-on" checked={p.startup.team} onChange={e => void window.nexus.setStartup({ team: e.target.checked })} />
              <span>啟動時接回編隊</span>
            </label>
            <Help title="啟動時接回編隊">打開主控台時,上次關閉時還在編隊裡的節點自動喚醒並接回原本的對話。只喚醒,不送出指令;佇列裡還有指令的節點會先暫停佇列,按「繼續」才送出。預設開啟。</Help>
          </div>
          <div className="set-row">
            <label className="limit startup-adjutant" title="打開主控台時,直接喚醒基地的秘書官。預設開啟。">
              <input type="checkbox" className="startup-adjutant-on" checked={p.startup.adjutant} onChange={e => void window.nexus.setStartup({ adjutant: e.target.checked })} />
              <span>啟動時喚醒秘書官</span>
            </label>
            <Help title="啟動時喚醒秘書官">打開主控台時直接喚醒基地首頁的秘書官,上次關閉時在休眠也一樣;鎖定休眠的節點不會。預設開啟。</Help>
          </div>
          {p.sched && (
            <div className="set-row">
              <label className="limit schedule-nodes" title="關掉後節點與總管不能用 schedule_act 設定排程;你自己仍可以設定。預設開啟。">
                <input type="checkbox" className="schedule-nodes-on" checked={p.sched.nodesAllowed} onChange={e => void window.nexus.setScheduleNodes(e.target.checked)} />
                <span>允許節點自行設定排程喚醒</span>
              </label>
              <Help title="節點排程權限">關掉後節點與總管不能用 schedule_act 設定排程;你自己仍可以在左側的「排程」設定。排程面板底部也有同一個開關。預設開啟。</Help>
            </div>
          )}
          {p.simulated && (
            <div className="set-row">
              <label className="toggle need-full" title="假資料節點在待命時自動收到指令">
                <input type="checkbox" checked={p.autopilot} onChange={e => void window.nexus.setAutopilot(e.target.checked)} />
                模擬自動運作
              </label>
            </div>
          )}
        </div>)}

        {pane('voice', () => <div className="need-full"><VoicePanel embedded onClose={p.onClose} /></div>)}

        {pane('remote', () => <div className="need-full"><RemoteSettings onClose={p.onClose} /></div>)}

        {pane('integ', () => <div className="need-full">
          {companion && window.nexus.setCompanionAllowed && window.nexus.setDesktopAssistant && <>
            <div className="remote-sub first">桌面助手({COMPANION_STATE[companion.state]}) <Help title="桌面助手">
              讓 Hoshimi 的桌面角色跟你指定的一個節點對話:桌面上打字或按住說話,節點的回覆顯示在桌面角色的對話視窗並由它念出來。預設關閉。
              要同時符合:這裡允許連線、指定了節點、Hoshimi 桌面正在執行而且開著 AI 對話與桌面角色。偵測不到 Hoshimi 桌面要連續 30 秒才停用。
              桌面助手不能同時是總管;節點刪除時自動解除。桌面上不能核准授權,需要核准時請到主控台處理(提示音照常)。
              啟用時主控台寫出只有你的帳號能讀的連線檔(本機資料夾的 companion.json),停用時刪除;每次啟用都換新的權杖。
            </Help></div>
            <div className="set-row">
              <label className="limit companion-allow" title="允許 Hoshimi 的桌面角色連到主控台的桌面助手。預設關閉。">
                <input type="checkbox" className="companion-allowed" checked={companion.allowed} onChange={e => void window.nexus.setCompanionAllowed?.(e.target.checked)?.catch(err => console.error('桌面助手設定失敗', err))} />
                <span>允許桌面角色連線</span>
              </label>
              <label className="limit companion-node" title="桌面上說的話送給這個節點;總管不能當桌面助手。">
                <span>桌面助手</span>
                <select className="companion-node-pick" value={companion.nodeId ?? ''} onChange={e => void window.nexus.setDesktopAssistant?.(e.target.value || null)?.catch(err => console.error('指定桌面助手失敗', err))}>
                  <option value="">(未指定)</option>
                  {p.agents.filter(a => !a.parentId && a.id !== p.chiefId).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </label>
            </div>
            {companion.allowed && !companion.serviceReady && <p className="remote-note warn">節點互相呼叫的工具服務沒有在聆聽,桌面助手無法啟用。</p>}
          </>}
          {p.cliAvailable && <>
            <div className="remote-sub">AI CLI 的安裝與登入</div>
            <div className="set-row">
              <span className="remote-note">檢查三家 CLI 有沒有裝好;沒裝的可以一鍵執行官方安裝腳本,再開視窗自己登入。</span>
              <button className="ghost cli-open" onClick={p.onCli}>開啟安裝精靈</button>
            </div>
          </>}
          {typeof window.nexus.backendList === 'function' && <BackendsPanel />}
          <AliasPanel />
        </div>)}
      </div>
    </div>
  );
}

/** 左側「說明」:純說明(頂部列的用途,以及原本放在上限小面板裡的完整規則),沒有設定。 */
export function TopbarHelp({ onClose, schedule, companion, maxActive, quotaStop, quotaResume, idleSleep }: { onClose: () => void; schedule: boolean; companion: boolean; maxActive: number; quotaStop: number; quotaResume: boolean; idleSleep: { on: boolean; minutes: number } }) {
  return (
    <div className="topbar-pop limit-pop topbar-help" role="dialog" aria-label="說明">
      <PanelHead code="GUIDE" title="說明" onClose={onClose} />
      <p className="remote-note">頂部列放各後台的額度、待處理警示(按一下跳到下一個)、上限與額度,以及「總覽」「任務」兩個抽屜;左側是主要入口:基地(首頁)、編隊(所有節點與休眠中的編組庫)、地圖(派工連線與會議)、白板、排程,以及「語音」「遠端」的常用開關。底部是最新一筆紀錄,點開看全部。完整的設定(顯示與提示、執行與額度、語音服務、遠端配對與外部觀察、桌面助手與後台)都在「設定」。按 F1 開關快捷鍵表;各設定旁的「?」有簡短說明。</p>
      <div className="remote-sub">同時上限(目前 {maxActive})</div>
      <p className="remote-note">同時「執行中」的節點最多幾個(1 到 32,預設 4),用來避免一次開太多節點把訂閱額度用完。</p>
      <ul className="help-list">
        <li>計入:規劃中、執行中、等待你授權的頂層節點,以及正在送出第一句的節點。子代理不計;待命、休眠、失聯、出錯的節點不計。</li>
        <li>已達上限時,你再對待命的節點送指令,不會送出,而是排進那個節點的佇列(對話裡會出現「已達同時執行上限」),等有節點停下來空出名額時,依排入時間先後自動送出。</li>
        <li>已在執行的節點中途插話不受影響。模擬自動運作的指令達上限時直接略過,不排隊。</li>
      </ul>
      <div className="remote-sub">額度上限(目前 {quotaStop === 0 ? '不限制' : `${quotaStop}%`})</div>
      <p className="remote-note">某家後台的額度用到這個百分比,主控台就不再對那家後台的節點送出新指令。0 表示不限制(範圍 0 到 100)。</p>
      <ul className="help-list">
        <li>看的是該後台各額度視窗(例如每五小時、每週)裡用量最高的一個;依模型分組的額度只看節點使用的模型所屬的那一組;還沒有額度資料的後台不受限制。</li>
        <li>已達上限時:你直接送出的指令不會送出,對話裡顯示錯誤;排隊中的指令留在佇列並暫停,調高上限或等額度重置後,按佇列的「繼續」才會恢復。</li>
        <li>只擋新指令,已經在執行的回合不會被中斷;其他後台不受影響。</li>
      </ul>
      <div className="remote-sub">額度恢復後自動繼續({quotaResume ? '開啟' : '關閉'})</div>
      <p className="remote-note">開啟後,因為額度停下的節點會在額度重置後自動接著做:被額度上限暫停的佇列自動恢復;回合因為後台額度用完而中斷的,自動送一句「接著剛才中斷的工作繼續」。預設關閉。</p>
      <ul className="help-list">
        <li>重置時間讀自各後台回報的額度資料(或錯誤訊息);讀不到時,等額度資料更新顯示已恢復,最晚 5 小時後試一次。重置後再等 2 分鐘才動作。</li>
        <li>只接續你自己交辦、遠端或白板交辦的任務;協作流程、會議、通話、節點互相呼叫的不接。同一家後台一次只放一個節點,並遵守同時執行上限。</li>
        <li>接續的回合又因額度中斷就不再自動重試。你自己送出下一句、按佇列的「繼續」、鎖定休眠或關掉這個開關,都會取消等待;白板項目已經改派或不在卡住狀態時也不接續。</li>
      </ul>
      {companion && <>
        <div className="remote-sub">桌面助手</div>
        <p className="remote-note">讓 Hoshimi 的桌面角色跟你指定的一個節點對話:桌面上打字或按住說話,節點的回覆顯示在桌面角色的對話視窗並由它念出來。預設關閉。</p>
        <ul className="help-list">
          <li>要同時符合:允許連線、指定了節點、Hoshimi 桌面正在執行而且開著 AI 對話與桌面角色。偵測不到 Hoshimi 桌面要連續 30 秒才停用。</li>
          <li>桌面助手不能同時是總管;節點刪除時自動解除。桌面上不能核准授權,需要核准時請到主控台處理(提示音照常)。</li>
          <li>啟用時主控台寫出只有你的帳號能讀的連線檔(本機資料夾的 companion.json),停用時刪除;每次啟用都換新的權杖。</li>
        </ul>
      </>}
      {schedule && <>
        <div className="remote-sub">排程喚醒</div>
        <p className="remote-note">在左側的「排程」、節點對話視窗或白板項目詳情設定時間,到時主控台把提示送進節點的佇列(休眠的先喚醒)。額度到上限時等額度恢復後自動觸發;其他原因(鎖定休眠、佇列暫停……)標成「未觸發」,主控台沒開著時到期的標成「錯過」,都不補跑,交給你補觸發或取消。</p>
        <ul className="help-list">
          <li>節點(含總管)用 schedule_act 設定:每個節點最多 3 筆待觸發、至少 10 分鐘後、最遠 7 天;在排程喚醒的回合裡再排下一次最多連續 3 次;全主控台每小時最多觸發 10 次。總管替其他節點設定要開著「總管可以喚醒/休眠節點」。</li>
          <li>排程回合不會改動白板項目的狀態,節點做完仍要自己回報。關聯的白板項目刪除或完成時,排程自動取消。</li>
        </ul>
      </>}
      <div className="remote-sub">閒置休眠(目前 {idleSleep.on ? `開啟,${idleSleep.minutes} 分` : '關閉'})</div>
      <p className="remote-note">開啟後,待命超過門檻(分鐘,至少 60)的節點自動休眠,省下常駐的行程。總管、通話或開會中、有排隊指令、等授權、有進行中的節點互相呼叫、終端機模式、被鎖定休眠的節點不會;白板派工會自動喚醒休眠的節點。預設關閉。</p>
    </div>
  );
}
