import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, join } from 'node:path';
import type { AgentState, Backend, CompanionState, CompanionView, TaskFrom } from '../shared/types';
import { summarizeForSpeech } from '../shared/speech-summary';

/**
 * 桌面助手(規格見 docs/桌面助手規格.md):讓 project hoshimi 的桌面角色跟主控台裡指定的一個節點對話。
 * - 偵測 Hoshimi 桌面:讀 %LOCALAPPDATA%\hoshimi\desktop-presence.json,確認 agent 行程還在、AI 對話與桌面角色都開著。
 * - 啟用時寫出只給目前使用者讀寫的 companion.json(連接埠與權杖),停用時刪除;偵測不到要連續 30 秒才停用。
 * - /companion/say、/companion/turn(長輪詢)、/companion/interrupt 掛在節點互相呼叫服務上(interop.ts 轉過來)。
 * 這個檔案不依賴 Electron(依賴由 CompanionDeps 注入),可以單獨測試(tests/companion.test.mjs)。
 */

export const COMPANION_FILE = 'companion.json';
/** 桌面助手主動說話的事件檔(Phase 2,和 companion.json 放在同一個資料夾)。 */
export const COMPANION_EVENTS_FILE = 'companion-events.json';
/** desktop_say:兩次主動說話至少間隔多久。 */
export const SAY_COOLDOWN_MS = 60_000;
/** 事件多久後過期(過期的 Hoshimi 不念)。 */
export const EVENT_TTL_MS = 5 * 60_000;
/** 事件檔最多留幾筆、每筆最多幾字。 */
export const EVENTS_MAX = 10;
export const EVENT_TEXT_MAX = 200;
export const COMPANION_VERSION = 1;
export const PRESENCE_FILE = 'desktop-presence.json';
export const PRESENCE_MAX_BYTES = 4096;
/** 偵測不到 Hoshimi 桌面要連續這麼久才停用(套用主題時 agent 會重啟)。 */
export const ABSENT_GRACE_MS = 30_000;
/** 行程建立時間與狀態檔的 agentStartedAt 容許的誤差。 */
export const START_TOLERANCE_MS = 5_000;
export const CHECK_INTERVAL_MS = 10_000;
export const LONG_POLL_MS = 25_000;
/** 結束的回合保留多久(查得到結果)。 */
export const TURN_KEEP_MS = 30 * 60_000;
/** 同時最多幾個還沒結束的桌面回合。 */
export const MAX_OPEN_TURNS = 3;
export const SAY_MAX = 2000;
export const BODY_MAX = 16 * 1024;
/** 佇列裡的項目不見了、又沒有開任務,等這麼久才算被取消(送出中的空檔不算)。 */
export const VANISH_GRACE_MS = 3_000;
/** 核對過身分的行程隔這麼久再核對一次(行程編號可能被重複使用)。 */
export const REVERIFY_MS = 60_000;
/** 超過這麼久還沒結束的回合不算進「同時最多幾句」(避免卡住的回合一直佔名額)。 */
export const OPEN_TURN_COUNT_MS = 30 * 60_000;
export const EXPRESSIONS = ['smile', 'sad', 'angry', 'surprised', 'shy', 'sleepy'] as const;

const EXPR_ID = /^[A-Za-z0-9_.-]{1,32}$/;
const BUSY = new Set<AgentState>(['planning', 'working', 'awaiting']);

// ---------- 狀態檔

export interface Presence {
  version: 1;
  agentPid: number;
  /** agent 行程的建立時間(毫秒)。 */
  agentStartedAt: number;
  companionEnabled: boolean;
  actorEnabled: boolean;
  actorName: string;
  expressions: string[];
}

/** 解析 desktop-presence.json;不合格式回傳 null(當成沒偵測到)。 */
export function parsePresence(raw: string | Buffer | null): Presence | null {
  if (raw === null) return null;
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  if (Buffer.byteLength(text, 'utf8') > PRESENCE_MAX_BYTES) return null;
  let j: Record<string, unknown>;
  try { j = JSON.parse(text.replace(/^﻿/, '')); } catch { return null; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  if (j.version !== 1) return null;
  const pid = j.agentPid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  const started = typeof j.agentStartedAt === 'string' ? Date.parse(j.agentStartedAt) : NaN;
  if (!Number.isFinite(started)) return null;
  if (typeof j.companionEnabled !== 'boolean' || typeof j.actorEnabled !== 'boolean') return null;
  if (j.actorName !== undefined && typeof j.actorName !== 'string') return null;
  if (j.expressions !== undefined && !Array.isArray(j.expressions)) return null;
  const actorName = String(j.actorName ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  const expressions = ((j.expressions as unknown[] | undefined) ?? []).filter((x): x is string => typeof x === 'string' && EXPR_ID.test(x)).slice(0, 16);
  return { version: 1, agentPid: pid, agentStartedAt: started, companionEnabled: j.companionEnabled, actorEnabled: j.actorEnabled, actorName, expressions };
}

/** 職位狀態:alive 是 agent 行程還在而且身分核對過。 */
export function slotState(o: { allowed: boolean; nodeId: string | null; presence: Presence | null; alive: boolean }): CompanionState {
  if (!o.allowed) return 'off';
  if (!o.nodeId) return 'unassigned';
  if (!o.presence || !o.alive) return 'absent';
  if (!o.presence.companionEnabled) return 'companion_off';
  if (!o.presence.actorEnabled) return 'actor_off';
  return 'connected';
}

/** 偵測不到 Hoshimi 桌面造成的狀態(要等防閃爍時間);使用者自己關掉、沒指定節點的立刻停用。 */
const presenceLoss = (s: CompanionState) => s === 'absent' || s === 'companion_off' || s === 'actor_off';

// ---------- 表情標籤

/** 拆出回覆開頭的 [expr:<id>];id 格式不對時當成一般文字。 */
export function splitExpr(text: string): { expr: string | null; body: string } {
  const m = /^\s*\[expr:([^\]\s]{1,64})\]\s*/.exec(text);
  if (!m || !EXPR_ID.test(m[1])) return { expr: null, body: text.trim() };
  return { expr: m[1], body: text.slice(m[0].length).trim() };
}

/** 朗讀用的短句:沿用主控台播報的摘要規則;找不到適合的句子時用全文的前 200 字。 */
export function spokenOf(body: string): string {
  const s = summarizeForSpeech([body]);
  return (s ?? body).replace(/\[expr:[^\]]*\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 400);
}

// ---------- 回合

export type TurnStatus = 'queued' | 'waking' | 'sleeping_locked' | 'busy_console' | 'working' | 'awaiting_approval' | 'quota' | 'paused' | 'done' | 'failed' | 'interrupted' | 'cancelled';
const ENDED = new Set<TurnStatus>(['done', 'failed', 'interrupted', 'cancelled']);

export interface TurnView { turnId: string; status: TurnStatus; position: number; text: string; spoken: string; expr: string | null; detail: string }

interface Turn {
  id: string; nodeId: string; queuedId: string; taskId: string | null; createdAt: number;
  /** 佇列項目第一次發現不見的時間。 */
  missingSince: number | null;
  /** 送出中(還沒開任務)時被要求中斷:任務一開始就中斷。 */
  interruptRequested?: boolean;
  ended: (Omit<TurnView, 'turnId' | 'position'> & { at: number }) | null;
}

/** 桌面助手節點的樣子(core 提供)。 */
export interface CompanionNode {
  id: string; name: string; backend: Backend; state: AgentState; parentId: string | null; sleepLock?: boolean;
  queued: Array<{ id: string }>; queuePaused: string | null;
  pendingApproval: { summary?: string } | null; pendingQuestion: unknown | null;
}

export interface CompanionTask { id: string; status: string; endedAt: number | null; note?: string }

export interface CompanionHandshake {
  version: 1; host: '127.0.0.1'; port: number; baseUrl: string; token: string; pid: number; consolePid: number;
  nodeId: string; nodeName: string; backend: Backend; startedAt: number;
}

export interface CompanionEvent { seq: number; at: number; expiresAt: number; text: string; expr: string | null }
export interface CompanionEventsFile { version: 1; bootId: string; events: CompanionEvent[] }
/** desktop-status.json 的選用區塊(只有狀態代碼)。 */
export interface CompanionStatus { state: 'idle' | 'working' | 'awaiting' | 'sleeping' | 'error'; turn: 'none' | 'queued' | 'working' | 'awaiting_approval' }

export interface CompanionDeps {
  now?(): number;
  /** 寫/刪 companion-events.json(寫法同 companion.json);沒接上時 desktop_say 不能用。 */
  writeEvents?(data: CompanionEventsFile): Promise<boolean>;
  removeEvents?(): void | Promise<void>;
  /** 現在是不是勿擾時段(沿用主控台來電的勿擾設定)。 */
  inDnd?(): boolean;
  /** 桌面狀態可能有變(desktop-status.json 要重算)。 */
  statusChanged?(): void;
  /** 讀 desktop-presence.json 的內容;不存在回傳 null。 */
  readPresence(): string | Buffer | null;
  /** 行程還在不在(便宜的檢查)。 */
  processAlive(pid: number): boolean;
  /** 行程的程式名稱(不含 .exe)與建立時間(毫秒);查不到回傳 null。 */
  processInfo(pid: number): Promise<{ name: string; startedAt: number } | null>;
  writeHandshake(data: CompanionHandshake): Promise<boolean>;
  /** 刪除 companion.json;回傳的 promise 在背景重試都結束後完成。 */
  removeHandshake(): void | Promise<void>;
  /** 節點互相呼叫服務的連接埠;沒有在聆聽時是 null。 */
  port(): number | null;
  consolePid: number;
  node(id: string): CompanionNode | undefined;
  enqueue(nodeId: string, text: string, from: TaskFrom): string;
  cancelQueued(nodeId: string, queuedId: string): void;
  interrupt(nodeId: string): void;
  /** 節點目前在跑的任務 id。 */
  currentTask(nodeId: string): string | null;
  /** 節點正在送出(拍快照準備開任務)。 */
  sending(nodeId: string): boolean;
  task(id: string): CompanionTask | undefined;
  replyOf(nodeId: string, taskId: string): string;
  /** 休眠的節點自動喚醒;不喚醒(鎖定休眠……)時回傳 false。 */
  wake(nodeId: string): boolean;
  isQuotaPause(reason: string): boolean;
  /** 職位狀態或啟用狀態有變(畫面更新、節點通知)。 */
  onChange(view: CompanionView, activeChanged: { from: string | null; to: string | null } | null): void;
}

export class CompanionService {
  private d: CompanionDeps;
  private allowed = false;
  private nodeId: string | null = null;
  private presence: Presence | null = null;
  private alive = false;
  /** 核對過身分的行程(pid|agentStartedAt → 是不是 hoshimi-agent、核對的時間)。 */
  private verified = new Map<string, { ok: boolean; at: number }>();
  private state: CompanionState = 'off';
  /** 目前啟用給哪個節點(null 表示沒啟用)。 */
  private activeNode: string | null = null;
  private activeName = '';
  private token = '';
  private lastConnected = 0;
  private writing: Promise<void> = Promise.resolve();
  /** 已經成功寫出的權杖(寫檔失敗時下次檢查重寫);publishing 是有一次寫檔排著還沒做完。 */
  private published = '';
  private publishing = false;
  /** 上次通知出去的畫面資料(有變才通知)。 */
  private lastView = '';
  private turns = new Map<string, Turn>();
  private refreshing: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  /** 主動說話的事件:這次主控台啟動的識別碼、遞增的序號、目前的事件與上次說話的時間。 */
  readonly bootId = randomUUID();
  private seq = 0;
  private events: CompanionEvent[] = [];
  private lastSayAt = -Infinity;

  constructor(d: CompanionDeps) { this.d = d; }

  private now(): number { return this.d.now?.() ?? Date.now(); }

  view(): CompanionView {
    return { allowed: this.allowed, nodeId: this.nodeId, state: this.state, active: !!this.activeNode, actorName: this.presence?.actorName ?? '', serviceReady: this.d.port() !== null };
  }

  /** 啟用中的桌面助手節點 id(桌面守則只對它附加)。 */
  activeNodeId(): string | null { return this.activeNode; }

  /** 使用者的設定:允許連線、指定的節點。 */
  configure(o: { allowed: boolean; nodeId: string | null }): Promise<void> {
    this.allowed = o.allowed;
    this.nodeId = o.nodeId;
    return this.refresh();
  }

  /** 桌面助手改名:重寫 companion.json(權杖不變)。 */
  nodeRenamed(id: string): void {
    if (this.activeNode !== id) return;
    const n = this.d.node(id);
    if (!n || n.name === this.activeName) return;
    this.activeName = n.name;
    this.publish();
  }

  /** 重新檢查一次(定時、檔案變化、設定改變時呼叫);同時只跑一次,跑的期間又被叫就再跑一次。 */
  refresh(): Promise<void> {
    if (this.refreshing) { this.again = true; return this.refreshing; }
    this.refreshing = (async () => {
      do { this.again = false; await this.check(); } while (this.again && !this.stopped);
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  private async check(): Promise<void> {
    let raw: string | Buffer | null = null;
    try { raw = this.d.readPresence(); } catch { raw = null; }
    const p = parsePresence(raw);
    let alive = false;
    if (p) {
      const key = `${p.agentPid}|${p.agentStartedAt}`;
      // 先做便宜的檢查:行程不在就不必叫 PowerShell(Hoshimi 當掉留下的狀態檔不會每 10 秒開一次 PowerShell)
      if (this.d.processAlive(p.agentPid)) {
        let v = this.verified.get(key);
        if (!v || this.now() - v.at >= REVERIFY_MS) {
          const info = await this.d.processInfo(p.agentPid).catch(() => null);
          v = { ok: !!info && info.name.toLowerCase().replace(/\.exe$/, '') === 'hoshimi-agent' && Math.abs(info.startedAt - p.agentStartedAt) <= START_TOLERANCE_MS, at: this.now() };
          if (this.verified.size > 20) this.verified.clear();
          this.verified.set(key, v);
        }
        alive = v.ok;
      } else this.verified.delete(key);
    }
    if (this.stopped) return;
    this.presence = p;
    this.alive = alive;
    const st = slotState({ allowed: this.allowed, nodeId: this.nodeId, presence: p, alive });
    const now = this.now();
    if (st === 'connected') this.lastConnected = now;
    this.state = st;
    const port = this.d.port();
    const node = this.nodeId ? this.d.node(this.nodeId) : undefined;
    const usable = !!node && !node.parentId && port !== null;
    let want: string | null = null;
    if (usable && st === 'connected') want = this.nodeId;
    else if (usable && presenceLoss(st) && this.activeNode === this.nodeId && now - this.lastConnected < ABSENT_GRACE_MS) want = this.nodeId;
    let changed: { from: string | null; to: string | null } | null = null;
    if (want !== this.activeNode) {
      changed = { from: this.activeNode, to: want };
      if (this.activeNode) this.deactivate();
      if (want) this.activate(want);
    }
    // 上次寫檔失敗(例如權限設不起來):通道還開著就重寫
    if (!changed && this.activeNode && this.published !== this.token && !this.publishing) this.publish();
    // 職位狀態以外的顯示資料(服務有沒有在聆聽、角色名稱)變了也要更新畫面
    const view = this.view();
    const key = JSON.stringify(view);
    if (changed || key !== this.lastView) { this.lastView = key; this.d.onChange(view, changed); }
    if (changed) this.d.statusChanged?.();
  }

  private activate(nodeId: string): void {
    const n = this.d.node(nodeId)!;
    this.activeNode = nodeId;
    this.activeName = n.name;
    this.token = randomBytes(32).toString('hex');
    this.publish();
  }

  private deactivate(): void {
    this.activeNode = null;
    this.token = '';
    this.published = '';
    this.events = [];
    this.writing = this.writing.then(async () => { await Promise.all([this.d.removeHandshake(), this.d.removeEvents?.()]); }).catch(() => {});
  }

  /** 寫出 companion.json(依序寫;寫完發現已經停用或換了權杖就刪掉)。 */
  private publish(): void {
    const id = this.activeNode;
    const port = this.d.port();
    const n = id ? this.d.node(id) : undefined;
    if (!id || !n || port === null) return;
    const token = this.token;
    const data: CompanionHandshake = {
      version: COMPANION_VERSION, host: '127.0.0.1', port, baseUrl: `http://127.0.0.1:${port}`, token,
      pid: this.d.consolePid, consolePid: this.d.consolePid, nodeId: id, nodeName: n.name, backend: n.backend, startedAt: this.now(),
    };
    this.publishing = true;
    this.writing = this.writing.then(async () => {
      if (this.token !== token || this.activeNode !== id) return;
      const ok = await this.d.writeHandshake(data);
      if (this.token !== token || this.activeNode !== id) await this.d.removeHandshake();
      else if (ok) this.published = token;
    }).catch(() => {}).finally(() => { this.publishing = false; });
  }

  /** 主控台關閉:刪掉 companion.json,不再檢查。 */
  stop(): void {
    this.stopped = true;
    this.activeNode = null;
    this.token = '';
    this.published = '';
    this.events = [];
    void this.d.removeHandshake();
    void this.d.removeEvents?.();
  }

  /** 等目前排著的寫檔做完(測試用)。 */
  settled(): Promise<void> { return this.writing; }

  // ---------- 權杖與回合

  /** Bearer 權杖對不對(通道沒啟用時一律不對)。 */
  authorized(header: string | undefined): boolean {
    if (!this.activeNode || !this.token) return false;
    const m = /^Bearer ([0-9a-f]{64})$/.exec(header ?? '');
    if (!m) return false;
    const a = Buffer.from(m[1]), b = Buffer.from(this.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private prune(): void {
    const now = this.now();
    for (const [id, t] of this.turns) if (t.ended && now - t.ended.at > TURN_KEEP_MS) this.turns.delete(id);
  }

  /** 送出一句話。回傳回合 id 與目前狀態。 */
  say(text: string): TurnView {
    const id = this.activeNode;
    if (!id) throw new Error('桌面助手沒有啟用');
    const t = String(text ?? '').trim();
    if (!t) throw new Error('沒有內容');
    if (t.length > SAY_MAX) throw new Error(`太長了(最多 ${SAY_MAX} 字)`);
    this.prune();
    const now = this.now();
    const open = [...this.turns.values()].filter(x => !x.ended && x.nodeId === id && now - x.createdAt < OPEN_TURN_COUNT_MS).length;
    if (open >= MAX_OPEN_TURNS) throw new Error(`還有 ${open} 句沒有回覆完,請等一下再說`);
    const turnId = randomUUID();
    const queuedId = this.d.enqueue(id, t, { id: 'companion', name: '桌面角色', companion: { turnId } });
    this.turns.set(turnId, { id: turnId, nodeId: id, queuedId, taskId: null, createdAt: this.now(), missingSince: null, ended: null });
    const n = this.d.node(id);
    if (n?.state === 'sleeping' && !n.sleepLock) this.d.wake(id);
    return this.turn(turnId)!;
  }

  /** 回合目前的狀態;找不到回傳 null。 */
  turn(turnId: string): TurnView | null {
    this.prune();
    const t = this.turns.get(turnId);
    if (!t) return null;
    const base = { turnId, position: 0, text: '', spoken: '', expr: null as string | null, detail: '' };
    if (t.ended) { const { at: _at, ...v } = t.ended; return { ...base, ...v }; }
    const n = this.d.node(t.nodeId);
    if (!n) return this.end(t, { status: 'failed', detail: '桌面助手節點已經不在了' });
    if (t.taskId) {
      const task = this.d.task(t.taskId);
      if (task && task.endedAt !== null) return this.finish(t, task);
      if (n.pendingApproval || n.pendingQuestion) return { ...base, status: 'awaiting_approval', detail: n.pendingApproval?.summary ? String(n.pendingApproval.summary).slice(0, 200) : '請到主控台處理' };
      return { ...base, status: 'working' };
    }
    const idx = n.queued.findIndex(q => q.id === t.queuedId);
    if (idx < 0) {
      // 已經從佇列取出、正在送出(還沒開任務)時不算取消
      if (this.d.sending(t.nodeId) || BUSY.has(n.state) && !this.d.currentTask(t.nodeId)) { t.missingSince = null; return { ...base, status: 'working' }; }
      t.missingSince ??= this.now();
      if (this.now() - t.missingSince < VANISH_GRACE_MS) return { ...base, status: 'working' };
      return this.end(t, { status: 'cancelled', detail: '這句話已經從佇列移除' });
    }
    t.missingSince = null;
    const position = idx + 1;
    if (n.state === 'sleeping') return { ...base, position, status: n.sleepLock ? 'sleeping_locked' : 'waking', detail: n.sleepLock ? '桌面助手被鎖定休眠,請到主控台喚醒' : '' };
    if (n.queuePaused) return { ...base, position, status: this.d.isQuotaPause(n.queuePaused) ? 'quota' : 'paused', detail: n.queuePaused };
    if (BUSY.has(n.state) || n.pendingApproval || n.pendingQuestion) {
      const cur = this.d.currentTask(t.nodeId);
      // 忙碌卻沒有任務也沒在送出:節點剛被喚醒、行程正在續接(core.wake 把狀態設成 planning「續接中」)
      if (!cur && BUSY.has(n.state) && !n.pendingApproval && !n.pendingQuestion && !this.d.sending(t.nodeId)) return { ...base, position, status: 'waking' };
      const ours = cur && [...this.turns.values()].some(x => x.taskId === cur);
      if (!ours) return { ...base, position, status: 'busy_console', detail: '桌面助手正在處理主控台的其他事' };
    }
    return { ...base, position, status: 'queued' };
  }

  private end(t: Turn, v: { status: TurnStatus; text?: string; spoken?: string; expr?: string | null; detail?: string }): TurnView {
    t.ended = { status: v.status, text: v.text ?? '', spoken: v.spoken ?? '', expr: v.expr ?? null, detail: v.detail ?? '', at: this.now() };
    const { at: _at, ...out } = t.ended;
    return { turnId: t.id, position: 0, ...out };
  }

  private finish(t: Turn, task: CompanionTask): TurnView {
    if (task.status === 'done') {
      const { expr, body } = splitExpr(this.d.replyOf(t.nodeId, task.id));
      return this.end(t, { status: 'done', text: body, spoken: spokenOf(body), expr });
    }
    return this.end(t, { status: task.status === 'interrupted' ? 'interrupted' : 'failed', detail: task.note ?? '' });
  }

  /** core:任務開始(來源是桌面的回合)。 */
  taskStarted(task: { id: string; from?: TaskFrom }): void {
    const turnId = task.from?.companion?.turnId;
    const t = turnId ? this.turns.get(turnId) : undefined;
    if (!t || t.taskId) return;
    t.taskId = task.id;
    if (t.interruptRequested) this.d.interrupt(t.nodeId);
  }

  /** core:任務結束。 */
  taskEnded(task: CompanionTask & { from?: TaskFrom }): void {
    const turnId = task.from?.companion?.turnId;
    const t = turnId ? this.turns.get(turnId) : undefined;
    if (!t || t.ended) return;
    t.taskId ??= task.id;
    this.finish(t, task);
  }

  /** 中斷或取消。 */
  interrupt(turnId: string): TurnView | null {
    const t = this.turns.get(turnId);
    if (!t) return null;
    if (t.ended) return this.turn(turnId);
    if (t.taskId) {
      if (this.d.currentTask(t.nodeId) === t.taskId) this.d.interrupt(t.nodeId);
      return this.turn(turnId);
    }
    const n = this.d.node(t.nodeId);
    if (n?.queued.some(q => q.id === t.queuedId)) {
      this.d.cancelQueued(t.nodeId, t.queuedId);
      return this.end(t, { status: 'cancelled', detail: '已取消' });
    }
    // 已經從佇列取出、正在送出:任務一開始就中斷
    t.interruptRequested = true;
    return this.turn(turnId);
  }

  // ---------- 主動說話(Phase 2)

  /**
   * MCP 工具 desktop_say:桌面助手主動對桌面角色說一句話。只有桌面助手本人能用;冷卻 60 秒;勿擾時段不說。
   * 成功時把事件寫進 companion-events.json,回傳給節點看的說明;不能說時丟出錯誤(說明原因)。
   */
  async desktopSay(callerId: string, args: Record<string, unknown>): Promise<string> {
    if (!callerId || callerId !== this.nodeId) throw new Error('只有桌面助手能用 desktop_say;其他節點要讓桌面角色說話,請用 ask_node 交給桌面助手。');
    if (!this.activeNode || this.activeNode !== callerId || !this.d.writeEvents) throw new Error('桌面角色沒有連線。');
    let text = typeof args.text === 'string' ? args.text.trim() : '';
    let expr: string | null = null;
    if (args.expr !== undefined && args.expr !== null && args.expr !== '') {
      if (typeof args.expr !== 'string' || !EXPR_ID.test(args.expr)) throw new Error(`expr 的格式不對(只能是英數字、底線、點、連字號,1 到 32 字),可用的表情:${EXPRESSIONS.join('、')}。`);
      expr = args.expr;
    }
    // 文字開頭帶了 [expr:…] 也接受
    const split = splitExpr(text);
    if (split.expr) { expr ??= split.expr; text = split.body; }
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) throw new Error('desktop_say 需要 text(要說的話)。');
    if (text.length > EVENT_TEXT_MAX) throw new Error(`太長了(${text.length} 字),桌面主動說話最多 ${EVENT_TEXT_MAX} 字,請精簡後再說。`);
    if (this.d.inDnd?.()) throw new Error('現在是勿擾時段,桌面角色不主動說話。');
    const now = this.now();
    const wait = this.lastSayAt + SAY_COOLDOWN_MS - now;
    if (wait > 0) throw new Error(`冷卻中,還要 ${Math.ceil(wait / 1000)} 秒才能再主動說話。`);
    this.lastSayAt = now;
    const ev: CompanionEvent = { seq: ++this.seq, at: now, expiresAt: now + EVENT_TTL_MS, text, expr };
    this.events = [...this.events.filter(e => e.expiresAt > now), ev].slice(-EVENTS_MAX);
    const data: CompanionEventsFile = { version: 1, bootId: this.bootId, events: this.events.map(e => ({ ...e })) };
    const token = this.token;
    let ok = false;
    this.writing = this.writing.then(async () => {
      if (this.token !== token || !this.activeNode) return;
      ok = await this.d.writeEvents!(data);
      if (this.token !== token || !this.activeNode) await this.d.removeEvents?.();
    }).catch(() => {});
    await this.writing;
    if (!ok) { this.lastSayAt = -Infinity; throw new Error('寫不出事件檔,這句沒有送到桌面角色。'); }
    return `已送到桌面角色(第 ${ev.seq} 則,5 分鐘內有效)。下一次主動說話至少要等 60 秒。`;
  }

  /** 目前的事件檔內容(測試與除錯用)。 */
  eventsFile(): CompanionEventsFile { return { version: 1, bootId: this.bootId, events: this.events.map(e => ({ ...e })) }; }

  /** desktop-status.json 的 companion 區塊;通道沒啟用時是 null(不放這個區塊)。 */
  status(): CompanionStatus | null {
    const id = this.activeNode;
    const n = id ? this.d.node(id) : undefined;
    if (!id || !n) return null;
    const state: CompanionStatus['state'] = n.state === 'awaiting' || n.pendingApproval || n.pendingQuestion ? 'awaiting'
      : n.state === 'planning' || n.state === 'working' ? 'working'
      : n.state === 'sleeping' ? 'sleeping'
      : n.state === 'error' || n.state === 'lost' ? 'error' : 'idle';
    let turn: CompanionStatus['turn'] = 'none';
    for (const t of this.turns.values()) {
      if (t.ended || t.nodeId !== id) continue;
      const v = this.turn(t.id);
      if (!v || ENDED.has(v.status)) continue;
      if (v.status === 'awaiting_approval') { turn = 'awaiting_approval'; break; }
      if (v.status === 'working') turn = 'working';
      else if (turn === 'none') turn = 'queued';
    }
    return { state, turn };
  }

  // ---------- HTTP(interop.ts 轉過來;Host 已經檢查過)

  async handle(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams): Promise<void> {
    const json = (code: number, body: unknown) => {
      const raw = JSON.stringify(body);
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(raw), 'Cache-Control': 'no-store' });
      res.end(raw);
    };
    if (!this.authorized(req.headers.authorization)) { res.writeHead(404).end(); return; }
    try {
      if (req.method === 'POST' && (path === '/companion/say' || path === '/companion/interrupt')) {
        const chunks: Buffer[] = [];
        let size = 0;
        // 太大時照樣讀完(不留內容)再回 413:中途停止讀取會讓連線被關掉,對方收不到回應
        for await (const c of req) { size += (c as Buffer).length; if (size <= BODY_MAX) chunks.push(c as Buffer); }
        if (size > BODY_MAX) { json(413, { error: '請求太大' }); return; }
        let b: Record<string, unknown>;
        try { b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { json(400, { error: '不是 JSON' }); return; }
        if (!b || typeof b !== 'object' || Array.isArray(b)) { json(400, { error: '要是 JSON 物件' }); return; }
        if (path === '/companion/say') {
          try { json(200, this.say(typeof b.text === 'string' ? b.text : '')); } catch (e) { json(409, { error: (e as Error).message }); }
          return;
        }
        const v = this.interrupt(typeof b.turnId === 'string' ? b.turnId : '');
        if (v) json(200, v); else res.writeHead(404).end();
        return;
      }
      if (req.method === 'GET' && path === '/companion/turn') {
        const id = query.get('id') ?? '';
        const since = query.get('since');
        let v = this.turn(id);
        if (!v) { res.writeHead(404).end(); return; }
        if (since) {
          const until = this.now() + LONG_POLL_MS;
          let closed = false;
          req.once('close', () => { closed = true; });
          while (v && v.status === since && !ENDED.has(v.status) && this.now() < until && !closed && this.activeNode) {
            await new Promise(r => setTimeout(r, 500));
            v = this.turn(id);
          }
          if (closed) return;
          if (!v) { res.writeHead(404).end(); return; }
        }
        json(200, v);
        return;
      }
      res.writeHead(404).end();
    } catch {
      try { res.writeHead(500).end(); } catch { /* 連線已斷 */ }
    }
  }
}

/** 桌面守則(附加在啟用中的桌面助手的身分設定裡)。 */
export function companionRules(actorName: string): string {
  return `你目前是使用者電腦桌面上的「桌面助手」${actorName ? `(桌面角色:${actorName})` : ''}:使用者會從桌面角色的對話視窗或按住說話跟你講話(語音會先轉成文字,可能有錯字),你的回覆會顯示在對話視窗並由桌面角色念出來。
- 回覆開頭可以加一個表情標籤,例如「[expr:smile] 好呀」。可用的表情只有:${EXPRESSIONS.join('、')}。不需要表情時就不加。
- 用口語、簡短地回答,不要用 Markdown、表格或程式碼區塊;長的內容先講重點。
- 要改檔案、執行指令或做較大的工作時,先用 ask_node 交給適合的節點,再把結果簡短告訴使用者。
- 桌面上不能核准授權;需要使用者核准或回答時,請他到主控台處理。
- 需要主動提醒使用者時(例如交辦的工作做完了),可以用 desktop_say 讓桌面角色說一句話(200 字內,兩次至少間隔 60 秒,勿擾時段不說)。`;
}

// ---------- 系統相依的實作(index.ts 用;測試注入假的)

/** 行程還在不在:signal 0 只檢查,不會真的送訊號。 */
export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** 用 PowerShell 查行程的名稱與建立時間(UTC);查不到回傳 null。pid 由環境變數傳入,不拼進指令。 */
export function processInfo(pid: number): Promise<{ name: string; startedAt: number } | null> {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  const ps = join(process.env.SystemRoot || 'C:\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cmd = "$p = Get-Process -Id ([int]$env:NEXUS_COMPANION_PID) -ErrorAction Stop; $p.ProcessName + '|' + $p.StartTime.ToUniversalTime().ToString('o')";
  return new Promise(resolve => {
    execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 10_000, env: { ...process.env, NEXUS_COMPANION_PID: String(pid) } }, (err, out) => {
      if (err) { resolve(null); return; }
      const m = /^([^|\r\n]+)\|(\S+)/.exec(String(out).trim());
      const at = m ? Date.parse(m[2]) : NaN;
      resolve(m && Number.isFinite(at) ? { name: m[1], startedAt: at } : null);
    });
  });
}

/** 讀狀態檔:超過大小上限當成沒有(不讀進來)。 */
export function readPresenceFile(file: string): Buffer | null {
  try {
    if (statSync(file).size > PRESENCE_MAX_BYTES) return null;
    return readFileSync(file);
  } catch { return null; }
}

/** 監看狀態檔所在的資料夾(資料夾還不存在時每次定時檢查再試),加上每 10 秒檢查一次。回傳停止的函式。 */
export function watchPresence(file: string, svc: CompanionService, interval = CHECK_INTERVAL_MS): () => void {
  let watcher: FSWatcher | null = null;
  let debounce: NodeJS.Timeout | null = null;
  const kick = () => { if (debounce) return; debounce = setTimeout(() => { debounce = null; void svc.refresh(); }, 300); };
  const tryWatch = () => {
    if (watcher) return;
    try {
      watcher = watch(dirname(file), (_e, name) => { if (!name || String(name).toLowerCase() === basename(file).toLowerCase()) kick(); });
      watcher.on('error', () => { watcher?.close(); watcher = null; });
    } catch { watcher = null; }
  };
  tryWatch();
  const timer = setInterval(() => { tryWatch(); void svc.refresh(); }, interval);
  timer.unref?.();
  return () => { clearInterval(timer); if (debounce) clearTimeout(debounce); watcher?.close(); watcher = null; };
}
