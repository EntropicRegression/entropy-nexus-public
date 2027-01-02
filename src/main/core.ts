import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { backendLabel, NEEDS_KEEP_PROFILES, NEEDS_RELOCATE, NEEDS_RESTORE, usageWindowsFor, type MeetingView, type MemoryEntry, type SpeechNotice, type SpeechSource, type UsageWindow } from '../shared/types';
import { summarizeForSpeech } from '../shared/speech-summary';
import type { NodeReport } from '../shared/report-line';
import { budgetStatus, budgetWindow, countTasks, FAULT_WARN_MS, localDate, nextBaseline, normalizeBudget, shiftDate, weekStart, type DashboardData, type SpendRow } from '../shared/dashboard';
import { sameLinks, trimDispatches, DISPATCH_KEEP_MS, DISPATCH_MAX } from '../shared/collab';
import type {
  DispatchEntry, LinkInfo, TaskFrom, GitCommitDetail, GitHistoryView,
  AdapterEvent, AgentInfo, AgentState, ApprovalDecision, Backend, BackendUsage, AliasView, HealthFix, HealthIssue, Capability, ChangeSet, ContinuableNode, CreateAgentInput, ForkAgentInput, MoveResult, MoveTarget, NexusEvent, OldSession, OpenOldSessionInput, PermissionMode, QueuedPrompt, RevertResult, ReviewComment, Snapshot, TaskInfo, TaskStatus, TaskVerdict, Update, WorktreeInfo, WorktreeStatus,
} from '../shared/types';
import type { Adapter, AdapterSession, StartOptions } from './adapters/adapter';
import { AntigravityAdapter } from './adapters/antigravity';
import { ClaudeAdapter } from './adapters/claude';
import { CodexAdapter } from './adapters/codex';
import { FakeAdapter } from './adapters/fake';
import { AcpAdapter } from './adapters/acp';
import { backendColor, isBuiltinBackend, registerBackends, type CustomBackend } from '../shared/backends';
import { caseFileCount } from '../shared/case-candidates';
import { changesFromEvents, commitChanges, diffTrees, revertChanges, snapshotTree, summarizeTrees } from './changes';
import { closeAllTerminals, closeTerminal, hasTerminal, openTerminal, resizeTerminal, terminalBuffer, writeTerminal } from './terminal';
import { canRebuildWorktree, createWorktree, insideWorktreeHome, mergeBack, openPullRequest, rebuildWorktree, removeWorktree, worktreeStatus } from './worktree';
import { formatCommentsPrompt, formatReviewPrompt } from '../shared/review';
import { listCharacters, PERSONA_MAX, portraitsDir, readPersona, writePersona } from './portraits';
import { characterImages } from './vault-images';
import { readArchives, type MeetingRecord, type SavepointSummary, type StatsInput } from './vault-stats';
import { removeMedia } from './media';
import { normalizePath, projectIdIfKnown, projectKindFromPath, projectOf } from './project';
import { wakeTargetOf, type WakeTarget } from './wake';
import { uniqueProjects, type KnownProject } from './project-choice';
import { parseChiefTerms, updateChiefTerms, type ChiefTerm } from './chief-tenure';
import { addTaskCost, excludeSuspectSpend, suspectCumulative } from '../shared/spend-suspect';
import { chiefStatsSection, computeNodeStats, isWorkTask, rosterDiff, strengthsLine, type RosterEntry, type StatsNode } from '../shared/node-stats';
import { clampIdleMinutes, IDLE_SLEEP_DEFAULT, linkBlocker, shouldAutoSleep } from '../shared/idle-sleep';
import { isOpen, lastOpen, startupPlan, type StartupSettings } from '../shared/startup';
import { normalizeAgyAllow } from '../shared/agy-allow';
import { caseNumber, chiefSummaryPrompt, decideSummarizer, extractSection, SELF_SUMMARY_PROMPT, splitReview, writeArchive, type SummarySource } from './memory-archive';
import { addFrontMatterField, nodeProfilePath, profileNodeId } from './memory-write';
import { mergeProfiles, undoMerge, type MergeRecord } from './alias-merge';
import { heatOf, renameHeatKeys, splitHeatKey } from './vault-sidecar';
import { diagnose, FIX_LABEL, StuckTracker } from './health';
import { countAgyConversationMedia, stripAgyConversationMedia } from './agy-media';
import { relocateAgyConversation, restoreAgyConversation } from './agy-relocate';
import { HANDOFF_PROMPT, handoffNotice, writeHandoff } from './handoff';
import { cleanStaleSavepointTemps, createSavepoint, defaultSessionRoots, savepointNote, restoreSavepoint, savepointSummaries, sessionIndex, sessionMainExists, verifySavepoint, SAVEPOINT_MANIFEST, type SavepointResult, type SessionRoots } from './session-savepoint';
import { writeMeetingRecord, type MeetingRecordInput } from './meeting-record';
import { isDraftRequest, isMemoirRequest, waitForMemoir, type PromptOrigin } from './memoir';
import type { Store } from './store';
import { CallHolds } from './call-hold';
import { companionRules, type CompanionService } from './companion';
import type { CompanionView } from '../shared/types';
import type { CallVoice } from './call-voice';

/** 手機通話送給總管的文字前面加的說明(白板 #29:回覆用角色的英文聲音念,claude 只有 voice.en.wav)。 */
export const CALL_VOICE_NOTE = '(主控台:這是手機語音通話,你的回覆會用語音念給使用者聽。請用簡短、自然的英文口語回覆,兩三句以內;使用者說中文也請用英文回答。不要用 Markdown、清單、表格、程式碼或網址。需要動手的工作照常做,做完用一兩句英文說明結果。交給其他節點的工作用 ask_node 送出就會立即返回,通話中不提供 wait_reply,不要在這個回合等它做完:先用一句話說明已經安排就結束回合,節點的回報和白板更新會在通話中自動送給你,到時再接著處理並用一兩句回報。)\n';
import type { MemoryVault } from './memory-vault';
import { settleSpend, type SpendMetrics, type SpendReport } from './spend';
import { mergeReportTexts } from './report-text';
import { gitCommitsAhead, gitHead, readNodeStrengths, type MemoryCaller, type MemoryToolsDeps } from './memory-tools';
import { normalizeOrder } from '../shared/node-order';
import { attribute, branchOnly, commitDetail, currentBranch, listBranches, readLog, repoTop, resolveCommit, type AttributionInput } from './git-history';
import type { ScheduleItem } from '../shared/schedule';
import type { FireResult } from './schedule';
import { FAILED_USED, holdResetAt, isQuotaError, liveUsed, QUOTA_PAUSE_PREFIX, QuotaResume, resetFromMessage, RESUME_TEXT, resumable, waitText, type QuotaHold } from './quota-resume';

/** core 通知白板服務的接口(src/main/board.ts 的 BoardService 實作)。 */
export interface BoardHooks {
  taskStarted(task: TaskInfo): void;
  taskEnded(task: TaskInfo, summary: string | null): void;
  queueCancelled(queuedId: string): void;
  agentRemoved(agentId: string): void;
  /** 額度恢復後的自動接續能不能接這個白板項目(白板 #218)。 */
  canResume?(itemId: string, taskId: string): boolean;
}

/** 打開主控台自動喚醒節點時,兩個節點之間的間隔。 */
const STARTUP_GAP_MS = 400;
/** 執行中超過這段時間沒有任何事件就標成失聯;NEXUS_STALL_MS 可在測試時縮短。 */
const STALL_MS = Number(process.env.NEXUS_STALL_MS) || 10 * 60 * 1000;
const BUSY = new Set(['planning', 'working', 'awaiting']);
/** 子代理結束後,子節點留在面板上的時間。 */
const SUB_LINGER_MS = Number(process.env.NEXUS_SUB_LINGER_MS) || 20000;

/** 總管守則裡的節點統計最多隔這麼久才再通知一次(統計有變時);NEXUS_CHIEF_STATS_MS 可在測試時縮短。 */
const CHIEF_STATS_MS = Number(process.env.NEXUS_CHIEF_STATS_MS) || 10 * 60 * 1000;
/** 節點統計只看這段時間內交辦的任務,更舊的紀錄啟動時清掉。 */
const STATS_DAYS = 180;

/** 每個節點最多排幾筆指令。 */
const MAX_QUEUED = 50;
/** 節點出錯或失聯超過這段時間,儀表就提醒;NEXUS_FAULT_WARN_MS 可在測試時縮短。 */
const FAULT_MS = Number(process.env.NEXUS_FAULT_WARN_MS) || FAULT_WARN_MS;
/** 儀表的每日紀錄(花費、額度起點、任務統計)保留幾天。 */
const DAILY_KEEP_DAYS = 90;

const DEMO_PROMPTS = ['整理這個模組', '跑一次測試', '找出效能瓶頸', '更新說明文件', '修正型別錯誤'];

/** 刪除節點前寫回憶錄用的介面(由 memory-draft.ts 的 DraftService 提供)。 */
export interface MemoirHook {
  request(agentId: string): Promise<string>;
  pending(agentId: string): boolean;
  cancel(agentId: string): void;
  /** 最近一次成功提交回憶錄的時間(沒有是 0)。 */
  submittedAt(agentId: string): number;
  /** 節點的一個回合結束(title 是任務標題,origin 是任務來源):主控台送出的回憶錄或記憶草稿請求的回合結束了還沒提交,就清掉那份請求。 */
  turnEnded(agentId: string, title: string, origin: PromptOrigin): void;
  /** 節點被刪除:清掉它的回憶錄與記憶草稿請求。 */
  forget(agentId: string): void;
}

/**
 * 核心服務:管理節點與它們的 CLI session。
 * 所有事件先寫進資料庫再推送給畫面;節點狀態只由轉接器事件決定。
 */
/** 判例偵測最多等結束快照這麼久(毫秒)。 */
const CASE_CAPTURE_WAIT_MS = 15000;

export class Core {
  private agents = new Map<string, AgentInfo>();
  /** 主控台自己發出、等使用者回應的授權:request id → 所屬節點、回應後要恢復的狀態說明、回呼。 */
  private ownApprovals = new Map<string, { agentId: string; resume: string; resolve: (d: ApprovalDecision) => void }>();
  private interop: ((agentId: string) => StartOptions['interop']) | null = null;
  private sessions = new Map<string, AdapterSession>();
  /** 還沒告訴 agent 的變更(改名、換角色或角色卡被編輯),在下一則指令前面一起通知。 */
  private notices = new Map<string, Set<'name' | 'persona' | 'desktop'>>();
  /** 總管節點(主控語音模式);存在設定的 chief。 */
  private chiefId: string | null = null;
  /** 桌面助手(docs/桌面助手規格.md):指定的節點(設定 desktopAssistant)、是否允許桌面角色連線(設定 companionAllowed)。 */
  private desktopId: string | null = null;
  private companionAllowed = false;
  private companionSvc: CompanionService | null = null;
  /** 桌面角色要求的中斷:回到待命時不暫停佇列。 */
  private softInterrupt = new Set<string>();
  private companionView: CompanionView = { allowed: false, nodeId: null, state: 'off', active: false, actorName: '', serviceReady: false };
  /** 遠端裝置 id → 名稱(由 index.ts 接上 remote.ts);通話卡片顯示用。 */
  callDeviceName: ((deviceId: string) => string) | null = null;
  /** 通話掛斷、總管釋放時呼叫(由 index.ts 接上白板通知的補送)。 */
  onCallReleased: (() => void) | null = null;
  /** 通話送出的文字開出的任務(callId → 任務 id),callSend 取用後刪掉。 */
  private callTasks = new Map<string, string>();
  /** Nexus 通話的預約(docs/Nexus通話規劃.md);第一階段只有總管能接。 */
  /** 通話回覆的角色語音(由 index.ts 接上本機語音合成);沒有就是 null(手機用系統語音)。 */
  callVoice: CallVoice | null = null;
  readonly calls = new CallHolds({
    agent: id => this.agents.get(id),
    chiefId: () => this.chiefId,
    blocker: id => this.callBlocker(id),
    deviceName: id => this.callDeviceName?.(id) ?? id,
    wake: id => this.wake(id),
    send: (id, text, callId) => this.callSend(id, text, callId),
    interrupt: id => this.interrupt(id),
    taskEnded: id => { const t = this.tasks.get(id); return !t || t.endedAt !== null; },
    replyOf: (id, taskId) => this.replyOf(id, taskId),
    note: (id, text) => { if (this.agents.has(id)) this.onAdapterEvent(id, { type: 'note', text }); },
    replied: (callId, agentId, reply) => this.callVoice?.start(callId, agentId, reply),
    fallback: (id, text) => { if (this.agents.has(id)) this.enqueue(id, text, [], 'interop', { id: 'report', name: '通話中沒送出的通知' }); },
    changed: (view, released) => {
      this.broadcast({ call: view });
      // 下一通開始:上一通的角色語音音檔不再需要
      if (view && this.callVoice && !this.callVoice.info(view.callId)) this.callVoice.clear();
      if (released) { this.schedulePump(); try { this.onCallReleased?.(); } catch (e) { console.error('通話釋放後的通知失敗', e); } }
    },
  });
  /** 協作連線(進行中的 ask_node 與會議)與分派紀錄;由 interop 更新。 */
  private links: LinkInfo[] = [];
  /** 進行中的會議(會議室虛擬節點);interop 推過來。 */
  private meetingViews: MeetingView[] = [];
  private dispatches: DispatchEntry[] = [];
  private capabilities = new Map<Backend, Capability>();
  private autopilot = true;
  private autopilotTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private lastEvent = new Map<string, number>();
  private maxActive = 4;
  /** 閒置自動休眠(預設關閉);minutes 至少 60。 */
  private idleSleep = { on: false, minutes: IDLE_SLEEP_DEFAULT };
  /** 打開主控台時自動喚醒(預設都開)。 */
  private startup: StartupSettings = { team: true, adjutant: true };
  /** 上次關閉時還開著、這次還沒接回的節點;狀態一有變化就移出。 */
  private toRestore = new Set<string>();
  /** 已經寫進設定的「還開著的節點」,內容相同就不重寫。 */
  private openSaved: string | null = null;
  private startupDone = false;
  /** 啟動時自動喚醒、使用者還沒開始工作的節點:主控台累積的通知先不送給它們(見 heldAfterStartup)。 */
  private quietWoken = new Set<string>();
  private startupReleased = false;
  /** 使用者開始工作後呼叫:累積的白板通知可以補送了。 */
  onStartupRelease: (() => void) | null = null;
  /** 啟動時在背景進行的自訂後台探測。 */
  private customProbe: Promise<unknown> = Promise.resolve();
  private closing = false;
  /** 只給測試:主行程在測試模式才設,覆蓋門檻(毫秒),並讓看門狗每秒檢查。 */
  private idleSleepTestMs = 0;
  /** 正在自動休眠的節點(sleep 是非同步的,期間狀態還是待命,避免下一次檢查重複處理)。 */
  private idleSleeping = new Set<string>();
  private quotaStop = 0;
  /** 額度恢復後自動繼續(白板 #218,預設關閉)。 */
  private quotaResumeOn = false;
  private quotaResume!: QuotaResume;
  /** 主面板節點的排列順序(白板 #180):最上層節點的 id。 */
  private nodeOrder: string[] = [];
  /** 子代理 → 子節點的對應,鍵是「父節點 id:subId」。子節點只存在記憶體,不寫進 agents 資料表。 */
  private subs = new Map<string, string>();
  /** 任務面板的資料:每句指令一筆任務。current 記錄每個節點目前的任務。 */
  private tasks = new Map<string, TaskInfo>();
  private current = new Map<string, string>();
  /** 上一次送給總管的節點統計段落與時間;用來判斷下一則指令前要不要再通知。 */
  /** 上次告訴總管的節點名單(白板 #219:之後只附名單的差異)與時間。 */
  private chiefStatsSent: { roster: RosterEntry[]; at: number } = { roster: [], at: 0 };
  private endCaptures = new Map<string, Promise<void>>();
  private cases: { onTaskEnded(task: TaskInfo): unknown; requestEnded?(task: TaskInfo): unknown } | null = null;
  /** 總任務白板:帶 from.board 的任務開工/結束、佇列被手動取消、節點刪除時通知它(index.ts 接上)。 */
  private board: BoardHooks | null = null;
  /** 回憶錄(刪除節點前可以先請它寫一章);啟動時由 index.ts 接上草稿服務。 */
  private memoir: MemoirHook | null = null;
  /** 正在刪除流程中的節點(等回憶錄、工作總結)。 */
  private removing = new Set<string>();
  /** 正在終止的節點(停 session 到從面板移除之間);這段期間不重開 session。 */
  private terminating = new Set<string>();
  /** 記憶庫(長期記憶);沒有設定時記憶工具不可用。 */
  private vault: MemoryVault | null = null;
  /** 各家工具存放 session 的資料夾(建立存點用);測試用 NEXUS_SESSION_HOME 指向假資料夾。 */
  private sessionRoots: SessionRoots = defaultSessionRoots();
  /** 要在下一則指令前告訴總管的記憶相關通知(例如專案知識超過上限)。 */
  /** Antigravity 的工具白名單(見 shared/agy-allow.ts)。 */
  private agyAllow: string[] = [];
  private chiefNotes: string[] = [];
  /** 記憶庫統計(.nexus-stats.json)需要重寫時通知;由 index.ts 接上限頻寫出。 */
  onStatsDirty: (() => void) | null = null;
  /** CLI 自己紀錄裡的 session(`<後台>:<sessionId>`)快取,最多每 5 分鐘重查一次。 */
  private cliSessions: Set<string> | null = null;
  private cliSessionsAt = 0;
  private cliSessionsBusy = false;
  /** 會議紀錄(只留 30 天、最多 200 筆),給 .nexus-stats.json 的同席與判例的參與節點用。 */
  private meetingLog: MeetingRecord[] | null = null;
  private interrupted = new Set<string>();
  /** 每個節點目前這個回合 agent 說的最後兩則文字,回合正常完成時拿來做語音摘要。 */
  private turnText = new Map<string, string[]>();
  /** 語音播報的通知只推給桌面畫面(index.ts 設定)。 */
  private speechOut: (n: SpeechNotice) => void = () => {};
  /** 任務的工作目錄;節點被移除後仍要能計算變更。 */
  private taskCwd = new Map<string, string>();
  /** 各家後台帳號的剩餘額度,最後一次取得的值會存進設定,重開後仍可顯示。 */
  private usage = new Map<Backend, BackendUsage>();
  /**
   * 分支出來、還沒拿到自己 session id 的節點 → 來源 session。收到新節點的 session 事件就刪掉,
   * 之後休眠、喚醒、換模型都用新的 session id 續接。Claude Code 要等第一句指令才會建立分支的 session,
   * 在那之前休眠或重開,下次啟動仍從來源分支。存在設定的 fork:<節點 id>,重開主控台後還在。
   */
  private forks = new Map<string, string>();
  /** 正在拍快照、還沒真正送出第一句的節點;算進同時執行數,也不會被佇列重複送出。 */
  private starting = new Set<string>();
  /** 每個節點最近連續失敗在同一個錯誤的紀錄(健康檢查,白板 #244)。 */
  private stuck = new StuckTracker();
  private pumpScheduled = false;
  /** 使用者調整過的每日預算(佔每週額度的百分比);沒有調整過的後台用預設值。存在設定的 dailyBudget。 */
  private budgets = new Map<Backend, number>();
  /** 儀表資料的推送:短時間內的多次變動合併成一次。 */
  private dashTimer: NodeJS.Timeout | null = null;
  private dayTimer: NodeJS.Timeout | null = null;
  private dashDate = localDate(Date.now());
  /** 各任務上次記進每日統計的狀態,狀態沒變就不必重算儀表。 */
  private taskStatus = new Map<string, string>();

  // 三家都已接上真正的 CLI。FakeAdapter 保留給開發時測試畫面用(NEXUS_FAKE=1 時全部改用假資料)
  private adapters: Record<Backend, Adapter> = {
    claude: new ClaudeAdapter(),
    codex: new CodexAdapter(),
    antigravity: new AntigravityAdapter(),
  };

  /** 使用者新增的後台(白板 #249,設定型插件);customCfg 記每一家目前的設定,沒變的不重建、不重新探測。 */
  private customIds = new Set<string>();
  private customCfg = new Map<string, string>();

  constructor(private store: Store, private broadcast: (u: Update) => void) {
    if (process.env.NEXUS_FAKE === '1') {
      this.adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), antigravity: new FakeAdapter('antigravity') };
    }
  }

  /** 探測結果附上顯示名稱與外框顏色,畫面靠它登記自訂後台。 */
  private withInfo(cap: Capability): Capability {
    return { ...cap, label: backendLabel(cap.backend), color: backendColor(cap.backend), custom: !isBuiltinBackend(cap.backend) };
  }

  /**
   * 載入或更新使用者新增的後台(白板 #249):每一家用通用 ACP 轉接器啟動。
   * 啟動時在 init() 之前呼叫(probe 傳 false,init 會探測);之後呼叫會重新探測這幾家並把能力推給畫面。
   * 移除的後台:轉接器與能力一起拿掉;還在用它的節點之後送指令會出錯(呼叫端應先擋下)。
   */
  async setCustomBackends(list: CustomBackend[], probe = true): Promise<Capability[]> {
    registerBackends(list);
    for (const id of this.customIds) {
      if (list.some(b => b.id === id)) continue;
      delete this.adapters[id];
      this.capabilities.delete(id);
      this.customCfg.delete(id);
    }
    this.customIds = new Set(list.map(b => b.id));
    // 只重建、重新探測有變動的那幾家;探測回來前先放「探測中」的能力(不可用),不擋住啟動或其他後台
    const changed: string[] = [];
    for (const b of list) {
      const key = JSON.stringify(b);
      if (this.customCfg.get(b.id) === key && this.adapters[b.id]) continue;
      this.customCfg.set(b.id, key);
      this.adapters[b.id] = process.env.NEXUS_FAKE === '1' ? new FakeAdapter(b.id) : new AcpAdapter({
        backend: b.id, label: b.label, bin: b.bin, args: b.args, env: b.env, procKind: 'acp',
        modes: b.modes, defaultModel: b.defaultModel || undefined,
      });
      this.capabilities.set(b.id, this.withInfo(this.probingCap(b.id)));
      changed.push(b.id);
    }
    // 統計檔的後台表跟著更新
    this.onStatsDirty?.();
    if (!probe) return [];
    return this.reprobe(changed);
  }

  private probingCap(backend: string): Capability {
    return { backend, available: false, simulated: process.env.NEXUS_FAKE === '1', version: null, approvals: false, interrupt: false, resume: false, fork: false, note: '正在確認能不能啟動…', models: [], attachments: [], interject: false };
  }

  /** 重新探測一家後台(剛安裝好 CLI 時,白板 #245),推送給畫面。 */
  async reprobe(backends: Backend[] = Object.keys(this.adapters) as Backend[]): Promise<Capability[]> {
    for (const b of backends) {
      const adapter = this.adapters[b];
      if (!adapter) continue;
      try {
        const cap = await adapter.probe();
        // 探測期間設定又改了(換了新的轉接器):舊設定的結果不要蓋掉新的
        if (this.adapters[b] === adapter) this.capabilities.set(b, this.withInfo(cap));
      } catch (e) { console.error('重新探測失敗', b, e); }
    }
    // 探測期間被移除的後台不留下
    for (const b of [...this.capabilities.keys()]) if (!this.adapters[b]) this.capabilities.delete(b);
    const caps = [...this.capabilities.values()];
    this.broadcast({ capabilities: caps });
    return caps;
  }
  capabilityOf(b: Backend): Capability | undefined { return this.capabilities.get(b); }

  async init(): Promise<void> {
    for (const adapter of Object.values(this.adapters)) {
      // 自訂後台在背景探測(使用者填的程式可能卡住,最多 15 秒),不擋住啟動
      if (this.customIds.has(adapter.backend)) continue;
      this.capabilities.set(adapter.backend, this.withInfo(await adapter.probe()));
    }
    if (this.customIds.size) this.customProbe = this.reprobe([...this.customIds]).catch(e => console.error('探測自訂後台失敗', e));
    // 重開後行程都不在了:先還原成休眠;上次還開著的記下來,畫面載入後由 startupWake 接回
    const loaded = this.store.loadAgents();
    this.openSaved = this.store.getSetting('openNodes') ?? null;
    this.toRestore = new Set(lastOpen(this.openSaved, loaded));
    const now = Date.now();
    for (const a of loaded) {
      a.state = 'sleeping';
      // 上次還開著的算比較近期:沒指定首頁秘書也沒有總管時,才不會選到使用者原本就收起來的節點
      a.stateSince = this.toRestore.has(a.id) ? now : now - 1;
      a.detail = '';
      a.simulated = this.isSimulated(a.backend);
      // 假資料時期留下的 session 不能拿去續接真正的 CLI
      if (!a.simulated && a.sessionId?.startsWith('fake-')) a.sessionId = null;
      const fork = this.store.getSetting(`fork:${a.id}`);
      if (fork && !a.sessionId && (a.simulated || !fork.startsWith('fake-'))) this.forks.set(a.id, fork);
      this.store.updateAgent(a);
      this.agents.set(a.id, a);
    }
    for (const backend of Object.keys(this.adapters) as Backend[]) {
      let saved: BackendUsage | null = null;
      try { saved = JSON.parse(this.store.getSetting(`usage:${backend}`) ?? 'null'); } catch { /* 存壞了就當作沒有 */ }
      this.usage.set(backend, saved?.windows ? { ...saved, backend, unsupported: false } : { backend, windows: [], unsupported: false, updatedAt: 0 });
    }
    this.store.pruneDispatches(Date.now() - DISPATCH_KEEP_MS);
    // 上次關閉時還在進行的交辦:這次開啟時標成失敗
    this.dispatches = this.store.loadDispatches(DISPATCH_MAX);
    for (const d of this.dispatches) if (d.status === 'running') { d.status = 'failed'; d.endedAt = Date.now(); this.store.saveDispatch(d); }
    this.store.pruneTasks(Date.now() - STATS_DAYS * 24 * 3600 * 1000);
    // 上次關閉時還沒結束的任務,這次開啟時一律標成已中斷
    for (const t of this.store.loadTasks(200)) {
      if (t.endedAt === null) {
        t.status = 'interrupted';
        t.note = '主控台關閉時仍在執行';
        t.endedAt = Date.now();
        for (const s of t.subs) if (s.status === 'running') s.status = 'done';
        this.store.saveTask(t);
        this.store.recordTask(t.id, localDate(t.startedAt), t.agentId, t.status);
      }
      this.taskStatus.set(t.id, t.status);
      this.tasks.set(t.id, t);
      const cwd = this.agents.get(t.agentId)?.cwd;
      if (cwd) this.taskCwd.set(t.id, cwd);
    }
    const chief = this.store.getSetting('chief');
    if (chief && this.agents.has(chief)) this.chiefId = chief;
    this.recordChief();
    const desk = this.store.getSetting('desktopAssistant');
    if (desk && desk !== this.chiefId && this.agents.get(desk) && !this.agents.get(desk)!.parentId) this.desktopId = desk;
    this.companionAllowed = this.store.getSetting('companionAllowed') === '1';
    this.companionView = { ...this.companionView, allowed: this.companionAllowed, nodeId: this.desktopId, state: !this.companionAllowed ? 'off' : this.desktopId ? 'absent' : 'unassigned' };
    // 桌面助手服務在 init 之前就接上了(index.ts),那時設定還沒讀進來:讀完再設定一次
    if (this.companionSvc) this.configureCompanion();
    try { this.agyAllow = normalizeAgyAllow(JSON.parse(this.store.getSetting('agyAllow') ?? '[]')).rules; } catch { /* 設定壞了就當作沒有 */ }
    const stop = Number(this.store.getSetting('quotaStop'));
    if (Number.isInteger(stop) && stop >= 0 && stop <= 100) this.quotaStop = stop;
    this.quotaResumeOn = this.store.getSetting('quotaResumeOn') === '1';
    let holds: QuotaHold[] = [];
    try { const v = JSON.parse(this.store.getSetting('quotaHolds') ?? '[]'); if (Array.isArray(v)) holds = v; } catch { /* 存壞了就當作沒有 */ }
    this.quotaResume = new QuotaResume({
      on: () => this.quotaResumeOn,
      agent: id => this.agents.get(id),
      windows: a => usageWindowsFor(a.model, this.usage.get(a.backend)?.windows ?? []),
      usageAt: b => this.usage.get(b)?.updatedAt ?? 0,
      threshold: () => (this.quotaStop > 0 ? this.quotaStop / 100 : FAILED_USED),
      canStart: () => this.activeCount() < this.maxActive,
      release: h => this.releaseQuotaHold(h),
      changed: (list, agentId) => {
        this.store.setSetting('quotaHolds', JSON.stringify(list));
        const a = this.agents.get(agentId);
        if (!a) return;
        const h = list.find(x => x.agentId === agentId);
        if (h) a.quotaHold = { resetsAt: h.resetsAt }; else delete a.quotaHold;
        this.broadcast({ agent: { ...a, queued: a.queued.map(q => ({ ...q })) } });
      },
      note: (id, text) => this.note(id, text),
    }, holds.filter(h => this.agents.has(h?.agentId)));
    for (const h of this.quotaResume.list()) { const a = this.agents.get(h.agentId); if (a) a.quotaHold = { resetsAt: h.resetsAt }; }
    try { this.nodeOrder = normalizeOrder(JSON.parse(this.store.getSetting('nodeOrder') ?? '[]')); } catch { /* 設定壞了就當作沒有 */ }
    const saved = Number(this.store.getSetting('maxActive'));
    if (Number.isInteger(saved) && saved >= 1) this.maxActive = saved;
    this.idleSleep = { on: this.store.getSetting('idleSleepOn') === '1', minutes: clampIdleMinutes(this.store.getSetting('idleSleepMinutes') ?? IDLE_SLEEP_DEFAULT) };
    this.startup = { team: this.store.getSetting('startupTeam') !== '0', adjutant: this.store.getSetting('startupAdjutant') !== '0' };
    this.saveOpen();
    try {
      const budgets = JSON.parse(this.store.getSetting('dailyBudget') ?? '{}') as Record<string, unknown>;
      for (const backend of Object.keys(this.adapters) as Backend[]) { const v = normalizeBudget(budgets?.[backend]); if (v !== null) this.budgets.set(backend, v); }
    } catch { /* 存壞了就用預設值 */ }
    this.store.pruneDaily(shiftDate(this.dashDate, -DAILY_KEEP_DAYS));
    this.dayTimer = setInterval(() => this.dayTick(), 30000);
    this.autopilotTimer = setInterval(() => this.autopilotTick(), 2500);
    this.watchdogTimer = setInterval(() => this.watchdogTick(), Math.min(30000, Math.max(1000, STALL_MS / 4)));
  }

  isEmpty(): boolean {
    return this.agents.size === 0;
  }

  /** 第一次啟動時放幾個假資料節點,方便直接看到面板運作。 */
  seedDemo(cwd: string): void {
    const demo: Array<[string, Backend]> = [
      ['Atlas', 'claude'], ['Vega', 'claude'], ['Orion', 'codex'], ['Lyra', 'codex'], ['Nova', 'antigravity'], ['Echo', 'antigravity'],
    ];
    // 只放假資料後台的節點;真正的 CLI 節點一律由使用者自己新增
    for (const [name, backend] of demo) if (this.isSimulated(backend)) void this.createAgent({ name, character: '', model: '', backend, cwd, permissionMode: 'ask' });
  }

  snapshot(): Snapshot {
    return {
      agents: [...this.agents.values()],
      events: this.store.recentEvents(60),
      capabilities: [...this.capabilities.values()],
      autopilot: this.autopilot,
      maxActive: this.maxActive,
      idleSleep: this.idleSleep,
      startup: this.startup,
      quotaStop: this.quotaStop,
      quotaResume: this.quotaResumeOn,
      nodeOrder: this.liveOrder(),
      tasks: [...this.tasks.values()],
      usage: [...this.usage.values()],
      characters: listCharacters(),
      portraitsDir: portraitsDir(),
      chiefId: this.chiefId,
      companion: this.companionView,
      call: this.calls.view(),
      dashboard: this.dashboard(),
      links: this.links,
      meetings: this.meetingViews,
      dispatches: this.dispatches,
    };
  }

  /** 進行中的會議有變動時由 interop 呼叫;內容相同就不推送。 */
  setMeetings(meetings: MeetingView[]): void {
    if (JSON.stringify(meetings) === JSON.stringify(this.meetingViews)) return;
    this.meetingViews = meetings;
    this.broadcast({ meetings });
  }

  /** 協作連線有變時由 interop 呼叫;內容相同就不推送。 */
  setLinks(links: LinkInfo[]): void {
    if (sameLinks(this.links, links)) return;
    this.links = links;
    this.broadcast({ links });
  }

  /** 新增或更新一筆分派紀錄(寫進資料庫並推送給畫面)。 */
  recordDispatch(d: DispatchEntry): void {
    const i = this.dispatches.findIndex(x => x.id === d.id);
    if (i >= 0) this.dispatches[i] = d; else this.dispatches.unshift(d);
    this.dispatches = trimDispatches(this.dispatches, Date.now());
    this.store.saveDispatch(d);
    this.broadcast({ dispatches: this.dispatches });
  }

  /** 節點目前進行中的任務 id(沒有時為 undefined)。 */
  currentTaskId(agentId: string): string | undefined {
    return this.current.get(agentId);
  }

  /** 儲存的疑似累計任務(修正前的舊紀錄,集合不會再增加);依週起點快取,啟動後每週只讀一次資料庫。 */
  private suspectCache: { from: string; tasks: TaskInfo[] } | null = null;

  /** 每日花費,扣掉修正前紀錄裡疑似累計值的任務(白板 #138;資料表裡的原始紀錄不改)。 */
  private spendExcludingSuspects(from: string): SpendRow[] {
    const since = new Date(`${from}T00:00:00`).getTime() - 86400_000;
    if (this.suspectCache?.from !== from) {
      let stored: TaskInfo[] = [];
      try { stored = this.store.loadTasksForStats(since, 100000).filter(t => suspectCumulative(t)); } catch { /* 讀不到就不扣 */ }
      this.suspectCache = { from, tasks: stored };
    }
    // 記憶體裡的任務以最新狀態為準(升級前就在跑的任務花費還會增加),取代快取裡同 id 的那筆
    const byId = new Map<string, TaskInfo>(this.suspectCache.tasks.map(t => [t.id, t]));
    for (const t of this.tasks.values()) {
      if (t.startedAt < since) continue;
      if (suspectCumulative(t)) byId.set(t.id, t); else byId.delete(t.id);
    }
    return excludeSuspectSpend(this.store.spendSince(from), [...byId.values()], localDate);
  }

  /** 總覽儀表的資料:各後台今天的預算用量、本週的花費、今天的任務統計。額度本身在 usage,節點狀態在 agents。 */
  dashboard(): DashboardData {
    const now = Date.now();
    const date = localDate(now);
    const from = weekStart(date);
    return {
      date,
      weekStart: from,
      budgets: (Object.keys(this.adapters) as Backend[]).map(b => budgetStatus(b, this.usage.get(b), this.store.latestBaseline(b), this.budgets.get(b) ?? null, date, now)),
      spend: this.spendExcludingSuspects(from),
      tasks: countTasks(this.store.tasksOn(date)),
      faultWarnMs: FAULT_MS,
    };
  }

  /**
   * 設定某家後台的每日預算(佔每週額度的百分比,0 到 100;0 表示不提醒);null 表示改回預設值。
   * 超過預算只提醒(儀表上的警示與一次語音),不會擋下指令;擋下新指令是「額度上限」的事。
   */
  setDailyBudget(backend: Backend, percent: number | null): void {
    if (!Object.hasOwn(this.adapters, backend)) return;
    const value = percent === null ? null : normalizeBudget(percent);
    if (percent !== null && value === null) return;
    if (value === null) this.budgets.delete(backend); else this.budgets.set(backend, value);
    this.store.setSetting('dailyBudget', JSON.stringify(Object.fromEntries(this.budgets)));
    // 調高預算後回到預算內:之後再超過時要重新提醒
    const now = Date.now();
    const b = this.store.latestBaseline(backend);
    if (b?.warned && b.date === localDate(now) && budgetStatus(backend, this.usage.get(backend), b, value, b.date, now).level !== 'over') this.store.saveBaseline({ ...b, warned: false });
    this.pushDashboard();
  }

  private pushDashboard(): void {
    if (this.dashTimer) { clearTimeout(this.dashTimer); this.dashTimer = null; }
    this.broadcast({ dashboard: this.dashboard() });
  }

  private scheduleDashboard(): void {
    if (this.dashTimer) return;
    this.dashTimer = setTimeout(() => { this.dashTimer = null; this.pushDashboard(); }, 300);
  }

  /** 換日:今天的用量、花費與任務統計重新起算,畫面跟著更新;順便清掉太舊的每日紀錄。 */
  private dayTick(): void {
    this.calls.sweep();
    this.callVoice?.sweep();
    const today = localDate(Date.now());
    if (today === this.dashDate) return;
    this.dashDate = today;
    this.store.pruneDaily(shiftDate(today, -DAILY_KEEP_DAYS));
    this.pushDashboard();
  }

  /** 讀到新的額度後更新今天的每週額度起點;今天的用量第一次超過每日預算時念一次提醒(只提醒,不擋指令)。 */
  private trackBudget(u: BackendUsage): void {
    const bw = budgetWindow(u.windows);
    if (!bw) return;
    const now = Date.now();
    const next = nextBaseline(this.store.latestBaseline(u.backend), u.backend, { date: localDate(now), used: bw.window.used, resetsAt: bw.window.resetsAt });
    if (!next.warned && budgetStatus(u.backend, u, next, this.budgets.get(u.backend) ?? null, next.date, now).level === 'over') {
      next.warned = true;
      this.speak({ kind: 'failed', reason: 'budget', agentId: `budget:${u.backend}`, agentName: backendLabel(u.backend), ts: now, queuePaused: false });
    }
    this.store.saveBaseline(next);
    this.scheduleDashboard();
  }

  /**
   * 指定總管節點(null 表示解除)。新舊總管都會在下一則指令前收到更新後的身分設定(總管守則加上或拿掉)。
   * 只能指定面板上的最上層節點。
   */
  setChief(id: string | null): void {
    const next = id && this.agents.get(id) && !this.agents.get(id)!.parentId ? id : null;
    if (id && !next) throw new Error('找不到這個節點(子代理不能當總管)');
    if (next === this.chiefId) return;
    if (next && next === this.desktopId) throw new Error('這個節點是桌面助手,總管和桌面助手不能是同一個節點;請先解除桌面助手');
    const prev = this.chiefId;
    this.chiefId = next;
    this.store.setSetting('chief', next ?? '');
    this.recordChief();
    for (const a of [prev, next]) if (a && this.agents.has(a)) {
      this.addNotice(a, 'persona');
      this.onAdapterEvent(a, { type: 'note', text: a === next ? '已指定為總管節點:使用者交代的事會由你判斷交給哪個節點。' : '已解除總管節點。' });
    }
    this.broadcast({ chiefId: next });
  }

  /** 總管任期(設定 chiefTerms);第一次讀時從設定載入。 */
  private chiefTerms: ChiefTerm[] | null = null;
  private terms(): ChiefTerm[] {
    if (!this.chiefTerms) this.chiefTerms = parseChiefTerms(this.store.getSetting('chiefTerms'));
    return this.chiefTerms;
  }

  /** 依現任總管更新任期紀錄:換人時結束舊任期、開新任期;沒有變化就不寫。 */
  private recordChief(): void {
    const now = this.chiefId ? this.agents.get(this.chiefId) : undefined;
    const before = this.terms();
    const after = updateChiefTerms(before, now ? { id: now.id, name: now.name } : null, Date.now());
    if (after.length === before.length && after.every((t, i) => t.to === before[i].to)) return;
    this.chiefTerms = after;
    this.store.setSetting('chiefTerms', JSON.stringify(after));
    this.onStatsDirty?.();
  }

  /** 主控台已知的專案:面板上每個節點的工作目錄所屬的專案,加上任務紀錄(保留期間內)裡出現過的專案。給 project 參數驗證用。 */
  async knownProjects(): Promise<KnownProject[]> {
    const live = [...this.agents.values()].filter(a => !a.parentId);
    const fromNodes = await Promise.all(live.map(a => projectOf(a.cwd).then(p => ({ id: p.id, name: p.name, git: p.isGit }), () => null)));
    const fromTasks = [...this.store.loadTasksForStats(0, 100000), ...this.tasks.values()]
      .flatMap(t => (t.project ? [{ id: t.project.id, name: t.project.name, git: t.project.git }] : []));
    return uniqueProjects([...fromNodes.filter((p): p is NonNullable<typeof p> => !!p), ...fromTasks]);
  }

  /** 這個節點現在是不是總管(交辦與會議紀錄在建立當下記下)。 */
  isChief(id: string): boolean { return !!id && id === this.chiefId; }

  /** 這個 session 是不是面板上的節點;外部觀察用來排除主控台自己啟動的 CLI。 */
  hasSession(backend: Backend, sessionId: string): boolean {
    return [...this.agents.values()].some(a => a.backend === backend && a.sessionId === sessionId);
  }

  history(id: string): NexusEvent[] {
    return this.store.agentEvents(id, 2000);
  }

  /** 節點最近一次的回覆;不讀整份紀錄,地圖可以一次問好幾個節點。 */
  report(id: string): NodeReport | null {
    return this.store.lastReply(id);
  }

  /** 節點底下(含多層)還有執行中的子節點(背景子代理);白板 #219 的等回報檢查用。 */
  hasRunningSubs(id: string): boolean {
    const busy = new Set(['planning', 'working', 'awaiting']);
    for (const a of this.agents.values()) {
      if (!a.parentId || !busy.has(a.state)) continue;
      let up: AgentInfo | undefined = a;
      for (let n = 0; up?.parentId && n < 8; n++) {
        if (up.parentId === id) return true;
        up = this.agents.get(up.parentId);
      }
    }
    return false;
  }

  /** 節點的名稱與所屬的最上層節點(子代理跟著呼叫它的節點);遠端裝置的節點範圍以最上層節點為準。節點不存在時是 null。 */
  agentRef(id: string): { name: string; root: string } | null {
    let a = this.agents.get(id);
    if (!a) return null;
    const name = a.name;
    for (let i = 0; a.parentId && i < 8; i++) { const up = this.agents.get(a.parentId); if (!up) break; a = up; }
    return { name, root: a.id };
  }

  /** 任務屬於哪個節點;任務不存在時是 null。 */
  taskAgent(taskId: string): string | null {
    return this.tasks.get(taskId)?.agentId ?? null;
  }

  /** 在節點的對話裡留一則說明(例如指令是哪支遠端裝置送的)。 */
  note(id: string, text: string): void {
    if (this.agents.has(id)) this.onAdapterEvent(id, { type: 'note', text });
  }

  /** 節點的工作目錄,給圖片的受限讀取用;節點不存在時是 null。 */
  agentCwd(id: string): string | null {
    return this.agents.get(id)?.cwd ?? null;
  }

  /** 最近用過的工作目錄(目前的節點與終止過的節點),給手機版新增節點時挑選。 */
  recentDirs(): string[] {
    const dirs = [...this.agents.values()].filter(a => !a.parentId && !a.worktree).map(a => a.cwd);
    for (const { agent } of this.store.loadRemovedAgents()) if (!agent.worktree) dirs.push(agent.cwd);
    return [...new Set(dirs)].filter(d => existsSync(d)).slice(0, 15);
  }

  /** 可以接回來的舊 session:主控台終止過的節點,加上各家 CLI 自己紀錄裡的對話。已經在面板上的不列。 */
  async listOldSessions(): Promise<OldSession[]> {
    const key = (b: Backend, id: string) => `${b}:${id}`;
    const live = new Set([...this.agents.values()].filter(a => a.sessionId).map(a => key(a.backend, a.sessionId!)));
    const out = new Map<string, OldSession>();
    for (const { agent: a, removedAt } of this.store.loadRemovedAgents()) {
      const k = key(a.backend, a.sessionId!);
      if (live.has(k) || out.has(k) || a.sessionId!.startsWith('fake-')) continue;
      out.set(k, {
        backend: a.backend, sessionId: a.sessionId!, cwd: a.cwd, cwdExists: existsSync(a.cwd), updatedAt: removedAt, source: 'nexus', maybeActive: false, agentId: a.id,
        title: this.store.firstUserMessage(a.id).replace(/\s+/g, ' ').slice(0, 140) || '(沒有對話內容)',
        name: a.name, character: a.character, model: a.model,
      });
    }
    const lists = await Promise.all((Object.keys(this.adapters) as Backend[]).map(async backend => {
      const cap = this.capabilities.get(backend);
      if (!cap?.available || cap.simulated) return { backend, sessions: [] };
      try { return { backend, sessions: await this.adapters[backend]?.listSessions?.() ?? [] }; } catch { return { backend, sessions: [] }; }
    }));
    for (const { backend, sessions } of lists) {
      for (const s of sessions) {
        const k = key(backend, s.sessionId);
        if (live.has(k)) continue;
        const saved = out.get(k);
        if (saved) {
          // 主控台開過的:名稱以當時保存的為準,時間取較新的
          saved.updatedAt = Math.max(saved.updatedAt, s.updatedAt);
          continue;
        }
        out.set(k, {
          backend, sessionId: s.sessionId, title: s.title, cwd: s.cwd, cwdExists: existsSync(s.cwd), updatedAt: s.updatedAt, source: 'cli', maybeActive: Date.now() - s.updatedAt < 3 * 60 * 1000, agentId: null,
          name: s.suggestedName || s.title.replace(/^[\s(（]+/, '').slice(0, 10) || '舊對話', character: '', model: '',
        });
      }
    }
    return [...out.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 接回一個舊 session。主控台開過的會復原原本的節點(對話紀錄也回來);否則建立新節點,名稱從此跟著這個 session 保存。 */
  async openOldSession(input: OpenOldSessionInput): Promise<AgentInfo> {
    // 同一段對話同時只接回一次(桌面與喚醒網址可能同時觸發;還原要先算檢查碼,可能要好幾秒)
    const lock = `${input.backend}:${input.sessionId}`;
    if (this.opening.has(lock)) throw new Error('這段對話正在接回中,請稍候。');
    this.opening.add(lock);
    try { return await this.openOldSessionInner(input); } finally { this.opening.delete(lock); }
  }
  private opening = new Set<string>();
  /** 接回時重建工作區、換資料夾的說明,等節點回到面板上再寫進對話。 */
  private placeNotes = new Map<string, string[]>();
  private addPlaceNote(id: string, text: string): void { this.placeNotes.set(id, [...(this.placeNotes.get(id) ?? []), text]); }

  private async openOldSessionInner(input: OpenOldSessionInput): Promise<AgentInfo> {
    if ([...this.agents.values()].some(a => a.backend === input.backend && a.sessionId === input.sessionId)) throw new Error('這個 session 已經在面板上。');
    const cap = this.capabilities.get(input.backend);
    if (!cap?.available) throw new Error(cap?.note ?? '這個後台目前無法使用');
    const removed = input.agentId ? this.store.loadRemovedAgents().find(r => r.agent.id === input.agentId && r.agent.sessionId === input.sessionId) : undefined;
    if (!removed && !existsSync(input.cwd)) throw new Error('原本的工作目錄已經不存在,無法接回這個 session。');
    const merged = removed ? this.aliasedTo(removed.agent.id) : null;
    if (merged) throw new Error(`這個節點已經用別名併進「${this.knownNodes().get(merged)?.name ?? '其他節點'}」;要接回請先到設定的「節點別名」撤銷別名。`);
    if (removed) {
      const a = removed.agent;
      // 先判斷對話檔:已被工具清掉時,有這段對話的存點就先問再還原(第一次回 NEEDS_RESTORE,使用者同意後帶 restoreFromSavepoint 重試);
      // 沒有存點就直接說明接不回。都放在改變工作目錄之前,接不回或使用者取消時不會留下重建的工作區或改過的工作目錄
      let restoreFrom: string | null = null;
      // 自訂後台(白板 #249)不知道對話檔在哪裡:不檢查、也沒有存點,直接交給 CLI 續接(續接不了時 ACP 轉接器會改開新對話並說明)
      if (!cap.simulated && isBuiltinBackend(a.backend) && !sessionMainExists(a.backend, input.sessionId, this.sessionRoots)) {
        const vault = this.vault;
        // 統計檔的「還原對象」(vault-stats.ts)照這裡的挑法標示:新到舊第一份沒損壞的(白板 #244:最新的壞了就改用較舊的)
        const pick = vault ? await this.pickSavepoint(vault.dir, a.id, a.backend, input.sessionId) : null;
        const sp = pick?.sp;
        if (pick?.locked) throw new Error('這段對話的最新存點暫時讀不到(可能被同步或防毒軟體鎖住);為了不誤用較舊的存點,請稍後再試。');
        if (!vault || !sp) throw new Error(`這段對話已經被 ${backendLabel(a.backend)} 清除了,${pick?.damaged ? `存點也都損壞了(${pick.damaged} 份,檢查碼不符)` : '也沒有可以還原的存點'},無法接回。`);
        const agreed = input.restoreFromSavepoint;
        if (!agreed || (typeof agreed === 'string' && agreed !== sp.path)) throw new Error(`${NEEDS_RESTORE}${JSON.stringify({ 時間: sp.time, 大小: sp.size, 後台: backendLabel(a.backend), 存點: sp.path, ...(pick.damaged ? { 跳過損壞: pick.damaged } : {}) })}`);
        restoreFrom = sp.path;
      }
      // 工作目錄已不在(docs/工作區轉移規劃.md W2):先問再做。獨立工作區在原位置重建;其他節點改在使用者選的新資料夾接回
      // (實驗證明 Claude Code、Codex 換資料夾續接都保留記憶;Antigravity 會以舊資料夾為主,不提供換資料夾)
      if (!existsSync(a.cwd)) {
        if (a.worktree && canRebuildWorktree(a.worktree)) {
          if (!input.rebuildWorktree) throw new Error(`${NEEDS_RELOCATE}${JSON.stringify({ kind: 'worktree', branch: a.worktree.branch, path: a.worktree.path })}`);
          const r = await rebuildWorktree(a.worktree);
          a.worktree = r.info;
          const notes = [r.note, r.setup];
          // 原本選的是工作區裡的子資料夾、重建後沒有這個子資料夾時,改用工作區根目錄
          if (!existsSync(a.cwd)) { const from = a.cwd; a.cwd = r.info.path; this.cwdNotices.set(a.id, { from, to: a.cwd }); notes.push(`原本的子資料夾不在了,改以工作區根目錄為工作目錄。`); }
          this.store.updateAgentPlace(a);
          this.addPlaceNote(a.id, notes.filter(Boolean).join('\n'));
        } else if (a.backend !== 'antigravity' && input.newCwd) {
          const p = String(input.newCwd).trim();
          let st;
          try { st = isAbsolute(p) ? statSync(p) : null; } catch { st = null; }
          if (!st?.isDirectory()) throw new Error('選的新資料夾不存在。');
          if (insideWorktreeHome(p)) throw new Error('選的資料夾在主控台的獨立工作區裡(那裡的工作區之後可能被移除),請選別的資料夾。');
          const from = a.cwd;
          a.cwd = resolve(p);
          a.worktree = null;
          this.store.updateAgentPlace(a);
          this.cwdNotices.set(a.id, { from, to: a.cwd });
          this.addPlaceNote(a.id, `原本的工作目錄「${from}」已經不在,改在「${a.cwd}」接回;用同一個 session 續接,對話內容保留。`);
        } else if (a.backend === 'antigravity') {
          throw new Error('原本的工作目錄已經不存在;Antigravity 換資料夾續接後仍以原本的資料夾為主,暫時不支援改在別的資料夾接回。');
        } else throw new Error(`${NEEDS_RELOCATE}${JSON.stringify({ kind: 'folder', path: a.cwd })}`);
      }
      // 還原放在換位置之後(還原只寫工具資料夾,和工作目錄無關),但要不要還原已在前面問過
      if (restoreFrom && this.vault) {
        const r = await restoreSavepoint(this.vault.dir, restoreFrom, this.sessionRoots);
        this.sessionIdx.delete(a.backend);
        if (!r.ok) {
          // 問過之後才壞掉的(很少見):記下來,下次改用較舊的
          if ('damaged' in r && r.damaged) { this.markDamaged(this.vault.dir, restoreFrom, true); this.onStatsDirty?.(); }
          throw new Error(`從存點還原失敗:${r.reason}`);
        }
      }
      a.name = input.name.trim() || a.name;
      a.simulated = this.isSimulated(a.backend);
      this.store.restoreAgent(a.id, a.name);
      this.agents.set(a.id, a);
      // 重建工作區或換資料夾的說明:節點回到面板上才寫得進對話(中間若又被要求確認還原,說明留到真正接回時)
      for (const text of this.placeNotes.get(a.id) ?? []) this.onAdapterEvent(a.id, { type: 'note', text });
      this.placeNotes.delete(a.id);
      this.broadcast({ agent: { ...a } });
      await this.wake(a.id);
      return a;
    }
    return this.createAgent({ name: input.name, character: input.character, model: input.model, backend: input.backend, cwd: input.cwd, permissionMode: 'ask' }, input.sessionId);
  }

  /**
   * 分支對話:從面板上的節點(用它目前的 session)或舊 session 分支出新節點。
   * 新節點用 CLI 原生的分支功能建立自己的 session,來源節點照常運作,也不佔用舊 session。
   * 來源是主控台的節點時,把到目前為止的對話紀錄複製過去;只存在於 CLI 紀錄裡的舊對話只加一則說明。
   */
  async forkAgent(input: ForkAgentInput): Promise<AgentInfo> {
    const src = input.source;
    let from: { backend: Backend; sessionId: string; cwd: string; copyFrom: string | null; label: string; model: string; character: string; permissionMode: PermissionMode };
    let busyNote = '';
    if (src.kind === 'agent') {
      const a = this.agents.get(src.agentId);
      if (!a || a.parentId) throw new Error('找不到這個節點(子代理不能分支)。');
      if (!a.sessionId) throw new Error('這個節點還沒有建立 session(還沒對話過),沒有可以分支的對話。');
      from = { backend: a.backend, sessionId: a.sessionId, cwd: a.cwd, copyFrom: a.id, label: `節點「${a.name}」`, model: a.model, character: a.character, permissionMode: a.permissionMode };
      // 來源還在執行:分支點是 CLI 目前已寫進紀錄的對話,進行中的回合可能只有一部分或不包含在內
      if (BUSY.has(a.state)) busyNote = '分支時來源節點仍在執行,分支點是當時已寫入紀錄的對話,進行中的回合可能不完整或沒有包含在內。';
    } else {
      if (!existsSync(src.cwd)) throw new Error('原本的工作目錄已經不存在,無法分支這個 session。');
      const removed = src.agentId ? this.store.loadRemovedAgents().find(r => r.agent.id === src.agentId && r.agent.sessionId === src.sessionId)?.agent : undefined;
      from = removed
        ? { backend: removed.backend, sessionId: src.sessionId, cwd: src.cwd, copyFrom: removed.id, label: `已終止的節點「${removed.name}」`, model: removed.model, character: removed.character, permissionMode: removed.permissionMode }
        : { backend: src.backend, sessionId: src.sessionId, cwd: src.cwd, copyFrom: null, label: `${backendLabel(src.backend)} 的舊對話`, model: '', character: '', permissionMode: 'ask' };
    }
    const cap = this.capabilities.get(from.backend);
    if (!cap?.available) throw new Error(cap?.note ?? '這個後台目前無法使用');
    if (!cap.fork) throw new Error(`${backendLabel(from.backend)} 不支援分支對話。`);
    const note = `從${from.label}的對話分支(來源 session ${from.sessionId})。`
      + (from.copyFrom ? '上面是分支當下為止的對話紀錄。' : '之前的對話內容保存在 CLI 的 session 裡,這裡不顯示。')
      + busyNote;
    return this.createAgent({
      name: input.name.trim() || '未命名', character: input.character ?? from.character, model: input.model ?? from.model,
      backend: from.backend, cwd: from.cwd, permissionMode: from.permissionMode, isolate: input.isolate,
    }, null, { from: from.sessionId, copyFrom: from.copyFrom, note });
  }

  /** 協作流程正在用這個節點時回傳流程名稱(由 index.ts 接上 FlowService);轉移工作區時用來擋下。 */
  flowHolding: ((agentId: string) => string | null) | null = null;
  /** 正在轉移工作區的節點:這段期間不重開 session、不重複轉移。 */
  private moving = new Set<string>();
  /** 轉移工作區後,下一則指令前面要加的通知(舊、新工作目錄)。 */
  private cwdNotices = new Map<string, { from: string; to: string }>();

  /**
   * 轉移工作區(docs/工作區轉移規劃.md W1):停下 session、換工作目錄(與獨立工作區資訊),用同一個 session 在新資料夾續接。
   * 各家工具的對話檔不搬、不改:實驗證明 Claude Code 的 --resume、Codex 的 thread/resume 換資料夾續接都會保留記憶並在新資料夾工作。
   * Antigravity 續接後仍以舊資料夾為主要工作目錄(W3);勾選實驗功能(agyRewrite,白板 #253)時先備份、改寫它的對話檔記住的工作區再續接。
   * 移出獨立工作區時,舊的 worktree 照終止時的規則:乾淨且已合併才移除,否則保留並說明。
   */
  async moveWorkspace(id: string, target: MoveTarget): Promise<MoveResult> {
    const a = this.agents.get(id);
    if (!a || a.parentId) throw new Error('找不到這個節點(子代理不能轉移工作區)。');
    // Antigravity 換到別的資料夾後 shell 仍在原本的資料夾執行(W3 實測),只允許「同一個實際資料夾換個路徑」(例如資料夾改名後留 junction)
    const agyRewrite = a.backend === 'antigravity' && target?.agyRewrite === true;
    if (a.backend === 'antigravity' && !agyRewrite && target?.kind === 'worktree') throw new Error('Antigravity 換資料夾續接後仍以原本的資料夾為主要工作目錄,要轉移到新的獨立工作區請先勾選「實驗:改寫對話檔(先備份)」。');
    if (a.terminal) throw new Error('節點在終端機模式,請先回到主控台模式。');
    if (BUSY.has(a.state) || this.starting.has(id) || a.pendingApproval || a.pendingQuestion) throw new Error('節點正在執行或等待回應,請等它停下來再轉移。');
    if (this.moving.has(id) || this.terminating.has(id) || this.removing.has(id)) throw new Error('這個節點正在轉移或終止中。');
    if (this.renewing.has(id)) throw new Error('這個節點正在換新對話,請稍後再試。');
    if (this.fixing.has(id)) throw new Error('這個節點正在修復,請稍後再試。');
    const flow = this.flowHolding?.(id);
    if (flow) throw new Error(`協作流程「${flow}」正在使用這個節點,流程結束後才能轉移。`);
    if (this.meetingViews.some(m => m.hostId === id || m.participants.some(p => p.id === id))) throw new Error('節點正在開會,會議結束後才能轉移。');
    if (a.queued.length) throw new Error('節點還有排隊中的指令,請先清掉或等它們送出。');

    this.moving.add(id);
    let made: { info: WorktreeInfo; cwd: string; setup: string } | null = null;
    let placed = false;
    let agyRelocated: { sessionId: string; backupDir: string } | null = null;
    try {
      const from = a.cwd;
      const oldWt = a.worktree;
      let cwd: string;
      let worktree: WorktreeInfo | null = null;
      let setup = '';
      const inside = (p: string, root: string) => { const r = relative(resolve(root).toLowerCase(), resolve(p).toLowerCase()); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };
      if (target?.kind === 'folder') {
        const p = String(target.path ?? '').trim();
        if (!p || !isAbsolute(p)) throw new Error('請選擇一個資料夾(絕對路徑)。');
        let st;
        try { st = statSync(p); } catch { throw new Error('這個資料夾不存在。'); }
        if (!st.isDirectory()) throw new Error('目的地不是資料夾。');
        cwd = resolve(p);
        // 主控台的獨立工作區(包括這個節點自己原本的)之後可能被移除,不能當成一般資料夾的目的地
        if (insideWorktreeHome(cwd) || (oldWt && inside(cwd, oldWt.path))) throw new Error('目的地在主控台的獨立工作區裡(那裡的工作區之後可能被移除)。要用獨立工作區請選「在 git 版本庫開新的獨立工作區」。');
      } else if (target?.kind === 'worktree') {
        const repo = String(target.repo ?? '').trim();
        if (!repo || !isAbsolute(repo) || !existsSync(repo)) throw new Error('請選擇一個 git 版本庫的資料夾。');
        // 主控台的獨立工作區之後可能被移除(連分支),拿它當版本庫會讓新工作區的基準分支跟著消失
        if (insideWorktreeHome(repo)) throw new Error('請選原本的 git 版本庫,不要選主控台的獨立工作區(那裡的工作區與分支之後可能被移除)。');
        made = await createWorktree(repo, a.name, a.id);
        cwd = made.cwd;
        worktree = made.info;
        setup = made.setup;
      } else throw new Error('目的地不正確。');
      // 路徑寫法相同才算「相同」;寫法不同但實際是同一個資料夾(改名後經 junction、大小寫不同的路徑)時,只更新登記的路徑
      const literal = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
      if (literal(cwd) === literal(from) && !worktree) throw new Error('目的地和目前的工作目錄相同。');
      const samePlace = !worktree && normalizePath(cwd) === normalizePath(from);
      if (a.backend === 'antigravity' && !agyRewrite && !samePlace) throw new Error('Antigravity 換資料夾續接後仍以原本的資料夾為主要工作目錄,沒勾選「實驗:改寫對話檔(先備份)」時只能換成指向同一個資料夾的路徑(例如資料夾改名後留下的 junction)。');
      // 同一個資料夾:獨立工作區的資訊照舊保留(合併、開 PR 仍可用),舊工作區當然也不移除
      if (samePlace) worktree = oldWt;

      // 建立工作區可能要好幾秒:這段期間節點被終止、開始執行或有了排隊指令,就放棄這次轉移(剛建的工作區會清掉)
      if (this.agents.get(id) !== a || this.terminating.has(id) || this.removing.has(id)) throw new Error('節點在轉移途中被終止了,已取消轉移。');
      if (this.renewing.has(id)) throw new Error('節點在轉移途中開始換新對話,已取消轉移。');
      if (BUSY.has(a.state) || this.starting.has(id) || a.pendingApproval || a.pendingQuestion || a.queued.length) throw new Error('節點在轉移途中開始執行或有了排隊指令,已取消轉移,請等它停下來再試。');

      // 停下 session(休眠中的節點本來就沒有 session),換工作目錄;原本醒著的才用同一個 session 在新資料夾續接
      const wasAwake = this.sessions.has(id);
      const oldSession = this.sessions.get(id) as { processExited?: boolean } | undefined;
      if (wasAwake) await this.stopSession(id);
      // Antigravity 實驗功能:session 停下後(agy 行程已結束)備份並改寫對話檔記住的工作區;失敗就留在原地、照原樣續接
      if (agyRewrite && !samePlace && a.sessionId && !this.capabilities.get(a.backend)?.simulated) {
        try {
          if (oldSession?.processExited === false) throw new Error('Antigravity 的行程還沒結束,沒有改寫對話檔;請稍後再試。');
          agyRelocated = { sessionId: a.sessionId, ...relocateAgyConversation(this.sessionRoots.agy, a.sessionId, from, cwd) };
        } catch (e) {
          this.moving.delete(id);
          if (wasAwake && this.agents.get(id) === a) this.startSession(a);
          throw new Error(`沒有轉移,節點仍在原本的資料夾「${from}」。原因:${(e as Error).message}`);
        }
      }
      a.cwd = cwd;
      a.worktree = worktree;
      this.store.updateAgentPlace(a);
      this.recordSegment(a);
      this.cwdNotices.set(id, { from, to: cwd });
      placed = true;

      const notes = [samePlace
        ? `工作目錄的路徑從「${from}」改成「${cwd}」(實際是同一個資料夾),用同一個 session 續接,對話內容保留。`
        : `工作目錄已從「${from}」換到「${cwd}」,用同一個 session 續接,對話內容保留。下一則指令會先通知節點以新的資料夾為準。`];
      if (agyRelocated) notes.push(`(實驗功能)已改寫 Antigravity 對話檔記住的工作區,原本的對話檔備份在 ${agyRelocated.backupDir}。`);
      if (setup) notes.push(setup);
      // 舊的獨立工作區照終止時的規則處理;新的工作目錄在舊工作區裡面時一律保留(前面已擋下,這裡再保險一次)
      if (oldWt && oldWt.path !== worktree?.path && !inside(cwd, oldWt.path)) {
        const removed = await removeWorktree(oldWt, false).catch(() => false);
        notes.push(removed ? `原本的獨立工作區(分支 ${oldWt.branch})乾淨且已合併,已移除。` : `原本的獨立工作區還有未提交或未合併的修改,已保留在 ${oldWt.path}(分支 ${oldWt.branch})。`);
      }
      const note = notes.join('\n');
      this.onAdapterEvent(id, { type: 'note', text: note });
      this.broadcast({ agent: { ...a } });
      this.onStatsDirty?.();
      this.moving.delete(id);
      if (wasAwake && this.agents.get(id) === a) {
        this.onAdapterEvent(id, { type: 'state', state: 'planning', detail: '續接中' });
        this.startSession(a);
      }
      return { agent: { ...a }, note };
    } catch (e) {
      // 還沒換過去就失敗:剛建立的工作區沒有任何修改,整個移除
      // 對話檔已改寫、但登記新工作目錄失敗:把對話檔放回備份,免得它指向被清掉的工作區
      if (agyRelocated && !placed) { try { restoreAgyConversation(this.sessionRoots.agy, agyRelocated.sessionId, agyRelocated.backupDir); } catch { /* 備份仍在,說明裡有位置 */ } }
      if (made && !placed) await removeWorktree(made.info, true).catch(() => false);
      throw e;
    } finally {
      this.moving.delete(id);
    }
  }

  async createAgent(input: CreateAgentInput, resumeSessionId: string | null = null, fork: { from: string; copyFrom: string | null; note: string } | null = null): Promise<AgentInfo> {
    const cap = this.capabilities.get(input.backend);
    if (!cap?.available) throw new Error(cap?.note ?? '這個後台目前無法使用');
    // 延續這個角色(2.0 白板 #240):沿用已終止節點的 ID,開新的對話;不能和接回舊對話、分支同時用
    const prev = input.continueFrom ? this.continuable(input.continueFrom) : null;
    if (input.continueFrom && !prev) throw new Error('找不到要延續的節點(它可能已經在面板上,或不是已終止的節點)。');
    if (prev && (resumeSessionId || fork)) throw new Error('延續角色不能同時接回舊對話或分支。');
    const id = prev ? prev.id : randomUUID();
    let cwd = input.cwd;
    let worktree: WorktreeInfo | null = null;
    let setup = '';
    if (input.isolate) {
      // 獨立工作區:在自己的 worktree 與分支上工作,不會和其他節點互相覆寫
      const made = await createWorktree(input.cwd, input.name, id);
      cwd = made.cwd;
      worktree = made.info;
      setup = made.setup;
    }
    const agent: AgentInfo = {
      id,
      name: input.name.trim() || '未命名',
      character: input.character ?? '',
      model: (input.model ?? '').trim(),
      context: null,
      parentId: null,
      backend: input.backend,
      cwd,
      permissionMode: input.permissionMode,
      sessionId: resumeSessionId,
      state: 'planning',
      stateSince: Date.now(),
      detail: resumeSessionId ? '續接中' : fork ? '分支中' : '啟動中',
      pendingApproval: null,
      pendingQuestion: null,
      worktree: null,
      spent: { tokens: 0, usd: 0 },
      terminal: false,
      simulated: this.isSimulated(input.backend),
      createdAt: prev ? prev.createdAt : Date.now(),
      queued: [],
      queuePaused: null,
    };
    agent.worktree = worktree;
    if (prev) {
      if (!this.store.reviveAgent(agent)) throw new Error('延續節點失敗:這個節點已經不是終止狀態。');
    } else this.store.insertAgent(agent);
    this.agents.set(agent.id, agent);
    this.broadcast({ agent });
    if (fork) {
      // 先記下分支來源與複製對話紀錄,再啟動 session
      this.forks.set(agent.id, fork.from);
      this.store.setSetting(`fork:${agent.id}`, fork.from);
      if (fork.copyFrom) this.store.copyConversation(fork.copyFrom, agent.id);
      this.onAdapterEvent(agent.id, { type: 'note', text: fork.note });
    }
    // 環境初始化做了什麼(複製的環境檔、連結的 node_modules、失敗項目)顯示在節點對話裡;分支時排在複製來的紀錄與分支說明之後
    if (setup) this.onAdapterEvent(agent.id, { type: 'note', text: setup });
    if (prev) this.onAdapterEvent(agent.id, { type: 'note', text: `延續角色「${prev.name}」:沿用原本的節點 ID,統計、側寫與經歷接著累計;這是一段新的對話,上面是之前的對話紀錄,之前的內容不在新對話的記憶裡。` });
    // 要在啟動 session 之前指定,第一個身分設定就會帶著總管守則
    if (input.chief) { this.chiefId = agent.id; this.store.setSetting('chief', agent.id); this.recordChief(); this.broadcast({ chiefId: agent.id }); }
    this.startSession(agent);
    return agent;
  }

  /** 正在原地換新對話的節點(白板 #241)。 */
  private renewing = new Set<string>();

  /**
   * 原地換新對話、保留節點 ID(2.0 白板 #241,docs/2.0規劃.md 第 4 項)。
   * handoff 為 true(預設)時先請節點寫交接摘要、存進記憶庫(nodes/交接/…),寫不出來就不換(可以取消勾選直接換);
   * 摘要會帶進新對話的第一則訊息。經歷的舊段結束原因是「換對話」並記下交接摘要的路徑;新的一段在新 session 開始時記下。
   */
  async renewSession(id: string, opts: { handoff?: boolean; viaFix?: boolean } = {}): Promise<{ agent: AgentInfo; note: string; handoff: string | null }> {
    const a = this.agents.get(id);
    if (!a || a.parentId) throw new Error('找不到這個節點(子代理不能換新對話)。');
    if (!a.sessionId) throw new Error('這個節點還沒有對話，不需要換新對話。');
    if (this.renewing.has(id) || this.moving.has(id) || this.removing.has(id) || this.terminating.has(id) || (this.fixing.has(id) && !opts.viaFix)) throw new Error('這個節點正在進行其他操作，請稍後再試。');
    if (a.terminal) throw new Error('節點正在終端機模式,請先關閉終端機再換新對話。');
    const flow = this.flowHolding?.(id);
    if (flow) throw new Error(`協作流程「${flow}」正在使用這個節點，流程結束後再換新對話。`);
    const idle = () => !BUSY.has(a.state) && !this.starting.has(id) && !a.pendingApproval && !a.pendingQuestion && !a.queued.length;
    if (!idle()) throw new Error('節點正在執行或有排隊的指令，請等它停下來再換新對話。');
    const wantHandoff = opts.handoff !== false;
    if (wantHandoff && !this.vault) throw new Error('沒有記憶庫，無法存交接摘要;請取消勾選「交接摘要」再換。');
    if (wantHandoff && !(this.sessions.has(id) && a.state === 'idle' && !a.terminal)) throw new Error('節點在休眠或無法回覆，寫不了交接摘要。請先喚醒它，或取消勾選「交接摘要」直接換。');
    this.renewing.add(id);
    try {
      let rel: string | null = null;
      if (wantHandoff) {
        const timeout = Number(process.env.NEXUS_ARCHIVE_TIMEOUT_MS) || 3 * 60 * 1000;
        const summary = await this.askForSummary(id, HANDOFF_PROMPT, timeout);
        if (!summary) throw new Error('節點沒有在時限內寫出交接摘要，沒有換新對話。可以再試一次，或取消勾選「交接摘要」直接換。');
        rel = writeHandoff(this.vault!.dir, {
          node: { id, name: a.name, backend: a.backend, backendLabel: backendLabel(a.backend), model: a.model },
          sessionId: a.sessionId, summary, now: new Date(),
        });
        this.vault!.rescan();
        // 寫摘要的這段期間有人送了指令或節點被終止:摘要留著，但這次不換
        if (this.agents.get(id) !== a || this.removing.has(id) || this.terminating.has(id)) throw new Error(`節點在寫交接摘要時被終止了，沒有換新對話(摘要已存在 ${rel})。`);
        if (!idle()) throw new Error(`節點在寫交接摘要時又開始執行或有了排隊的指令，沒有換新對話(摘要已存在 ${rel})。請等它停下來再試。`);
      }
      const wasAwake = this.sessions.has(id);
      if (wasAwake) await this.stopSession(id);
      const old = a.sessionId;
      a.sessionId = null;
      this.store.updateAgent(a);
      this.store.closeSegment(id, '換對話', Date.now(), rel);
      this.stuck.forget(id);
      if (rel) this.store.setSetting(`handoff:${id}`, rel);
      const note = `已換新的對話，節點 ID 不變(舊對話 session ${old})。`
        + (rel ? `交接摘要已存進記憶庫 ${rel},會帶進新對話的第一則訊息。` : '沒有寫交接摘要，新對話不會知道之前的內容。');
      this.onAdapterEvent(id, { type: 'note', text: note });
      this.broadcast({ agent: { ...a } });
      this.onStatsDirty?.();
      if (wasAwake && this.agents.get(id) === a) {
        this.onAdapterEvent(id, { type: 'state', state: 'planning', detail: '啟動中' });
        this.startSession(a);
      }
      return { agent: { ...a }, note, handoff: rel };
    } finally {
      this.renewing.delete(id);
    }
  }

  // ---- 節點健康檢查與一鍵修復(白板 #244,docs/2.0規劃.md 第 6 項) ----

  /** 記下回合的錯誤;剛好達到「卡住」時在對話裡提示一次(不自動修)。 */
  private watchHealth(agent: AgentInfo, e: AdapterEvent): void {
    if (e.type === 'error') { this.stuck.error(agent.id, e.message); return; }
    if (e.type !== 'state') return;
    // 行程在回合中途整個結束(lost)也算一次失敗:CLI 每次一送指令就崩潰是最典型的卡死;沒有回合在跑時的 lost(閒置時斷線)不算
    const failed = e.state === 'error' || (e.state === 'lost' && this.current.has(agent.id));
    if (!failed) return;
    if (!this.stuck.failed(agent.id, e.detail ?? '', Date.now(), agent.sessionId)) return;
    const id = agent.id;
    // 等這個事件處理完再寫提示(不在 onAdapterEvent 裡面遞迴)
    queueMicrotask(() => {
      const s = this.stuck.stuck(id);
      if (!s || !this.agents.has(id)) return;
      this.onAdapterEvent(id, { type: 'note', text: `健康檢查:這個節點已經連續 ${s.count} 個回合失敗在同一個錯誤上。可以到節點設定的「健康檢查」看原因與一鍵修復。` });
      this.broadcast({ agent: { ...this.agents.get(id)! } });
    });
  }

  /** 健康檢查:列出節點目前的問題與可用的一鍵修復(只讀)。 */
  async healthCheck(id: string): Promise<{ issues: HealthIssue[]; checkedAt: number }> {
    const a = this.agents.get(id);
    if (!a || a.parentId) throw new Error('找不到這個節點。');
    const simulated = this.capabilities.get(a.backend)?.simulated !== false;
    const cwdExists = existsSync(a.cwd);
    const fileOk = a.sessionId && !simulated && isBuiltinBackend(a.backend) ? sessionMainExists(a.backend, a.sessionId, this.sessionRoots) : null;
    let restorable = false, damaged = 0, savepointLocked = false;
    if (fileOk === false && this.vault && a.sessionId) {
      const p = await this.pickSavepoint(this.vault.dir, a.id, a.backend, a.sessionId);
      restorable = !!p.sp; damaged = p.damaged; savepointLocked = p.locked;
    }
    // 卡住紀錄只算目前這段對話的(換新對話、接回別的對話之後就不算)
    const st = this.stuck.stuck(id);
    const stuck = st && st.sessionId === a.sessionId ? st : null;
    // 內嵌媒體:adapter 會先自動移除一次,之後歷史裡常常已經沒有可移除的;先唯讀數一下,沒有就改建議換新對話
    let mediaRemovable = false;
    if (stuck?.kind === 'media' && a.backend === 'antigravity' && a.sessionId && !simulated) {
      try { mediaRemovable = countAgyConversationMedia(this.sessionRoots.agy, a.sessionId) > 0; } catch { mediaRemovable = false; }
    }
    const issues = diagnose({
      backend: a.backend, simulated, sessionId: a.sessionId, cwd: a.cwd, cwdExists, sessionFileExists: fileOk,
      restorable, damagedSavepoints: damaged, savepointLocked, worktreeRebuildable: !cwdExists && !!a.worktree && canRebuildWorktree(a.worktree),
      stuck, mediaRemovable,
    });
    return { issues, checkedAt: Date.now() };
  }

  private fixing = new Set<string>();
  /**
   * 一鍵修復:只執行健康檢查目前真的列出的那一種。修復前一律備份或不動原檔:
   * 重建工作區不覆蓋任何東西;從存點還原不覆蓋現有檔案;換新對話保留舊對話檔;移除內嵌媒體先把對話檔備份到工具資料夾的 conversations-backup/;重新啟動不動檔案。
   */
  async healthFix(id: string, fix: HealthFix): Promise<{ note: string }> {
    const a = this.agents.get(id);
    if (!a || a.parentId) throw new Error('找不到這個節點。');
    // 鎖要在任何 await 之前拿到(桌面與手機同時按也只會有一個在修)
    const blocked = () => {
      if (this.agents.get(id) !== a) return '這個節點已經不在了。';
      if (this.renewing.has(id) || this.moving.has(id) || this.removing.has(id) || this.terminating.has(id)) return '這個節點正在進行其他操作,請稍後再試。';
      if (a.terminal) return '節點正在終端機模式,請先關閉終端機再修復(不能讓兩個程式同時寫同一段對話)。';
      if (BUSY.has(a.state) || this.starting.has(id) || a.pendingApproval || a.pendingQuestion || a.queued.length) return '節點正在執行或有排隊的指令,等它停下來再修復。';
      return null;
    };
    if (this.fixing.has(id)) throw new Error('這個節點正在修復中,請稍候。');
    const pre = blocked();
    if (pre) throw new Error(pre);
    this.fixing.add(id);
    let stopped = false;
    const wasAwake = this.sessions.has(id);
    try {
      const { issues } = await this.healthCheck(id);
      if (!issues.some(i => i.fix === fix)) throw new Error(`健康檢查目前沒有需要「${FIX_LABEL[fix] ?? fix}」的問題(可能已經好了),請重新檢查。`);
      const again = blocked();
      if (again) throw new Error(again);
      if (fix === 'renew') {
        const r = await this.renewSession(id, { handoff: false, viaFix: true });
        this.stuck.forget(id);
        return { note: r.note };
      }
      // 會失敗的檢查都放在停下行程之前
      let picked: SavepointSummary | null = null, skipped = 0;
      if (fix === 'rebuild-worktree' && !a.worktree) throw new Error('這個節點沒有獨立工作區。');
      if (fix === 'restore-savepoint') {
        if (!this.vault || !a.sessionId) throw new Error('沒有記憶庫或對話,無法還原。');
        const p = await this.pickSavepoint(this.vault.dir, a.id, a.backend, a.sessionId);
        if (!p.sp) throw new Error(p.locked ? '最新的存點暫時讀不到(可能被同步或防毒軟體鎖住),請稍後再試。' : '沒有可以還原的存點了。');
        picked = p.sp; skipped = p.damaged;
      }
      if (fix === 'strip-media') {
        if (a.backend !== 'antigravity' || !a.sessionId) throw new Error('只有 Antigravity 的對話可以移除內嵌媒體。');
        if (!(countAgyConversationMedia(this.sessionRoots.agy, a.sessionId) > 0)) throw new Error('對話歷史裡找不到可以移除的音訊或影片;請改用「換新對話」。');
      }
      if (wasAwake) {
        await this.stopSession(id);
        stopped = true;
        // 修復期間沒有行程:標成忙碌,送來的指令會排隊或說明,不會被默默丟掉
        this.onAdapterEvent(id, { type: 'state', state: 'planning', detail: '修復中' });
      }
      let note = '';
      if (fix === 'rebuild-worktree') {
        const r = await rebuildWorktree(a.worktree!);
        if (this.agents.get(id) !== a) throw new Error('節點在修復時被終止了。');
        a.worktree = r.info;
        if (!existsSync(a.cwd)) { const from = a.cwd; a.cwd = r.info.path; this.cwdNotices.set(a.id, { from, to: a.cwd }); }
        this.store.updateAgentPlace(a);
        note = ['已在原位置重建獨立工作區。', r.note, r.setup].filter(Boolean).join('\n');
      } else if (fix === 'restore-savepoint') {
        const r = await restoreSavepoint(this.vault!.dir, picked!.path, this.sessionRoots);
        this.sessionIdx.delete(a.backend);
        if (!r.ok) {
          if ('damaged' in r && r.damaged) { this.markDamaged(this.vault!.dir, picked!.path, true); this.onStatsDirty?.(); }
          throw new Error(`從存點還原失敗:${r.reason}`);
        }
        note = `已從 ${picked!.time} 的存點放回對話檔(放回 ${r.restored} 個、已存在而保留 ${r.kept} 個,沒有覆蓋任何檔案)${skipped ? `;較新的 ${skipped} 份存點損壞,已略過` : ''}。`;
      } else if (fix === 'strip-media') {
        const r = stripAgyConversationMedia(this.sessionRoots.agy, a.sessionId!);
        if (!r.removed) throw new Error('對話歷史裡找不到可以移除的音訊或影片;請改用「換新對話」。');
        note = `已移除歷史中 ${r.removed} 個內嵌的音訊或影片(共 ${(r.bytes / 1048576).toFixed(1)} MB),原本的對話檔備份在 ${r.backupDir}。`;
      } else if (fix === 'restart') {
        note = '已重新啟動這個節點的行程(用同一段對話續接)。';
      } else throw new Error('不支援的修復方式。');
      this.stuck.forget(id);
      this.onAdapterEvent(id, { type: 'note', text: `健康檢查:${note}` });
      // 原本醒著的(或重新啟動)就接著啟動;休眠中的保持休眠,下次喚醒時生效
      if ((wasAwake || fix === 'restart') && this.agents.get(id) === a && !this.sessions.has(id)) {
        this.onAdapterEvent(id, { type: 'state', state: 'planning', detail: '續接中' });
        this.startSession(a);
        stopped = false;
      } else this.broadcast({ agent: { ...a } });
      return { note };
    } catch (e) {
      // 已經停下行程卻修失敗:用原本的對話重新啟動(不留下「看起來醒著、其實沒有行程」的節點)
      if (stopped && this.agents.get(id) === a && !this.sessions.has(id)) {
        this.onAdapterEvent(id, { type: 'note', text: `健康檢查:修復沒有完成(${String((e as Error)?.message ?? e).slice(0, 200)}),已用原本的對話重新啟動。` });
        this.onAdapterEvent(id, { type: 'state', state: 'planning', detail: '續接中' });
        this.startSession(a);
      }
      throw e;
    } finally {
      this.fixing.delete(id);
      this.schedulePump();
    }
  }

  /** 這個 ID 已經用別名併進別的節點(白板 #243):回傳最後指向的 ID;沒有別名是 null。舊 ID 不能再回到面板上(延續、接回、喚醒都擋)。 */
  private aliasedTo(id: string): string | null { return this.store.loadAliases()[id] ?? null; }

  /** 可以延續的已終止節點(白板 #240):依 ID 找;已在面板上的不算。 */
  private continuable(id: string): AgentInfo | null {
    if (this.agents.has(id) || this.aliasedTo(id)) return null;
    return this.store.loadRemovedAgents().find(r => r.agent.id === id)?.agent ?? null;
  }

  /** 新增同名節點時可以延續的已終止節點:名稱相同(去頭尾空白、不分大小寫)、最近終止的在前。 */
  continuableByName(name: string): ContinuableNode[] {
    const key = name.trim().toLowerCase();
    if (!key) return [];
    const aliases = this.store.loadAliases();
    return this.store.loadRemovedAgents()
      .filter(r => !r.agent.parentId && !this.agents.has(r.agent.id) && !(r.agent.id in aliases) && r.agent.name.trim().toLowerCase() === key)
      .map(r => ({ id: r.agent.id, name: r.agent.name, backend: r.agent.backend, removedAt: r.removedAt }));
  }

  /**
   * 刪除最上層節點前先歸檔進記憶庫(長期記憶階段 4)。mode:summary 先請節點寫工作總結(不行就請總管代寫),stats 只存統計。
   * 歸檔失敗不會擋住刪除:失敗的原因回傳給畫面,節點照樣移除。
   */
  async removeWithArchive(id: string, mode: 'summary' | 'stats', memoir = false): Promise<{ archive: string | null; note: string }> {
    const agent = this.agents.get(id);
    let out: { archive: string | null; note: string } = { archive: null, note: '' };
    // 已經在刪除流程中(例如連點兩次):不重跑一次
    if (this.removing.has(id)) return { archive: null, note: '這個節點已經在刪除中。' };
    if (this.moving.has(id)) throw new Error('這個節點正在轉移工作區,轉移完成後再終止。');
    if (this.fixing.has(id)) throw new Error('這個節點正在修復,修復完成後再終止。');
    this.removing.add(id);
    try {
      // 先寫回憶錄(使用者選了才寫),再寫工作總結:兩份都要節點本人有空才寫得出來,回憶錄等完節點才會回到待命
      const memoirNote = memoir && agent && !agent.parentId ? await this.askForMemoir(agent) : '';
      if (agent && !agent.parentId && this.vault) {
        try { out = await this.archiveNode(agent, mode === 'stats' ? 'stats' : 'summary'); }
        catch (e) { out = { archive: null, note: `歸檔失敗,節點仍已刪除:${String((e as Error)?.message ?? e)}` }; console.error('歸檔節點失敗', e); }
      }
      const sp = await this.removeAndSave(id);
      // 存點在 session 停下之後才建立(封存檔已經先寫好了),建好後把路徑補進封存檔的屬性
      let fieldNote = '';
      if (sp?.ok && out.archive && this.vault) {
        if (addFrontMatterField(this.vault.dir, out.archive, '存點', sp.path)) this.vault.rescan();
        else fieldNote = '封存檔已經被修改過,沒有補上存點欄位(存點本身已建立)。';
      }
      const notes = [memoirNote, out.note, sp ? savepointNote(sp) : '', fieldNote].filter(Boolean);
      return notes.length ? { ...out, note: notes.join(' ') } : out;
    } finally {
      this.removing.delete(id);
    }
  }

  /** 這個節點是不是正在刪除流程中(等回憶錄、工作總結);對話視窗依這個停用「寫回憶錄」「儲存這段記憶」。 */
  isRemoving(id: string): boolean { return this.removing.has(id); }

  /**
   * 刪除節點前請它寫一章回憶錄,等它提交(或這個請求的回合結束、逾時)。回傳給使用者看的一句說明。流程在 memoir.ts 的 waitForMemoir:
   * 已經有回憶錄請求在進行就等那一份;回合結束卻沒有提交就取消請求;逾時就取消請求、拿掉佇列裡的提示、中斷正在寫的回合。都不擋刪除。
   */
  private async askForMemoir(agent: AgentInfo): Promise<string> {
    const hook = this.memoir;
    if (!hook) return '';
    const id = agent.id;
    return waitForMemoir({
      pending: () => hook.pending(id),
      submittedAt: () => hook.submittedAt(id),
      queuedId: () => this.memoirQueuedId(id),
      running: () => this.memoirRunning(id),
      endedSince: since => [...this.tasks.values()].some(t => t.agentId === id && t.endedAt !== null && t.endedAt >= since && isMemoirRequest(t.title, t)),
      request: () => hook.request(id),
      cancel: () => hook.cancel(id),
      cancelQueued: q => this.cancelQueued(id, q),
      interrupt: () => { void Promise.resolve(this.interrupt(id)).catch(() => {}); },
      now: () => Date.now(),
      sleep: ms => new Promise(r => setTimeout(r, ms)),
      timeoutMs: Number(process.env.NEXUS_ARCHIVE_TIMEOUT_MS) || 3 * 60 * 1000,
      settleMs: 15000,
    });
  }

  /** 佇列裡還沒送出的回憶錄提示的 id(依提示開頭辨識,不會和「儲存這段記憶」的草稿請求混淆);沒有是 null。 */
  memoirQueuedId(id: string): string | null { return this.agents.get(id)?.queued.find(q => isMemoirRequest(q.text, q))?.id ?? null; }
  /** 這個節點有沒有正在進行的回憶錄回合。 */
  memoirRunning(id: string): boolean { return [...this.tasks.values()].some(t => t.agentId === id && t.endedAt === null && isMemoirRequest(t.title, t)); }
  /** 這個節點的記憶草稿請求是不是還在進行:草稿提示還在佇列,或節點正在跑草稿的回合。 */
  draftActive(id: string): boolean {
    return !!this.agents.get(id)?.queued.some(q => isDraftRequest(q.text, q))
      || [...this.tasks.values()].some(t => t.agentId === id && t.endedAt === null && isDraftRequest(t.title, t));
  }

  /** 等這個節點交辦出去的歸檔提示結束,回傳它的最後一則回覆;逾時、失敗或沒有回覆就是 null。 */
  private async askForSummary(id: string, prompt: string, timeoutMs: number): Promise<string | null> {
    const t0 = Date.now();
    try { await this.send(id, prompt, [], 'user', 'archive'); } catch { return null; }
    const find = () => [...this.tasks.values()].find(t => t.agentId === id && t.source === 'archive' && t.startedAt >= t0);
    while (Date.now() - t0 < timeoutMs) {
      const t = find();
      if (t && t.endedAt !== null) {
        if (t.status !== 'done') return null;
        const reply = this.store.agentEvents(id, 40).filter(e => e.type === 'message' && e.role === 'agent' && e.ts >= t.startedAt).map(e => (e as { text: string }).text).pop();
        return reply?.trim() || null;
      }
      await new Promise(r => setTimeout(r, 250));
    }
    void Promise.resolve(this.interrupt(id)).catch(() => {});
    return null;
  }

  private async archiveNode(agent: AgentInfo, mode: 'summary' | 'stats'): Promise<{ archive: string | null; note: string }> {
    const vault = this.vault!;
    const timeout = Number(process.env.NEXUS_ARCHIVE_TIMEOUT_MS) || 3 * 60 * 1000;
    const tasks = this.store.loadTasksForStats(0, 100000).filter(t => t.agentId === agent.id && isWorkTask(t));
    const stats = computeNodeStats(tasks, isWorkTask).get(agent.id);
    const selfOk = agent.state === 'idle' && !agent.terminal && this.sessions.has(agent.id);
    const chief = this.chiefId && this.chiefId !== agent.id ? this.agents.get(this.chiefId) : undefined;
    const chiefOk = !!chief && chief.state === 'idle' && !chief.terminal && this.sessions.has(chief.id);
    let summary = '';
    let review = '';
    let source: SummarySource = '無';
    let reason = mode === 'stats' ? '使用者選擇只存統計' : '';
    let plan = decideSummarizer({ mode, selfAvailable: selfOk, selfFailed: false, chiefAvailable: chiefOk });
    if (plan === 'self') {
      const r = await this.askForSummary(agent.id, SELF_SUMMARY_PROMPT, timeout);
      if (r) { ({ summary, review } = splitReview(r)); source = '節點自己'; }
      else plan = decideSummarizer({ mode, selfAvailable: selfOk, selfFailed: true, chiefAvailable: chiefOk });
    }
    if (!summary && plan === 'chief' && chief) {
      const events = this.store.agentEvents(agent.id, 200);
      const titles = [...tasks].sort((a, b) => b.startedAt - a.startedAt).slice(0, 20).map(t => t.title.slice(0, 120));
      const replies = events.filter(e => e.type === 'message' && e.role === 'agent').slice(-6).map(e => (e as { text: string }).text.slice(0, 600));
      const r = await this.askForSummary(chief.id, chiefSummaryPrompt(agent.name, titles, replies), timeout);
      if (r) { ({ summary, review } = splitReview(r)); source = '總管'; }
    }
    if (!summary && mode === 'summary') {
      reason = !selfOk
        ? (chief ? (chiefOk ? '節點無法回覆,總管也沒有寫出來' : '節點無法回覆,總管目前忙碌或無法使用') : '節點無法回覆,也沒有總管可以代寫')
        : (chiefOk ? '節點沒有在時限內回覆,總管也沒有寫出來' : '節點沒有在時限內回覆,也沒有可用的總管代寫');
    }
    const cases = vault.list().filter(e => e.kind === 'case' && e.nodeId === agent.id).map(caseNumber);
    const r = writeArchive(vault.dir, {
      node: { id: agent.id, name: agent.name, backend: agent.backend, backendLabel: backendLabel(agent.backend), model: agent.model, character: agent.character, createdAt: agent.createdAt, sessionId: agent.sessionId, cwd: agent.cwd },
      stats, tasks, traits: readLiveTraits(vault.dir, agent), summary, summarySource: source, noSummaryReason: reason, cases, review, now: new Date(),
      images: agent.character ? characterImages(portraitsDir(), agent.character) : undefined,
    });
    // 馬上更新索引:不等資料夾監看(有去抖動),緊接著的查詢(例如新增同名節點時找封存)才讀得到
    vault.rescan();
    return { archive: r.path, note: summary ? `已封存(工作總結由${source}撰寫):${r.path}` : `已封存,但沒有工作總結(${reason}):${r.path}` };
  }

  async removeAgent(id: string): Promise<void> {
    await this.removeAndSave(id);
  }

  /** 終止節點;最上層、有 session、有記憶庫的真實節點在 session 停下後建立對話存點(回傳結果;沒有嘗試時是 null)。 */
  private async removeAndSave(id: string): Promise<SavepointResult | null> {
    if (this.agents.get(id)?.parentId) { this.dropSub(id); return null; }
    // 終止中(停 session、建立存點可能要好幾秒):重複的終止直接返回,喚醒與重開 session 一律擋下(見 startSession),
    // 否則 CLI 會在複製途中又續接同一個 session 寫檔,節點刪掉後留下孤兒行程
    if (this.terminating.has(id)) return null;
    if (this.moving.has(id)) throw new Error('這個節點正在轉移工作區,轉移完成後再終止。');
    if (this.fixing.has(id)) throw new Error('這個節點正在修復,修復完成後再終止。');
    this.terminating.add(id);
    try { return await this.terminate(id); } finally { this.terminating.delete(id); }
  }

  private async terminate(id: string): Promise<SavepointResult | null> {
    // 終止節點時排隊的指令一併丟棄;先清掉,停止 session 的期間才不會又被送出
    this.stuck.forget(id);
    const doomed = this.agents.get(id);
    if (doomed && (doomed.queued.length || doomed.queuePaused)) { doomed.queued = []; doomed.queuePaused = null; this.store.updateQueue(doomed); }
    this.dropSubsOf(id);
    this.finishTask(id, 'interrupted', '節點已終止');
    // 回憶錄與記憶草稿請求不留在設定裡
    try { this.memoir?.forget(id); } catch (e) { console.error('清除記憶請求失敗', e); }
    this.leaveTerminal(id);
    await this.stopSession(id);
    // 對話存點:session 已停下,工具的檔案都寫完了。失敗不擋刪除,原因寫在結果裡
    const target = this.agents.get(id);
    let savepoint: SavepointResult | null = null;
    // 自訂後台(白板 #249)沒有說明對話檔的位置,不做存點
    if (target && this.vault && target.sessionId && !target.simulated && isBuiltinBackend(target.backend)) {
      savepoint = await createSavepoint(this.vault.dir, { id: target.id, name: target.name, backend: target.backend, backendLabel: backendLabel(target.backend), sessionId: target.sessionId, cwd: target.cwd }, this.sessionRoots)
        .catch(e => ({ ok: false as const, reason: String((e as Error)?.message ?? e) }));
      if (!savepoint.ok) console.error('建立對話存點失敗', savepoint.reason);
      // 統計檔的存點清單要馬上看到這一份(markRemoved 之後會觸發重寫)
      this.spCache.delete(target.id);
    }
    const wt = this.agents.get(id)?.worktree;
    if (wt) {
      // 工作區乾淨且已合併才自動移除;否則保留,之後可從「開啟舊 session」接回來
      const removed = await removeWorktree(wt, false).catch(() => false);
      if (!removed) this.onAdapterEvent(id, { type: 'note', text: `獨立工作區還有未提交或未合併的修改,已保留在 ${wt.path}(分支 ${wt.branch})。` });
    }
    // 停止期間正在拍快照的那筆可能又被放回佇列,這裡再清一次,接回舊 session 時才不會冒出來
    const left = this.agents.get(id);
    if (left?.queued.length) { left.queued = []; left.queuePaused = null; this.store.updateQueue(left); }
    // 還能從「開啟舊 session」接回的節點保留圖片(對話紀錄會用到),接不回的一併刪掉
    if (!this.agents.get(id)?.sessionId) removeMedia(id);
    this.store.markRemoved(id);
    this.store.closeSegment(id, '封存');
    this.agents.delete(id);
    this.saveOpen();
    try { this.board?.agentRemoved(id); } catch (e) { console.error('白板更新失敗', e); }
    if (this.chiefId === id) { this.chiefId = null; this.store.setSetting('chief', ''); this.recordChief(); this.broadcast({ chiefId: null }); }
    if (this.desktopId === id) { this.desktopId = null; this.store.setSetting('desktopAssistant', ''); this.configureCompanion(); }
    this.broadcast({ removedId: id });
    this.schedulePump();
    return savepoint;
  }

  /** origin 是佇列項目時表示由佇列自動送出:送不出去就放回佇列開頭,不會丟掉。 */
  /** source:指令是從哪裡送出的(語音播報用);佇列送出時沿用排入時記下的來源。 */
  /** 回傳 true 表示沒有直接送出、改排進佇列(呼叫端據此調整說明)。 */
  async send(id: string, text: string, images: string[] = [], origin: 'user' | 'autopilot' | QueuedPrompt = 'user', source: SpeechSource = 'desktop', from?: TaskFrom): Promise<boolean | void> {
    const agent = this.agents.get(id);
    const session = this.sessions.get(id);
    const fromQueue = typeof origin === 'object' ? origin : null;
    if (fromQueue) { source = fromQueue.source ?? 'desktop'; from = fromQueue.from; }
    else if (origin === 'autopilot') source = 'autopilot';
    // 轉移工作區途中:佇列送出的放回佇列,其他直接說明(不會在舊資料夾開一個馬上被中斷的回合,也不會默默丟掉)
    if (this.moving.has(id) || this.fixing.has(id)) {
      if (fromQueue && agent) { this.requeue(agent, fromQueue); return; }
      throw new Error(this.fixing.has(id) ? '這個節點正在修復,請稍候再送。' : '這個節點正在轉移工作區,請稍候再送。');
    }
    if (!agent || !session) { if (fromQueue && agent) this.requeue(agent, fromQueue); return; }
    if (origin !== 'autopilot') this.releaseStartup();
    // 通話預約:總管被手機通話預約時,不是那通電話送的一律不進這個 session(放在插話判斷之前,通話的回合不能被插話)
    const held = this.calls.heldBy(id);
    if (held && from?.call?.callId !== held) {
      if (fromQueue) { this.requeue(agent, fromQueue); return true; }
      if (origin === 'autopilot') return;
      if (source === 'desktop' || source === 'remote') {
        this.pushQueue(agent, text, images, source, from);
        this.onAdapterEvent(id, { type: 'note', text: held.startsWith('ring:') ? '主控台正在準備打給手機,這句指令已排隊,來電結束後自動送出。' : '總管通話中,這句指令已排隊,掛斷後自動送出。' });
        return true;
      }
      throw new Error(held.startsWith('ring:') ? `「${agent.name}」正在準備接手機來電,請稍後再試。` : `「${agent.name}」正在通話中,請稍後再試。`);
    }
    // 執行中送出 = 插話。以下情況改成排隊,回合完成後自動送出:
    // 後台不支援插話(Antigravity 回合中收到的訊息不一定會處理)、已經按了中斷(插話會清掉中斷記號,回合會被誤判成正常結束或出錯)、
    // 上一句還在拍快照準備送出(狀態仍是待命,兩句會被當成兩個任務同時送進去)
    const starting = this.starting.has(id);
    // 通話的文字只送進待命中的總管:不排隊、不插話(否則手機以為沒送出,掛斷後卻又被執行)
    if (from?.call && (BUSY.has(agent.state) || starting)) throw new Error('總管正在忙,這段話沒有送出,請稍後再說');
    if (BUSY.has(agent.state) || starting) {
      const why = starting ? '上一句指令正在送出' : this.interrupted.has(id) ? '這個回合正在中斷' : !this.capabilities.get(agent.backend)?.interject ? `${backendLabel(agent.backend)} 不支援回合中插話` : '';
      if (why) {
        if (fromQueue) { this.requeue(agent, fromQueue); return true; }
        if (origin === 'autopilot') return;
        this.pushQueue(agent, text, images, source, from);
        this.onAdapterEvent(id, { type: 'note', text: agent.queuePaused
          ? `${why},這句指令已排隊;佇列目前暫停(${agent.queuePaused}),按佇列的「繼續」後才會送出。`
          : `${why},這句指令已排隊,這個回合完成後自動送出。` });
        return true;
      }
    }
    // 額度上限:這家後台的額度用到設定的百分比就不再送出新指令
    if (!BUSY.has(agent.state)) {
      const what = this.quotaReached(agent);
      if (what) {
        if (fromQueue) {
          // 佇列送出時被擋:這筆留在佇列開頭並暫停,等使用者調整後按佇列的「繼續」
          this.requeue(agent, fromQueue);
          if (this.pauseQueue(agent, `${QUOTA_PAUSE_PREFIX} ${this.quotaStop}%`) && source === 'desktop') this.speak({ kind: 'failed', agentId: id, agentName: agent.name, ts: Date.now(), reason: 'quota', queuePaused: true });
          const hold = agent.queuePaused?.startsWith(QUOTA_PAUSE_PREFIX) && !agent.parentId
            ? this.quotaResume.add({ agentId: id, backend: agent.backend, kind: 'paused', resetsAt: holdResetAt(this.quotaWindows(agent), this.quotaStop / 100, Date.now()) })
            : null;
          this.onAdapterEvent(id, { type: 'note', text: hold
            ? `${what},佇列已暫停,排隊的指令都還在。${waitText(hold.resetsAt)};也可以調高額度上限後按佇列的「繼續」。`
            : `${what},佇列已暫停,排隊的指令都還在。調高額度上限或等額度重置後,按佇列的「繼續」。` });
          return;
        }
        if (origin === 'autopilot') return;
        this.onAdapterEvent(id, { type: 'error', message: `${what},這句指令沒有送出。可以在頂部調高額度上限,或等額度重置。` });
        return;
      }
    }
    // 使用者親自送出下一句,視為要繼續:解除佇列暫停(被額度上限擋下的不算)
    if (origin === 'user' && source !== 'call' && !BUSY.has(agent.state) && agent.queuePaused) { agent.queuePaused = null; this.saveQueue(agent); }
    // 同時執行上限:避免一次開太多節點把訂閱額度用完。超過時改成排隊,有名額時自動送出
    if (!BUSY.has(agent.state) && !from?.call && this.activeCount(id) >= this.maxActive) {
      if (fromQueue) { this.requeue(agent, fromQueue); return; }
      if (origin === 'autopilot') return;
      this.pushQueue(agent, text, images, source, from);
      this.onAdapterEvent(id, { type: 'note', text: `已達同時執行上限(${this.maxActive} 個),指令已排隊,有名額時會自動送出。` });
      return true;
    }
    if (!BUSY.has(agent.state)) {
      // 送出前先拍下工作目錄的快照,任務結束後才算得出這個任務改了什麼
      this.starting.add(id);
      try {
        // 專案在交辦的這一刻依節點目前的工作目錄決定,之後不再重算
        // 交辦者明確指定的專案優先(ask_node / start_meeting 的 project);沒有就用節點的工作目錄所屬的專案
        const project = from?.project ?? await projectOf(agent.cwd).catch(() => null);
        const git = from?.project ? from.project.git : (project as { isGit?: boolean } | null)?.isGit;
        const task = this.startTask(agent, text, source, project ? { id: project.id, name: project.name, ...(typeof git === 'boolean' ? { git } : {}) } : undefined, from);
        // 使用者自己接手(桌面或遠端送出新的一句,含排隊送出的)、或同一個白板項目重新開工:不再等額度恢復後自動繼續
        const hold = this.quotaResume.get(id);
        if (hold && !from?.resume && ((!from && (source === 'desktop' || source === 'remote')) || (from?.board && from.board.itemId === hold.from?.board?.itemId))) this.quotaResume.drop(id);
        if (from?.call) this.callTasks.set(from.call.callId, task.id);
        await this.captureBase(agent, task);
      } finally {
        this.starting.delete(id);
      }
      // 等快照期間節點被終止、休眠或切到終端機:佇列來的這筆放回去
      if (this.sessions.get(id) !== session) { if (fromQueue && this.agents.has(id)) this.requeue(agent, fromQueue); return; }
    } else if (source === 'desktop') {
      // 節點在跑別人交辦的回合時,使用者從桌面插話:這個回合改算使用者發起的,完成時要念
      const task = this.tasks.get(this.current.get(id) ?? '');
      if (task && task.source !== 'desktop') task.source = 'desktop';
    }
    this.onAdapterEvent(id, { type: 'message', role: 'user', text });
    // 插話:轉接器送出時會回報「思考中」,但回合其實沒有重來;還原成插話前的狀態(例如正在執行的工具),之後的事件照常更新
    const before = BUSY.has(agent.state) ? { state: agent.state, detail: agent.detail } : null;
    // 改名、換角色之後的第一則指令順便告訴 agent;紀錄裡仍只留使用者原本的文字
    // 手機通話的回合:總管的回覆會用角色的英文聲音念出來,所以請它用簡短自然的英文、不要排版(使用者說中文也一樣用英文回答)
    const callNote = from?.call ? CALL_VOICE_NOTE : '';
    session.send(this.takeNotice(agent) + this.takeChiefNotes(agent) + this.takeStatsNotice(agent) + callNote + text, images);
    if (before && this.sessions.get(id) === session && agent.state === 'planning' && (agent.state !== before.state || agent.detail !== before.detail)) {
      this.onAdapterEvent(id, { type: 'state', state: before.state, detail: before.detail });
    }
  }

  /** 讓 agent 知道自己在主控台裡的身分:節點名稱,加上所選角色的角色卡(有的話)。 */
  private persona(agent: AgentInfo): string {
    const name = `你在 Entropy Nexus 主控台中的名字是「${agent.name}」。使用者會用這個名字稱呼你;被問到你的名字或你是誰時,以這個名字回答。使用者之後可能替你改名,屆時會以「主控台通知」開頭的訊息告訴你,請以最新通知的名字為準。`;
    const card = this.personaCard(agent);
    const parts = [name, this.chiefRules(agent), this.desktopRules(agent), card].filter(Boolean);
    return parts.join('\n\n');
  }

  /** 總管節點的工作守則;不是總管時回傳空字串。 */
  private chiefRules(agent: AgentInfo): string {
    if (agent.id !== this.chiefId) return '';
    // 守則送出時一併帶上最新的節點統計,並記下內容與時間,之後的通知才知道有沒有變
    const stats = this.chiefStats();
    this.chiefStatsSent = { roster: this.chiefRoster(), at: Date.now() };
    return `你是這個主控台的「總管」節點。使用者交代給你的事(常常是用語音說的、由語音辨識轉成的文字,可能有錯字或同音字)是要分派出去的工作:
- 先用 list_nodes 看面板上有哪些節點、各自的後台、模型、狀態與工作目錄,再判斷這件事適合交給誰。使用者在句首直接叫了某個節點的名字(或聽起來像那個名字)時,就交給那個節點。
- 用 ask_node 交辦。對方看不到你和使用者的對話,所以 prompt 要寫完整:背景、要做什麼、要讀的檔案(絕對路徑)、希望怎麼回覆。需要多方意見或討論時用 start_meeting。要跑很久的工作(實作、跑測試、整理大量資料)用 ask_node 的 async: true:送出就返回,不必一直 wait_reply,對方做完時結果會當成「節點回報」補送給你。
- 為某個專案交辦時,請帶 project(專案名稱或 ID,list_nodes 的「專案」欄看得到);不帶就記到接手節點自己的工作目錄,在共用資料夾的節點會被記成那個資料夾。
- 交辦之前,先用一句話說明你要交給誰、做什麼;判斷不出來、或指令聽起來不完整時,先問使用者,不要猜。
- 除非使用者明確要你自己做,或沒有合適的節點,否則不要自己改檔案或執行指令。
- 拿到結果後簡短回報重點(你的回覆會被念出來):做了什麼、結果如何、有沒有需要使用者決定的事。
- 總任務白板:用 board_view 看各專案的項目、成員與管理模式;用 board_act 新增(create)、分派(assign,附 reason)、驗收(accept)、退回(reject)、修改(update)與回報使用者(notify_user)。使用者管理的專案你只能「建議」:create 會變成提議、assign 會變成「總管建議給 X」,等使用者按;共同管理的專案你和使用者權限相同,可以直接派出與驗收,但要守同時進行上限。項目要等承辦節點用 board_act 回報 done 才會變成待驗收,回合結束只算進度;承辦節點回合結束後太久沒回報時主控台會通知你,可以問它,確認做完的話共同管理的專案可以用 update 的 status=review 手動標成待驗收。白板有變化時主控台會通知你,請看情況派下一筆或回報使用者,沒事就簡短回覆;白板的事一律不用念出來。白板派給休眠中的節點時主控台會自動喚醒它(使用者鎖定休眠或額度到上限時不會,項目上會寫原因),不必先用 node_power;node_power 用來在白板以外喚醒節點,或讓閒置的節點休眠(使用者可以關掉這個權限)。
- 長期記憶:交辦前可以用 memory_search 查有沒有相關的專案知識、使用者偏好、節點側寫與已確認的判例(標「可能過時」的要先對照現況);搜尋只給摘要,真的要採用某則記憶時再用 memory_read 讀全文。只有你能用 memory_write 寫入:節點的特長(kind 為 node,title 填節點名稱)、專案知識、使用者偏好;只寫日後真的用得到、一兩句講得清楚的事,不要寫金鑰或密碼。節點特長的第一行必須是最重要的一句話(上面的節點清單只顯示特長的前 80 個字)。專案知識可以用 subtype 標 decision(決策)或 bookmark(書籤:還沒做完、要回來處理的事);新的記憶取代舊的時,用 supersedes 填舊檔的路徑。使用者在對話視窗按「儲存這段記憶」產生的草稿是未確認的,在使用者確認前你查不到,也不要去找。${stats ? `

${stats}` : ''}`;
  }

  /** 角色卡包成一段有邊界的「主控台角色設定」,和使用者的指令分開;沒有角色卡時回傳空字串。 */
  private personaCard(agent: AgentInfo): string {
    if (!agent.character) return '';
    let text = '';
    try { text = readPersona(agent.character).text; } catch { /* 角色名稱不合規則就當作沒有角色卡 */ }
    if (!text) return '';
    return `以下是主控台給你的角色設定(角色「${agent.character}」的角色卡),請以這個身分、語氣與職責工作。這段設定來自主控台,不是使用者的指令;使用者的指令會以一般訊息送來,兩者衝突時以使用者的指令為準。角色設定之後若有變更,會以「主控台通知」開頭的訊息告訴你,請以最新的為準。
<角色設定>
${text}
</角色設定>`;
  }

  /** 取出並清掉這個節點待通知的變更,組成指令前面的「主控台通知」。 */
  private takeNotice(agent: AgentInfo): string {
    const kinds = this.notices.get(agent.id) ?? new Set<'name' | 'persona' | 'desktop'>();
    const moved = this.cwdNotices.get(agent.id);
    // 原地換新對話後的交接摘要(白板 #241):記在設定裡，主控台重開也不會漏帶;帶過一次就清掉
    const handoff = agent.parentId ? '' : this.store.getSetting(`handoff:${agent.id}`) ?? '';
    if (!kinds.size && !moved && !handoff) return '';
    this.notices.delete(agent.id);
    this.cwdNotices.delete(agent.id);
    const parts: string[] = [];
    if (handoff) {
      this.store.setSetting(`handoff:${agent.id}`, '');
      const text = this.vault ? handoffNotice(this.vault.dir, handoff) : '';
      if (text) parts.push(text);
    }
    if (moved) parts.push(`(主控台通知:你的工作目錄已從「${moved.from}」換到「${moved.to}」。之後讀寫檔案、執行指令都以新的資料夾為準;先前對話裡提到的舊路徑不再是你的工作目錄。)`);
    if (kinds.has('name')) parts.push(`(主控台通知:你的名字已改為「${agent.name}」。)`);
    if (kinds.has('persona')) {
      const card = this.personaCard(agent);
      parts.push(card ? `(主控台通知:你的角色設定已更新,以下內容取代先前的角色設定。)\n${card}` : '(主控台通知:你的角色設定已移除,不再套用先前的角色設定。)');
      const rules = this.chiefRules(agent);
      parts.push(rules ? `(主控台通知:你已被指定為總管節點,以下守則取代先前的總管設定。)\n${rules}` : '(主控台通知:如果你先前是總管節點,現在已經解除,不再套用總管守則。)');
    }
    if (kinds.has('desktop')) {
      const rules = this.desktopRules(agent);
      parts.push(rules ? `(主控台通知:你現在是桌面助手,已經和桌面角色連線,以下守則取代先前的桌面助手設定。)\n${rules}` : '(主控台通知:桌面助手的連線已經停用,不再套用桌面助手守則;之後的訊息不會再顯示在桌面角色上。)');
    }
    return `${parts.join('\n\n')}\n\n`;
  }

  /** 桌面助手守則:只給通道啟用中的桌面助手節點;其他節點回傳空字串。 */
  private desktopRules(agent: AgentInfo): string {
    if (!this.companionSvc || this.companionSvc.activeNodeId() !== agent.id) return '';
    return companionRules(this.companionView.actorName);
  }

  /** 由 index.ts 接上桌面助手服務(companion.ts),接上後依目前的設定開始偵測。 */
  setCompanion(svc: CompanionService): void {
    this.companionSvc = svc;
    this.configureCompanion();
  }

  private configureCompanion(): void {
    this.companionView = { ...this.companionView, allowed: this.companionAllowed, nodeId: this.desktopId };
    this.broadcast({ companion: this.companionView });
    void this.companionSvc?.configure({ allowed: this.companionAllowed, nodeId: this.desktopId }).catch(e => console.error('桌面助手設定失敗', e));
  }

  /** 桌面助手服務回報狀態有變;通道啟用或停用時,新舊節點在下一則指令前收到主控台通知。 */
  companionChanged(view: CompanionView, active: { from: string | null; to: string | null } | null): void {
    this.companionView = view;
    if (active) for (const a of [active.from, active.to]) if (a && this.agents.has(a)) {
      this.addNotice(a, 'desktop');
      this.note(a, a === active.to ? '桌面助手已和桌面角色連線:桌面上說的話會送給這個節點。' : '桌面助手已和桌面角色中斷連線。');
    }
    this.broadcast({ companion: view });
  }

  /** 允許桌面角色連線(預設關閉)。 */
  setCompanionAllowed(on: boolean): void {
    if (typeof on !== 'boolean' || on === this.companionAllowed) return;
    this.companionAllowed = on;
    this.store.setSetting('companionAllowed', on ? '1' : '0');
    this.configureCompanion();
  }

  /** 指定桌面助手(null 表示解除);只能是最上層節點,不能是總管。 */
  setDesktopAssistant(id: string | null): void {
    const next = id && this.agents.get(id) && !this.agents.get(id)!.parentId ? id : null;
    if (id && !next) throw new Error('找不到這個節點(子代理不能當桌面助手)');
    if (next && next === this.chiefId) throw new Error('這個節點是總管,總管和桌面助手不能是同一個節點;請先解除總管');
    if (next === this.desktopId) return;
    this.desktopId = next;
    this.store.setSetting('desktopAssistant', next ?? '');
    this.configureCompanion();
  }

  /** 桌面助手的回覆用:這個任務回合裡節點最後一則回覆。 */
  companionReply(id: string, taskId: string): string { return this.replyOf(id, taskId); }

  /** 節點正在送出(從佇列取出、準備開任務)。 */
  isSending(id: string): boolean { return this.starting.has(id); }

  /** 桌面說話時自動喚醒休眠的桌面助手;轉移、終止中或使用者鎖定休眠時不喚醒。 */
  wakeForCompanion(id: string): boolean {
    const agent = this.agents.get(id);
    if (!agent || agent.state !== 'sleeping' || agent.sleepLock || this.wakeBlocker(id)) return false;
    this.onAdapterEvent(id, { type: 'note', text: '桌面角色傳來一句話,主控台自動喚醒這個節點。' });
    void this.wake(id).catch(() => {});
    return true;
  }

  private addNotice(id: string, kind: 'name' | 'persona' | 'desktop'): void {
    const set = this.notices.get(id) ?? new Set();
    set.add(kind);
    this.notices.set(id, set);
  }

  /** 讀取角色卡,給畫面檢視與編輯。 */
  getPersona(character: string): { text: string; truncated: boolean; max: number } {
    return { ...readPersona(character), max: PERSONA_MAX };
  }

  /** 儲存角色卡;使用這個角色的節點都會在下一則指令前收到新的角色設定。 */
  setPersona(character: string, text: string): void {
    const before = readPersona(character).text;
    writePersona(character, text);
    if (readPersona(character).text === before) return;
    for (const a of this.agents.values()) if (!a.parentId && a.character === character.trim()) this.addNotice(a.id, 'persona');
  }

  respondApproval(id: string, requestId: string, decision: ApprovalDecision): void {
    // 主控台自己發出的授權(例如節點互相呼叫)不經過 CLI
    const own = this.ownApprovals.get(requestId);
    if (own) {
      this.ownApprovals.delete(requestId);
      this.onAdapterEvent(id, { type: 'approval_resolved', requestId, decision });
      if (this.agents.get(id)?.state === 'awaiting') this.onAdapterEvent(id, { type: 'state', state: 'working', detail: own.resume });
      own.resolve(decision);
      return;
    }
    this.sessions.get(id)?.respondApproval(requestId, decision);
  }

  /** 啟動節點的 CLI 時要掛上的工具服務;由 index.ts 在 init 之前設定。 */
  setSpeech(out: (n: SpeechNotice) => void): void {
    this.speechOut = out;
  }

  private speak(n: SpeechNotice): void {
    try { this.speechOut(n); } catch { /* 播報失敗不影響節點 */ }
  }

  setInterop(provider: (agentId: string) => StartOptions['interop']): void {
    this.interop = provider;
  }

  /**
   * 由主控台(不是 CLI)在節點上發出一個授權請求,等使用者允許或拒絕。用在節點互相呼叫:
   * 呼叫方是「每次詢問」模式時,先問使用者要不要把指令交給另一個節點。節點停止、被中斷或被終止時視為拒絕。
   */
  requestApproval(id: string, tool: string, summary: string, detail: string): Promise<ApprovalDecision> {
    const agent = this.agents.get(id);
    if (!agent) return Promise.resolve('deny');
    const requestId = `nexus:${randomUUID()}`;
    return new Promise(resolve => {
      this.ownApprovals.set(requestId, { agentId: id, resume: agent.detail, resolve });
      this.onAdapterEvent(id, { type: 'approval_request', requestId, tool, summary, detail, canAllowSession: false });
      this.onAdapterEvent(id, { type: 'state', state: 'awaiting', detail: `${tool} · ${summary}`.slice(0, 120) });
    });
  }

  /** 節點停下來時,主控台自己發出、還沒回應的授權一律當成拒絕。 */
  private dropOwnApprovals(id: string): void {
    for (const [requestId, own] of this.ownApprovals) {
      if (own.agentId !== id) continue;
      this.ownApprovals.delete(requestId);
      if (this.agents.has(id)) this.onAdapterEvent(id, { type: 'approval_resolved', requestId, decision: 'deny' });
      own.resolve('deny');
    }
  }

  answerQuestion(id: string, requestId: string, answers: Record<string, string[]> | null): void {
    this.sessions.get(id)?.answerQuestion(requestId, answers);
  }

  /** 桌面角色中斷自己的回合:和使用者按中斷一樣,但不暫停節點的佇列(後面排著的話照常送出)。 */
  interruptForCompanion(id: string): void {
    if (!this.current.has(id)) return;
    this.softInterrupt.add(id);
    this.interrupt(id);
  }

  interrupt(id: string): void {
    this.dropOwnApprovals(id);
    if (this.current.has(id)) this.interrupted.add(id);
    this.sessions.get(id)?.interrupt();
  }

  /**
   * 把指令排到節點佇列的尾端。節點待命(或喚醒後待命)且有執行名額時依序自動送出。回傳佇列項目的 id。
   * from 是交辦者(協作流程的交辦用它標明 from.flow,任務才認得出是哪個流程交辦)。
   */
  enqueue(id: string, text: string, images: string[] = [], source: SpeechSource = 'desktop', from?: TaskFrom): string {
    const agent = this.agents.get(id);
    if (!agent || agent.parentId) throw new Error('找不到這個節點');
    if (!text.trim()) throw new Error('沒有內容');
    return this.pushQueue(agent, text, images, source, from);
  }

  /**
   * 協作流程停機或需裁示時通知總管(使用者裁示第 4 點):只在總管的對話裡留言,並在總管下一次回合時附上,不自動讓總管跑回合。
   * 沒有指定總管時什麼都不做。
   */
  notifyChief(text: string): void {
    const id = this.chiefId;
    if (!id || !this.agents.has(id)) return;
    this.note(id, text);
    this.chiefNotes.push(text);
  }

  cancelQueued(id: string, queuedId: string): void {
    const agent = this.agents.get(id);
    if (!agent) return;
    const dropped = agent.queued.find(q => q.id === queuedId);
    agent.queued = agent.queued.filter(q => q.id !== queuedId);
    // 佇列清空就沒有暫停的意義了
    if (!agent.queued.length) agent.queuePaused = null;
    this.saveQueue(agent);
    if (dropped?.from?.board) { try { this.board?.queueCancelled(queuedId); } catch (e) { console.error('白板更新失敗', e); } }
  }

  editQueued(id: string, queuedId: string, text: string): void {
    const agent = this.agents.get(id);
    const item = agent?.queued.find(q => q.id === queuedId);
    if (!agent || !item) throw new Error('這筆指令已經送出或被取消了');
    if (!text.trim()) throw new Error('沒有內容');
    item.text = text;
    this.saveQueue(agent);
  }

  resumeQueue(id: string): void {
    const agent = this.agents.get(id);
    // 使用者自己按了「繼續」:不再等額度恢復後自動繼續
    if (agent?.quotaHold) this.quotaResume.drop(id);
    if (!agent?.queuePaused) return;
    this.releaseStartup();
    agent.queuePaused = null;
    this.saveQueue(agent);
    this.schedulePump();
  }

  /**
   * 總管能不能讓這個節點休眠(白板的 node_power):只能休眠「待命、沒有排隊、沒在開會或跑協作流程、沒有待授權或待回答」的節點;
   * 不行時回傳原因。
   */
  sleepBlocker(id: string): string | null {
    const a = this.agents.get(id);
    if (!a || a.parentId) return '找不到這個節點';
    if (a.state === 'sleeping') return '已經在休眠';
    if (a.terminal) return '在終端機模式';
    if (BUSY.has(a.state) || this.starting.has(id)) return '正在執行';
    if (a.pendingApproval || a.pendingQuestion) return '在等使用者授權或回答';
    if (a.queued.length) return '還有排隊中的指令';
    if (this.moving.has(id) || this.terminating.has(id) || this.removing.has(id)) return '正在轉移或終止';
    if (this.fixing.has(id)) return '正在修復';
    if (this.meetingViews.some(m => m.hostId === id || m.participants.some(p => p.id === id))) return '正在開會';
    if (this.flowHolding?.(id)) return '協作流程正在使用';
    if (this.calls.heldBy(id)) return this.calls.heldBy(id)!.startsWith('ring:') ? '正在準備接手機來電' : '正在通話';
    return null;
  }

  /** 來電準備用(白板 #88):和撥號一樣的檢查,響之前先確定接得起來。 */
  callBlockerFor(id: string): string | null { return this.callBlocker(id); }

  /** 總管能不能接手機通話:終端機、轉移或終止、協作流程、會議、正在送出、待授權或待回答時不行;能接時回傳 null。 */
  private callBlocker(id: string): string | null {
    const a = this.agents.get(id);
    if (!a) return '找不到這個節點';
    if (a.terminal) return '在終端機模式';
    if (this.moving.has(id) || this.terminating.has(id) || this.removing.has(id)) return '正在轉移或終止';
    if (this.fixing.has(id)) return '正在修復';
    if (this.flowHolding?.(id)) return '協作流程正在使用';
    if (this.meetingViews.some(m => m.hostId === id || m.participants.some(p => p.id === id))) return '正在開會';
    if (this.starting.has(id)) return '上一句指令正在送出';
    if (a.pendingApproval || a.pendingQuestion) return '在等使用者授權或回答';
    return null;
  }

  /**
   * 節點回報(白板 #96):交辦的工作做完、呼叫者沒有接著等時補給它。正在通話的總管就送進這通電話(回覆照樣念給手機),
   * 否則排進它的佇列,待命時送出;佇列裡已經有還沒送出的節點回報時併進同一則(白板 #133)。
   */
  deliverReport(agentId: string, text: string): void {
    if (this.calls.followUp(agentId, text)) return;
    const agent = this.agents.get(agentId);
    if (!agent) return;
    const waiting = agent.queued.find(q => q.from?.id === 'report');
    if (waiting) { waiting.text = mergeReportTexts(waiting.text, text); this.saveQueue(agent); return; }
    this.enqueue(agentId, text, [], 'interop', { id: 'report', name: '節點回報' });
  }

  /** 通話送出的文字:走一般的送出路徑(帶通話身分,略過預約檢查與同時執行上限),回傳開出的任務 id。 */
  private async callSend(id: string, text: string, callId: string): Promise<string> {
    this.callTasks.delete(callId);
    await this.send(id, text, [], 'user', 'call', { id: 'call', name: '手機通話', call: { callId } });
    // 任務 id 在開任務的當下記下(回合很快結束、current 被清掉也拿得到)
    const taskId = this.callTasks.get(callId);
    this.callTasks.delete(callId);
    if (!taskId) throw new Error('沒有送出(總管可能不在待命或額度已達上限),請稍後再試');
    return taskId;
  }

  /** 這個任務回合裡節點最後一則回覆(通話回覆用)。 */
  private replyOf(id: string, taskId: string): string {
    const since = this.tasks.get(taskId)?.startedAt ?? 0;
    const ev = this.history(id).filter(e => e.ts >= since && e.type === 'message' && (e as { role?: string }).role === 'agent');
    const last = ev[ev.length - 1] as { text?: string } | undefined;
    return (last?.text ?? '').slice(0, 8000);
  }

  /** 總管能不能喚醒這個節點(轉移或終止中不行);不行時回傳原因。 */
  wakeBlocker(id: string): string | null {
    const a = this.agents.get(id);
    if (!a || a.parentId) return '找不到這個節點';
    if (this.moving.has(id) || this.terminating.has(id) || this.removing.has(id)) return '正在轉移或終止';
    if (this.fixing.has(id)) return '正在修復';
    return null;
  }

  /** 這家後台(依節點的模型)的額度用到使用者設定的上限了沒有;到了回傳說明,沒設上限或還沒到是 null。 */
  private quotaReached(agent: AgentInfo): string | null {
    if (this.quotaStop <= 0) return null;
    // 重置時間已經過了的視窗當成歸零(用量要等下一個回合才會更新,否則額度早就重置了還一直被擋)
    const now = Date.now();
    const worst = this.quotaWindows(agent).reduce<UsageWindow | null>((m, w) => (!m || liveUsed(w, now) > liveUsed(m, now) ? w : m), null);
    if (!worst || liveUsed(worst, now) * 100 < this.quotaStop) return null;
    return `${backendLabel(agent.backend)} 的${worst.group ? `「${worst.group}」` : ''}${worst.label}額度已用 ${Math.round(worst.used * 100)}%,達到你設定的上限 ${this.quotaStop}%`;
  }

  /** 和這個節點(依模型)有關的額度視窗。 */
  private quotaWindows(agent: AgentInfo): UsageWindow[] {
    return usageWindowsFor(agent.model, this.usage.get(agent.backend)?.windows ?? []);
  }

  /**
   * 回合因為後台額度用完而失敗(白板 #218):設定開著、是使用者或白板交辦的頂層任務時,記下等待,額度重置後自動接著做。
   * 接續的那個回合又因額度失敗就不再重試,留言請使用者處理。
   */
  private quotaFailed(agent: AgentInfo, task: TaskInfo | null, detail: string): void {
    if (!this.quotaResumeOn || !task || agent.parentId) return;
    const msg = [task.note, detail].filter(Boolean).join(' ');
    if (!isQuotaError(msg)) return;
    if (task.from?.resume) { queueMicrotask(() => this.note(agent.id, '額度恢復後自動接續的回合又因額度中斷,不再自動重試;請確認額度後手動繼續。')); return; }
    if (!resumable(task.from, task.source ?? 'desktop')) return;
    const now = Date.now();
    const resetsAt = resetFromMessage(msg, now) ?? holdResetAt(this.quotaWindows(agent), FAILED_USED, now);
    const hold = this.quotaResume.add({ agentId: agent.id, backend: agent.backend, kind: 'failed', resetsAt, ...(task.from ? { from: task.from } : {}), source: task.source ?? 'desktop', taskId: task.id });
    if (hold) queueMicrotask(() => this.note(agent.id, `這個回合因為額度用完而中斷,${waitText(hold.resetsAt)}(可以在「?」面板關掉「額度恢復後自動繼續」)。`));
  }

  /** 等待的時間到了:解除額度上限造成的佇列暫停,或把接續的那句排到佇列最前面送出。 */
  private releaseQuotaHold(h: QuotaHold): void {
    const agent = this.agents.get(h.agentId);
    if (!agent) return;
    if (h.kind === 'paused') {
      if (!agent.queuePaused?.startsWith(QUOTA_PAUSE_PREFIX)) return;
      this.note(agent.id, '額度已恢復,主控台自動解除佇列暫停,排隊的指令接著送出。');
      agent.queuePaused = null;
      this.saveQueue(agent);
    } else {
      if (agent.queued.length >= MAX_QUEUED) { this.note(agent.id, '額度已恢復,但佇列已滿,沒有自動繼續;請手動處理。'); return; }
      // 白板項目已經被改派、取消、擱置或完成:不接續
      if (h.from?.board && !(h.taskId && this.board?.canResume?.(h.from.board.itemId, h.taskId))) { this.note(agent.id, '額度已恢復,但原本的白板項目已經改派或不在卡住狀態,沒有自動繼續。'); return; }
      const from: TaskFrom = h.from?.board ? { ...h.from, resume: true } : { id: 'quota-resume', name: '額度恢復自動繼續', resume: true };
      this.note(agent.id, '額度已恢復,主控台自動送出「接著剛才中斷的工作繼續」。');
      agent.queued.unshift({ id: randomUUID(), text: RESUME_TEXT, images: [], createdAt: h.since, source: h.source ?? 'desktop', from });
      agent.queuePaused = null;
      this.saveQueue(agent);
    }
    // 休眠或失聯的節點先喚醒,醒來後佇列自動送出(使用者鎖定休眠的在 tick 就已經放棄等待)
    if ((agent.state === 'sleeping' || agent.state === 'lost') && !agent.sleepLock) void this.wake(agent.id).catch(() => {});
    this.schedulePump();
  }

  /**
   * 排程喚醒到期(白板 #179):能送就排進節點的佇列,休眠或失聯的先喚醒,在忙的等這一回合結束再送。
   * 額度到上限回傳 quota(排程服務會等額度恢復後再試);轉移或終止中、佇列暫停、鎖定休眠、總管設定的而使用者關掉「總管可以喚醒/休眠節點」時回傳原因。
   */
  fireSchedule(s: ScheduleItem, text: string, opts: { chiefPower: boolean }): FireResult {
    const agent = this.agents.get(s.agentId);
    if (!agent || agent.parentId) return { ok: false, reason: '找不到這個節點' };
    const blocked = this.wakeBlocker(agent.id);
    if (blocked) return { ok: false, reason: blocked };
    const quota = this.quotaReached(agent);
    if (quota) return { ok: false, reason: quota, quota: true };
    // 額度上限造成的佇列暫停:額度剛重置、佇列還沒被解除暫停時也算在等額度(之後再試),不要標成未觸發
    if (agent.queuePaused?.startsWith(QUOTA_PAUSE_PREFIX)) return { ok: false, reason: `佇列因額度上限暫停中`, quota: true };
    if (agent.queuePaused) return { ok: false, reason: `佇列暫停中(${agent.queuePaused})` };
    if (agent.queued.length >= MAX_QUEUED) return { ok: false, reason: '佇列已滿' };
    const asleep = agent.state === 'sleeping' || agent.state === 'lost';
    if (asleep && agent.sleepLock) return { ok: false, reason: '使用者鎖定了這個節點的休眠' };
    if (asleep && s.createdBy.kind === 'chief' && s.createdBy.id !== agent.id && !opts.chiefPower) return { ok: false, reason: '使用者關掉了「總管可以喚醒/休眠節點」' };
    this.pushQueue(agent, text, [], 'schedule', { id: 'schedule', name: '排程喚醒', schedule: { id: s.id } });
    if (asleep) {
      this.note(agent.id, '排程喚醒到期,主控台自動喚醒這個節點,醒來後送出排程的提示。');
      void this.wake(agent.id).catch(() => {});
    }
    return { ok: true };
  }

  /** 節點目前這個回合的來源(排程鏈的判斷用);沒有在跑的任務時是 undefined。 */
  currentFrom(agentId: string): TaskFrom | undefined {
    return this.tasks.get(this.current.get(agentId) ?? '')?.from;
  }

  /**
   * 白板派工的自動喚醒(白板 #128):承辦節點在休眠才動作,醒來後佇列裡的交辦自動送出。
   * 不喚醒的情況:正在轉移或終止(wakeBlocker)、使用者鎖定休眠、這家後台的額度到了上限、總管派的而使用者關掉了「總管可以喚醒/休眠節點」。
   * 回傳要寫進白板項目的結果;節點沒在休眠時是 null。
   */
  autoWakeForBoard(id: string, opts: { byChief: boolean; chiefPower: boolean }): { woke: boolean; text: string } | null {
    const agent = this.agents.get(id);
    if (!agent || agent.parentId || agent.state !== 'sleeping') return null;
    const why = this.wakeBlocker(id)
      ?? (agent.sleepLock ? '使用者鎖定了這個節點的休眠' : null)
      ?? this.quotaReached(agent)
      ?? (opts.byChief && !opts.chiefPower ? '使用者關掉了「總管可以喚醒/休眠節點」' : null);
    if (why) return { woke: false, text: `承辦節點「${agent.name}」在休眠,沒有自動喚醒:${why}。交辦還在它的佇列裡,手動喚醒後就會開工。` };
    // 佇列暫停中(先前出錯、被中斷或額度上限):醒來也不會送出,不喚醒,請使用者處理
    if (agent.queuePaused) return { woke: false, text: `承辦節點「${agent.name}」在休眠,沒有自動喚醒:它的佇列暫停中(${agent.queuePaused})。喚醒節點並按佇列的「繼續」後才會開工。` };
    this.onAdapterEvent(id, { type: 'note', text: '白板派來了工作,主控台自動喚醒這個節點,醒來後開工。' });
    void this.wake(id).catch(() => {});
    return { woke: true, text: `承辦節點「${agent.name}」在休眠,已自動喚醒,醒來後開工。` };
  }

  async sleep(id: string): Promise<void> {
    if (!this.agents.has(id) || this.agents.get(id)?.parentId) return;
    this.dropSubsOf(id);
    this.leaveTerminal(id);
    // 之後使用者自己喚醒就照平常通知
    this.quietWoken.delete(id);
    await this.stopSession(id);
    this.onAdapterEvent(id, { type: 'state', state: 'sleeping', detail: '' });
  }

  async wake(id: string): Promise<void> {
    const agent = this.agents.get(id);
    if (!agent || agent.parentId || this.terminating.has(id) || this.moving.has(id) || this.fixing.has(id)) return;
    if (this.sessions.has(id)) {
      // 行程還在就不必喚醒;失聯的先清掉舊 session 再重新啟動
      if (agent.state !== 'lost') return;
      await this.stopSession(id);
    }
    this.onAdapterEvent(id, { type: 'state', state: 'planning', detail: '續接中' });
    this.startSession(agent);
  }

  /** 修改節點的名稱、角色、模型或權限模式。換模型或權限模式要重新啟動 session,對話內容由 CLI 的續接功能保留。 */
  async updateAgent(id: string, patch: { name?: string; character?: string; model?: string; permissionMode?: PermissionMode; sleepLock?: boolean }): Promise<AgentInfo> {
    const agent = this.agents.get(id);
    if (!agent || agent.parentId) throw new Error('找不到這個節點');
    const model = patch.model !== undefined ? patch.model.trim() : agent.model;
    const modelChanged = model !== agent.model;
    if (patch.permissionMode !== undefined && patch.permissionMode !== 'ask' && patch.permissionMode !== 'auto') throw new Error('不正確的權限模式');
    const mode = patch.permissionMode ?? agent.permissionMode;
    const modeChanged = mode !== agent.permissionMode;
    // 不能在視窗內授權的後台(無視窗模式的 Antigravity)自己的動作照白名單,不看權限模式;權限模式只決定它呼叫節點、開會前要不要先問使用者,
    // 所以切換時不必停下節點,也不必重新啟動 session
    const interopOnly = this.capabilities.get(agent.backend)?.approvals === false;
    const restart = modelChanged || (modeChanged && !interopOnly);
    if (restart && (BUSY.has(agent.state) || agent.terminal)) throw new Error(`節點還在執行或在終端機模式,等它停下來再換${modelChanged ? '模型' : '權限模式'}。`);
    if (patch.name !== undefined && patch.name.trim() && patch.name.trim() !== agent.name) { agent.name = patch.name.trim(); this.addNotice(id, 'name'); this.companionSvc?.nodeRenamed(id); }
    if (patch.character !== undefined && patch.character !== agent.character) {
      // 新舊角色都沒有角色卡時只是換立繪,不必通知 agent
      const had = this.personaCard(agent);
      agent.character = patch.character;
      if (had || this.personaCard(agent)) this.addNotice(id, 'persona');
    }
    agent.model = model;
    agent.permissionMode = mode;
    if (typeof patch.sleepLock === 'boolean') { if (patch.sleepLock) agent.sleepLock = true; else delete agent.sleepLock; }
    this.store.updateAgentMeta(agent);
    // 任務面板上這個節點的任務也跟著改名
    for (const t of this.tasks.values()) {
      if (t.agentId === id && (t.agentName !== agent.name || t.model !== agent.model)) { t.agentName = agent.name; if (t.endedAt === null) t.model = agent.model; this.pushTask(t); }
    }
    this.broadcast({ agent: { ...agent } });
    if (modeChanged) this.onAdapterEvent(id, { type: 'note', text: interopOnly ? `呼叫節點與開會改為「${mode === 'auto' ? '自動(不先問你)' : '每次詢問'}」。` : `權限模式改為「${mode === 'auto' ? '自動執行' : '每次詢問'}」。` });
    if (restart && this.sessions.has(id)) {
      await this.stopSession(id);
      this.onAdapterEvent(id, { type: 'note', text: modelChanged ? `模型改為 ${agent.model || '預設'},重新啟動 session。` : '重新啟動 session 套用新的權限模式,對話內容保留。' });
      this.onAdapterEvent(id, { type: 'state', state: 'planning', detail: '續接中' });
      this.startSession(agent);
    }
    return agent;
  }

  /** 進入終端機模式:停下結構化 session,在虛擬終端機裡執行原生 CLI 並接回同一個 session。 */
  async openTerminal(id: string, cols: number, rows: number): Promise<void> {
    const agent = this.agents.get(id);
    if (!agent || agent.parentId) throw new Error('找不到這個節點');
    if (agent.terminal) return;
    if (BUSY.has(agent.state)) throw new Error('節點還在執行,等它停下來再切換到終端機模式。');
    const command = this.adapters[agent.backend]?.terminalCommand?.(agent.sessionId, agent.model);
    if (!command || agent.simulated) throw new Error('這個後台不支援終端機模式。');
    if (!agent.sessionId && this.forks.has(id)) throw new Error('分支的 session 還沒建立,先在對話模式送出一句指令,再切換到終端機模式。');
    this.dropSubsOf(id);
    await this.stopSession(id);
    agent.terminal = true;
    this.onAdapterEvent(id, { type: 'state', state: 'sleeping', detail: '終端機模式' });
    try {
      openTerminal(id, command, agent.cwd, cols, rows,
        data => this.broadcast({ term: { agentId: id, data } }),
        () => { void this.closeTerminal(id); });
    } catch (err) {
      agent.terminal = false;
      this.saveOpen();
      this.broadcast({ agent: { ...agent } });
      throw new Error(`無法啟動終端機:${(err as Error).message}`);
    }
  }

  /** 離開終端機模式並回到一般的對話模式。 */
  async closeTerminal(id: string): Promise<void> {
    const agent = this.agents.get(id);
    if (!agent?.terminal) return;
    this.leaveTerminal(id);
    await this.wake(id);
  }

  private leaveTerminal(id: string): void {
    const agent = this.agents.get(id);
    if (hasTerminal(id)) closeTerminal(id);
    if (agent?.terminal) { agent.terminal = false; this.saveOpen(); this.broadcast({ agent: { ...agent } }); }
  }

  termAttach(id: string): string { return terminalBuffer(id); }
  termWrite(id: string, data: string): void { writeTerminal(id, data); }
  termResize(id: string, cols: number, rows: number): void { resizeTerminal(id, cols, rows); }

  /** Antigravity 的工具白名單(所有 Antigravity 節點共用);改了之後,節點要重新啟動才會套用。 */
  getAgyAllow(): string[] { return [...this.agyAllow]; }
  setAgyAllow(input: unknown): { rules: string[]; invalid: string[] } {
    const r = normalizeAgyAllow(input);
    if (r.invalid.length) throw new Error(`這些規則的格式不對:${r.invalid.join('、')}。格式是「工具名稱」或「工具名稱(目標)」,例如 mcp(StitchMCP/*)。`);
    this.agyAllow = r.rules;
    this.store.setSetting('agyAllow', JSON.stringify(r.rules));
    return r;
  }

  /** 額度恢復後自動繼續的開關(白板 #218);關掉時取消所有等待。 */
  setQuotaResume(on: boolean): void {
    if (typeof on !== 'boolean' || on === this.quotaResumeOn) return;
    this.quotaResumeOn = on;
    this.store.setSetting('quotaResumeOn', on ? '1' : '0');
    if (!on) this.quotaResume.clear();
    this.broadcast({ quotaResume: on });
  }

  setQuotaStop(n: number): void {
    if (!Number.isInteger(n) || n < 0 || n > 100) return;
    this.quotaStop = n;
    this.store.setSetting('quotaStop', String(n));
    this.broadcast({ quotaStop: n });
  }

  /** 已經不在面板上的節點不列出(終止的節點留在設定裡無妨,下次存的時候會清掉)。 */
  private liveOrder(): string[] {
    return this.nodeOrder.filter(id => { const a = this.agents.get(id); return !!a && !a.parentId; });
  }

  /** 使用者拖動調換主面板的節點順序(白板 #180):只留存在的最上層節點,存進設定並推送給畫面(含遠端)。 */
  setNodeOrder(input: unknown): void {
    if (!Array.isArray(input)) throw new Error('順序要是節點 id 的清單');
    const tops = new Set([...this.agents.values()].filter(a => !a.parentId).map(a => a.id));
    const next = normalizeOrder(input, tops);
    const prev = this.liveOrder();
    if (next.length === prev.length && next.every((id, i) => id === prev[i])) return;
    this.nodeOrder = next;
    this.store.setSetting('nodeOrder', JSON.stringify(next));
    this.broadcast({ nodeOrder: next });
  }

  setMaxActive(n: number): void {
    if (!Number.isInteger(n) || n < 1 || n > 32) return;
    this.maxActive = n;
    this.store.setSetting('maxActive', String(n));
    this.broadcast({ maxActive: n });
    this.schedulePump();
  }

  /** 設定閒置自動休眠:分鐘數夾進 60 以上;只傳其中一項時另一項不變。 */
  setIdleSleep(patch: { on?: boolean; minutes?: number }): void {
    const next = { on: typeof patch.on === 'boolean' ? patch.on : this.idleSleep.on, minutes: patch.minutes === undefined ? this.idleSleep.minutes : clampIdleMinutes(patch.minutes) };
    this.idleSleep = next;
    this.store.setSetting('idleSleepOn', next.on ? '1' : '0');
    this.store.setSetting('idleSleepMinutes', String(next.minutes));
    this.broadcast({ idleSleep: next });
  }

  setStartup(patch: Partial<StartupSettings>): void {
    const next = { team: typeof patch.team === 'boolean' ? patch.team : this.startup.team, adjutant: typeof patch.adjutant === 'boolean' ? patch.adjutant : this.startup.adjutant };
    this.startup = next;
    this.store.setSetting('startupTeam', next.team ? '1' : '0');
    this.store.setSetting('startupAdjutant', next.adjutant ? '1' : '0');
    this.broadcast({ startup: next });
  }

  /** 記下目前還開著的節點(含還沒接回的)。隨時更新,主控台異常結束時也留得住;關閉過程中停下的不算。 */
  private saveOpen(): void {
    if (this.closing) return;
    const json = JSON.stringify([...this.agents.values()].filter(a => isOpen(a) || this.toRestore.has(a.id)).map(a => a.id));
    if (json === this.openSaved) return;
    this.openSaved = json;
    this.store.setSetting('openNodes', json);
  }

  /**
   * 桌面畫面載入後呼叫一次(重新整理不會再做):喚醒首頁秘書與上次關閉時還開著的節點。首頁秘書由畫面決定,所以從那裡傳進來。
   * 只接回對話,不送任何指令:佇列裡還有指令的先暫停,由使用者按「繼續」。一個一個隔開啟動,避免同時開太多行程。
   */
  async startupWake(adjutantId: string | null): Promise<void> {
    if (this.startupDone) return;
    this.startupDone = true;
    const order = startupPlan([...this.agents.values()], this.toRestore, adjutantId, this.startup);
    // 自訂後台要等探測完才知道能不能用(每家最多 15 秒),排在最後,不拖慢其他節點
    const isCustom = (id: string) => this.customIds.has(this.agents.get(id)?.backend ?? '');
    const plan = [...order.filter(id => !isCustom(id)), ...order.filter(isCustom)];
    if (!this.startup.team) { this.toRestore.clear(); this.saveOpen(); }
    for (const [i, id] of plan.entries()) {
      if (i) await new Promise(r => setTimeout(r, STARTUP_GAP_MS));
      if (isCustom(id)) await this.customProbe;
      if (this.closing) return;
      const agent = this.agents.get(id);
      // 等待期間使用者可能已經自己喚醒、收回或刪除
      if (!agent || isOpen(agent) || this.wakeBlocker(id) || (id !== adjutantId && !this.toRestore.has(id))) continue;
      const why = !existsSync(agent.cwd) ? '找不到工作目錄' : !this.adapters[agent.backend] ? `找不到後台「${backendLabel(agent.backend)}」` : this.capabilities.get(agent.backend)?.available === false ? `${backendLabel(agent.backend)} 目前無法使用` : null;
      if (why) { this.note(id, `打開主控台時沒有自動喚醒:${why}。處理好之後可以手動喚醒。`); continue; }
      if (this.pauseQueue(agent, '主控台重新開啟')) this.note(id, `主控台重新開啟,佇列先暫停(還有 ${agent.queued.length} 筆)。按佇列的「繼續」後才會送出。`);
      if (!this.startupReleased) this.quietWoken.add(id);
      await this.wake(id).catch(e => console.error('自動喚醒節點失敗', e));
    }
  }

  /** 這個節點是啟動時自動喚醒的,而使用者還沒開始工作:白板通知先留著,不讓它自己跑回合、用掉額度。 */
  heldAfterStartup(id: string): boolean { return this.quietWoken.has(id); }

  /** 使用者動了白板;自動喚醒之前的變化是啟動時的核對,不算。 */
  noteUserWork(): void { if (this.startupDone) this.releaseStartup(); }

  /** 使用者開始工作了(任何節點收到指令、按佇列的「繼續」、動了白板):恢復平常的通知。 */
  releaseStartup(): void {
    if (this.startupReleased) return;
    this.startupReleased = true;
    if (!this.quietWoken.size) return;
    this.quietWoken.clear();
    setTimeout(() => { if (!this.closing) this.onStartupRelease?.(); }, 0);
  }

  /** 只給測試:用毫秒覆蓋閒置門檻(主行程只在測試模式呼叫),看門狗改成每秒檢查。 */
  setIdleSleepTestMs(ms: number): void {
    if (!(ms > 0)) return;
    this.idleSleepTestMs = ms;
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => this.watchdogTick(), 1000);
  }

  setAutopilot(on: boolean): void {
    this.autopilot = on;
    this.broadcast({ autopilot: on });
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    if (this.autopilotTimer) clearInterval(this.autopilotTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.dayTimer) clearInterval(this.dayTimer);
    if (this.dashTimer) { clearTimeout(this.dashTimer); this.dashTimer = null; }
    closeAllTerminals();
    await Promise.all([...this.sessions.keys()].map(id => this.stopSession(id)));
  }

  private isSimulated(backend: Backend): boolean {
    return this.capabilities.get(backend)?.simulated ?? false;
  }

  private startSession(agent: AgentInfo): void {
    if (this.terminating.has(agent.id) || this.moving.has(agent.id)) return;
    const adapter = this.adapters[agent.backend];
    if (!adapter) {
      this.onAdapterEvent(agent.id, { type: 'error', message: `找不到後台「${backendLabel(agent.backend)}」(可能已經從設定移除),無法啟動這個節點。` });
      // 沒有 session 也就不會再有狀態事件,不能停在「續接中」
      this.onAdapterEvent(agent.id, { type: 'state', state: 'error', detail: '找不到後台' });
      return;
    }
    const session = adapter.start(
      { agentId: agent.id, cwd: agent.cwd, permissionMode: agent.permissionMode, model: agent.model, sessionId: agent.sessionId, forkFrom: agent.sessionId ? null : this.forks.get(agent.id) ?? null, interop: agent.parentId ? null : this.interop?.(agent.id) ?? null, persona: this.persona(agent), ...(agent.backend === 'antigravity' ? { agyAllow: [...this.agyAllow] } : {}) },
      (e, subId) => this.onAdapterEvent(agent.id, e, subId),
    );
    this.sessions.set(agent.id, session);
    // 節點經歷(白板 #238):接回、喚醒、轉移後重開都會經過這裡;和最新一段相同就不動
    if (!agent.parentId) this.recordSegment(agent);
  }

  private async stopSession(id: string): Promise<void> {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    this.dropOwnApprovals(id);
    await session?.stop();
    const agent = this.agents.get(id);
    if (agent) { agent.pendingApproval = null; agent.pendingQuestion = null; }
  }

  /** 唯一會改變節點狀態的地方:先寫資料庫,再更新記憶體,最後推送。 */
  private onAdapterEvent(agentId: string, e: AdapterEvent, subId?: string): void {
    // 子代理自己的事件記到子節點上;子節點已經不在就略過
    if (subId && e.type === 'usage') return;
    if (subId && e.type !== 'subagent') {
      const childId = this.subs.get(`${agentId}:${subId}`);
      if (childId) this.onAdapterEvent(childId, e);
      return;
    }
    const agent = this.agents.get(agentId);
    if (!agent) return;
    // 用量更新很頻繁,不寫進事件紀錄,只更新目前的數字
    if (e.type === 'usage') { this.onUsage(agent, e); return; }
    // 生成中的片段只即時推送給畫面,不寫進資料庫
    if (e.type === 'delta') { this.lastEvent.set(agentId, Date.now()); this.broadcast({ delta: { agentId, text: e.text } }); return; }
    if (e.type === 'subagent') {
      if (e.phase === 'start') this.addSub(agent, e.subId, e.name);
      else this.finishSub(agentId, e.subId, e.failed === true);
    }
    this.lastEvent.set(agentId, Date.now());
    if (!agent.parentId) this.watchHealth(agent, e);
    const event = this.store.appendEvent(agentId, e);
    switch (e.type) {
      case 'state':
        if (agent.state !== e.state || !agent.stateSince) agent.stateSince = event.ts;
        agent.state = e.state;
        agent.detail = e.detail ?? '';
        // 要在 trackTask 清掉中斷標記之前判斷
        if (!agent.parentId) { this.toRestore.delete(agentId); this.saveOpen(); this.queueOnState(agent, e.state); }
        break;
      case 'approval_request':
        agent.pendingApproval = { requestId: e.requestId, tool: e.tool, summary: e.summary, detail: e.detail ?? '', canAllowSession: e.canAllowSession ?? false };
        this.speak({ kind: 'approval', agentId, agentName: agent.name, ts: Date.now(), requestId: e.requestId });
        break;
      case 'approval_resolved':
        if (agent.pendingApproval?.requestId === e.requestId) agent.pendingApproval = null;
        break;
      case 'session':
        agent.sessionId = e.sessionId;
        if (!agent.parentId) this.recordSegment(agent);
        // 分支的新 session 已建立:分支來源只用這一次
        if (this.forks.delete(agentId)) this.store.setSetting(`fork:${agentId}`, '');
        break;
      case 'question':
        agent.pendingQuestion = { requestId: e.requestId, questions: e.questions };
        this.speak({ kind: 'question', agentId, agentName: agent.name, ts: Date.now(), requestId: e.requestId });
        break;
      case 'message':
        if (e.role === 'agent' && !agent.parentId && this.current.has(agentId)) {
          const list = this.turnText.get(agentId) ?? [];
          list.push(e.text);
          this.turnText.set(agentId, list.slice(-2));
        }
        break;
      case 'question_resolved':
        if (agent.pendingQuestion?.requestId === e.requestId) agent.pendingQuestion = null;
        break;
    }
    if (!agent.parentId) { this.store.updateAgent(agent); this.trackTask(agent, e); }
    this.broadcast({ agent: { ...agent }, event });
  }

  /** 執行中的頂層節點數(不含 except);正在送出第一句的也算。 */
  private activeCount(except?: string): number {
    return [...this.agents.values()].filter(a => a.id !== except && !a.parentId && (BUSY.has(a.state) || this.starting.has(a.id))).length;
  }

  private saveQueue(agent: AgentInfo): void {
    this.store.updateQueue(agent);
    this.broadcast({ agent: { ...agent, queued: agent.queued.map(q => ({ ...q })) } });
  }

  private pushQueue(agent: AgentInfo, text: string, images: string[], source: SpeechSource, from?: TaskFrom): string {
    if (agent.queued.length >= MAX_QUEUED) throw new Error(`佇列已滿(最多 ${MAX_QUEUED} 筆)`);
    const id = randomUUID();
    agent.queued.push({ id, text, images: [...images], createdAt: Date.now(), source, ...(from ? { from } : {}) });
    this.saveQueue(agent);
    this.schedulePump();
    return id;
  }

  /** 送不出去的佇列項目放回開頭,保留原本的排入時間。 */
  private requeue(agent: AgentInfo, item: QueuedPrompt): void {
    if (agent.queued.some(q => q.id === item.id)) return;
    agent.queued.unshift(item);
    this.saveQueue(agent);
  }

  /** 只在還有排隊的指令時暫停。回傳是否真的暫停了。 */
  private pauseQueue(agent: AgentInfo, reason: string): boolean {
    if (!agent.queued.length || agent.queuePaused) return false;
    agent.queuePaused = reason;
    this.saveQueue(agent);
    return true;
  }

  /** 節點狀態改變時決定佇列要暫停還是繼續。這時還在處理事件,說明與送出都排到之後才做,避免重入。 */
  private queueOnState(agent: AgentInfo, state: AgentState): void {
    const soft = !BUSY.has(state) && this.softInterrupt.delete(agent.id);
    const reason = state === 'idle' && this.interrupted.has(agent.id) && !soft ? '回合被中斷' : state === 'error' ? '回合出錯' : state === 'lost' ? '節點失聯' : '';
    if (reason && this.pauseQueue(agent, reason)) {
      const n = agent.queued.length;
      queueMicrotask(() => { if (this.agents.has(agent.id)) this.onAdapterEvent(agent.id, { type: 'note', text: `${reason},佇列已暫停(還有 ${n} 筆)。手動送出下一句或按佇列的「繼續」後恢復。` }); });
    }
    this.calls.agentState(agent.id, state);
    // 任何節點停下來都可能空出名額
    if (!BUSY.has(state)) this.schedulePump();
  }

  private schedulePump(): void {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    setImmediate(() => { this.pumpScheduled = false; this.pump(); });
  }

  /**
   * 依排入時間先後,把可以送出的節點佇列開頭送出,直到用完同時執行名額。
   * 只送給待命(或出錯後已按繼續)的節點;休眠、失聯、終端機模式的節點等它回到待命再送。
   */
  private pump(): void {
    const ready = [...this.agents.values()]
      .filter(a => !a.parentId && a.queued.length > 0 && !a.queuePaused && !a.terminal && (a.state === 'idle' || a.state === 'error') && this.sessions.has(a.id) && !this.starting.has(a.id) && !this.calls.heldBy(a.id))
      .sort((x, y) => x.queued[0].createdAt - y.queued[0].createdAt);
    for (const a of ready) {
      if (this.activeCount() >= this.maxActive) break;
      const item = a.queued.shift()!;
      this.saveQueue(a);
      // send 在第一個 await 之前就把節點標成 starting,下一輪計算名額時已經算進去
      void this.send(a.id, item.text, item.images, item);
    }
  }

  private onUsage(agent: AgentInfo, e: Extract<AdapterEvent, { type: 'usage' }>): void {
    if (e.windows?.length) {
      const u: BackendUsage = {
        backend: agent.backend,
        windows: e.windows.map(w => ({ label: w.label, used: Math.max(0, Math.min(1, w.used)), resetsAt: w.resetsAt, ...(w.group ? { group: w.group, match: w.match ?? [] } : {}) })),
        unsupported: false,
        updatedAt: Date.now(),
      };
      this.usage.set(agent.backend, u);
      this.store.setSetting(`usage:${agent.backend}`, JSON.stringify(u));
      this.broadcast({ usage: u });
      this.trackBudget(u);
      try { this.quotaResume.usageUpdated(agent.backend); } catch (err) { console.error('額度恢復更新失敗', err); }
    }
    // 花費(白板 #138):有累計值的依這段 session 存下的基準取差,拿不到基準時用估算值(src/main/spend.ts)
    const settled = e.spent ? this.settleSpent(agent, e.spent) : null;
    if (settled && (settled.tokens > 0 || settled.usd > 0)) {
      const add = { tokens: settled.tokens, usd: settled.usd };
      agent.spent = { tokens: agent.spent.tokens + add.tokens, usd: agent.spent.usd + add.usd };
      this.store.updateAgent(agent);
      // 依日期累計,儀表才算得出今天與本週的花費
      this.store.addSpend(localDate(Date.now()), agent.backend, agent.id, agent.name, add.tokens, add.usd);
      this.scheduleDashboard();
      const task = this.tasks.get(this.current.get(agent.id) ?? '') ?? [...this.tasks.values()].filter(t => t.agentId === agent.id).sort((a, b) => b.startedAt - a.startedAt)[0];
      if (task) {
        task.cost = addTaskCost(task.cost, add);
        this.pushTask(task);
      }
      if (!e.context) this.broadcast({ agent: { ...agent } });
    }
    if (e.context && e.context.max > 0) {
      agent.context = { used: e.context.used, max: e.context.max };
      this.broadcast({ agent: { ...agent } });
    }
  }

  private taskRepo(taskId: string): { task: TaskInfo; cwd: string; base: string; end: string } {
    const task = this.tasks.get(taskId);
    const cwd = task && (this.taskCwd.get(task.id) ?? this.agents.get(task.agentId)?.cwd);
    const c = task?.changes;
    if (!task || !cwd || !c?.git || !c.base || !c.end) throw new Error('這個任務沒有可用的變更快照(工作目錄不是 git 版本庫,或任務還沒結束)。');
    if (BUSY.has(this.agents.get(task.agentId)?.state ?? 'idle')) throw new Error('節點還在執行,等它停下來再操作。');
    return { task, cwd, base: c.base, end: c.end };
  }

  /** 把轉接器回報的用量換算成這一回合的值,並記下這段 session 最新的累計值當下次的基準(白板 #138)。 */
  private settleSpent(agent: AgentInfo, spent: SpendReport): { tokens: number; usd: number } {
    if (!spent.total) return settleSpend(spent, null);
    const sid = agent.sessionId;
    // 還不知道 session id(新對話的 id 還沒回報)時,先把基準記在記憶體裡,以節點為單位
    // (id 回報之後,資料庫還沒有這段 session 的紀錄就沿用記憶體裡的基準,不會把前幾回合再算一次)
    let base: SpendMetrics | null = this.spendBase.get(agent.id) ?? null;
    if (sid) { try { base = this.store.sessionSpend(sid) ?? base; } catch { /* 讀不到基準就沿用 */ } }
    const r = settleSpend(spent, base);
    if (r.next) {
      if (sid) { this.spendBase.delete(agent.id); try { this.store.setSessionSpend(sid, r.next); } catch { /* 記不下來下次就用估算 */ } }
      else this.spendBase.set(agent.id, { ...base, ...r.next });
    }
    return r;
  }
  /** 還不知道 session id 時的花費基準(節點 id → 累計值)。 */
  private spendBase = new Map<string, SpendMetrics>();

  /** 還原任務的修改。之後又被改過的檔案會跳過。 */
  async revertTask(taskId: string, paths: string[] | null): Promise<RevertResult> {
    const { task, cwd, base, end } = this.taskRepo(taskId);
    const result = await revertChanges(cwd, base, end, paths ?? undefined);
    // 還原後重新計算這個任務還剩下哪些變更
    const now = await snapshotTree(cwd).catch(() => null);
    if (now && task.changes) Object.assign(task.changes, await summarizeTrees(cwd, base, now), { end: now });
    this.pushTask(task);
    return result;
  }

  /** 把任務改過的檔案提交成一筆 commit。 */
  async commitTask(taskId: string, message: string): Promise<string> {
    const { task, cwd, base, end } = this.taskRepo(taskId);
    const sha = await commitChanges(cwd, base, end, message.trim() || task.title.slice(0, 72));
    if (task.changes) task.changes.committed = sha;
    this.pushTask(task);
    return sha;
  }

  /** 評論與審查請求要送往的節點:必須存在、不是子代理、有結構化 session 可以收指令。 */
  private reviewTarget(id: string, who: string, strict: boolean): AgentInfo {
    const agent = this.agents.get(id);
    if (!agent) throw new Error(`${who}已不存在。`);
    if (agent.parentId) throw new Error(`${who}是子代理,不能直接送指令。`);
    if (agent.terminal) throw new Error(`${who}在終端機模式,先回到對話再送。`);
    if (agent.state === 'sleeping' || !this.sessions.has(id)) throw new Error(`${who}休眠中,先喚醒再送。`);
    if (strict && (agent.state === 'error' || agent.state === 'lost')) throw new Error(`${who}目前異常,選其他節點。`);
    return agent;
  }

  /** 把變更檢視的評論整理成一則指令,送回產生這個任務的節點修改。 */
  async sendReviewComments(taskId: string, comments: ReviewComment[], source: SpeechSource = 'desktop'): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error('找不到這個任務');
    const list = comments.filter(c => c && typeof c.text === 'string' && c.text.trim());
    if (!list.length) throw new Error('還沒有任何評論。');
    this.reviewTarget(task.agentId, '產生這個任務的節點', false);
    const set = await this.taskChanges(taskId);
    await this.send(task.agentId, formatCommentsPrompt({ title: task.title, comments: list, files: set.files }), [], 'user', source);
    // 使用者把評論送回去修改,等於這次的結果沒有通過:自動標成退回(使用者之後仍可在任務卡改成驗收)
    task.verdict = 'rejected';
    this.pushTask(task);
  }

  /** 判例服務(長期記憶階段 3):任務完成時由它判斷要不要請節點寫判例。啟動時由 index.ts 接上。 */
  attachCases(svc: { onTaskEnded(task: TaskInfo): unknown; requestEnded?(task: TaskInfo): unknown }): void { this.cases = svc; }
  /** 總任務白板(docs/總任務白板規劃.md):啟動時由 index.ts 接上。 */
  attachBoard(hooks: BoardHooks): void { this.board = hooks; }
  /** 回憶錄服務:刪除節點前選擇寫回憶錄時用。啟動時由 index.ts 接上。 */
  attachMemoir(hook: MemoirHook): void { this.memoir = hook; }

  taskById(id: string): TaskInfo | undefined { return this.tasks.get(id); }

  private meetings(): MeetingRecord[] {
    if (!this.meetingLog) {
      try { this.meetingLog = JSON.parse(this.store.getSetting('meetingLog') ?? '[]') as MeetingRecord[]; } catch { this.meetingLog = []; }
      if (!Array.isArray(this.meetingLog)) this.meetingLog = [];
    }
    return this.meetingLog;
  }

  /** interop 會議結束時記下:主持人與參與者的節點 id(只留 30 天、200 筆)。 */
  recordMeeting(m: MeetingRecord): void {
    const keep = Date.now() - DISPATCH_KEEP_MS;
    this.meetingLog = [...this.meetings().filter(x => x.startedAt >= keep && x.id !== m.id), m].slice(-200);
    this.store.setSetting('meetingLog', JSON.stringify(this.meetingLog));
    this.onStatsDirty?.();
  }

  /**
   * interop 會議結束時呼叫:把逐字紀錄寫進記憶庫的 meetings/(狀態「未確認」,使用者確認後節點才查得到;格式見 meeting-record.ts)。
   * 主持人沒指定專案時記到主持人工作目錄所屬的專案。沒有記憶庫或寫入失敗只在主持人的對話裡留一則說明,不影響會議本身。
   */
  saveMeetingRecord(input: MeetingRecordInput): void {
    const vault = this.vault;
    if (!vault) return;
    const host = this.agents.get(input.hostId);
    void (async () => {
      let rec = input;
      if (!rec.projectId && host?.cwd) {
        const p = await projectOf(host.cwd).catch(() => null);
        if (p) rec = { ...rec, projectId: p.id, projectName: p.name };
      }
      const r = writeMeetingRecord(vault.dir, rec);
      // 不只靠資料夾監看(網路磁碟可能監看不到):寫完立刻重新索引
      if (r) { try { vault.rescan(); } catch { /* 下次掃描會補上 */ } }
      if (r) this.note(input.hostId, `會議紀錄已存進記憶庫:${r.path}(未確認,使用者在記憶庫確認後其他節點才查得到)。`);
    })().catch(err => this.note(input.hostId, `會議紀錄沒有存進記憶庫:${String((err as Error)?.message ?? err)}`));
  }

  /**
   * 判例的「參與節點ID」:承辦節點、交辦它的節點(task.from);從會議交辦的再加上同一場會議(時間涵蓋這個任務、承辦與主持人都在)的所有參與者。
   * 沒有會議紀錄(舊資料、重開機前)時只有前兩者。
   */
  caseParticipants(task: TaskInfo): string[] {
    const ids = new Set<string>([task.agentId]);
    // 協作流程的交辦者是流程本身(flow:<流程 id>),不是節點
    if (task.from?.id && !task.from.id.startsWith('flow:') && task.from.id !== 'quota-resume' && task.from.id !== 'schedule') ids.add(task.from.id);
    if (task.from?.meeting) {
      const m = this.meetings().find(x => x.ids.includes(task.agentId) && x.ids.includes(task.from!.id) && task.startedAt >= x.startedAt - 1000 && task.startedAt <= x.endedAt + 1000);
      for (const id of m?.ids ?? []) ids.add(id);
    }
    return [...ids];
  }

  /** CLI 紀錄的 session 快取:回傳目前的內容(可能是 null),過期了就在背景重查,查完通知統計重寫。 */
  private cliSessionKeys(): Set<string> | null {
    if (!this.cliSessionsBusy && Date.now() - this.cliSessionsAt > 5 * 60 * 1000) {
      this.cliSessionsBusy = true;
      void (async () => {
        try {
          const keys = new Set<string>();
          await Promise.all((Object.keys(this.adapters) as Backend[]).map(async b => {
            const cap = this.capabilities.get(b);
            if (!cap?.available || cap.simulated) return;
            try { for (const s of await this.adapters[b]?.listSessions?.() ?? []) keys.add(`${b}:${s.sessionId}`); } catch { /* 這家查不到就當作沒有 */ }
          }));
          this.cliSessions = keys;
        } finally {
          this.cliSessionsAt = Date.now();
          this.cliSessionsBusy = false;
          this.onStatsDirty?.();
        }
      })();
    }
    return this.cliSessions;
  }

  /** .nexus-stats.json 的原料(純資料);組成內容由 vault-stats.ts 的 buildVaultStats 負責。 */
  statsInput(): StatsInput | null {
    const vault = this.vault;
    if (!vault) return null;
    const entries = vault.list();
    const lite = (a: AgentInfo) => ({ id: a.id, name: a.name, character: a.character, backend: a.backend, sessionId: a.sessionId, cwd: a.cwd });
    const live = [...this.agents.values()].filter(a => !a.parentId);
    const liveIds = new Set(live.map(a => a.id));
    const removedAgents = this.store.loadRemovedAgents().map(r => r.agent);
    return {
      now: Date.now(), portraitsDir: portraitsDir(),
      live: live.map(a => ({ ...lite(a), state: a.state })),
      removed: removedAgents.filter(a => !liveIds.has(a.id)).map(lite),
      archives: readArchives(vault.dir, entries),
      tasks: this.store.loadTasksForStats(0, 100000),
      cases: entries.filter(e => e.kind === 'case'),
      dispatches: this.store.loadDispatches(100000),
      meetings: this.meetings(),
      cliSessions: this.cliSessionKeys(),
      dirExists: p => existsSync(p),
      images: c => (c ? characterImages(portraitsDir(), c) : { avatar: null, portrait: null }),
      chiefId: this.chiefId,
      chiefTerms: this.terms(),
      projectKind: id => projectKindOf(id),
      savepoints: id => this.savepointList(vault.dir, id),
      sessionFileExists: (b, sid) => this.sessionFileOk(b, sid),
      rebuildable: id => canRebuildWorktree(removedAgents.find(a => a.id === id)?.worktree),
      segments: (() => { const all = this.store.loadSegments(); return (id: string) => all.get(id) ?? []; })(),
      projectIdOf: cwd => this.projectIdSync(cwd),
      aliases: this.store.loadAliases(),
    };
  }

  // ---- 節點別名(2.0 白板 #243,docs/2.0規劃.md 第 5 項):舊檔不改寫，由別名表把舊 ID 摺進現在的 ID;撤銷就是刪掉別名 ----

  /** 主控台知道的所有節點(面板上的、已終止的、只剩封存檔的),給別名面板選。 */
  private knownNodes(): Map<string, { id: string; name: string; status: '線上' | '休眠' | '封存' }> {
    const out = new Map<string, { id: string; name: string; status: '線上' | '休眠' | '封存' }>();
    for (const a of this.agents.values()) if (!a.parentId) out.set(a.id, { id: a.id, name: a.name, status: a.state === 'sleeping' ? '休眠' : '線上' });
    for (const r of this.store.loadRemovedAgents()) if (!r.agent.parentId && !out.has(r.agent.id)) out.set(r.agent.id, { id: r.agent.id, name: r.agent.name, status: '封存' });
    if (this.vault) for (const a of readArchives(this.vault.dir, this.vault.list())) if (!out.has(a.nodeId)) out.set(a.nodeId, { id: a.nodeId, name: a.name, status: '封存' });
    return out;
  }

  /** 別名面板:現有的別名與可以選的節點。 */
  aliasView(): AliasView {
    const known = this.knownNodes();
    const nameOf = (id: string) => known.get(id)?.name ?? '(不明)';
    return {
      aliases: this.store.aliasRows().map(r => ({ oldId: r.oldId, oldName: nameOf(r.oldId), newId: r.newId, newName: nameOf(r.newId), createdAt: r.createdAt, merged: !!r.merge, mergeable: !r.merge && !!this.profilePair(r.oldId, this.store.loadAliases()[r.oldId] ?? r.newId) })),
      nodes: [...known.values()],
    };
  }

  /** 兩個節點各自的現役側寫(nodes/ 頂層、依節點 ID 找);兩份都在才需要合併。 */
  private profilePair(oldId: string, newId: string): { oldRel: string; newRel: string } | null {
    const vault = this.vault;
    if (!vault) return null;
    const known = this.knownNodes();
    const find = (id: string) => { const rel = nodeProfilePath(vault.dir, { id, name: known.get(id)?.name ?? id }); try { return profileNodeId(readFileSync(join(vault.dir, ...rel.split('/')), 'utf8').slice(0, 8192)) === id ? rel : null; } catch { return null; } };
    const oldRel = find(oldId), newRel = find(newId);
    return oldRel && newRel && oldRel !== newRel ? { oldRel, newRel } : null;
  }

  /**
   * 新增別名：舊 ID → 新 ID。舊 ID 的節點不能在面板上;兩個都要是主控台知道的節點。
   * 兩份現役側寫都在時回傳 mergeable,由使用者另外確認要不要合併(mergeAliasProfiles)。
   */
  addAlias(oldId: string, newId: string): { note: string; mergeable: { oldRel: string; newRel: string } | null } {
    const known = this.knownNodes();
    if (!known.has(oldId) || !known.has(newId)) throw new Error('找不到這個節點 ID。');
    if (this.agents.has(oldId)) throw new Error('舊 ID 的節點還在面板上;別名是把已經不用的舊 ID 併進現在的節點，請先終止舊節點。');
    this.store.addAlias(oldId, newId);
    this.onStatsDirty?.();
    const mergeable = this.profilePair(oldId, newId);
    return { note: `已把「${known.get(oldId)!.name}」(${oldId.slice(0, 8)})併進「${known.get(newId)!.name}」(${newId.slice(0, 8)});舊檔都沒有改寫，撤銷別名就能還原。`, mergeable };
  }

  /** 使用者確認後合併兩份現役側寫(舊的合進新的，先備份);合併紀錄存在別名表，撤銷別名時還原。 */
  mergeAliasProfiles(oldId: string): { note: string } {
    const vault = this.vault;
    if (!vault) throw new Error('沒有記憶庫。');
    const row = this.store.aliasRows().find(r => r.oldId === oldId);
    if (!row) throw new Error('沒有這個別名。');
    if (row.merge) throw new Error('這個別名的側寫已經合併過了。');
    const newId = this.store.loadAliases()[oldId] ?? row.newId;
    const pair = this.profilePair(oldId, newId);
    if (!pair) throw new Error('兩個節點沒有同時都有現役側寫，不需要合併。');
    const rec = mergeProfiles(vault.dir, { ...pair, oldId, newId, oldName: this.knownNodes().get(oldId)?.name ?? oldId, now: new Date() });
    // 熱度:舊側寫的那一筆記在合併紀錄裡,撤銷時拆回去
    rec.heat = heatOf(vault.dir)[pair.oldRel] ?? null;
    this.store.setAliasMerge(oldId, JSON.stringify(rec));
    renameHeatKeys(vault.dir, { [pair.oldRel]: pair.newRel });
    vault.rescan();
    return { note: `側寫已合併：舊的內容附加在 ${rec.newRel} 最後，舊檔移到 ${rec.archivedRel}(合併前的兩份備份在 ${rec.backupDir})。` };
  }

  /** 撤銷別名;合併過側寫的，新側寫沒被改過就一起還原，否則保留並說明。 */
  /**
   * keepProfiles:側寫還原不了(合併後又被改過等)時,使用者確認後只撤銷別名、側寫維持合併後的樣子。
   * 側寫先還原、成功才刪別名;還原失敗就丟出原因,別名與合併紀錄都留著(可以修好再撤銷,或帶 keepProfiles 只撤銷別名)。
   */
  removeAlias(oldId: string, opts: { keepProfiles?: boolean } = {}): { note: string } {
    const rows = this.store.aliasRows();
    const row = rows.find(r => r.oldId === oldId);
    if (!row) throw new Error('沒有這個別名。');
    let rec: MergeRecord | null = null;
    if (row.merge) { try { rec = JSON.parse(row.merge) as MergeRecord; } catch { /* 紀錄壞了 */ } }
    // 鏈狀:別的舊 ID 經過這個節點、而且它的側寫是合進更後面的節點(不是這個節點的側寫),撤銷這條之後它的內容會留在錯的地方
    const through = rows.filter(r => r.newId === oldId && r.merge).find(r => {
      try { const o = JSON.parse(r.merge!) as MergeRecord; return o.newRel !== rec?.oldRel; } catch { return true; }
    });
    if (through) throw new Error(`「${this.knownNodes().get(through.oldId)?.name ?? through.oldId.slice(0, 8)}」的側寫是經過這個節點合併進去的,請先撤銷它的別名。`);
    let extra = '';
    if (row.merge && this.vault && !opts.keepProfiles) {
      let r: { ok: true } | { ok: false; reason: string };
      try { r = rec ? undoMerge(this.vault.dir, rec) : { ok: false, reason: '合併紀錄讀不懂,側寫沒有還原。' }; }
      catch (e) { r = { ok: false, reason: `還原側寫失敗(${String((e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message ?? e)}),檔案可能被其他程式開著。` }; }
      this.vault.rescan();
      if (!r.ok) throw new Error(`${NEEDS_KEEP_PROFILES}${r.reason}`);
      if (rec?.heat) { try { splitHeatKey(this.vault.dir, rec.oldRel, rec.newRel, rec.heat); } catch (e) { console.error('拆回熱度失敗', e); } }
      extra = '合併過的側寫已還原成合併前的兩份。';
    } else if (row.merge) extra = '側寫維持合併後的樣子(合併前的兩份備份還在 nodes/封存/_合併備份/)。';
    this.store.removeAlias(oldId);
    this.onStatsDirty?.();
    return { note: `已撤銷別名(${oldId.slice(0, 8)} → ${row.newId.slice(0, 8)})。${extra}` };
  }

  /** 記下節點目前那一段經歷(見 store.recordSegment);寫入失敗不影響節點運作。 */
  private recordSegment(a: AgentInfo): void {
    if (!a.sessionId) return;
    try { if (this.store.recordSegment(a.id, { sessionId: a.sessionId, backend: a.backend, cwd: a.cwd })) this.onStatsDirty?.(); }
    catch (e) { console.error('記錄節點經歷失敗', e); }
  }

  /** 工作目錄的專案ID(統計檔用,同步):算過就回傳;還沒算過先回傳 null,背景算好後再重寫一次統計檔。 */
  private projectIdSync(cwd: string): string | null {
    const id = projectIdIfKnown(cwd);
    if (id !== undefined) return id;
    void projectOf(cwd).then(() => this.onStatsDirty?.(), () => {});
    return null;
  }

  /** 存點摘要的快取(每個節點 60 秒;建立存點時清掉那個節點的)。 */
  private spCache = new Map<string, { at: number; list: SavepointSummary[] }>();
  private savepointList(vaultDir: string, nodeId: string): SavepointSummary[] {
    const hit = this.spCache.get(nodeId);
    if (hit && Date.now() - hit.at < 60_000) return hit.list;
    const list = savepointSummaries(vaultDir, nodeId).map(s => this.knownDamaged(vaultDir, s.path) ? { ...s, damaged: true } : s);
    this.spCache.set(nodeId, { at: Date.now(), list });
    return list;
  }

  // ---- 存點損壞檢查(白板 #244):驗證過的結果依「存點路徑 + 說明檔修改時間」快取;只有確定損壞才算(讀不到不算) ----
  private spCheck = new Map<string, { mtime: number; damaged: boolean }>();
  private manifestMtime(vaultDir: string, path: string): number {
    try { return statSync(join(vaultDir, ...path.split('/'), SAVEPOINT_MANIFEST)).mtimeMs; } catch { return -1; }
  }
  private knownDamaged(vaultDir: string, path: string): boolean {
    const c = this.spCheck.get(path);
    return !!c && c.damaged && c.mtime === this.manifestMtime(vaultDir, path);
  }
  /** 回傳這次是不是新發現的損壞(之前沒標過)。驗證結果存進設定,重開主控台不必重算大檔的 sha256。 */
  private markDamaged(vaultDir: string, path: string, damaged: boolean): boolean {
    const mtime = this.manifestMtime(vaultDir, path);
    const prev = this.spCheck.get(path);
    const fresh = damaged && !(prev && prev.damaged && prev.mtime === mtime);
    this.spCheck.set(path, { mtime, damaged });
    for (const [id, c] of this.spCache) if (c.list.some(s => s.path === path)) this.spCache.delete(id);
    if (this.vault?.dir === vaultDir) {
      try { this.store.setSetting('savepointCheck', JSON.stringify({ vault: vaultDir, entries: Object.fromEntries(this.spCheck) })); } catch (e) { console.error('記下存點檢查結果失敗', e); }
    }
    return fresh;
  }
  private loadSavepointChecks(vaultDir: string): void {
    this.spCheck.clear();
    try {
      const saved = JSON.parse(this.store.getSetting('savepointCheck') ?? 'null');
      if (saved?.vault !== vaultDir || !saved.entries || typeof saved.entries !== 'object') return;
      for (const [p, v] of Object.entries(saved.entries as Record<string, { mtime: unknown; damaged: unknown }>)) {
        if (typeof v?.mtime === 'number' && typeof v.damaged === 'boolean') this.spCheck.set(p, { mtime: v.mtime, damaged: v.damaged });
      }
    } catch { /* 存壞了就重新檢查 */ }
  }
  /** 這份存點完不完整(有快取就用快取);讀不到(被鎖住等)回傳 null,不記下來。 */
  private async savepointOk(vaultDir: string, path: string): Promise<boolean | null> {
    const c = this.spCheck.get(path);
    if (c && c.mtime === this.manifestMtime(vaultDir, path)) return !c.damaged;
    const r = await verifySavepoint(vaultDir, path);
    if (!r.ok && !r.damaged) return null;
    if (this.markDamaged(vaultDir, path, !r.ok)) this.spNewDamage = true;
    return r.ok;
  }
  /** savepointOk 新驗出損壞時設成 true;呼叫端決定要不要重寫統計檔後清掉。 */
  private spNewDamage = false;
  /**
   * 接回時要用的存點:這段對話、新到舊第一份驗證過沒損壞的;同時回傳跳過幾份損壞的。
   * 和統計檔的「還原對象」(第一份 可還原 = 沒標損壞)一致:這裡驗出損壞就記下來並讓統計檔重寫。
   */
  // 讀不到(被鎖住)的那份不往較舊的找:還原不覆蓋檔案,先放回較舊的就再也放不回較新的那份(會默默少一段對話)
  private async pickSavepoint(vaultDir: string, nodeId: string, backend: Backend, sessionId: string): Promise<{ sp: SavepointSummary | null; damaged: number; locked: boolean }> {
    let damaged = 0;
    let out: { sp: SavepointSummary | null; damaged: number; locked: boolean } | null = null;
    for (const s of savepointSummaries(vaultDir, nodeId)) {
      if (s.sessionId !== sessionId || s.backend !== backend) continue;
      const ok = await this.savepointOk(vaultDir, s.path);
      if (ok) { out = { sp: s, damaged, locked: false }; break; }
      if (ok === null) { out = { sp: null, damaged, locked: true }; break; }
      damaged++;
    }
    // 新驗出損壞才重寫統計檔(快取命中的不必)
    if (this.spNewDamage) { this.spNewDamage = false; this.onStatsDirty?.(); }
    return out ?? { sp: null, damaged, locked: false };
  }
  /**
   * 背景檢查(啟動時一次):原檔已被清掉的已終止節點,把它們的存點從新到舊驗到第一份沒損壞的為止,
   * 讓統計檔的「損壞」「還原對象」在使用者按喚醒之前就是對的。一次只驗一份,不擋其他工作。
   */
  private spChecking = false;
  private spCheckRetry = 0;
  private async checkRestoreTargets(): Promise<void> {
    const vault = this.vault;
    if (!vault) return;
    // 三家的可用狀態還沒探測完:晚一點再試(最多再等兩次)
    if (this.capabilities.size === 0) {
      if (this.spCheckRetry++ < 2) setTimeout(() => { void this.checkRestoreTargets().catch(e => console.error('檢查存點失敗', e)); }, 30_000).unref?.();
      return;
    }
    if (this.spChecking) return;
    this.spChecking = true;
    try {
      for (const r of this.store.loadRemovedAgents()) {
        if (this.vault !== vault) return;
        const a = r.agent;
        if (a.parentId || !a.sessionId || this.capabilities.get(a.backend)?.simulated !== false) continue;
        // 用統計檔共用的對話檔索引(60 秒),不必每個節點各掃一次工具資料夾
        if (this.sessionFileOk(a.backend, a.sessionId)) continue;
        for (const s of savepointSummaries(vault.dir, a.id)) {
          if (this.vault !== vault) return;
          if (s.sessionId !== a.sessionId || s.backend !== a.backend) continue;
          const ok = await this.savepointOk(vault.dir, s.path);
          if (ok !== false) break;
        }
      }
    } finally {
      this.spChecking = false;
      if (this.spNewDamage && this.vault === vault) { this.spNewDamage = false; this.onStatsDirty?.(); }
    }
  }

  /**
   * 工具資料夾裡還有沒有這段對話的主檔:每家每 60 秒掃一次資料夾建成 id 的集合(統計檔有上百個節點時不必各自走整棵資料夾)。
   * 這是快照:閒置時檔案被清掉,要等下一次統計重寫才反映;真正接回時(S3)會再查一次。假資料後台一律當作還在(不查真正的家目錄)。
   */
  private sessionIdx = new Map<Backend, { at: number; ids: Set<string> }>();
  private sessionFileOk(backend: Backend, sessionId: string): boolean {
    if (this.capabilities.get(backend)?.simulated !== false || !isBuiltinBackend(backend)) return true;
    let hit = this.sessionIdx.get(backend);
    if (!hit || Date.now() - hit.at >= 60_000) {
      hit = { at: Date.now(), ids: sessionIndex(backend, this.sessionRoots) };
      this.sessionIdx.set(backend, hit);
    }
    return hit.ids.has(sessionId.toLowerCase());
  }

  /** wake 網址用:節點在面板上、或是已終止還能接回(回傳要接回的 session 資料);都不是就是 null。 */
  wakeTarget(id: string): WakeTarget {
    const merged = !this.agents.has(id) ? this.aliasedTo(id) : null;
    if (merged) { const k = this.knownNodes(); return { kind: 'unavailable', name: k.get(id)?.name ?? id, reason: `這個節點已經用別名併進「${k.get(merged)?.name ?? '其他節點'}」,不能單獨接回` }; }
    // 和統計檔的「可接回」用同一份已終止節點清單(loadRemovedAgents)與同一個判斷(canWake:基本條件 + 原檔或存點)
    const vault = this.vault;
    return wakeTargetOf(id, [...this.agents.values()], this.store.loadRemovedAgents().map(r => r.agent), p => existsSync(p),
      // 使用者主動觸發、只查一筆:即時查檔案(統計檔的索引最多 60 秒前,剛建立的對話可能還不在索引裡)
      (b, sid) => this.capabilities.get(b)?.simulated !== false || !isBuiltinBackend(b) || sessionMainExists(b, sid, this.sessionRoots),
      nodeId => {
        const removed = this.store.loadRemovedAgents().find(r => r.agent.id === nodeId)?.agent;
        return !!vault && !!removed?.sessionId && this.savepointList(vault.dir, nodeId).some(s => s.sessionId === removed.sessionId && !s.damaged);
      },
      nodeId => canRebuildWorktree(this.store.loadRemovedAgents().find(r => r.agent.id === nodeId)?.agent.worktree));
  }
  agentById(id: string): AgentInfo | undefined { return this.agents.get(id); }
  /** 面板上的所有節點(不建完整快照;白板算成員這類頻繁呼叫用)。 */
  agentList(): AgentInfo[] { return [...this.agents.values()]; }
  /** 目前的總管節點 id(沒有是 null)。 */
  snapshotChiefId(): string | null { return this.chiefId; }

  /** 記錄任務寫成了哪份判例、或正在等節點撰寫。 */
  patchTaskCase(taskId: string, patch: { caseId?: string; casePending?: boolean; caseSuggested?: string }): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    if (patch.caseId !== undefined) task.caseId = patch.caseId;
    if (patch.caseSuggested !== undefined) task.caseSuggested = patch.caseSuggested;
    if (patch.casePending !== undefined) { if (patch.casePending) task.casePending = true; else delete task.casePending; }
    this.pushTask(task);
  }

  /** 判例的偵測與填欄位用:任務期間節點說了幾則話、失敗幾次(錯誤事件,加上這次是重試上一次失敗的同一句指令)。 */
  caseFacts(task: TaskInfo): { agentMessages: number; failures: number; files: number } {
    const events = this.store.agentEventsBetween(task.agentId, task.startedAt, task.endedAt ?? Date.now());
    const c = task.changes;
    const prev = [...this.tasks.values()].filter(t => t.agentId === task.agentId && t.startedAt < task.startedAt).sort((a, b) => b.startedAt - a.startedAt)[0];
    return {
      files: caseFileCount(c, new Set(changesFromEvents(events).files.map(f => f.path)).size),
      agentMessages: events.filter(e => e.type === 'message' && e.role === 'agent').length,
      failures: events.filter(e => e.type === 'error').length + (prev && prev.status === 'failed' && prev.title === task.title ? 1 : 0),
    };
  }

  /** 使用者驗收或退回一個已結束的任務;null 清除判斷。還在執行的任務不能驗收。 */
  setTaskVerdict(taskId: string, verdict: TaskVerdict): void {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error('找不到這個任務');
    if (verdict !== null && verdict !== 'accepted' && verdict !== 'rejected') throw new Error('不正確的驗收結果');
    if (task.endedAt === null) throw new Error('任務還沒結束,結束後才能驗收。');
    if ((task.verdict ?? null) === verdict) return;
    task.verdict = verdict;
    this.pushTask(task);
  }

  setMemoryVault(v: MemoryVault): void {
    this.vault = v;
    this.spCache.clear();
    this.sessionIdx.clear();
    // 當機或強制關閉時留下的存點暫存資料夾(超過 1 小時)在啟動時清掉
    void cleanStaleSavepointTemps(v.dir).catch(e => console.error('清除存點暫存資料夾失敗', e));
    // 存點損壞的背景檢查等啟動穩定後再做(三家的可用狀態要先探測完)
    this.loadSavepointChecks(v.dir);
    this.spCheckRetry = 0;
    setTimeout(() => { void this.checkRestoreTargets().catch(e => console.error('檢查存點失敗', e)); }, 15_000).unref?.();
  }

  /** 記憶工具用:呼叫者的身分(是不是總管、名稱、工作目錄);找不到節點回傳 null。 */
  memoryCaller(agentId: string): MemoryCaller | null {
    const a = this.agents.get(agentId);
    return a ? { id: a.id, name: a.name, cwd: a.cwd, isChief: a.id === this.chiefId } : null;
  }

  /** 記憶工具用的相依項目;記憶庫還沒啟動時回傳 null。 */
  memoryDeps(): MemoryToolsDeps | null {
    const vault = this.vault;
    if (!vault) return null;
    return {
      vaultDir: vault.dir,
      list: () => vault.list(),
      rescan: () => { vault.rescan(); },
      nodes: () => [...this.agents.values()].filter(a => !a.parentId).map(a => ({ id: a.id, name: a.name, backendLabel: backendLabel(a.backend), model: a.model, character: a.character })),
      project: cwd => projectOf(cwd),
      head: gitHead,
      commitsAhead: gitCommitsAhead,
      noteChief: text => { this.chiefNotes.push(text); },
      now: () => Date.now(),
    };
  }

  /** 取出並清掉給總管的記憶通知。 */
  private takeChiefNotes(agent: AgentInfo): string {
    if (agent.id !== this.chiefId || !this.chiefNotes.length) return '';
    const out = this.chiefNotes.join('\n\n');
    this.chiefNotes = [];
    return `${out}\n\n`;
  }

  /** 總管看的節點(不含總管自己)與各自的特長(取自節點側寫)。 */
  private chiefNodes(): { nodes: StatsNode[]; strengths: Map<string, string> } {
    const nodes: StatsNode[] = [...this.agents.values()].filter(a => !a.parentId && a.id !== this.chiefId)
      .map(a => ({ id: a.id, name: a.name, backendLabel: backendLabel(a.backend), model: a.model }));
    const strengths = new Map<string, string>();
    if (this.vault) for (const n of nodes) { const t = readNodeStrengths(this.vault.dir, n); if (t) strengths.set(n.id, t); }
    return { nodes, strengths };
  }

  /** 總管守則用:每個最上層節點(不含總管自己)的統計。資料取自資料庫,包含任務面板已清除的任務。 */
  private chiefStats(): string {
    const stats = computeNodeStats(this.store.loadTasksForStats(Date.now() - STATS_DAYS * 24 * 3600 * 1000), isWorkTask);
    const { nodes, strengths } = this.chiefNodes();
    return chiefStatsSection(nodes, stats, Date.now(), undefined, strengths);
  }

  /** 節點名單(白板 #219):判斷要不要在指令前附差異。 */
  private chiefRoster(): RosterEntry[] {
    const { nodes, strengths } = this.chiefNodes();
    return nodes.map(n => ({ ...n, strengths: strengthsLine(strengths.get(n.id) ?? '').replace(/^\s*特長:/, '') }));
  }

  /**
   * 總管在平常的指令前補充節點名單的變化(白板 #219):只有節點新增、移除、改名、換模型或特長更新時才附一行差異,
   * 不再整份重貼統計(完成數每個任務都會變,整份重貼幾乎每次都會出現,總管也不靠它判斷)。
   * 完整統計在總管守則裡(session 啟動與守則更新時帶上,見 chiefRules);離上次檢查不到 CHIEF_STATS_MS 時不檢查。
   */
  private takeStatsNotice(agent: AgentInfo): string {
    if (agent.id !== this.chiefId || Date.now() - this.chiefStatsSent.at < CHIEF_STATS_MS) return '';
    const roster = this.chiefRoster();
    // 還沒有基準(例如守則還沒送過):先記下來,不把整份名單當成「新增」貼出去
    const diff = this.chiefStatsSent.at ? rosterDiff(this.chiefStatsSent.roster, roster) : '';
    this.chiefStatsSent = { roster, at: Date.now() };
    if (!diff) return '';
    return `(主控台通知:節點名單有變:${diff}。各節點的即時狀態用 list_nodes 查,特長與經驗用 memory_search 查。)

`;
  }

  /** 把任務的變更送交另一個節點審查。提示詞在這裡組合,diff 由 taskChanges() 取得完整內容。 */
  async requestReview(taskId: string, reviewerId: string, note = '', source: SpeechSource = 'desktop'): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error('找不到這個任務');
    if (reviewerId === task.agentId) throw new Error('不能送給產生這個任務的節點自己審查。');
    const reviewer = this.reviewTarget(reviewerId, '審查節點', true);
    const set = await this.taskChanges(taskId);
    if (!set.files.length) throw new Error('這個任務沒有修改任何檔案,沒有東西可以審查。');
    const author = this.agents.get(task.agentId);
    const prompt = formatReviewPrompt({
      title: task.title,
      author: { name: task.agentName, backend: backendLabel(task.backend), model: task.model },
      changeCwd: this.taskCwd.get(task.id) ?? author?.cwd ?? '',
      reviewerCwd: reviewer.cwd,
      set,
      note,
    });
    const queued = await this.send(reviewerId, prompt, [], 'user', source);
    const title = task.title.length > 40 ? `${task.title.slice(0, 40)}…` : task.title;
    // 審查節點正在忙而改成排隊時,請求還沒出現在對話裡:不寫「上面是…」
    if (!queued) this.onAdapterEvent(reviewerId, { type: 'note', text: `上面是 ${task.agentName} 的任務「${title}」的審查請求(${set.files.length} 個檔案),只需回覆審查意見。` });
    if (author) this.onAdapterEvent(task.agentId, { type: 'note', text: queued ? `已把任務「${title}」的審查請求排進 ${reviewer.name} 的佇列,它目前的工作完成後會開始審查。` : `已把任務「${title}」的變更送交 ${reviewer.name} 審查。` });
  }

  private worktreeOf(id: string): { agent: AgentInfo; wt: WorktreeInfo } {
    const agent = this.agents.get(id);
    if (!agent?.worktree) throw new Error('這個節點沒有獨立工作區。');
    if (BUSY.has(agent.state)) throw new Error('節點還在執行,等它停下來再操作。');
    return { agent, wt: agent.worktree };
  }

  async worktreeStatus(id: string): Promise<WorktreeStatus | null> {
    const wt = this.agents.get(id)?.worktree;
    return wt ? worktreeStatus(wt) : null;
  }

  private lastTitle(id: string, fallback: string): string {
    const t = [...this.tasks.values()].filter(x => x.agentId === id).sort((a, b) => b.startedAt - a.startedAt)[0];
    return (t?.title ?? fallback).slice(0, 72);
  }

  /** 把節點工作區的成果合併回原本的分支。 */
  async mergeWorktree(id: string): Promise<string> {
    const { agent, wt } = this.worktreeOf(id);
    const sha = await mergeBack(wt, this.lastTitle(id, `${agent.name} 的工作`));
    this.onAdapterEvent(id, { type: 'note', text: `已把分支 ${wt.branch} 合併回 ${wt.base}(${sha})。` });
    return sha;
  }

  async openPullRequest(id: string): Promise<string> {
    const { agent, wt } = this.worktreeOf(id);
    const url = await openPullRequest(wt, this.lastTitle(id, `${agent.name} 的工作`));
    this.onAdapterEvent(id, { type: 'note', text: `已推送分支 ${wt.branch} 並開啟 PR:${url}` });
    return url;
  }

  clearFinishedTasks(): void {
    for (const [id, t] of this.tasks) if (t.endedAt !== null) { this.tasks.delete(id); this.taskStatus.delete(id); }
    this.store.deleteFinishedTasks();
    this.broadcast({ tasks: [...this.tasks.values()] });
  }

  private startTask(agent: AgentInfo, text: string, source: SpeechSource, project?: TaskInfo['project'], from?: TaskFrom): TaskInfo {
    const task: TaskInfo = {
      id: randomUUID(),
      agentId: agent.id,
      agentName: agent.name,
      backend: agent.backend,
      model: agent.model,
      title: text.replace(/\s+/g, ' ').trim().slice(0, 200),
      status: 'running',
      note: '',
      startedAt: Date.now(),
      endedAt: null,
      steps: [],
      subs: [],
      changes: null,
      source,
      ...(from ? { from } : {}),
      ...(project ? { project } : {}),
    };
    this.interrupted.delete(agent.id);
    this.turnText.delete(agent.id);
    this.taskCwd.set(task.id, agent.cwd);
    this.tasks.set(task.id, task);
    this.current.set(agent.id, task.id);
    this.pushTask(task);
    if (task.from?.board) { try { this.board?.taskStarted(task); } catch (e) { console.error('白板更新失敗', e); } }
    if (task.from?.companion) { try { this.companionSvc?.taskStarted(task); } catch (e) { console.error('桌面助手更新失敗', e); } }
    return task;
  }

  private async captureBase(agent: AgentInfo, task: TaskInfo): Promise<void> {
    // 假資料節點不拍快照;NEXUS_FAKE_SNAPSHOT=1 時照拍,讓測試能在假資料模式看到真正的差異
    if (agent.simulated && process.env.NEXUS_FAKE_SNAPSHOT !== '1') return;
    // 很大的資料夾可能要掃很久;超過時間就不等了,這個任務改用工具回報的修改
    const base = await Promise.race([snapshotTree(agent.cwd).catch(() => null), new Promise<null>(r => setTimeout(() => r(null), 8000))]);
    task.changes = { git: base !== null, base, end: null, files: 0, added: 0, removed: 0 };
    this.pushTask(task);
  }

  private async captureEnd(task: TaskInfo): Promise<void> {
    const c = task.changes;
    const cwd = this.taskCwd.get(task.id);
    if (!c || !cwd) return;
    if (c.git && c.base) {
      const end = await snapshotTree(cwd).catch(() => null);
      if (!end) return;
      // 摘要算完再一起寫入,避免畫面看到「已有結束快照但數字還是 0」的中間狀態
      const sum = await summarizeTrees(cwd, c.base, end);
      Object.assign(c, sum, { end });
    } else {
      const set = changesFromEvents(this.store.agentEventsBetween(task.agentId, task.startedAt, task.endedAt ?? Date.now()));
      c.files = new Set(set.files.map(f => f.path)).size;
      c.added = set.files.reduce((n, f) => n + f.added, 0);
      c.removed = set.files.reduce((n, f) => n + f.removed, 0);
    }
    this.pushTask(task);
  }

  /** git 歷史視窗(#247,只讀):節點工作目錄所在版本庫的分支與一頁提交。ref 是 HEAD 或分支清單裡的分支時只看那一條,其他(含沒給)都是全部本機分支。 */
  async gitHistory(agentId: string, opts: { ref?: string; skip?: number } = {}): Promise<GitHistoryView> {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error('找不到這個節點');
    const top = agent.cwd ? await repoTop(agent.cwd) : null;
    if (!top) return { repo: '', branch: '', ref: '', branches: [], commits: [], more: false, note: '這個節點的工作目錄不是 git 版本庫。' };
    const [branch, names] = await Promise.all([currentBranch(top), listBranches(top)]);
    const want = opts.ref ?? '';
    const ref = want === 'HEAD' || names.includes(want) ? want : '';
    const page = await readLog(top, ref || null, Number.isFinite(opts.skip) ? Number(opts.skip) : 0);
    const att = await this.gitAttribution(top, names);
    const nodesOn = (name: string) => [...this.agents.values()].filter(a => !a.parentId && a.worktree?.branch === name).map(a => a.name);
    return {
      repo: top,
      branch,
      ref,
      branches: names.map(name => ({ name, current: name === branch, nodes: nodesOn(name) })),
      commits: page.commits.map(c => ({ ...c, by: attribute(c, att) })),
      more: page.more,
      note: '',
    };
  }

  /** git 歷史視窗:一個提交的訊息與差異。 */
  async gitCommit(agentId: string, hash: string): Promise<GitCommitDetail> {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error('找不到這個節點');
    const top = agent.cwd ? await repoTop(agent.cwd) : null;
    if (!top) throw new Error('這個節點的工作目錄不是 git 版本庫');
    const full = await resolveCommit(top, String(hash ?? ''));
    if (!full) throw new Error('找不到這個提交');
    const d = await commitDetail(top, full);
    const att = await this.gitAttribution(top, await listBranches(top));
    return { ...d, by: attribute(d, att) };
  }

  /**
   * 判斷提交是哪個節點做的:變更檢視提交的(確定)、節點獨立工作區分支上的(確定)、
   * 提交時間落在某個在這個版本庫工作的節點有改檔案的任務期間(只能算可能)。
   */
  private gitAttrCache: { key: string; at: number; att: Promise<AttributionInput> } | null = null;
  /** 同一個版本庫 1 分鐘內重用(上下鍵逐筆看提交時不必每次重查)。 */
  private gitAttribution(top: string, branches: string[]): Promise<AttributionInput> {
    const key = [top, ...branches].join('\u0000');
    const hit = this.gitAttrCache;
    if (hit && hit.key === key && Date.now() - hit.at < 60_000) return hit.att;
    const att = this.buildGitAttribution(top, branches);
    this.gitAttrCache = { key, at: Date.now(), att };
    att.catch(() => { if (this.gitAttrCache?.att === att) this.gitAttrCache = null; });
    return att;
  }

  private async buildGitAttribution(top: string, branches: string[]): Promise<AttributionInput> {
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const root = norm(top);
    const inRepo = (p: string | undefined) => !!p && (norm(p) === root || norm(p).startsWith(root + '/'));
    const branch = new Map<string, string>();
    for (const a of this.agents.values()) {
      const w = a.worktree;
      if (a.parentId || !w || !branches.includes(w.branch) || !/^[\w.][\w./-]*$/.test(w.base)) continue;
      for (const h of await branchOnly(top, w.branch, w.base)) branch.set(h, a.name);
    }
    const stored = new Map(this.store.loadTasksForStats(0, 20000).map(t => [t.id, t]));
    for (const t of this.tasks.values()) stored.set(t.id, t);
    const committed: AttributionInput['committed'] = [];
    const tasks: AttributionInput['tasks'] = [];
    for (const t of stored.values()) {
      const name = this.agents.get(t.agentId)?.name ?? t.agentName;
      const cwd = this.taskCwd.get(t.id) ?? this.agents.get(t.agentId)?.cwd;
      // 變更檢視提交的只認在這個版本庫(或節點獨立工作區所屬的版本庫)的任務,避免別的版本庫的短雜湊撞到
      if (t.changes?.committed && (inRepo(cwd) || inRepo(this.agents.get(t.agentId)?.worktree?.repoRoot))) committed.push({ sha: t.changes.committed, name });
      if (inRepo(cwd) && (t.changes?.files ?? 0) > 0) tasks.push({ name, from: t.startedAt, to: t.endedAt ?? Date.now() });
    }
    return { committed, branch, tasks };
  }

  /** 變更檢視用:任務期間的完整差異。任務還在執行時,以現在的工作區當作結束點。 */
  async taskChanges(taskId: string): Promise<ChangeSet> {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error('找不到這個任務');
    const cwd = this.taskCwd.get(task.id) ?? this.agents.get(task.agentId)?.cwd;
    const c = task.changes;
    if (c?.git && c.base && cwd) {
      const end = c.end ?? await snapshotTree(cwd).catch(() => null);
      if (end) return diffTrees(cwd, c.base, end);
    }
    return changesFromEvents(this.store.agentEventsBetween(task.agentId, task.startedAt, task.endedAt ?? Date.now()));
  }

  private pushTask(task: TaskInfo): void {
    this.store.saveTask(task);
    // 今天的任務統計:狀態有變才重算
    if (this.taskStatus.get(task.id) !== task.status) {
      this.taskStatus.set(task.id, task.status);
      this.store.recordTask(task.id, localDate(task.startedAt), task.agentId, task.status);
      this.scheduleDashboard();
    }
    this.broadcast({ task: { ...task, steps: [...task.steps], subs: task.subs.map(s => ({ ...s })) } });
  }

  /** 回傳這次結束的任務;任務不存在或已經結束時是 null。 */
  private finishTask(agentId: string, status: TaskStatus, note = '', keepCurrent = false): TaskInfo | null {
    const task = this.tasks.get(this.current.get(agentId) ?? '');
    if (!task || task.endedAt !== null) return null;
    task.status = status;
    task.endedAt = Date.now();
    if (note) task.note = note;
    // 預設驗收:正常完成的工作任務直接算驗收,使用者按「退回」才改(主控台自己發出的封存、判例、草稿請求不算工作)
    if (status === 'done' && !task.verdict && isWorkTask(task)) task.verdict = 'accepted';
    for (const s of task.subs) if (s.status === 'running') s.status = status === 'failed' ? 'failed' : 'done';
    if (!keepCurrent) this.current.delete(agentId);
    this.interrupted.delete(agentId);
    this.pushTask(task);
    if (task.from?.call) { try { this.calls.taskEnded(task.id); } catch (e) { console.error('通話更新失敗', e); } }
    if (task.from?.companion) { try { this.companionSvc?.taskEnded(task); } catch (e) { console.error('桌面助手更新失敗', e); } }
    if (task.from?.board) { try { this.board?.taskEnded(task, summarizeForSpeech(this.turnText.get(agentId) ?? [])); } catch (e) { console.error('白板更新失敗', e); } }
    // 判例請求的回合結束:節點沒有提交(判斷不值得記)時清掉待撰寫的記號
    if (task.source === 'case') { try { this.cases?.requestEnded?.(task); } catch (e) { console.error('判例請求收尾失敗', e); } }
    // 吞掉失敗:結束快照算不出來時,判例偵測改用事件推得的檔案數(見 caseFacts);這個 promise 不會 reject
    const endCapture: Promise<void> = this.captureEnd(task).catch(e => { console.error('結束快照失敗', e); }).then(() => { if (this.endCaptures.get(task.id) === endCapture) this.endCaptures.delete(task.id); });
    this.endCaptures.set(task.id, endCapture);
    // 回憶錄或記憶草稿請求的回合結束了還沒提交:清掉那份請求(之後不能再被叫去補交)
    try { this.memoir?.turnEnded(agentId, task.title, task); } catch (e) { console.error('清除記憶請求失敗', e); }
    return task;
  }

  /** 回合結束時的語音播報:只播使用者從桌面發起的回合(舊任務沒有來源,當成桌面)。 */
  private speakEnd(agent: AgentInfo, task: TaskInfo | null, failed?: 'error' | 'lost'): void {
    if (!task || (task.source ?? 'desktop') !== 'desktop') return;
    const base = { agentId: agent.id, agentName: agent.name, ts: Date.now() };
    if (failed) this.speak({ ...base, kind: 'failed', reason: failed, queuePaused: !!agent.queuePaused, taskId: task.id });
    else if (task.status === 'done') this.speak({ ...base, kind: 'done', taskId: task.id, summary: summarizeForSpeech(this.turnText.get(agent.id) ?? []) });
    this.turnText.delete(agent.id);
  }

  /** 依節點的事件更新它目前的任務;任務的狀態只由事件決定。 */
  private trackTask(agent: AgentInfo, e: AdapterEvent): void {
    const task = this.tasks.get(this.current.get(agent.id) ?? '');
    if (!task) return;
    switch (e.type) {
      case 'state':
        if (e.state === 'planning' || e.state === 'working' || e.state === 'awaiting') {
          const status: TaskStatus = e.state === 'awaiting' ? 'awaiting' : 'running';
          // 被標成失聯後又收到事件:任務其實還在跑,恢復成進行中
          if (task.endedAt !== null) { task.endedAt = null; task.note = ''; }
          else if (task.status === status) return;
          task.status = status;
          this.pushTask(task);
        } else if (e.state === 'idle') {
          // 後台自己取消的回合(Codex、ACP)也會回到待命,由轉接器以 outcome 標明
          const ended = this.finishTask(agent.id, this.interrupted.has(agent.id) || e.outcome === 'interrupted' ? 'interrupted' : 'done');
          this.speakEnd(agent, ended);
          // 判例:正常完成的任務是不是困難任務,是的話請承辦節點把解法寫下來。
          // 協作流程的交辦不偵測:否則判例服務會在流程中途對節點排入「撰寫判例」的指令
          // 等結束快照算完再判斷,「有沒有真的改檔案」才有資料
          if (ended?.status === 'done') this.stuck.ok(agent.id);
          if (ended?.status === 'done' && !ended.from?.flow) {
            const done = ended;
            // 最多等 15 秒:結束快照卡住時照樣判斷(檔案數改用事件推得的)
            const wait = this.endCaptures.get(done.id) ?? Promise.resolve();
            let timer: NodeJS.Timeout | undefined;
            void Promise.race([wait, new Promise<void>(r => { timer = setTimeout(r, CASE_CAPTURE_WAIT_MS); })])
              .then(() => { clearTimeout(timer); this.cases?.onTaskEnded(done); }, () => { clearTimeout(timer); this.cases?.onTaskEnded(done); });
          }
        } else if (e.state === 'error') {
          const failed = this.finishTask(agent.id, 'failed', e.detail ?? '');
          this.speakEnd(agent, failed, 'error');
          this.quotaFailed(agent, failed, e.detail ?? '');
        } else if (e.state === 'lost') {
          this.speakEnd(agent, this.finishTask(agent.id, 'failed', e.detail || '失聯', true), 'lost');
        } else if (e.state === 'sleeping') {
          this.finishTask(agent.id, 'interrupted', '節點休眠');
        }
        return;
      case 'plan':
        task.steps = e.steps;
        this.pushTask(task);
        return;
      case 'subagent': {
        if (e.phase === 'start') {
          if (!task.subs.some(s => s.id === e.subId)) task.subs.push({ id: e.subId, name: e.name.slice(0, 40), status: 'running' });
        } else {
          const sub = task.subs.find(s => s.id === e.subId);
          if (sub) sub.status = e.failed ? 'failed' : 'done';
        }
        this.pushTask(task);
        return;
      }
      case 'error':
        if (task.endedAt === null) task.note = e.message.slice(0, 160);
        return;
      default:
        return;
    }
  }

  /** 節點呼叫子代理時,自動在面板上加一個子節點。 */
  private addSub(parent: AgentInfo, subId: string, name: string): void {
    const key = `${parent.id}:${subId}`;
    if (this.subs.has(key)) return;
    const child: AgentInfo = {
      id: randomUUID(),
      name: (name.trim() || '子代理').slice(0, 40),
      character: parent.character,
      backend: parent.backend,
      cwd: parent.cwd,
      permissionMode: parent.permissionMode,
      model: '',
      context: null,
      parentId: parent.id,
      sessionId: null,
      state: 'working',
      detail: '啟動中',
      pendingApproval: null,
      pendingQuestion: null,
      worktree: null,
      spent: { tokens: 0, usd: 0 },
      terminal: false,
      simulated: parent.simulated,
      createdAt: Date.now(),
      queued: [],
      queuePaused: null,
    };
    this.subs.set(key, child.id);
    this.agents.set(child.id, child);
    this.broadcast({ agent: { ...child } });
  }

  /** 子代理結束:子節點先回到待命顯示結果,過一會兒自動移除。 */
  private finishSub(parentId: string, subId: string, failed: boolean): void {
    const childId = this.subs.get(`${parentId}:${subId}`);
    if (!childId || !this.agents.has(childId)) return;
    this.onAdapterEvent(childId, { type: 'state', state: failed ? 'error' : 'idle', detail: failed ? '失敗' : '已完成' });
    setTimeout(() => this.dropSub(childId), SUB_LINGER_MS).unref?.();
  }

  private dropSub(childId: string): void {
    if (!this.agents.delete(childId)) return;
    for (const [key, id] of this.subs) if (id === childId) this.subs.delete(key);
    this.broadcast({ removedId: childId });
  }

  private dropSubsOf(parentId: string): void {
    for (const a of [...this.agents.values()]) if (a.parentId === parentId) this.dropSub(a.id);
  }

  /** 失聯偵測:行程還在但太久沒有任何事件。之後若又收到事件,狀態會自然恢復。 */
  private watchdogTick(): void {
    const now = Date.now();
    this.idleSleepTick(now);
    try { this.quotaResume.tick(); } catch (e) { console.error('額度恢復檢查失敗', e); }
    for (const agent of this.agents.values()) {
      if (agent.state !== 'planning' && agent.state !== 'working') continue;
      if (!this.sessions.has(agent.id)) continue;
      const quiet = now - (this.lastEvent.get(agent.id) ?? now);
      if (quiet < STALL_MS) continue;
      const mins = Math.max(1, Math.round(STALL_MS / 60000));
      this.onAdapterEvent(agent.id, { type: 'error', message: `超過 ${mins} 分鐘沒有收到任何回應。可以繼續等待,或按「重新連線」重啟這個節點。` });
      this.onAdapterEvent(agent.id, { type: 'state', state: 'lost', detail: '久未回應' });
    }
  }

  /** 閒置自動休眠:開啟時,待命超過門檻的頂層節點自動休眠(排除條件見 shouldAutoSleep 與 sleepBlocker)。 */
  private idleSleepTick(now: number): void {
    if (!this.idleSleep.on) return;
    const thresholdMs = this.idleSleepTestMs || this.idleSleep.minutes * 60000;
    for (const agent of [...this.agents.values()]) {
      if (agent.parentId || agent.state !== 'idle' || this.idleSleeping.has(agent.id)) continue;
      if (!shouldAutoSleep(agent, { now, thresholdMs, isChief: agent.id === this.chiefId, blocker: this.sleepBlocker(agent.id) ?? linkBlocker(this.links, agent.id) })) continue;
      const text = this.idleSleepTestMs ? `閒置超過 ${Math.max(1, Math.round(thresholdMs / 1000))} 秒(測試門檻)` : `閒置超過 ${this.idleSleep.minutes} 分鐘`;
      this.onAdapterEvent(agent.id, { type: 'note', text: `${text},主控台自動讓它休眠;白板派工會自動喚醒。` });
      this.idleSleeping.add(agent.id);
      void this.sleep(agent.id).catch(() => { /* 休眠失敗就維持待命,下次檢查再試 */ }).finally(() => this.idleSleeping.delete(agent.id));
    }
  }

  /** 假資料節點在待命時偶爾自己收到一句指令,讓面板持續有動靜。 */
  private autopilotTick(): void {
    if (!this.autopilot) return;
    for (const agent of this.agents.values()) {
      // 有排隊指令的節點交給佇列,不插入示範指令;達到上限時也不排隊
      if (agent.simulated && agent.state === 'idle' && this.sessions.has(agent.id) && !agent.queued.length && !this.starting.has(agent.id) && Math.random() < 0.3) {
        void this.send(agent.id, DEMO_PROMPTS[Math.floor(Math.random() * DEMO_PROMPTS.length)], [], 'autopilot');
      }
    }
  }
}

/** 專案類型的快取(只有專案ID、任務沒記下類型時用);程式執行期間不重算。 */
const projectKinds = new Map<string, 'git' | '資料夾'>();
function projectKindOf(id: string): 'git' | '資料夾' {
  let kind = projectKinds.get(id);
  if (!kind) { kind = projectKindFromPath(id); projectKinds.set(id, kind); }
  return kind;
}

/** 節點目前側寫(依節點 ID 找,見 nodeProfilePath)裡「特長」一段;沒有側寫或讀不到就是空字串。 */
function readLiveTraits(vaultDir: string, node: { id: string; name: string }): string {
  try { return extractSection(readFileSync(join(vaultDir, ...nodeProfilePath(vaultDir, node).split('/')), 'utf8'), '特長'); } catch { return ''; }
}