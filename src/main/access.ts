import type { DispatchEntry, LinkInfo, MeetingView, RemoteAccess, RemoteRole, Snapshot, Update } from '../shared/types';
import type { DashboardData } from '../shared/dashboard';

/**
 * 遠端裝置的權限。每支配對的裝置有一個角色與節點範圍:
 * - full(完整):和坐在電腦前相同,不限節點。
 * - operator(操作):對範圍內的節點下指令、排隊、中斷、回應授權、回答提問、休眠與喚醒。
 * - viewer(唯讀):只能看範圍內節點的狀態與對話。
 * 非完整的角色不能新增或終止節點、改設定、編輯角色卡、看或產生配對碼、用終端機模式、瀏覽電腦的資料夾。
 *
 * 規則集中在這個檔案:每個功能需要的等級、要檢查哪個節點、要不要寫進操作紀錄。
 * 沒列出的功能一律當成只有完整角色能用(預設拒絕),新增功能時忘了登記也不會意外開放。
 * 這個檔案不依賴 Electron 或核心服務,可以單獨測試(tests/access.test.js)。
 */
export type Level = 'read' | 'operate' | 'admin';

export interface Rule {
  level: Level;
  /** 要檢查節點範圍時,節點從哪裡來:agent 是節點 id,task 是任務 id(再查它屬於哪個節點)。 */
  scope?: 'agent' | 'task';
  /** 成功時是否寫進操作紀錄;被拒絕的一律會記。 */
  log: boolean;
}

const RANK: Record<RemoteRole, number> = { viewer: 0, operator: 1, full: 2 };
const NEED: Record<Level, number> = { read: 0, operate: 1, admin: 2 };

export const FULL: RemoteAccess = { role: 'full', agents: null };

/** 把存檔或畫面送來的權限整理成合法的值;完整角色不限節點,看不懂的角色當成唯讀。 */
export function normalizeAccess(role: unknown, agents: unknown): RemoteAccess {
  const r: RemoteRole = role === 'full' || role === 'operator' || role === 'viewer' ? role : 'viewer';
  if (r === 'full') return FULL;
  const list = Array.isArray(agents) ? [...new Set(agents.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 80))].slice(0, 200) : null;
  return { role: r, agents: list };
}

export const roleAllows = (access: RemoteAccess, level: Level): boolean => RANK[access.role] >= NEED[level];

/** root 是節點所屬的最上層節點(子代理跟著呼叫它的節點);節點不存在時是 null。 */
export const visible = (access: RemoteAccess, root: string | null): boolean => access.agents === null || (root !== null && access.agents.includes(root));

const read = (scope?: Rule['scope']): Rule => ({ level: 'read', scope, log: false });
const operate = (scope?: Rule['scope'], log = true): Rule => ({ level: 'operate', scope, log });
const ADMIN: Rule = { level: 'admin', log: true };
const ADMIN_QUIET: Rule = { level: 'admin', log: false };

/**
 * 完整介面經 /api/rpc 呼叫的方法(名稱和主行程的方法表相同);第一個參數是節點或任務 id。
 * 語音模式(voiceStatus、voiceSet、voiceTranscribe)刻意不在方法表裡,只註冊給桌面畫面的 IPC,
 * 所以任何角色的遠端裝置都呼叫不到(/api/rpc 回「沒有這個功能」);要開放給遠端時再在這裡加規則。
 */
const RPC: Record<string, Rule> = {
  snapshot: read(),
  history: read('agent'),
  report: read('agent'),
  worktreeStatus: read('agent'),
  taskChanges: read('task'),
  // 驗收:操作以上的角色、只限看得到的節點(依任務 id 找節點)
  taskVerdict: operate('task'),
  // 記下解法:請節點撰寫判例,等於對節點下指令,所以和驗收一樣是操作以上的角色、只限看得到的節點
  markCase: operate('task'),
  // 儲存這段記憶:請節點整理對話草稿,等於對節點下指令;只看資訊的 draftInfo 是唯讀
  draftInfo: read('agent'),
  requestDraft: operate('agent'),
  // 寫回憶錄:同樣等於對節點下指令
  requestMemoir: operate('agent'),
  send: operate('agent'),
  enqueue: operate('agent'),
  cancelQueued: operate('agent'),
  editQueued: operate('agent'),
  resumeQueue: operate('agent'),
  approval: operate('agent'),
  answer: operate('agent'),
  interrupt: operate('agent'),
  sleep: operate('agent'),
  wake: operate('agent'),
  attachmentPreview: operate(undefined, false),
  // 角色的 Q 版頭像:只是畫面上的圖,看得到節點的角色就能讀
  getAvatar: read(),
  // 只有完整角色能用,而且只是讀取或太頻繁,不寫紀錄
  remoteStatus: ADMIN_QUIET, remoteAudit: ADMIN_QUIET, observeStatus: ADMIN_QUIET, getPersona: ADMIN_QUIET, oldSessions: ADMIN_QUIET, getAgyAllow: ADMIN_QUIET,
  findContinuable: ADMIN_QUIET,
  aliasView: ADMIN_QUIET,
  healthCheck: ADMIN_QUIET,
  findMemoryArchive: ADMIN_QUIET,
  // 主面板節點順序(白板 #180):只限完整權限;只是版面,不記進操作紀錄
  nodeOrder: ADMIN_QUIET,
  inspectDir: ADMIN_QUIET, termAttach: ADMIN_QUIET, termWrite: ADMIN_QUIET, termResize: ADMIN_QUIET,
};

/** 手機版頁面與 App 用的端點;鍵是「方法 路徑」。POST 的節點 id 在 body.id,GET 的在查詢參數 id 或 task。 */
const HTTP: Record<string, Rule> = {
  'GET /api/state': read(),
  'GET /api/meta': read(),
  'GET /api/stream': read(),
  'GET /api/portrait': read(),
  'GET /api/portrait-l2d': read(),
  'GET /api/history': read('agent'),
  'GET /api/file': read('agent'),
  'GET /api/worktree': read('agent'),
  'GET /api/changes': read('task'),
  'GET /api/dirs': ADMIN_QUIET,
  'GET /api/inspect': ADMIN_QUIET,
  'GET /api/oldsessions': ADMIN_QUIET,
  'GET /api/persona': ADMIN_QUIET,
  'POST /api/upload': operate(undefined, false),
  'POST /api/send': operate('agent'),
  'POST /api/enqueue': operate('agent'),
  'POST /api/cancelqueued': operate('agent'),
  'POST /api/editqueued': operate('agent'),
  'POST /api/resumequeue': operate('agent'),
  'POST /api/approve': operate('agent'),
  'POST /api/answer': operate('agent'),
  'POST /api/interrupt': operate('agent'),
  'POST /api/sleep': operate('agent'),
  'POST /api/wake': operate('agent'),
  // Nexus 通話:節點範圍檢查的對象是總管(remote.ts 把 body.id 換成總管);狀態查詢兼心跳,太頻繁不寫紀錄
  'POST /api/call/dial': operate('agent'),
  'POST /api/call/say': operate('agent'),
  'POST /api/call/status': operate('agent', false),
  'POST /api/call/hangup': operate('agent'),
  // 角色語音的音檔:跟著通話播放,一段一個請求,不寫紀錄
  'POST /api/call/audio': operate('agent', false),
  // 來電(白板 #83):拒接不限節點範圍;設定讀取所有角色可以,修改在 remote.ts 再限完整角色
  'POST /api/call/ring/decline': operate(),
  'POST /api/call/greeting': operate('agent', false),
  'POST /api/call/ring/settings': read(),
};

export const rpcRule = (method: string): Rule => (Object.hasOwn(RPC, method) ? RPC[method] : ADMIN);
export const httpRule = (method: string, path: string): Rule => { const k = `${method} ${path}`; return Object.hasOwn(HTTP, k) ? HTTP[k] : ADMIN; };

/** 操作紀錄裡的動作名稱:手機版端點對應到和完整介面相同的名稱。 */
const ACTION: Record<string, string> = {
  '/api/approve': 'approval', '/api/cancelqueued': 'cancelQueued', '/api/editqueued': 'editQueued', '/api/resumequeue': 'resumeQueue',
  '/api/opensession': 'openOldSession', '/api/persona': 'setPersona', '/api/revert': 'revertTask', '/api/commit': 'commitTask',
  '/api/merge': 'mergeWorktree', '/api/settings': 'settings', '/api/update': 'updateAgent', '/api/attach': 'attach',
  '/api/call/dial': 'callDial', '/api/call/say': 'callSay', '/api/call/status': 'callStatus', '/api/call/hangup': 'callHangup', '/api/call/audio': 'callAudio',
  '/api/call/ring/decline': 'callRingDecline', '/api/call/greeting': 'callGreeting', '/api/call/ring/settings': 'callRingSettings',
};
export const actionOf = (path: string): string => ACTION[path] ?? path.replace(/^\/api\//, '');

/** 權限不足時給使用者看的說明。 */
export function denial(access: RemoteAccess, rule: Rule, inScope: boolean): string {
  if (!roleAllows(access, rule.level)) return access.role === 'viewer' ? '這支裝置是唯讀權限,不能執行這個操作。' : '這支裝置的權限不能執行這個操作。';
  return inScope ? '' : '這支裝置沒有這個節點的權限。';
}

/**
 * 儀表資料裡依節點分開的部分(花費、今天的任務統計)只留這支裝置看得到的節點;
 * 各後台的額度與每日預算是帳號層級的資料,和額度(usage)一樣所有角色都看得到。
 * 這裡不匯入 shared/dashboard 的函式(只用型別),這個檔案才能被 node 直接載入做單元測試。
 */
function limitDashboard(d: DashboardData, see: (id: string) => boolean): DashboardData {
  return { ...d, spend: d.spend.filter(r => see(r.agentId)), tasks: d.tasks.filter(r => see(r.agentId)) };
}

/**
 * 遠端裝置只看得到兩端都看得到的連線;會議只留看得到的參與者(主持人看不到就整條拿掉)。
 * see 判斷節點 id 是否在這支裝置的範圍內(見 access.ts)。
 */
export function filterLinks(links: LinkInfo[], see: (id: string) => boolean): LinkInfo[] {
  const out: LinkInfo[] = [];
  for (const l of links) {
    if (!see(l.from)) continue;
    const to = l.to.filter(see);
    if (!to.length || (l.kind === 'ask' && to.length !== l.to.length)) continue;
    out.push({ ...l, to, ...(l.speaker && !to.includes(l.speaker) ? { speaker: undefined } : {}) });
  }
  return out;
}

/** 分派紀錄只留兩端都看得到的。 */
export const filterDispatches = (list: DispatchEntry[], see: (id: string) => boolean): DispatchEntry[] => list.filter(d => see(d.fromId) && see(d.toId));

/** 進行中的會議(會議室):主持人與所有參與者都看得到才給(逐字紀錄含每個人的發言,不做部分遮蔽)。 */
export const filterMeetings = (list: MeetingView[], see: (id: string) => boolean): MeetingView[] => list.filter(m => see(m.hostId) && m.participants.every(p => see(p.id)));

/** 狀態快照只留這支裝置看得到的節點;非完整角色不提供外部觀察節點與立繪資料夾的位置。 */
export function filterSnapshot<T extends Pick<Snapshot, 'agents' | 'tasks'> & Partial<Pick<Snapshot, 'events' | 'observed' | 'portraitsDir' | 'dashboard' | 'links' | 'dispatches' | 'meetings' | 'call' | 'nodeOrder'>>>(s: T, access: RemoteAccess, rootOf: (id: string) => string | null): T {
  if (access.role === 'full') return s;
  const see = (id: string) => visible(access, rootOf(id));
  const out = { ...s, agents: s.agents.filter(a => see(a.id)), tasks: s.tasks.filter(t => see(t.agentId)) };
  if (s.events) out.events = s.events.filter(e => see(e.agentId));
  if (s.dashboard) out.dashboard = limitDashboard(s.dashboard, see);
  // 協作連線與分派紀錄:兩端都看得到的才給
  if (s.links) out.links = filterLinks(s.links, see);
  if (s.dispatches) out.dispatches = filterDispatches(s.dispatches, see);
  if (s.meetings) out.meetings = filterMeetings(s.meetings, see);
  // 節點順序(白板 #180):只留看得到的節點
  if (s.nodeOrder) out.nodeOrder = s.nodeOrder.filter(see);
  if ('observed' in s) out.observed = [];
  if ('portraitsDir' in s) out.portraitsDir = '';
  // 通話:看得到接聽的節點(總管)才給
  if ('call' in s) out.call = s.call && see(s.call.agentId) ? s.call : null;
  return out;
}

/**
 * 即時更新只留這支裝置看得到的部分;整筆都看不到時回傳 null。
 * 終端機輸出與外部觀察節點只給完整角色。
 */
export function filterUpdate(u: Update, access: RemoteAccess, rootOf: (id: string) => string | null): Update | null {
  // 桌面助手只在主控台那台電腦設定,不推給遠端
  if (access.role === 'full') { if (u.companion === undefined) return u; const { companion: _c, ...rest } = u; return Object.keys(rest).length ? rest : null; }
  const see = (id: string) => visible(access, rootOf(id));
  const out: Update = {};
  if (u.agent && visible(access, u.agent.parentId ? rootOf(u.agent.id) : u.agent.id)) out.agent = u.agent;
  if (u.event && see(u.event.agentId)) out.event = u.event;
  if (u.delta && see(u.delta.agentId)) out.delta = u.delta;
  if (u.task && see(u.task.agentId)) out.task = u.task;
  if (u.tasks) out.tasks = u.tasks.filter(t => see(t.agentId));
  // 節點已經不在了,查不到它屬於誰;移除的通知只有 id,照送讓畫面清掉
  if (u.removedId !== undefined) out.removedId = u.removedId;
  if (u.usage) out.usage = u.usage;
  if (u.dashboard) out.dashboard = limitDashboard(u.dashboard, see);
  if (u.links) out.links = filterLinks(u.links, see);
  if (u.dispatches) out.dispatches = filterDispatches(u.dispatches, see);
  if (u.meetings) out.meetings = filterMeetings(u.meetings, see);
  if (u.maxActive !== undefined) out.maxActive = u.maxActive;
  if (u.quotaStop !== undefined) out.quotaStop = u.quotaStop;
  if (u.nodeOrder) out.nodeOrder = u.nodeOrder.filter(see);
  if (u.autopilot !== undefined) out.autopilot = u.autopilot;
  // 總管換了:看得到新總管才給 id;解除或換成看不到的節點時送 null(手機的撥號按鈕才會收起來)
  if (u.chiefId !== undefined) out.chiefId = u.chiefId && see(u.chiefId) ? u.chiefId : null;
  // 通話開始、改變或掛斷:看得到接聽的節點才給(掛斷的 null 照送,畫面才清得掉)
  if (u.call !== undefined && (u.call === null || see(u.call.agentId))) out.call = u.call;
  return Object.keys(out).length ? out : null;
}

/** 操作紀錄的內容摘要:指令文字、授權的決定之類,截短後存。 */
export function auditDetail(action: string, input: Record<string, any>): string {
  const cut = (s: unknown, n = 160) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  switch (action) {
    case 'send': case 'enqueue': case 'editQueued': case 'callSay': return cut(input.text);
    case 'callDial': case 'callHangup': return cut(input.callId, 80);
    case 'approval': return input.decision === 'allow' ? '允許' : input.decision === 'allow_session' ? '本次都允許' : input.decision === 'deny' ? '拒絕' : cut(input.decision, 20);
    case 'answer': return input.answers ? cut(Object.values(input.answers).flat().join('、')) : '略過';
    case 'create': return cut(`${input.backend ?? ''} ${input.name ?? ''} ${input.cwd ?? ''}${input.permissionMode === 'auto' ? '(自動)' : ''}`);
    case 'updateAgent': return cut([input.name && `名稱 ${input.name}`, input.model !== undefined && `模型 ${input.model || '預設'}`, input.character !== undefined && `角色 ${input.character || '無'}`, input.permissionMode && `權限 ${input.permissionMode === 'auto' ? '自動' : '詢問'}`].filter(Boolean).join(','));
    case 'setPersona': return cut(input.character);
    case 'settings': return cut([Number.isInteger(input.maxActive) && `同時上限 ${input.maxActive}`, Number.isInteger(input.quotaStop) && `額度上限 ${input.quotaStop}%`].filter(Boolean).join(','));
    case 'commitTask': return cut(input.message);
    case 'markCase': return '記下解法(請節點撰寫判例)';
    case 'requestDraft': return '儲存這段記憶(請節點整理草稿)';
    case 'requestMemoir': return '寫回憶錄(請節點寫一章回憶錄)';
    case 'taskVerdict': return input.verdict === 'accepted' ? '驗收' : input.verdict === 'rejected' ? '退回' : '清除驗收';
    case 'setDailyBudget': return cut(`${input.backend ?? ''} 每日預算 ${input.percent === null || input.percent === undefined ? '預設' : `${input.percent}%`}`);
    default: return '';
  }
}
