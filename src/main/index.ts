import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, screen, session, shell } from 'electron';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { backendLabel, needsRelocateOf, needsRestoreOf, type ApprovalDecision, type Backend, type CliSetupView, type CreateAgentInput, type ForkAgentInput, type HealthFix, type MoveTarget, type OpenOldSessionInput, type PermissionMode, type RemoteAccess, type ReviewComment, type SpeechSource, type TaskVerdict, type Update } from '../shared/types';
import { allowAttachments, attachmentPreview, initAttachments, savePastedImage } from './attachments';
import { Core } from './core';
import { CLI_BACKENDS, CLI_SPECS, installedPath, openLoginWindow, refreshPath, runInstall } from './cli-install';
import { backendsDir, BACKEND_FILE_MAX, descriptorOf, loadCustomBackends, parseDescriptor, removeCustomBackend, saveCustomBackend } from './backend-plugins';
import { AcpAdapter } from './adapters/acp';
import { BACKEND_PALETTE, isBuiltinBackend, parseCustomBackend, type CustomBackend } from '../shared/backends';
import { CallVoice, fakeWav } from './call-voice';
import { avatarDataUrl, handlePortraitRequests, initPortraits, L2D_GUIDE_FILE, portraitsDir, registerPortraitScheme, saveVoice, voiceProfile, voiceWav } from './portraits';
import { FILE_SCHEME, handleFileRequests, initMedia } from './media';
import { Interop } from './interop';
import { initProcs, reapStale } from './procs';
import { resolveLocal, revealLocal } from './reveal';
import { windowSizes } from './window-size';
import { attachCallRing, ringDevices, remotePushRing, initRemote, remoteAudit, remoteDeviceName, remoteNewCode, remotePairAccess, remotePush, remotePushFull, remoteRevoke, remoteSet, remoteSetDevice, remoteStatus, stopRemote } from './remote';
import { initObserver, observedList, observeInstall, observeNewToken, observerSawAgent, observeStatus, observeTakeover, observeUninstall, stopObserver } from './hooks-observer';
import { initWorktrees, inspectDir } from './worktree';
import { Store } from './store';
import { MemoryVault } from './memory-vault';
import { migrateLegacyProfiles, MIGRATE_BACKUP_DIR } from './profile-migrate';
import { safeName, writeMemory } from './memory-write';
import { CaseService } from './cases';
import { DraftService } from './memory-draft';
import { CASE_DAILY_CAP, detectCandidate, suggestedReasons } from '../shared/case-candidates';
import { attachArchive, findArchive } from './memory-archive';
import { flushHeat } from './vault-sidecar';
import { removeSecureJson, VOICE_HANDSHAKE_FILE, writeSecureJson } from './voice-handshake';
import { COMPANION_EVENTS_FILE, COMPANION_FILE, CompanionService, PRESENCE_FILE, processAlive, processInfo, readPresenceFile, watchPresence } from './companion';
import { QUOTA_PAUSE_PREFIX } from './quota-resume';
import { agentVoiceBlocker, initVoice, stopVoice, voiceCharacters, voiceFields, voiceServerFile, voiceSet, voiceStatus, voiceTranscribe, voiceTts, voiceTtsPower } from './voice';
import { initVoicePack, voicePackApply, voicePackCancel, voicePackInstall, voicePackUninstall, voicePackView } from './voice-pack';
import { atomicWriteJson, buildVaultStats, StatsWriter, STATS_FILE } from './vault-stats';
import { findWakeUrl, parseWakeUrl, WAKE_PROTOCOL } from './wake';
import { initSpeechEngines, prepareNotice, speechClip, speechRender, speechSet, speechSettings } from './speech';
import { FlowService } from './flow/service';
import { builtinTemplates } from './flow/builtin';
import { projectOf } from './project';
import { externalUrl } from '../shared/external-url';
import { BoardService } from './board';
import { ChiefNotifier } from './board-chief';
import { DESKTOP_STATUS_FILE, DesktopStatusWriter } from './desktop-status';
import { boardTool } from './board-tools';
import { ScheduleService } from './schedule';
import { scheduleTool } from './schedule-tools';
import { needsUser, BOARD_STATUS_LABEL, type BoardProjectSettings, type BoardStatus } from '../shared/board';
import { CallRing, inDnd, normalizeRingSettings, patchRingSettings, type RingReason } from './call-ring';
import type { DecisionChoice, FlowStartInput, ProjectFlowConfig } from '../shared/flow';

// 資料固定放在 %APPDATA%\entropy-nexus,開發模式與安裝版共用同一份;測試時可用 NEXUS_DATA_DIR 指到別處
app.setPath('userData', process.env.NEXUS_DATA_DIR || join(app.getPath('appData'), 'entropy-nexus'));

// 自我檢查時視窗常被其他視窗蓋住;關掉遮蔽偵測與背景節流,截圖才會是最新畫面
const testMode = Boolean(process.env.NEXUS_TEST_SCRIPT);
if (testMode) {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
}

registerPortraitScheme([FILE_SCHEME]);

const devUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
let win: BrowserWindow | null = null;
let core: Core | null = null;
let store: Store | null = null;
let vault: MemoryVault | null = null;
let cases: CaseService | null = null;
let drafts: DraftService | null = null;
let boardSvc: BoardService | null = null;
let scheduleSvc: ScheduleService | null = null;
let chiefNotifier: ChiefNotifier | null = null;
/** 來電(白板 #83):主控台主動打給前景開著 App 的手機。 */
let callRing: CallRing | null = null;
const ringSettings = () => normalizeRingSettings((() => { try { return JSON.parse(store?.getSetting('callRing') ?? 'null'); } catch { return null; } })());
/** 修改來電設定:不合法的值丟出錯誤(patchRingSettings),不會悄悄改回預設。 */
const setRingSettings = (patch: unknown) => {
  const next = patchRingSettings(ringSettings(), patch);
  store?.setSetting('callRing', JSON.stringify(next));
  return next;
};
/** 白板的全域選項(大白板工具列)。 */
const boardOptions = () => ({ chiefPower: store?.getSetting('board:chiefPower') !== '0', notifyQuiet: store?.getSetting('board:notifyQuiet') !== '0', notifySilenced: chiefNotifier?.silenced ?? false, caseLegacy: store?.getSetting('case:legacyTriggers') === '1', autoDispatchDefault: store?.getSetting('board:autoDispatchDefault') !== '0' });
let flows: FlowService | null = null;
let quitting = false;
let interopRef: Interop | null = null;
let companionStop: (() => void) | null = null;
let companionSvc: CompanionService | null = null;
let statsWriter: StatsWriter | null = null;
/** 桌面狀態檔(白板 #77):給本機桌面小工具讀的計數與狀態,見 desktop-status.ts。 */
let desktopStatusWriter: DesktopStatusWriter | null = null;
/** 視窗與核心還沒準備好時收到的喚醒網址,準備好後再處理。 */
let pendingWake: string | null = null;

/**
 * 跨 app 喚醒(entropy-nexus://wake?node=<節點ID>):把視窗帶到前面,一定先跳確認,同意後走「開啟舊 session」接回原本的節點。
 * 節點已經在面板上就只提示;找不到或網址不正確也提示,不做任何事。
 */
async function handleWake(raw: string): Promise<void> {
  if (!core || !win) { pendingWake = raw; return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  const parsed = parseWakeUrl(raw);
  const notice = (message: string, type: 'info' | 'error' = 'info') => dialog.showMessageBox(win!, { type, title: '喚醒節點', message, buttons: ['確定'], noLink: true });
  if (!parsed.ok) { await notice(`無法處理這個喚醒網址:${parsed.reason}。`, 'error'); return; }
  const target = core.wakeTarget(parsed.node);
  if (!target) { await notice('找不到這個節點,或它已經沒有可以接回的對話。', 'error'); return; }
  if (target.kind === 'board') { await notice(`「${target.name}」已經在面板上了。`); return; }
  if (target.kind === 'unavailable') { await notice(`「${target.name}」無法接回:${target.reason}。`, 'error'); return; }
  const r = await dialog.showMessageBox(win, { type: 'question', title: '喚醒節點', message: `要接回 ${target.name} 的舊對話嗎?`, detail: '會把這個已封存的節點放回面板,繼續原本的對話。', buttons: ['接回', '取消'], defaultId: 1, cancelId: 1, noLink: true });
  if (r.response !== 0) return;
  // 接回途中可能要再確認:獨立工作區已被刪掉(先問再重建)、對話檔已被工具清掉(先問再從存點還原),每一步都先問
  const input = { ...target.input };
  for (let step = 0; step < 3; step++) {
    try { await core.openOldSession(input); return; }
    catch (e) {
      const msg = String((e as Error)?.message ?? e);
      const place = needsRelocateOf(msg);
      const need = needsRestoreOf(msg);
      if (place?.kind === 'worktree' && !input.rebuildWorktree) {
        const ask = await dialog.showMessageBox(win, {
          type: 'question', title: '喚醒節點', message: `「${target.name}」原本的獨立工作區已經被移除了。要在原本的位置重建再接回嗎?`,
          detail: `會用分支 ${place.branch} 在原本的位置重建工作區(分支已被刪掉時從原本的基準分支重開),再用同一個 session 續接。`,
          buttons: ['重建並接回', '取消'], defaultId: 1, cancelId: 1, noLink: true,
        });
        if (ask.response !== 0) return;
        input.rebuildWorktree = true;
        continue;
      }
      if (need && input.restoreFromSavepoint !== (need.存點 ?? true)) {
        const ask = await dialog.showMessageBox(win, {
          type: 'question', title: '喚醒節點', message: `「${target.name}」的對話已經被 ${need.後台} 清除了。要從存點還原嗎?`,
          detail: `存點建立於 ${need.時間.replace('T', ' ').slice(0, 16)},大小 ${(need.大小 / 1024 / 1024).toFixed(1)} MB${need.跳過損壞 ? `(較新的 ${need.跳過損壞} 份存點已損壞,改用這份較舊的)` : ''}。會把對話檔放回 ${need.後台} 原本的位置(不覆蓋任何現有檔案),再接回這個節點。`,
          buttons: ['還原並接回', '取消'], defaultId: 1, cancelId: 1, noLink: true,
        });
        if (ask.response !== 0) return;
        input.restoreFromSavepoint = need.存點 ?? true;
        continue;
      }
      // 換到別的資料夾要在「開啟舊 session」裡選資料夾,喚醒網址不提供
      await notice(place?.kind === 'folder' ? `「${target.name}」原本的工作目錄已經不在了。請到主控台的「開啟舊 session」選一個新的資料夾接回。` : `接回失敗:${msg}`, 'error');
      return;
    }
  }
}

/**
 * 註冊自訂網址。測試模式與指定了 NEXUS_DATA_DIR 的獨立資料夾不註冊;開發模式(未打包)預設也不註冊,
 * 否則會把系統的 entropy-nexus:// 指到 electron.exe 開發版,蓋掉安裝版的註冊。要在開發模式測試時設 NEXUS_REGISTER_PROTOCOL=1。
 */
function registerProtocol(): void {
  if (testMode || process.env.NEXUS_DATA_DIR) return;
  if (app.isPackaged) { app.setAsDefaultProtocolClient(WAKE_PROTOCOL); return; }
  if (process.env.NEXUS_REGISTER_PROTOCOL === '1' && process.argv[1]) app.setAsDefaultProtocolClient(WAKE_PROTOCOL, process.execPath, [resolve(process.argv[1])]);
}

/** Windows 視窗按鈕的覆蓋區:和頂部列(styles.css 的 .topbar,44px 含 1px 底線)同色同高。 */
const TITLEBAR_OVERLAY = { color: '#0e1012', symbolColor: '#f0f2f4', height: 43 };

function createWindow(): void {
  // 初始大小與最小尺寸不超過螢幕的可用範圍(1366×768 開 125% 縮放時只有約 1093×580),視窗才不會比螢幕大。
  // 測試模式不看螢幕:驗收腳本需要固定的 1440×900,大小由 SIZE: 自己調整。
  const size = windowSizes(testMode ? null : screen.getPrimaryDisplay().workAreaSize);
  win = new BrowserWindow({
    ...size,
    backgroundColor: '#16191c',
    autoHideMenuBar: true,
    title: 'Entropy Nexus',
    // Windows:隱藏原生標題列,圖示、名稱放進畫面的頂部列(可拖曳),視窗按鈕用系統的覆蓋按鈕(Window Controls Overlay),
    // 保留原生的 hover、關閉鈕紅色、貼齊版面(Snap)與邊緣縮放。高度 43 = 頂部列 44px 扣掉底線,顏色同背景與文字色
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden' as const, titleBarOverlay: TITLEBAR_OVERLAY } : {}),
    icon: app.isPackaged ? undefined : join(__dirname, '../../build/icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: !testMode,
    },
  });
  // 不允許畫面開新視窗或離開本機頁面;對話裡的 http(s) 連結(target=_blank)改交給預設瀏覽器開啟
  win.webContents.setWindowOpenHandler(({ url }) => {
    const web = externalUrl(url);
    if (web) void shell.openExternal(web).catch(e => console.error('開啟網址失敗', e));
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.on('closed', () => { win = null; });
  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(join(__dirname, '../renderer/index.html'));
}

/**
 * 畫面可以呼叫的函式,以頻道名稱為鍵。桌面畫面經 IPC 呼叫;瀏覽器版(手機遠端的完整介面)經 /api/rpc 呼叫同一份。
 * 需要原生視窗的功能(選檔案、選資料夾、開啟立繪資料夾)不在這裡,只註冊給桌面畫面。
 */
type Methods = Record<string, (...args: any[]) => unknown>;

// ---- CLI 安裝精靈(白板 #245):只給主控台那台電腦的桌面畫面 ----
let cliInstalling: Backend | null = null;
function cliView(c: Core): CliSetupView {
  return {
    // 全新安裝才自動跳出:沒看過精靈、面板上還沒有任何節點;假資料模式(測試)不跳
    firstRun: store?.getSetting('cliSetup:done') !== '1' && c.agentList().length === 0 && process.env.NEXUS_FAKE !== '1',
    installing: cliInstalling,
    items: CLI_BACKENDS.map(b => {
      const cap = c.capabilityOf(b);
      const spec = CLI_SPECS[b];
      return { backend: b, label: spec.label, available: !!cap?.available && !cap.simulated, version: cap?.version ?? null, note: cap?.note ?? '', command: spec.command, script: spec.script, docs: spec.docs, loginCommand: spec.login, installNote: spec.note, installedPath: installedPath(b) };
    }),
  };
}
async function cliInstall(c: Core, backend: unknown): Promise<{ ok: boolean; log: string; view: CliSetupView }> {
  if (process.platform !== 'win32') throw new Error('目前只支援 Windows。');
  const b = String(backend ?? '') as Backend;
  if (!CLI_BACKENDS.includes(b)) throw new Error('不支援的後台。');
  if (process.env.NEXUS_FAKE === '1') throw new Error('假資料模式不安裝 CLI。');
  if (cliInstalling) throw new Error('正在安裝另一個 CLI,請等它完成。');
  cliInstalling = b;
  try {
    const r = await runInstall(b);
    await refreshPath();
    await c.reprobe([b]);
    const ok = r.ok && !!c.capabilityOf(b)?.available;
    const tail = r.log.trim().split(/\r?\n/).slice(-30).join('\n');
    console.log(`安裝 ${b}:結束碼 ${r.code},${ok ? '成功' : '失敗'}`);
    const why = `(結束碼 ${r.code ?? '無'}${r.ok && !ok ? ';安裝腳本回報成功,但主控台還找不到這個 CLI。可以重新開啟主控台再檢查一次' : ''})`;
    return { ok, log: ok ? tail : `${tail}\n\n${why}`.trim(), view: cliView(c) };
  } finally {
    cliInstalling = null;
  }
}

// ---- 後台插件(白板 #249):使用者新增的 ACP 後台,只給主控台那台電腦的桌面畫面 ----
let customBackends: CustomBackend[] = [];
const pluginDir = () => backendsDir(app.getPath('userData'));
function backendView(): { items: CustomBackend[]; palette: string[] } {
  return { items: customBackends, palette: BACKEND_PALETTE };
}
/** 新增或修改一個後台。ID 建立後不能改;修改時 original 是原本的 ID。 */
async function backendSave(c: Core, raw: unknown, original: unknown): Promise<{ items: CustomBackend[]; palette: string[] }> {
  const orig = typeof original === 'string' && original ? original : null;
  if (orig && !customBackends.some(b => b.id === orig)) throw new Error('找不到要修改的後台。');
  const b = parseCustomBackend(raw, customBackends.map(x => x.id).filter(id => id !== orig));
  if (orig && b.id !== orig) throw new Error('後台ID 建立後不能改。');
  saveCustomBackend(pluginDir(), b);
  customBackends = orig ? customBackends.map(x => (x.id === orig ? b : x)) : [...customBackends, b];
  await c.setCustomBackends(customBackends);
  return backendView();
}
async function backendRemove(c: Core, id: unknown): Promise<{ items: CustomBackend[]; palette: string[] }> {
  const key = String(id ?? '');
  if (isBuiltinBackend(key)) throw new Error('內建的後台不能移除。');
  const users = c.agentList().filter(a => a.backend === key);
  if (users.length) throw new Error(`還有節點在用這個後台(${users.slice(0, 5).map(a => a.name).join('、')}${users.length > 5 ? ' 等' : ''}),請先終止這些節點。`);
  removeCustomBackend(pluginDir(), key);
  customBackends = customBackends.filter(b => b.id !== key);
  await c.setCustomBackends(customBackends);
  return backendView();
}
/** 不存檔,只用 ACP initialize 握手試一次(不建立對話、不花額度)。 */
async function backendTest(raw: unknown): Promise<{ available: boolean; version: string | null; note: string }> {
  const b = parseCustomBackend(raw);
  if (process.env.NEXUS_FAKE === '1') return { available: true, version: null, note: '假資料模式不實際啟動。' };
  const cap = await new AcpAdapter({ backend: b.id, label: b.label, bin: b.bin, args: b.args, env: b.env, procKind: 'acp', modes: b.modes }).probe();
  return { available: cap.available, version: cap.version, note: cap.note };
}
/** 匯入描述檔:只讀出來交給畫面填進表單,使用者看過執行檔與參數、按儲存才算數。 */
async function backendImport(): Promise<CustomBackend | null> {
  if (!win) return null;
  const r = await dialog.showOpenDialog(win, { title: '匯入後台描述檔', properties: ['openFile'], filters: [{ name: '後台描述檔', extensions: ['json'] }] });
  const file = r.canceled ? null : r.filePaths[0];
  if (!file) return null;
  if (statSync(file).size > BACKEND_FILE_MAX) throw new Error('描述檔太大。');
  return parseDescriptor(readFileSync(file, 'utf8'), customBackends.map(b => b.id));
}
async function backendExport(id: unknown): Promise<boolean> {
  const b = customBackends.find(x => x.id === String(id ?? ''));
  if (!b || !win) return false;
  const r = await dialog.showSaveDialog(win, { title: '匯出後台描述檔', defaultPath: `${b.id}.json`, filters: [{ name: '後台描述檔', extensions: ['json'] }] });
  if (r.canceled || !r.filePath) return false;
  writeFileSync(r.filePath, `${JSON.stringify(descriptorOf(b, { envValues: false }), null, 2)}
`, 'utf8');
  return true;
}

/** source:這份方法表給誰用(桌面畫面或遠端),送出的指令記下來源,語音播報只念桌面發起的回合。 */
function apiMethods(c: Core, source: SpeechSource): Methods {
  const flow = () => { if (!flows) throw new Error('協作流程功能沒有啟用'); return flows; };
  const board = () => { if (!boardSvc) throw new Error('白板還沒準備好'); return boardSvc; };
  const sched = () => { if (!scheduleSvc) throw new Error('排程還沒準備好'); return scheduleSvc; };
  const userActor = { kind: 'user' as const };
  return {
    // 排程喚醒(白板 #179):只給主控台那台電腦的桌面畫面(遠端的方法表不給)
    ...(source === 'desktop' ? {
      // 測試模式預設不自動喚醒(多數驗收重開後要從休眠開始),由 NEXUS_TEST_STARTUP=1 打開
      startupWake: (id: unknown) => (testMode && process.env.NEXUS_TEST_STARTUP !== '1' ? undefined : c.startupWake(typeof id === 'string' && id ? id : null)),
    scheduleState: () => ({ schedules: sched().list(), nodesAllowed: store?.getSetting('schedule:nodes') !== '0' }),
    scheduleCreate: (input: { agentId?: unknown; at?: unknown; prompt?: unknown; itemId?: unknown }) => sched().create({ agentId: String(input?.agentId ?? ''), at: Number(input?.at), prompt: String(input?.prompt ?? ''), ...(typeof input?.itemId === 'string' && input.itemId ? { itemId: input.itemId } : {}), by: userActor }),
    scheduleUpdate: (id: string, patch: { at?: unknown; prompt?: unknown }) => sched().update(String(id ?? ''), { ...(patch?.at !== undefined ? { at: Number(patch.at) } : {}), ...(typeof patch?.prompt === 'string' ? { prompt: patch.prompt } : {}) }, userActor),
    scheduleCancel: (id: string) => sched().cancel(String(id ?? ''), userActor),
    scheduleFire: (id: string) => sched().fireNow(String(id ?? '')),
    scheduleNodes: (on: boolean) => { store?.setSetting('schedule:nodes', on === false ? '0' : '1'); win?.webContents.send('nexus:update', { scheduleNodes: on !== false }); },
    // 桌面助手(docs/桌面助手規格.md):只有主控台那台電腦的桌面畫面能設定
    desktopAssistant: (id: string | null) => c.setDesktopAssistant(typeof id === 'string' && id ? id : null),
    cliSetup: () => cliView(c),
    cliInstall: (backend: unknown) => cliInstall(c, backend),
    cliLogin: (backend: unknown) => { const b = String(backend ?? '') as Backend; if (!CLI_BACKENDS.includes(b)) throw new Error('不支援的後台。'); openLoginWindow(b); },
    cliRecheck: async () => { await refreshPath(); await c.reprobe(); return cliView(c); },
    gitHistory: (agentId: string, opts?: { ref?: unknown; skip?: unknown }) => c.gitHistory(String(agentId ?? ''), { ...(typeof opts?.ref === 'string' ? { ref: opts.ref } : {}), ...(Number.isFinite(Number(opts?.skip)) ? { skip: Math.max(0, Number(opts?.skip)) } : {}) }),
    gitCommit: (agentId: string, hash: string) => c.gitCommit(String(agentId ?? ''), String(hash ?? '')),
    cliSetupDone: () => { store?.setSetting('cliSetup:done', '1'); },
    backendList: () => backendView(),
    backendSave: (raw: unknown, original: unknown) => backendSave(c, raw, original),
    backendRemove: (id: unknown) => backendRemove(c, id),
    backendTest: (raw: unknown) => backendTest(raw),
    backendImport: () => backendImport(),
    backendExport: (id: unknown) => backendExport(id),
    companionAllowed: (on: boolean) => c.setCompanionAllowed(on === true),
    } : {}),
    // 協作流程只附在桌面畫面的快照(遠端的方法表不給,M4 再決定遠端要看到什麼)
    snapshot: () => { const s = { ...c.snapshot(), observed: observedList(), ...(source === 'desktop' && flows ? { flows: flows.views() } : {}) }; if (source !== 'desktop') delete s.companion; return s; },
    history: (id: string) => c.history(id),
    report: (id: string) => c.report(id),
    create: (input: CreateAgentInput) => c.createAgent(input),
    remove: (id: string) => c.removeAgent(id),
    // 長期記憶階段 4:刪除節點時歸檔、新增節點時接回封存;沒有列在 access.ts 的方法表,所以只有完整角色呼叫得到
    removeArchived: (id: string, mode: string, memoir?: boolean) => c.removeWithArchive(String(id), mode === 'stats' ? 'stats' : 'summary', memoir === true),
    findContinuable: (name: string) => c.continuableByName(String(name ?? '')),
    // 節點別名(2.0 白板 #243):沒有列在 access.ts 的方法表，只有完整權限呼叫得到，並記進操作紀錄
    aliasView: () => c.aliasView(),
    healthCheck: (id: string) => c.healthCheck(String(id ?? '')),
    healthFix: (id: string, fix: string) => c.healthFix(String(id ?? ''), String(fix ?? '') as HealthFix),
    addAlias: (oldId: string, newId: string) => c.addAlias(String(oldId ?? ''), String(newId ?? '')),
    mergeAliasProfiles: (oldId: string) => c.mergeAliasProfiles(String(oldId ?? '')),
    removeAlias: (oldId: string, opts?: { keepProfiles?: unknown }) => c.removeAlias(String(oldId ?? ''), { keepProfiles: opts?.keepProfiles === true }),
    findMemoryArchive: (names: string[]) => (Array.isArray(names) ? findArchive(vault?.list() ?? [], names.map(String)) : null),
    attachMemoryArchive: (agentId: string, archivePath: string) => {
      const a = c.snapshot().agents.find(x => x.id === agentId);
      if (!a || !vault) throw new Error('找不到這個節點');
      const r = attachArchive(vault.dir, String(archivePath), { id: a.id, name: a.name, backendLabel: backendLabel(a.backend), model: a.model });
      vault.rescan();
      return r ? r.path : null;
    },
    send: (id: string, text: string, images?: string[]) => c.send(id, text, Array.isArray(images) ? images : [], 'user', source),
    updateAgent: (id: string, patch: { name?: string; character?: string; model?: string; permissionMode?: PermissionMode; sleepLock?: boolean }) => c.updateAgent(id, patch),
    savePastedImage: (mime: string, data: ArrayBuffer) => savePastedImage(mime, data),
    attachmentPreview: (path: string) => attachmentPreview(path),
    openTerminal: (id: string, cols: number, rows: number) => c.openTerminal(id, cols, rows),
    closeTerminal: (id: string) => c.closeTerminal(id),
    termAttach: (id: string) => c.termAttach(id),
    termWrite: (id: string, data: string) => c.termWrite(id, data),
    termResize: (id: string, cols: number, rows: number) => c.termResize(id, cols, rows),
    approval: (id: string, requestId: string, decision: ApprovalDecision) => c.respondApproval(id, requestId, decision),
    interrupt: (id: string) => c.interrupt(id),
    enqueue: (id: string, text: string, images?: string[]) => c.enqueue(id, text, Array.isArray(images) ? images : [], source),
    cancelQueued: (id: string, queuedId: string) => c.cancelQueued(id, queuedId),
    editQueued: (id: string, queuedId: string, text: string) => c.editQueued(id, queuedId, text),
    resumeQueue: (id: string) => c.resumeQueue(id),
    // Nexus 通話:桌面的「強制掛斷」(不檢查是哪支裝置撥的);遠端只有完整角色呼叫得到(access.ts 沒登記 → 預設只給完整角色)
    callHangup: (callId: string) => c.calls.hangup(String(callId ?? ''), null),
    answer: (id: string, requestId: string, answers: Record<string, string[]> | null) => c.answerQuestion(id, requestId, answers),
    sleep: (id: string) => c.sleep(id),
    wake: (id: string) => c.wake(id),
    autopilot: (on: boolean) => c.setAutopilot(on),
    maxActive: (n: number) => c.setMaxActive(n),
    idleSleep: (p: { on?: boolean; minutes?: number }) => c.setIdleSleep({ on: p?.on, minutes: p?.minutes }),
    clearTasks: () => c.clearFinishedTasks(),
    taskVerdict: (taskId: string, verdict: TaskVerdict) => c.setTaskVerdict(String(taskId), verdict ?? null),
    markCase: async (taskId: string) => { if (!cases) throw new Error('判例功能沒有啟用'); return cases.mark(String(taskId)); },
    draftInfo: async (id: string) => { if (!drafts) throw new Error('記憶功能沒有啟用'); return { ...drafts.info(String(id)), removing: c.isRemoving(String(id)) }; },
    requestDraft: async (id: string) => { if (!drafts) throw new Error('記憶功能沒有啟用'); return drafts.request(String(id)); },
    requestMemoir: async (id: string) => { if (!drafts) throw new Error('記憶功能沒有啟用'); return drafts.requestMemoir(String(id)); },
    memoryVault: () => ({ dir: vault?.dir ?? '', entries: vault?.list() ?? [] }),
    taskChanges: (taskId: string) => c.taskChanges(taskId),
    oldSessions: () => c.listOldSessions(),
    inspectDir: (cwd: string) => inspectDir(cwd),
    revertTask: (taskId: string, paths: string[] | null) => c.revertTask(taskId, paths),
    commitTask: (taskId: string, message: string) => c.commitTask(taskId, message),
    sendReviewComments: (taskId: string, comments: ReviewComment[]) => c.sendReviewComments(taskId, Array.isArray(comments) ? comments : [], source),
    requestReview: (taskId: string, reviewerId: string, note?: string) => c.requestReview(taskId, reviewerId, typeof note === 'string' ? note : '', source),
    worktreeStatus: (id: string) => c.worktreeStatus(id),
    mergeWorktree: (id: string) => c.mergeWorktree(id),
    openPr: (id: string) => c.openPullRequest(id),
    quotaStop: (n: number) => c.setQuotaStop(n),
    quotaResume: (on: boolean) => c.setQuotaResume(on === true),
    startup: (patch: { team?: boolean; adjutant?: boolean }) => c.setStartup(patch ?? {}),
    nodeOrder: (ids: unknown) => c.setNodeOrder(ids),
    setDailyBudget: (backend: Backend, percent: number | null) => c.setDailyBudget(backend, percent),
    remoteStatus: () => remoteStatus(),
    remoteSet: (patch: { enabled?: boolean; lan?: boolean }) => remoteSet(patch),
    remoteNewCode: () => remoteNewCode(),
    remoteRevoke: (id: string) => remoteRevoke(id),
    remotePairAccess: (access: RemoteAccess) => remotePairAccess(access),
    remoteSetDevice: (id: string, access: RemoteAccess) => remoteSetDevice(String(id), access),
    remoteAudit: () => remoteAudit(),
    observeStatus: () => observeStatus(),
    observeInstall: () => observeInstall(),
    observeUninstall: () => observeUninstall(),
    observeNewToken: () => observeNewToken(),
    observeTakeover: (sessionId: string, name: string) => observeTakeover(String(sessionId), String(name ?? '')),
    openOldSession: (input: OpenOldSessionInput) => c.openOldSession(input),
    forkAgent: (input: ForkAgentInput) => c.forkAgent(input),
    moveWorkspace: (id: string, target: MoveTarget) => c.moveWorkspace(String(id ?? ''), target),
    renewSession: (id: string, opts?: { handoff?: boolean }) => c.renewSession(String(id ?? ''), { handoff: opts?.handoff !== false }),
    getAvatar: (character: string) => avatarDataUrl(String(character ?? '')),
    getPersona: (character: string) => c.getPersona(String(character ?? '')),
    getAgyAllow: () => c.getAgyAllow(),
    setAgyAllow: (rules: unknown) => c.setAgyAllow(rules).rules,
    setPersona: (character: string, text: string) => c.setPersona(String(character ?? ''), String(text ?? '')),
    setChief: (id: string | null) => c.setChief(typeof id === 'string' && id ? id : null),
    // 協作流程:沒有列在 access.ts 的方法表,所以只有完整權限呼叫得到
    flowTemplates: () => flow().templates(),
    flowList: () => flow().views(),
    flowProjectConfig: (cwd: string) => flow().projectConfig(String(cwd ?? '')),
    flowSetProjectConfig: (cfg: ProjectFlowConfig) => flow().setProjectConfig(cfg),
    flowStart: (input: FlowStartInput) => flow().start(input),
    flowPause: (runId: string) => flow().pause(String(runId)),
    flowResume: (runId: string) => flow().resume(String(runId)),
    flowStop: (runId: string) => flow().stop(String(runId)),
    flowDecide: (runId: string, decisionId: string, choice: DecisionChoice, payload?: { agentId?: string; note?: string }) => flow().decide(String(runId), String(decisionId), choice, payload && typeof payload === 'object' ? payload : {}),
    flowManualReport: (runId: string, args: Record<string, unknown>) => flow().manualReport(String(runId), args && typeof args === 'object' ? args : {}),
    flowApprove: (runId: string, cardId: string, opts?: { deny?: boolean; include?: string[]; message?: string }) => flow().approve(String(runId), String(cardId), opts && typeof opts === 'object' ? opts : {}),
    flowLateFiles: (runId: string) => flow().lateFiles(String(runId)),
    // 總任務白板:沒有列在 access.ts 的方法表,所以只有完整權限呼叫得到
    boardState: () => board().state(),
    boardCreate: (input: unknown) => board().create(input),
    boardUpdate: (id: string, patch: unknown) => board().update(String(id ?? ''), patch),
    boardSetStatus: (id: string, status: BoardStatus) => board().setStatus(String(id ?? ''), status),
    boardAssign: (id: string, agentId: string) => board().assign(String(id ?? ''), String(agentId ?? '')),
    boardAccept: (id: string) => board().accept(String(id ?? '')),
    boardReject: (id: string, note: string) => board().reject(String(id ?? ''), String(note ?? '')),
    boardRemove: (id: string) => board().remove(String(id ?? '')),
    boardSetProject: (projectId: string, patch: Partial<BoardProjectSettings>) => board().setProject(String(projectId ?? ''), patch && typeof patch === 'object' ? patch : {}),
    boardAcceptProposal: (id: string) => board().acceptProposal(String(id ?? '')),
    boardDeclineProposal: (id: string) => board().declineProposal(String(id ?? '')),
    boardDispatchSuggestion: (id: string, agentId?: string) => board().dispatchSuggestion(String(id ?? ''), typeof agentId === 'string' && agentId ? agentId : undefined),
    boardSkipSuggestion: (id: string) => board().skipSuggestion(String(id ?? '')),
    boardOptions: () => boardOptions(),
    // 來電(白板 #83):設定與「打給手機」測試
    ringSettings: () => ringSettings(),
    ringSetSettings: (patch: unknown) => {
      const next = setRingSettings(patch);
      try { store?.addAudit({ ts: Date.now(), deviceId: '', device: '主控台', role: 'desktop', action: 'callRingSettings', agentId: '', agentName: '', detail: JSON.stringify(patch).slice(0, 180), ok: true }); } catch { /* 紀錄寫不進去不影響設定 */ }
      return next;
    },
    ringTest: () => { if (!callRing) throw new Error('來電功能還沒準備好'); return callRing.ring('user', { kind: 'test' }); },
    boardSetOptions: (patch: { chiefPower?: boolean; notifyQuiet?: boolean; resumeNotify?: boolean; caseLegacy?: boolean; autoDispatchDefault?: boolean }) => {
      const p = patch && typeof patch === 'object' ? patch : {};
      if (typeof p.chiefPower === 'boolean') store?.setSetting('board:chiefPower', p.chiefPower ? '1' : '0');
      if (typeof p.notifyQuiet === 'boolean') store?.setSetting('board:notifyQuiet', p.notifyQuiet ? '1' : '0');
      if (typeof p.caseLegacy === 'boolean') store?.setSetting('case:legacyTriggers', p.caseLegacy ? '1' : '0');
      // 自動派下游預設開啟(白板 #151);白板服務每次派出前即時讀取,畫面由選項列改完後通知抽屜更新
      if (typeof p.autoDispatchDefault === 'boolean') store?.setSetting('board:autoDispatchDefault', p.autoDispatchDefault ? '1' : '0');
      if (p.resumeNotify) chiefNotifier?.resume();
      return boardOptions();
    },
    // 【只給驗收測試用】假資料模式的總管不會呼叫 MCP 工具,驗收腳本(tests/board-ui2.e2e.js)用這個方法代替總管與節點操作白板。
    // 只有設了 NEXUS_TEST_SCRIPT 的桌面畫面才有,遠端與一般執行都沒有。
    ...(testMode && source === 'desktop' ? {
      boardTest: async (action: string, args: Record<string, unknown> = {}) => {
        const a = args && typeof args === 'object' ? args : {};
        const actor = (kind: 'chief' | 'node') => ({ kind, id: String(a.actorId ?? ''), name: String(a.actorName ?? '') });
        switch (action) {
          case 'chiefCreate': return board().chiefCreate(a.input, actor('chief'));
          case 'chiefAssign': return board().chiefAssign(String(a.id ?? ''), String(a.agentId ?? ''), String(a.reason ?? ''), actor('chief'));
          case 'chiefAccept': return board().chiefAccept(String(a.id ?? ''), actor('chief'));
          case 'nodeCreate': return board().nodeCreate(a.input, actor('node'));
          case 'silenceNotify': if (chiefNotifier) chiefNotifier.silenced = true; return true;
          default: throw new Error(`不認得的測試動作 ${action}`);
        }
      },
    } : {}),
  };
}

function registerIpc(methods: Methods): void {
  for (const [name, fn] of Object.entries(methods)) ipcMain.handle(`nexus:${name}`, (_e, ...args) => fn(...args));
  // 回覆裡的路徑:在檔案總管中顯示。只給桌面畫面,瀏覽器版在另一台電腦上,不該打開這台的檔案總管
  ipcMain.handle('nexus:canReveal', (_e, agentId: string, text: string) => resolveLocal(core?.agentCwd(String(agentId)) ?? null, text) !== null);
  ipcMain.handle('nexus:revealPath', (_e, agentId: string, text: string) => revealLocal(core?.agentCwd(String(agentId)) ?? null, text));
  ipcMain.handle('nexus:pickFiles', async () => {
    if (!win) return [];
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
    if (!r.canceled) allowAttachments(r.filePaths);
    return r.canceled ? [] : r.filePaths;
  });
  // 拖放或貼上的檔案路徑由 preload 從 File 物件取得後登記,畫面本身不能指定任意路徑
  ipcMain.on('nexus:allowAttachment', (_e, path: string) => allowAttachments([path]));
  ipcMain.handle('nexus:openPortraits', async () => { await shell.openPath(portraitsDir()); });
  // 語音模式:只給桌面畫面(不放進方法表,遠端的完整介面與手機都呼叫不到)
  ipcMain.handle('nexus:voiceStatus', () => voiceStatus());
  ipcMain.handle('nexus:voiceSet', (_e, patch) => voiceSet(patch && typeof patch === 'object' ? patch : {}));
  ipcMain.handle('nexus:voiceTranscribe', (_e, wav: ArrayBuffer) => voiceTranscribe(wav));
  ipcMain.handle('nexus:voiceTts', (_e, target: string | { character: string }, text: string, lang?: string) => voiceTts(target, String(text ?? ''), lang === 'en' ? 'en' : 'zh'));
  ipcMain.handle('nexus:voiceCharacters', () => voiceCharacters());
  ipcMain.handle('nexus:voiceTtsPower', (_e, load: boolean) => voiceTtsPower(load === true));
  // 語音套件一鍵下載(#246):只註冊給桌面畫面;安裝一定要帶 confirmed: true(使用者在畫面上按了確認)
  ipcMain.handle('nexus:voicePack', () => voicePackView());
  ipcMain.handle('nexus:voicePackInstall', (_e, id: string, opts: { confirmed?: boolean }) => {
    if (id !== 'asr' && id !== 'tts') throw new Error('沒有這個元件');
    return voicePackInstall(id, { confirmed: opts?.confirmed === true });
  });
  ipcMain.handle('nexus:voicePackCancel', () => voicePackCancel());
  ipcMain.handle('nexus:voicePackApply', () => voicePackApply());
  ipcMain.handle('nexus:voicePackUninstall', (_e, what: string) => voicePackUninstall(what === 'all' ? 'all' : 'tts'));
  ipcMain.handle('nexus:speechRender', (_e, notice, text: string) => speechRender(notice, String(text ?? '')));
  ipcMain.handle('nexus:speechSettings', () => speechSettings());
  ipcMain.handle('nexus:speechSet', (_e, patch) => speechSet(patch && typeof patch === 'object' ? patch : {}));
  ipcMain.handle('nexus:speechClip', (_e, character: string, kind) => speechClip(String(character ?? ''), kind));
  // 角色的聲音:檔案都在主行程讀寫,畫面只送錄好的內容;選檔用主行程的對話框,畫面不能指定任意路徑。
  // lang 是 en 時讀寫英文的一組(voice.en.wav、voice.en.txt、style.en.txt),跟著「播報語言」切換
  const langOf = (v: unknown): 'zh' | 'en' => (v === 'en' ? 'en' : 'zh');
  ipcMain.handle('nexus:voiceProfile', (_e, character: string, lang?: string) => voiceProfile(String(character ?? ''), langOf(lang)));
  ipcMain.handle('nexus:voiceProfileSave', (_e, character: string, patch: { wav?: ArrayBuffer | null; promptText?: string; style?: string }, lang?: string) => {
    const p = patch && typeof patch === 'object' ? patch : {};
    saveVoice(String(character ?? ''), {
      ...(p.wav === null ? { wav: null } : p.wav instanceof ArrayBuffer ? { wav: Buffer.from(p.wav) } : {}),
      ...(typeof p.promptText === 'string' ? { promptText: p.promptText } : {}),
      ...(typeof p.style === 'string' ? { style: p.style } : {}),
    }, langOf(lang));
    return voiceProfile(String(character ?? ''), langOf(lang));
  });
  ipcMain.handle('nexus:voiceProfileImport', async (_e, character: string, lang?: string) => {
    if (!win) return null;
    const r = await dialog.showOpenDialog(win, { title: langOf(lang) === 'en' ? '選擇英文參考錄音' : '選擇參考錄音', properties: ['openFile'], filters: [{ name: 'WAV 錄音', extensions: ['wav'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    saveVoice(String(character ?? ''), { wav: readFileSync(r.filePaths[0]) }, langOf(lang));
    return voiceProfile(String(character ?? ''), langOf(lang));
  });
  ipcMain.handle('nexus:voiceProfileAudio', (_e, character: string, lang?: string) => { const b = voiceWav(String(character ?? ''), langOf(lang)); return b ? b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) : null; });
  ipcMain.handle('nexus:pickDirectory', async () => {
    if (!win) return null;
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0] ?? null;
  });
}

/**
 * 瀏覽器權限:Electron 預設全部放行,這裡改成只給需要的。
 * 麥克風只給主視窗,而且只能要音訊(語音模式的按住說話);攝影機與其他權限一律拒絕。
 * 複製到剪貼簿(程式碼區塊的複製按鈕)與全螢幕照常允許。
 */
function restrictPermissions(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    if (permission === 'media') {
      const types = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
      cb(!!win && wc === win.webContents && types.length > 0 && types.every(t => t === 'audio'));
      return;
    }
    cb(permission === 'clipboard-sanitized-write' || permission === 'fullscreen');
  });
  ses.setPermissionCheckHandler((wc, permission, _origin, details) => {
    if (permission !== 'media') return true;
    return !!win && wc === win.webContents && (details as { mediaType?: string }).mediaType !== 'video';
  });
}

/** 視窗不在前景時,節點需要你處理就跳系統通知並閃爍工作列。 */
function notify(u: Update): void {
  const e = u.event;
  if (!e || !u.agent || !win || win.isFocused() || (testMode && process.env.NEXUS_TEST_NOTIFY !== '1')) return;
  let body = '';
  if (e.type === 'approval_request') body = `要求授權:${e.tool} · ${e.summary}`;
  else if (e.type === 'question') body = `有問題要問你:${e.questions[0]?.question ?? ''}`;
  else if (e.type === 'state' && (e.state === 'error' || e.state === 'lost')) body = `${e.state === 'error' ? '出錯' : '失聯'}${e.detail ? `:${e.detail}` : ''}`;
  if (!body) return;
  win.flashFrame(true);
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: `${u.agent.name} 需要你`, body, silent: true });
  n.on('click', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  if (testMode) n.on('show', () => console.log('[test] 系統通知已顯示:', body));
  n.show();
}

/** 自我檢查用:NEXUS_SHOT 指定路徑時,等一段時間後把視窗畫面存成 PNG 再結束。 */
function scheduleScreenshot(): void {
  // 腳本化自我檢查:NEXUS_TEST_SCRIPT 指向一個在畫面裡執行的腳本檔。
  // 腳本把 document.title 設成 "SHOT:名稱" 會截圖到 NEXUS_TEST_DIR,設成 "QUIT" 會結束程式。
  const testScript = process.env.NEXUS_TEST_SCRIPT;
  const testDir = process.env.NEXUS_TEST_DIR;
  if (testScript && testDir && win) {
    const w = win;
    w.webContents.on('console-message', (_e, _level, message) => { if (message.startsWith('[test]')) console.log(message); });
    w.on('page-title-updated', (e, title) => {
      e.preventDefault();
      if (title === 'QUIT') { app.quit(); return; }
      // INPUT:<json>:送出真正的滑鼠或鍵盤輸入事件(走瀏覽器的輸入管線,不是直接呼叫畫面上的函式)
      if (title.startsWith('INPUT:')) {
        try {
          const a = JSON.parse(title.slice(title.indexOf('|') + 1));
          const wc = w.webContents;
          if (a.type === 'move' || a.type === 'click') wc.sendInputEvent({ type: 'mouseMove', x: a.x, y: a.y });
          if (a.type === 'click') {
            wc.sendInputEvent({ type: 'mouseDown', x: a.x, y: a.y, button: 'left', clickCount: 1 });
            wc.sendInputEvent({ type: 'mouseUp', x: a.x, y: a.y, button: 'left', clickCount: 1 });
          }
          if (a.type === 'text') for (const ch of String(a.text)) wc.sendInputEvent({ type: 'char', keyCode: ch });
          if (a.type === 'key' && a.modifiers) { wc.sendInputEvent({ type: 'keyDown', keyCode: a.key, modifiers: a.modifiers }); wc.sendInputEvent({ type: 'keyUp', keyCode: a.key, modifiers: a.modifiers }); }
          else if (a.type === 'key') { wc.sendInputEvent({ type: 'keyDown', keyCode: a.key }); if (a.key === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: String.fromCharCode(13) }); wc.sendInputEvent({ type: 'keyUp', keyCode: a.key }); }
        } catch (err) { console.error('[test] 輸入事件失敗', err); }
        return;
      }
      // FILES:<json 路徑陣列>:把真實檔案放進畫面上的 #test-files 檔案欄位(走 DevTools 協定),用來模擬拖放有路徑的檔案
      if (title.startsWith('FILES:')) {
        const dbg = w.webContents.debugger;
        void (async () => {
          if (!dbg.isAttached()) dbg.attach('1.3');
          const { root } = await dbg.sendCommand('DOM.getDocument', {});
          const { nodeId } = await dbg.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: '#test-files' });
          await dbg.sendCommand('DOM.setFileInputFiles', { nodeId, files: JSON.parse(title.slice(6)) });
          dbg.detach();
        })().catch(err => console.error('[test] 設定檔案失敗', err));
        return;
      }
      // SIZE:寬,高:調整視窗內容區的大小(測試小視窗的版面;會暫時放寬最小尺寸);ZOOM:倍率:模擬 Windows 的顯示縮放
      if (title.startsWith('SIZE:')) {
        const [cw, ch] = title.slice(5).split(',').map(Number);
        w.setMinimumSize(400, 300);
        w.setContentSize(cw, ch);
        return;
      }
      if (title.startsWith('ZOOM:')) { w.webContents.setZoomFactor(Number(title.slice(5)) || 1); return; }
      if (title.startsWith('SHOT:')) void w.webContents.capturePage().then(img => writeFileSync(join(testDir, `${title.slice(5)}.png`), img.toPNG()));
    });
    w.webContents.once('did-finish-load', () => {
      setTimeout(() => { void w.webContents.executeJavaScript(`window.__TEST_CWD__ = ${JSON.stringify(process.env.NEXUS_TEST_CWD ?? '')}; window.__TEST_IMAGE__ = ${JSON.stringify(process.env.NEXUS_TEST_IMAGE ?? '')};\n` + readFileSync(testScript, 'utf8'), true).catch(err => { console.error('[test] 腳本失敗', err); app.quit(); }); }, 1200);
    });
    return;
  }

  const out = process.env.NEXUS_SHOT;
  if (!out) return;
  const delay = Number(process.env.NEXUS_SHOT_DELAY ?? 8000);
  setTimeout(async () => {
    if (win) writeFileSync(out, (await win.webContents.capturePage()).toPNG());
    app.quit();
  }, delay);
}

if (!app.requestSingleInstanceLock() && !process.env.NEXUS_DATA_DIR) {
  app.quit();
} else {
  registerProtocol();
  pendingWake = findWakeUrl(process.argv);
  app.on('second-instance', (_e, argv) => {
    const url = findWakeUrl(argv);
    if (url) void handleWake(url);
    else if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  // macOS:網址由系統事件傳入(要在 ready 之前註冊)
  app.on('open-url', (e, url) => { e.preventDefault(); void handleWake(url); });

  void app.whenReady().then(async () => {
    const dir = app.getPath('userData');
    mkdirSync(dir, { recursive: true });
    // 上次若被強制關閉,先清掉可能還留著的 CLI 子行程
    initProcs(dir);
    const reaped = await reapStale();
    if (reaped) console.log(`已清除上次留下的 ${reaped} 個 CLI 子行程`);
    // L2D 立繪的使用說明(白板 #252):開發模式在專案的 docs/,打包版由 extraResources 放在 resources/docs/;啟動時複製進立繪資料夾
    const guide = [join(app.getAppPath(), 'docs', L2D_GUIDE_FILE), join(process.resourcesPath ?? '', 'docs', L2D_GUIDE_FILE)].find(p => existsSync(p)) ?? '';
    initPortraits(dir, guide);
    initWorktrees(dir);
    initAttachments(dir);
    handlePortraitRequests();
    initMedia(dir);
    store = new Store(join(dir, 'nexus.db'));
    // 記憶庫:啟動時完整掃描一次建立索引,之後監看資料夾,外部修改會自動重新讀取
    vault = new MemoryVault(join(dir, 'memory-vault'), store);
    // 舊版側寫遷移(2.0 白板 #239):建索引之前把 nodes/<名稱>.md 改名成帶 ID 的檔名;已遷移的不會再動
    try {
      const known = [...store.loadAgents(), ...store.loadRemovedAgents().map(r => r.agent)].map(a => ({ id: a.id, name: a.name }));
      const mig = migrateLegacyProfiles(join(dir, 'memory-vault'), known);
      if (mig.moved.length) console.log(`舊版側寫遷移:改名 ${mig.moved.length} 份(備份在 ${MIGRATE_BACKUP_DIR})`);
      for (const k of mig.skipped) console.log(`舊版側寫遷移：略過 ${k.path}(${k.reason})`);
    } catch (e) { console.error('舊版側寫遷移失敗', e); }
    vault.init();
    vault.watch(() => statsWriter?.request());
    // 節點互相呼叫:主控台提供給各家 CLI 的工具服務;要在節點的 session 啟動之前設定好
    const interop = new Interop(dir);
    interopRef = interop;
    core = new Core(store, (u: Update) => { if (u.agent) observerSawAgent(u.agent); win?.webContents.send('nexus:update', u); notify(u); remotePush(u); interop.onUpdate(u); flows?.onUpdate(u); if (u.agent || u.removedId || u.task || u.tasks || u.dispatches) statsWriter?.request(); if ((u.agent && !u.agent.parentId) || u.removedId) { boardSvc?.agentsChanged(); chiefNotifier?.tick(); desktopStatusWriter?.request(); } else if (u.companion || u.task?.from?.companion) desktopStatusWriter?.request(); });
    core.setMemoryVault(vault);
    core.callDeviceName = id => remoteDeviceName(id);
    // 通話掛斷後:通話期間累積的白板通知合併補送
    core.onCallReleased = () => chiefNotifier?.tick();
    core.onStartupRelease = () => chiefNotifier?.tick();
    // 通話回覆的角色語音:用主控台的本機語音合成與總管角色的參考錄音;不能用時手機改用系統語音
    // 測試用:NEXUS_FAKE_TTS=1(只在測試模式)時角色語音回傳一小段合成的 WAV,App 端驗收才走得到「總管的聲音」那條路;
    // NEXUS_FAKE_TTS_MS 是每個字元的合成耗時(毫秒),模擬本機合成的速度(實測英文約每字 0.3 秒 ≈ 每字元 50 毫秒)
    const fakeTtsMs = Number(process.env.NEXUS_FAKE_TTS_MS) || 0;
    // 測試用:NEXUS_IDLE_SLEEP_MS(只在測試模式)把閒置自動休眠的門檻縮成幾秒
    if (testMode && Number(process.env.NEXUS_IDLE_SLEEP_MS) > 0) core.setIdleSleepTestMs(Number(process.env.NEXUS_IDLE_SLEEP_MS));
    core.callVoice = testMode && process.env.NEXUS_FAKE_TTS === '1'
      ? new CallVoice({ lang: 'en', blocker: () => null, tts: async (_id, text) => { if (fakeTtsMs > 0) await new Promise(r => setTimeout(r, text.length * fakeTtsMs)); return fakeWav(Math.min(6, 3 + text.length * 0.05)); } })
      : new CallVoice({ lang: 'en', blocker: id => agentVoiceBlocker(id, 'en'), tts: (id, text) => voiceTts(id, text, 'en') });
    core.setInterop(id => interop.optionsFor(id));
    interop.attach(core);
    if (interop.error) console.error(interop.error);
    // 桌面助手(docs/桌面助手規格.md):偵測 Hoshimi 桌面,啟用時寫出只給目前使用者讀寫的 companion.json
    {
      const c = core;
      const localDir = process.env.NEXUS_DATA_DIR || !process.env.LOCALAPPDATA ? app.getPath('userData') : join(process.env.LOCALAPPDATA, 'entropy-nexus');
      const companionFile = join(localDir, COMPANION_FILE);
      const presenceFile = process.env.NEXUS_HOSHIMI_PRESENCE || join(process.env.LOCALAPPDATA || app.getPath('userData'), 'hoshimi', PRESENCE_FILE);
      // 上次沒正常結束留下的檔案:權杖已經失效
      const eventsFile = join(localDir, COMPANION_EVENTS_FILE);
      const cleared = Promise.all([removeSecureJson(companionFile), removeSecureJson(eventsFile)]);
      const svc = new CompanionService({
        readPresence: () => readPresenceFile(presenceFile),
        processAlive,
        processInfo,
        writeHandshake: async d => { await cleared; return writeSecureJson(companionFile, d); },
        removeHandshake: () => removeSecureJson(companionFile),
        port: () => interop.listeningPort(),
        consolePid: process.pid,
        node: id => c.agentById(id),
        enqueue: (id, text, from) => c.enqueue(id, text, [], 'companion', from),
        cancelQueued: (id, q) => c.cancelQueued(id, q),
        interrupt: id => c.interruptForCompanion(id),
        currentTask: id => c.currentTaskId(id) ?? null,
        sending: id => c.isSending(id),
        task: id => c.taskById(id),
        replyOf: (id, taskId) => c.companionReply(id, taskId),
        wake: id => c.wakeForCompanion(id),
        isQuotaPause: r => r.startsWith(QUOTA_PAUSE_PREFIX),
        onChange: (view, active) => c.companionChanged(view, active),
        writeEvents: async d => { await cleared; return writeSecureJson(eventsFile, d); },
        removeEvents: () => removeSecureJson(eventsFile),
        inDnd: () => inDnd(ringSettings().dnd, new Date()),
        statusChanged: () => desktopStatusWriter?.request(),
      });
      companionSvc = svc;
      interop.companion = svc;
      interop.desktopSay = (callerId, args) => svc.desktopSay(callerId, args);
      c.setCompanion(svc);
      const unwatch = watchPresence(presenceFile, svc);
      companionStop = () => { unwatch(); svc.stop(); };
    }
    // 判例庫:困難任務完成時請承辦節點寫判例(客觀欄位由主控台填),節點用 case_submit 提交
    const c = core, v = vault, s = store;
    cases = new CaseService({
      vaultDir: v.dir,
      getSetting: k => s.getSetting(k),
      setSetting: (k, val) => s.setSetting(k, val),
      entries: () => v.list(),
      rescan: () => { v.rescan(); },
      task: id => c.taskById(id),
      agent: id => c.agentById(id),
      changedFiles: async id => (await c.taskChanges(id)).files.map(f => f.path),
      facts: t => c.caseFacts(t),
      request: (agentId, text) => c.enqueue(agentId, text, [], 'case'),
      patchTask: (id, patch) => c.patchTaskCase(id, patch),
      detect: detectCandidate,
      suggested: suggestedReasons,
      // 設定開關:還原舊的自動觸發規則(預設用較嚴的新規則)
      legacyTriggers: () => s.getSetting('case:legacyTriggers') === '1',
      write: writeMemory,
      safeName,
      backendLabel: b => backendLabel(b),
      // 測試用:NEXUS_CASE_MIN_MINUTES 可把「耗時超過幾分鐘」縮短(可以是小數)
      ...(Number(process.env.NEXUS_CASE_MIN_MINUTES) > 0 ? { minMinutes: Number(process.env.NEXUS_CASE_MIN_MINUTES) } : {}),
      participants: t => c.caseParticipants(t),
      dailyCap: Number(process.env.NEXUS_CASE_DAILY_CAP) >= 0 && process.env.NEXUS_CASE_DAILY_CAP ? Number(process.env.NEXUS_CASE_DAILY_CAP) : CASE_DAILY_CAP,
    });
    const caseSvc = cases;
    core.attachCases(caseSvc);
    // 總任務白板:分派走節點的佇列,任務開工/結束時由 core 通知更新狀態
    boardSvc = new BoardService({
      load: () => s.loadBoardItems(),
      save: item => s.saveBoardItem(item),
      getSetting: k => s.getSetting(k),
      setSetting: (k, val) => s.setSetting(k, val),
      agents: () => c.agentList(),
      knownProjects: () => c.knownProjects(),
      projectOf: cwd => projectOf(cwd),
      enqueue: (agentId, text, from) => c.enqueue(agentId, text, [], 'board', from),
      cancelQueued: (agentId, queuedId) => c.cancelQueued(agentId, queuedId),
      task: id => c.taskById(id),
      queuedIds: agentId => c.agentById(agentId)?.queued.map(q => q.id) ?? [],
      broadcast: u => { win?.webContents.send('nexus:update', u); },
      changed: (prev, next) => {
        chiefNotifier?.onChange(prev, next);
        desktopStatusWriter?.request();
        // 使用者動了白板就算開始工作(啟動時的核對在自動喚醒之前,逾時檢查不是使用者,都不算)
        if (next.log[next.log.length - 1]?.actor.kind === 'user') c.noteUserWork();
      },
      // 派給休眠節點時自動喚醒(白板 #128):使用者派的一律喚醒;總管(或節點)派的才看「總管可以喚醒/休眠節點」這個設定
      autoWake: (agentId, actor) => c.autoWakeForBoard(agentId, { byChief: actor.kind !== 'user', chiefPower: s.getSetting('board:chiefPower') !== '0' }),
      // 回合結束後太久沒回報(白板 #178):使用者管理的專案發系統通知(boardNotify 在下面定義,呼叫時已經有了)
      notifyUser: (title, body) => boardNotify(title, body),
      // 承辦節點還有子節點在跑、或項目掛著待觸發的排程,不算太久沒回報(白板 #219;scheduleSvc 在下面建立,呼叫時已經有了)
      stillWorking: item => (!!item.assigneeId && c.hasRunningSubs(item.assigneeId)) || (!!item.assigneeId && !!scheduleSvc?.hasPendingFor(item.id, item.assigneeId)),
      ...(Number(process.env.NEXUS_BOARD_REPORT_WAIT_MS) > 0 ? { reportWaitMs: Number(process.env.NEXUS_BOARD_REPORT_WAIT_MS) } : {}),
    });
    core.attachBoard(boardSvc);
    {
      const bs = boardSvc;
      setInterval(() => { try { bs.checkOverdue(); } catch (e) { console.error('白板等回報檢查失敗', e); } }, Number(process.env.NEXUS_BOARD_REPORT_WAIT_MS) > 0 ? 1000 : 60_000);
    }
    // 排程喚醒(白板 #179):到期時排進節點的佇列(休眠的先喚醒);額度到上限等額度恢復,其他原因標成未觸發交給使用者
    {
      const bs = boardSvc;
      scheduleSvc = new ScheduleService({
        load: () => s.loadSchedules(),
        save: x => s.saveSchedule(x),
        remove: id => s.deleteSchedule(id),
        agent: id => c.agentById(id),
        fire: (x, text) => c.fireSchedule(x, text, { chiefPower: s.getSetting('board:chiefPower') !== '0' }),
        boardItem: id => { const it = bs.get(id); return it ? { seq: it.seq, title: it.title, lastReport: it.lastReport, status: it.status, deleted: it.deleted } : undefined; },
        note: (id, text) => c.note(id, text),
        changed: list => { win?.webContents.send('nexus:update', { schedules: list }); },
      });
      const ss = scheduleSvc;
      setInterval(() => { try { ss.tick(); } catch (e) { console.error('排程檢查失敗', e); } }, Number(process.env.NEXUS_SCHEDULE_TICK_MS) > 0 ? Number(process.env.NEXUS_SCHEDULE_TICK_MS) : 30_000);
    }
    // 桌面狀態檔:寫在主控台資料夾,節點或白板變化時節流更新,關閉主控台時刪掉
    {
      const bs = boardSvc;
      // 第一次寫在 core.init() 之後(節點載入時不廣播,這裡先寫會是 0 個節點)
      desktopStatusWriter = new DesktopStatusWriter(join(app.getPath('userData'), DESKTOP_STATUS_FILE), { agents: () => c.agentList(), items: () => bs.list(), companion: () => companionSvc?.status() ?? null });
    }
    // 白板的系統通知(總管回報使用者、通知暫停):白板一律不念,只用系統通知
    const boardNotify = (title: string, body: string) => {
      if (testMode && process.env.NEXUS_TEST_NOTIFY !== '1') { console.log(`[board-notify] ${title}:${body}`); return; }
      win?.flashFrame(true);
      if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
    };
    const bsvc = boardSvc;
    chiefNotifier = new ChiefNotifier({
      chief: () => { const id = c.snapshotChiefId(); return id ? c.agentById(id) : undefined; },
      settingsOf: id => bsvc.settingsOf(id),
      // 總管在通話中:白板通知送進這通電話(總管接著處理、回覆念給手機),不等掛斷(白板 #96)
      enqueue: (agentId, text) => (c.calls.followUp(agentId, text) ? 'call' : c.enqueue(agentId, text, [], 'board', { id: 'board', name: '白板' })),
      held: agentId => c.heldAfterStartup(agentId) || (!!c.calls.heldBy(agentId) && !c.calls.followUpOpen(agentId)),
      notifyUser: boardNotify,
      // 白板 #42:精簡通知(純進度不叫醒總管、重複不列、待驗收/卡住快路徑),預設開
      quiet: () => s.getSetting('board:notifyQuiet') !== '0',
      ...(Number(process.env.NEXUS_BOARD_NOTIFY_MS) > 0 ? { delayMs: Number(process.env.NEXUS_BOARD_NOTIFY_MS) } : {}),
    });
    // 來電(白板 #83、#88):先預約總管、等它待命、預先合成開場語音,就緒才響給連著(或剛連著)的手機;見 call-ring.ts
    const ringGreetings = new Map<string, Buffer>();
    let ringWoke = '';
    const fakeRingTts = testMode && process.env.NEXUS_FAKE_TTS === '1';
    callRing = new CallRing({
      settings: () => ringSettings(),
      devices: () => ringDevices(),
      callActive: () => !!c.calls.view(),
      reserve: id => c.calls.reserve(id),
      release: id => { c.calls.releaseReservation(id); ringGreetings.delete(id); },
      chiefReady: () => {
        const id = c.snapshotChiefId();
        const a = id ? c.agentById(id) : undefined;
        if (!a) return '目前沒有設定總管';
        if (a.state === 'sleeping') {
          // 休眠的總管先喚醒(每通來電只叫一次)
          const rid = callRing?.preparing() ?? '';
          if (ringWoke !== rid) { ringWoke = rid; void c.wake(a.id).catch(() => {}); }
          return '總管正在醒來';
        }
        if (a.state === 'lost') return '總管失聯了';
        if (a.state === 'planning' || a.state === 'working') return '總管正在執行回合';
        if (a.state === 'awaiting' || a.pendingApproval || a.pendingQuestion) return '總管在等授權或回答';
        // 和撥號一樣的檢查(終端機、會議、協作流程、轉移……):響之前先確定接得起來
        return c.callBlockerFor(a.id);
      },
      prepareVoice: async ringId => {
        const id = c.snapshotChiefId();
        if (!id) return '目前沒有設定總管';
        if (!fakeRingTts) { const why = agentVoiceBlocker(id, 'en'); if (why) return why; }
        const name = c.agentById(id)?.name || 'your chief';
        const wav = fakeRingTts ? fakeWav(1.5) : await voiceTts(id, `Hi, this is ${name}. I'm ready to talk.`, 'en');
        if (!wav || wav.byteLength <= 44) return '開場語音合成不出聲音';
        ringGreetings.set(ringId, Buffer.from(wav));
        for (const k of [...ringGreetings.keys()].slice(0, -4)) ringGreetings.delete(k);
        return null;
      },
      reasonError: r => {
        if (r.kind === 'board') {
          const it = bsvc.get(r.itemId);
          if (!it || it.deleted) return '找不到這個白板項目';
          return needsUser(it) ? null : `#${it.seq} 目前是「${it.proposal ? '提議' : BOARD_STATUS_LABEL[it.status]}」,不需要使用者處理`;
        }
        if (r.kind === 'approval') return c.agentList().some(a => a.pendingApproval?.requestId === r.requestId) ? null : '這個授權請求已經處理掉了';
        return null;
      },
      push: (ids, msg) => remotePushRing(ids, msg),
      notifyUser: boardNotify,
      audit: (outcome, detail, ok) => { try { s.addAudit({ ts: Date.now(), deviceId: '', device: '主控台', role: 'desktop', action: `callRing:${outcome}`, agentId: '', agentName: '', detail: detail.slice(0, 200), ok }); } catch { /* 紀錄寫不進去不影響來電 */ } },
      chiefName: () => { const id = c.snapshotChiefId(); return (id && c.agentById(id)?.name) || '總管'; },
    });
    // 接聽後的開場語音:來電 id → 通話 id(撥號接手預約時換手),手機用 /api/call/greeting 取
    const callGreetings = new Map<string, Buffer>();
    attachCallRing(callRing, {
      get: ringSettings, set: setRingSettings,
      adoptGreeting: (ringId, callId) => { const w = ringGreetings.get(ringId); ringGreetings.delete(ringId); if (w) { callGreetings.clear(); callGreetings.set(callId, w); } },
      greeting: callId => callGreetings.get(callId) ?? null,
    });
    // 總管的來電工具 call_user:只有總管,理由是白板項目(#12)或等授權的節點
    interop.callUser = (callerId, args) => {
      if (!c.isChief(callerId)) throw new Error('只有總管可以打給使用者。');
      const item = typeof args.item === 'string' ? args.item.trim() : '';
      const node = typeof args.node === 'string' ? args.node.trim() : '';
      if (!!item === !!node) throw new Error('請擇一指定:item(需要使用者處理的白板項目,例如 "#12")或 node(在等授權的節點名稱或 id)。');
      let reason: RingReason;
      if (item) {
        const seq = Number(item.replace(/^#/, ''));
        const it = bsvc.list().find(x => x.seq === seq);
        if (!it) throw new Error(`找不到白板項目 ${item}`);
        reason = { kind: 'board', itemId: it.id };
      } else {
        // 頂層節點優先;子代理在等授權時也可以用它的名稱或 id
        const list = c.agentList();
        const a = list.find(x => !x.parentId && (x.id === node || x.name === node)) ?? list.find(x => x.id === node || x.name === node);
        if (!a) throw new Error(`找不到節點「${node}」`);
        if (!a.pendingApproval) throw new Error(`「${a.name}」沒有在等授權`);
        reason = { kind: 'approval', requestId: a.pendingApproval.requestId };
      }
      if (!callRing) throw new Error('來電功能還沒準備好');
      return Promise.resolve(callRing.ring('chief', reason).message);
    };
    interop.boardTool = (callerId, name, args) => boardTool({
      board: bsvc,
      isChief: id => c.isChief(id),
      agents: () => c.agentList(),
      wake: id => c.wake(id),
      sleep: id => c.sleep(id),
      sleepBlocker: id => c.sleepBlocker(id),
      wakeBlocker: id => c.wakeBlocker(id),
      note: (id, text) => c.note(id, text),
      notifyUser: boardNotify,
      chiefPower: () => s.getSetting('board:chiefPower') !== '0',
    }, callerId, name, args);
    interop.caseSubmit = (callerId, args) => caseSvc.submit(callerId, args);
    {
      const ss = scheduleSvc!;
      interop.scheduleTool = (callerId, args) => scheduleTool({
        schedules: ss,
        agents: () => c.agentList(),
        isChief: id => c.isChief(id),
        nodesAllowed: () => s.getSetting('schedule:nodes') !== '0',
        chiefPower: () => s.getSetting('board:chiefPower') !== '0',
        currentFrom: id => c.currentFrom(id),
        findItem: key => { const k = key.replace(/^#/, ''); const it = /^\d+$/.test(k) ? bsvc.list().find(x => x.seq === Number(k)) : bsvc.get(k); return it && !it.deleted ? it.id : null; },
      }, callerId, args);
    }
    // 對話草稿:使用者在對話視窗按「儲存這段記憶」,請節點整理成草稿(未確認),節點用 memory_draft 提交
    drafts = new DraftService({
      vaultDir: v.dir,
      getSetting: k => s.getSetting(k),
      setSetting: (k, val) => s.setSetting(k, val),
      history: id => c.history(id),
      agent: id => c.agentById(id),
      project: async id => { const p = await c.memoryDeps()!.project(c.agentCwd(id) ?? ''); return { id: p.id, name: p.name }; },
      request: (agentId, text) => c.enqueue(agentId, text, [], 'draft'),
      rescan: () => { v.rescan(); },
      write: writeMemory,
      safeName,
      backendLabel: b => backendLabel(b),
      // 回憶錄請求是否還在進行:提示還在佇列,或節點正在跑回憶錄的回合
      memoirActive: id => c.memoirQueuedId(id) !== null || c.memoirRunning(id),
      // 記憶草稿請求是否還在進行:草稿提示還在佇列,或節點正在跑草稿的回合
      draftActive: id => c.draftActive(id),
    });
    const draftSvc = drafts;
    // 上次關閉時還掛著的請求:回合一定已經不在了,清掉(提示還在佇列、重開後才送出的保留)
    draftSvc.resetOnStartup();
    interop.memoryDraft = (callerId, args) => draftSvc.submit(callerId, args);
    // 回憶錄:刪除節點前選擇寫回憶錄時,核心透過這個介面請節點寫一章並等它提交
    c.attachMemoir({
      request: id => draftSvc.requestMemoir(id, { farewell: true }),
      pending: id => draftSvc.hasPendingMemoir(id),
      cancel: id => draftSvc.cancelMemoir(id),
      submittedAt: id => draftSvc.memoirSubmittedAt(id),
      turnEnded: (id, title, origin) => draftSvc.turnEnded(id, title, origin),
      forget: id => draftSvc.forget(id),
    });
    // 協作流程:執行器在主行程,節點用 step_report 回報;流程更新只推給桌面畫面(不經 remotePush)
    flows = new FlowService({
      dataDir: dir,
      agents: () => c.snapshot().agents.filter(a => !a.parentId),
      agent: id => c.agentById(id),
      task: id => c.taskById(id),
      currentTaskId: id => c.currentTaskId(id),
      enqueue: (agentId, text, from) => c.enqueue(agentId, text, [], 'flow', from),
      cancelQueued: (agentId, queuedId) => c.cancelQueued(agentId, queuedId),
      interrupt: id => c.interrupt(id),
      wake: id => c.wake(id),
      notifyChief: text => c.notifyChief(text),
      notifyUser: (title, body) => {
        if (!win || win.isFocused() || (testMode && process.env.NEXUS_TEST_NOTIFY !== '1')) return;
        win.flashFrame(true);
        if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
      },
      broadcast: u => win?.webContents.send('nexus:update', u),
      builtin: builtinTemplates,
      projectOf: async cwd => { try { const p = await projectOf(cwd); return { id: p.id, name: p.name }; } catch { return null; } },
      // 範圍合約(M3):自動拒絕命中禁止動作的授權請求、在對話留說明;記憶庫路徑給 real_vault 比對
      respondApproval: (agentId, requestId, decision) => c.respondApproval(agentId, requestId, decision),
      note: (agentId, text) => c.note(agentId, text),
      vaultDir: () => vault?.dir ?? '',
      // 測試用:縮短「確認交辦結束」的逾時與排隊提示的時間
      ...(Number(process.env.NEXUS_FLOW_ENSURE_MS) > 0 ? { ensureTimeoutMs: Number(process.env.NEXUS_FLOW_ENSURE_MS) } : {}),
      ...(Number(process.env.NEXUS_FLOW_QUEUE_WARN_MS) > 0 ? { queueWarnMs: Number(process.env.NEXUS_FLOW_QUEUE_WARN_MS) } : {}),
    });
    c.flowHolding = agentId => flows?.holding(agentId) ?? null;
    const flowSvc = flows;
    interop.stepReport = (callerId, args) => flowSvc.submitReport(callerId, args);
    handleFileRequests(id => core?.agentCwd(id) ?? null);
    // 使用者新增的後台(白板 #249):在 init 之前登記,節點載入時才找得到轉接器
    const plugins = loadCustomBackends(pluginDir());
    for (const e of plugins.errors) console.error('[後台插件] 略過', e);
    customBackends = plugins.list;
    await core.setCustomBackends(customBackends, false);
    await core.init();
    // 白板:上次關閉時還在進行或排隊的項目,依任務與佇列的實際狀態核對一次
    boardSvc?.reconcile();
    void desktopStatusWriter?.flush();
    desktopStatusWriter?.startHeartbeat();
    // 節點都載入之後才讀回流程(執行中的改成暫停,取消上次留在佇列裡的交辦)
    flowSvc.init();
    // 記憶庫統計(.nexus-stats.json,給管理 app 讀):啟動時寫一次,之後有變動最多每 5 秒寫一次
    const statsFile = join(v.dir, STATS_FILE);
    statsWriter = new StatsWriter(() => { const i = c.statsInput(); return i ? buildVaultStats(i) : null; }, data => (data ? atomicWriteJson(statsFile, data) : Promise.resolve(true)));
    c.onStatsDirty = () => statsWriter?.request();
    void statsWriter.flush();
    if (core.isEmpty() && process.env.NEXUS_NO_SEED !== '1') core.seedDemo(app.getPath('home'));
    registerIpc(apiMethods(core, 'desktop'));
    initRemote(core, store, dir, apiMethods(core, 'remote'));
    // 語音播報(Phase 2a)只推給桌面畫面,不經 nexus:update(那條也會送到遠端與節點互相呼叫的服務)
    // 送出前依播報語言處理(英文時翻譯完成摘要,最多約 1.5 秒);處理失敗就照原樣送出。
    // 翻譯可以同時進行,但交給畫面的順序照通知產生的先後,較晚完成的回合不會被較早的蓋掉
    let speechChain: Promise<void> = Promise.resolve();
    core.setSpeech(n => {
      const ready = prepareNotice(n).catch(() => n);
      speechChain = speechChain.then(() => ready).then(m => { win?.webContents.send('nexus:speech', m); }, () => {});
    });
    // 外部觀察只推給桌面畫面;設定檔要等使用者在面板上按「安裝」才會修改
    initObserver(core, store, {
      push: u => { win?.webContents.send('nexus:update', u); remotePushFull(u); },
      notify: (title, body) => {
        if (!win || win.isFocused() || (testMode && process.env.NEXUS_TEST_NOTIFY !== '1')) return;
        win.flashFrame(true);
        if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
      },
    });
    // 語音模式(實驗性):狀態只推給桌面畫面;辨識時把節點名稱當提示詞,幫助辨識專有名詞
    initVoice(store, s => win?.webContents.send('nexus:voice', s), () => {
      const names = core?.snapshot().agents.filter(a => !a.parentId).map(a => a.name) ?? [];
      return names.length ? `節點名稱:${names.join('、')}。` : '';
    }, id => core?.snapshot().agents.find(a => a.id === id)?.character || null,
    // 交握檔:同一台電腦的其他程式(project hoshimi)共用語音服務;放在本機(不漫遊)的資料夾,獨立資料夾模式放在資料夾裡
    process.env.NEXUS_DATA_DIR ? join(app.getPath('userData'), VOICE_HANDSHAKE_FILE)
      : join(process.env.LOCALAPPDATA || app.getPath('userData'), ...(process.env.LOCALAPPDATA ? ['entropy-nexus'] : []), VOICE_HANDSHAKE_FILE));
    initVoicePack(() => voiceServerFile('voice-pack.lock.json'), {
      settings: voiceFields,
      set: patch => voiceSet(patch),
      stop: () => stopVoice(),
    });
    // 播報用哪個角色的聲音:節點自己的角色;沒有角色的節點(以及不屬於節點的通知,例如每日預算)改用總管的角色
    // 英文播報時兩個都會試(節點的英文聲音 → 總管的英文聲音),見 speech.ts 的 speechCharacters
    initSpeechEngines(store, id => {
      const s = core?.snapshot();
      if (!s) return { own: null, chief: null };
      return { own: s.agents.find(a => a.id === id)?.character || null, chief: s.agents.find(a => a.id === s.chiefId)?.character || null };
    });
    restrictPermissions();
    // 拿掉預設選單:否則按 Alt 會跳出選單列,和快捷鍵衝突。開發模式保留,方便重新整理與開發者工具
    if (!devUrl) Menu.setApplicationMenu(null);
    createWindow();
    if (pendingWake) { const w = pendingWake; pendingWake = null; win?.webContents.once('did-finish-load', () => { void handleWake(w); }); }
    win?.on('focus', () => win?.flashFrame(false));
    scheduleScreenshot();
  });

  app.on('window-all-closed', () => app.quit());

  // 結束前先停掉所有 session,不留下子行程
  app.on('before-quit', e => {
    if (quitting || !core) return;
    e.preventDefault();
    quitting = true;
    stopRemote();
    vault?.unwatch();
    statsWriter?.stop();
    desktopStatusWriter?.close();
    stopObserver();
    interopRef?.stop();
    companionStop?.();
    // 協作流程先關(之後節點停下來的事件不再推進流程):中止核實並等子程序結束(最多 10 秒)再寫回狀態、清掉核實的臨時資料夾
    const flowsDone = flows?.shutdown();
    flushHeat();
    void Promise.allSettled([stopVoice(), core.shutdown(), flowsDone]).finally(() => { store?.close(); app.quit(); });
  });
}
