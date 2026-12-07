/**
 * 來電(白板 #83、#88;評估見 docs/研究/來電功能評估.md):主控台主動「打給」手機。
 *
 * 白板 #88(使用者實測後改版,2026-12-07)的規則:
 * - **先準備,就緒才響**:來電觸發後先進入「準備中」——(a) 預約總管(新的指令先排隊,不會再開新回合;總管正在跑的回合不打斷,
 *   等它跑完),總管休眠就先喚醒;(b) 確認總管的角色聲音真的能合成:預先合成一句開場問候(接聽後可以先播)。
 *   兩項都就緒才把來電送到手機;準備超過上限(預設 90 秒,可設定)就不響,改用桌面通知並記下原因。
 *   **只在就緒時送出一個 ring 事件**(不另外送「準備中」):手機永遠不會顯示一通接不起來的來電,App 的協定也不用變;
 *   缺點是使用者在準備期間看不到「要來電了」(最多等準備上限)。
 * - 接聽 = 手機的 /api/call/dial;撥號時接手這通來電的預約(CallHolds.dial 會再檢查一次總管狀態,失敗回明確原因)。
 *   拒接、60 秒到期或準備失敗時放掉預約,排隊的指令接著送出。
 * - 響給「連著或剛連著」的裝置:前景 App 的串流(app=1)與背景通知的串流(bg=1),角色完整或操作、看得到總管;
 *   剛斷線(幾分鐘內)的裝置重新連上時補送。完全沒有裝置才改桌面通知。
 * - 既有規則不變:總管只能為了需要使用者處理的白板項目或待授權來電(「允許總管來電」預設關)、同一件事 30 分鐘一次、
 *   已經在準備或響鈴時新的事併進同一通、勿擾(可跨午夜)與每小時上限只限總管、通話中不響、每個結果寫稽核紀錄。
 * 這個檔案不依賴 Electron(依賴由 RingDeps 注入),可以單獨測試(tests/call-ring.test.mjs)。
 */

export interface RingDnd { enabled: boolean; start: string; end: string }
export interface RingSettings { chiefAllowed: boolean; dnd: RingDnd; perHour: number; prepareSec: number }
export const DEFAULT_RING_SETTINGS: RingSettings = { chiefAllowed: false, dnd: { enabled: false, start: '23:00', end: '08:00' }, perHour: 3, prepareSec: 90 };
export const RING_TTL_MS = 60_000;
/** 同一件事多久內不再響。 */
export const RING_COOLDOWN_MS = 30 * 60_000;
export const PER_HOUR_MAX = 20;
export const PREPARE_MIN_SEC = 15;
export const PREPARE_MAX_SEC = 300;
/** 準備中多久檢查一次總管狀態;語音合成失敗後多久再試。 */
export const PREP_POLL_MS = 1000;
export const VOICE_RETRY_MS = 5000;

export type RingReason = { kind: 'board'; itemId: string } | { kind: 'approval'; requestId: string } | { kind: 'test' };
/**
 * 響鈴事件(白板 #89 起分兩個階段):preparing(準備中,note 是等什麼,例如「總管正在執行回合」;手機顯示「準備中」、接聽鈕停用)
 * 與 ready(就緒,手機響鈴、可以接聽)。ttlMs 是這個階段從現在起最多多久(手機用它倒數,不依賴兩邊的時鐘);
 * 不含任務內容。
 */
export interface RingEvent { ringId: string; by: 'chief' | 'user'; byName: string; text: string; phase: 'preparing' | 'ready'; note: string; ttlMs: number; expiresAt: number }
export type RingOutcome = 'preparing' | 'rang' | 'merged' | 'answered' | 'superseded' | 'declined' | 'timeout' | 'prep-timeout' | 'dnd' | 'limited' | 'no-device' | 'refused';
export interface RingResult { status: 'preparing' | 'merged' | 'fallback'; ringId?: string; message: string }
/** failed:準備沒有成功(detail 是原因,例如總管還沒待命、角色語音不能用)。 */
export type RingEndReason = 'answered' | 'superseded' | 'declined' | 'timeout' | 'failed';
export type RingPush = { ring: RingEvent } | { ringEnd: { ringId: string; reason: RingEndReason; detail?: string } };

export interface RingDeps {
  settings(): RingSettings;
  /** 可以響的裝置:前景或背景的 App 連線(含剛斷線、還可能連回來的),角色完整或操作、看得到總管。 */
  devices(): string[];
  callActive(): boolean;
  /** 這個理由現在還成立嗎(白板項目需要使用者處理、授權請求還在等);不成立時回傳原因。 */
  reasonError(r: RingReason): string | null;
  /** 預約總管給這通來電(新指令先排隊);不能預約時回傳原因。 */
  reserve(ringId: string): string | null;
  /** 放掉預約(已經被接聽接手時不做事)。 */
  release(ringId: string): void;
  /** 總管可以接了嗎:待命時回傳 null,否則回傳原因(休眠時順便喚醒)。 */
  chiefReady(): string | null;
  /** 預先合成開場語音,確認角色聲音能用;成功回傳 null,失敗回傳原因。 */
  prepareVoice(ringId: string): Promise<string | null>;
  push(deviceIds: string[], msg: RingPush): void;
  notifyUser(title: string, body: string): void;
  audit(outcome: RingOutcome, detail: string, ok: boolean): void;
  chiefName?(): string;
  now?(): number;
  newId?(): string;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(t: unknown): void;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutes = (s: string) => { const m = HHMM.exec(s); return m ? Number(m[1]) * 60 + Number(m[2]) : -1; };
const okPrepare = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= PREPARE_MIN_SEC && n <= PREPARE_MAX_SEC;

export function normalizeRingSettings(v: unknown): RingSettings {
  const x = (v ?? {}) as Record<string, unknown>;
  const d = (x.dnd ?? {}) as Record<string, unknown>;
  const hm = (s: unknown, def: string) => (typeof s === 'string' && HHMM.test(s) ? s : def);
  const n = Number(x.perHour);
  return {
    chiefAllowed: x.chiefAllowed === true,
    dnd: { enabled: d.enabled === true, start: hm(d.start, DEFAULT_RING_SETTINGS.dnd.start), end: hm(d.end, DEFAULT_RING_SETTINGS.dnd.end) },
    perHour: Number.isInteger(n) && n >= 1 && n <= PER_HOUR_MAX ? n : DEFAULT_RING_SETTINGS.perHour,
    prepareSec: okPrepare(x.prepareSec) ? x.prepareSec : DEFAULT_RING_SETTINGS.prepareSec,
  };
}

/** 現在(本地時間)是不是勿擾時段;開始晚於結束表示跨午夜(例如 23:00~08:00)。開始等於結束視為整天。 */
export function inDnd(dnd: RingDnd, at: Date): boolean {
  if (!dnd.enabled) return false;
  const s = minutes(dnd.start), e = minutes(dnd.end);
  if (s < 0 || e < 0) return false;
  const m = at.getHours() * 60 + at.getMinutes();
  if (s === e) return true;
  return s < e ? m >= s && m < e : m >= s || m < e;
}

const TEXT: Record<RingReason['kind'], string> = { board: '有白板項目需要你處理', approval: '有節點在等你授權', test: '測試來電' };
const keyOf = (r: RingReason) => (r.kind === 'board' ? `board:${r.itemId}` : r.kind === 'approval' ? `approval:${r.requestId}` : '');

interface Prep {
  ringId: string; by: 'chief' | 'user'; text: string; startedAt: number; timer: unknown;
  /** 這通來電代表的事件(含併進來的);沒響成就清掉它們的冷卻,讓之後還能再打。 */
  keys: string[];
  voiceOk: boolean; voiceBusy: boolean; voiceTriedAt: number; voiceError: string; chiefWhy: string;
  /** 準備中的事件與收到它的裝置(手機顯示「準備中」)。 */
  ev: RingEvent; devices: string[];
}
interface Active { ev: RingEvent; devices: string[]; timer: unknown }

export class CallRing {
  private d: RingDeps;
  private prep: Prep | null = null;
  private active: Active | null = null;
  /** 事件鍵 → 最近一次響(或併入)的時間。 */
  private recent = new Map<string, number>();
  /** 總管來電真的響出去的時間(每小時上限用)。 */
  private rang: number[] = [];

  constructor(d: RingDeps) { this.d = d; }

  private now(): number { return this.d.now?.() ?? Date.now(); }
  private set(fn: () => void, ms: number): unknown { return (this.d.setTimer ?? ((f, m) => setTimeout(f, m)))(fn, ms); }
  private clear(t: unknown): void { (this.d.clearTimer ?? (x => clearTimeout(x as ReturnType<typeof setTimeout>)))(t); }

  /** 目前的響鈴(沒有就是 null)。 */
  current(): RingEvent | null { return this.active?.ev ?? null; }
  /** 正在準備的來電 id(沒有就是 null)。 */
  preparing(): string | null { return this.prep?.ringId ?? null; }

  /** 響給這支裝置的響鈴(App 重新連上串流時補送;不是響給它的不補,免得接了也收不掉)。 */
  ringingFor(deviceId: string): RingEvent | null {
    if (this.active) return this.active.devices.includes(deviceId) ? this.active.ev : null;
    const p = this.prep;
    if (!p || !p.devices.includes(deviceId)) return null;
    const left = Math.max(1000, p.ev.expiresAt - this.now());
    return { ...p.ev, ttlMs: left };
  }

  /**
   * 來電。不符條件時丟出說明清楚的錯誤(也寫紀錄);勿擾、超過上限、沒有裝置時回傳 fallback(已改用桌面通知);
   * 否則開始準備(回傳 preparing),就緒後才真的響。
   */
  ring(by: 'chief' | 'user', reason: RingReason): RingResult {
    try {
      return this.tryRing(by, reason);
    } catch (e) {
      this.d.audit('refused', `${by === 'chief' ? '總管' : '使用者'}:${TEXT[reason.kind]}:${String((e as Error)?.message ?? e)}`, false);
      throw e;
    }
  }

  private tryRing(by: 'chief' | 'user', reason: RingReason): RingResult {
    const s = this.d.settings();
    const now = this.now();
    if (by === 'chief') {
      if (!s.chiefAllowed) throw new Error('使用者沒有開啟「允許總管來電」,不能打給手機;請改用 board_act 的 notify_user。');
      if (reason.kind === 'test') throw new Error('總管只能在有事需要使用者處理(白板待驗收、卡住、提議、總管建議)或有節點等授權時來電。');
    }
    const why = reason.kind === 'test' ? null : this.d.reasonError(reason);
    if (why) throw new Error(`不能來電:${why}`);
    const key = keyOf(reason);
    for (const [k, t] of this.recent) if (now - t >= RING_COOLDOWN_MS) this.recent.delete(k);
    if (key && this.recent.has(key)) {
      const left = Math.ceil((RING_COOLDOWN_MS - (now - this.recent.get(key)!)) / 60_000);
      throw new Error(`這件事已經打過電話了,${left} 分鐘內不再響同一件事。`);
    }
    if (this.d.callActive()) throw new Error('手機正在和總管通話,不響。');
    // 已經在準備或響鈴:同類的事件併進這一通,不另外響
    const busyId = this.active?.ev.ringId ?? this.prep?.ringId;
    if (busyId) {
      if (by === 'user') throw new Error(this.active ? '手機正在響,等這通結束再試。' : '正在準備另一通來電,等它結束再試。');
      if (key) { this.recent.set(key, now); this.prep?.keys.push(key); }
      this.d.audit('merged', `${TEXT[reason.kind]}(併進${this.active ? '正在響' : '準備中'}的來電)`, true);
      return { status: 'merged', ringId: busyId, message: `${this.active ? '手機正在響' : '正在準備來電'},這件事併進同一通。` };
    }
    const text = TEXT[reason.kind];
    if (by === 'chief') {
      if (inDnd(s.dnd, new Date(now))) return this.fallback(key, text, 'dnd', `現在是勿擾時段(${s.dnd.start}~${s.dnd.end})`);
      this.rang = this.rang.filter(t => now - t < 3600_000);
      if (this.rang.length >= s.perHour) return this.fallback(key, text, 'limited', `一小時內已經打了 ${s.perHour} 次(上限)`);
    }
    const devices = this.d.devices();
    if (!devices.length) return this.fallback(key, text, 'no-device', '手機的 App 沒有連線主控台');
    const ringId = this.d.newId?.() ?? `r-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const err = this.d.reserve(ringId);
    if (err) throw new Error(`不能預約總管:${err}`);
    if (key) this.recent.set(key, now);
    const prepMs = s.prepareSec * 1000;
    const ev: RingEvent = { ringId, by, byName: by === 'chief' ? this.d.chiefName?.() || '總管' : '主控台', text, phase: 'preparing', note: '準備中', ttlMs: prepMs, expiresAt: now + prepMs };
    this.prep = { ringId, by, text, startedAt: now, timer: null, keys: key ? [key] : [], voiceOk: false, voiceBusy: false, voiceTriedAt: -Infinity, voiceError: '', chiefWhy: '', ev, devices };
    // 先告訴手機「準備中」(接聽鈕停用),就緒時再送 ready
    this.d.push(devices, { ring: ev });
    this.d.audit('preparing', `${by === 'chief' ? '總管' : '使用者'}:${text}(等總管待命、確認語音)`, true);
    this.step();
    return { status: 'preparing', ringId, message: `正在準備來電:等總管待命、確認角色語音能用(最多 ${s.prepareSec} 秒),就緒後手機才會響。${by === 'chief' ? '總管要先結束目前的回合(回覆完就好),來電才會響。' : ''}` };
  }

  private fallback(key: string, text: string, outcome: RingOutcome, why: string): RingResult {
    if (key) this.recent.set(key, this.now());
    this.d.notifyUser('Nexus 來電改成通知', `${text}。${why}`);
    this.d.audit(outcome, `${text}:${why}`, false);
    return { status: 'fallback', message: `沒有響:${why};已改用桌面通知。` };
  }

  /** 準備中的一步(包一層:任何例外都放掉預約,不讓總管的佇列卡住)。測試可以直接呼叫。 */
  step(): void {
    try {
      this.stepInner();
    } catch (e) {
      const p = this.prep;
      if (!p) return;
      this.prep = null;
      if (p.timer) this.clear(p.timer);
      this.forget(p);
      try { this.d.release(p.ringId); } catch { /* 放不掉就算了 */ }
      const why = `準備時出錯(${String((e as Error)?.message ?? e)})`;
      try { this.d.push(p.devices, { ringEnd: { ringId: p.ringId, reason: 'failed', detail: why } }); } catch { /* 送不出去就算了 */ }
      this.d.audit('prep-timeout', `${p.text}:${why}`, false);
    }
  }

  /** 沒響成:清掉這通來電(含併入的事件)的冷卻,之後還能再打。 */
  private forget(p: Prep): void { for (const k of p.keys) this.recent.delete(k); }

  private stepInner(): void {
    const p = this.prep;
    if (!p) return;
    if (p.timer) { this.clear(p.timer); p.timer = null; }
    const now = this.now();
    const limitMs = this.d.settings().prepareSec * 1000;
    const chiefWhy = this.d.chiefReady();
    p.chiefWhy = chiefWhy ?? '';
    if (!p.voiceOk && !p.voiceBusy && now - p.voiceTriedAt >= VOICE_RETRY_MS) {
      p.voiceBusy = true;
      p.voiceTriedAt = now;
      void this.d.prepareVoice(p.ringId).then(e => e, e => String((e as Error)?.message ?? e)).then(e => {
        if (this.prep !== p) return;
        p.voiceBusy = false;
        if (e) p.voiceError = e; else { p.voiceOk = true; p.voiceError = ''; this.step(); }
      });
    }
    if (chiefWhy === null && p.voiceOk) { this.startRinging(p); return; }
    // 等的東西變了就告訴手機(例如從「總管正在執行回合」變成「正在確認總管的角色語音」)
    const note = chiefWhy ?? '正在確認總管的角色語音';
    if (note !== p.ev.note) {
      p.ev = { ...p.ev, note, ttlMs: Math.max(1000, p.ev.expiresAt - now) };
      this.d.push(p.devices, { ring: p.ev });
    }
    if (now - p.startedAt >= limitMs) {
      const why = [chiefWhy ? `總管還沒待命(${chiefWhy})` : '', !p.voiceOk ? `總管的角色語音不能用(${p.voiceError || '合成沒有在時間內完成'})` : ''].filter(Boolean).join(';');
      this.prep = null;
      this.forget(p);
      this.d.release(p.ringId);
      const more = p.keys.length > 1 ? `(另有 ${p.keys.length - 1} 件事併在這通)` : '';
      this.d.notifyUser('Nexus 來電沒有響', `${p.text}${more}。準備 ${Math.round(limitMs / 1000)} 秒仍沒就緒:${why}。`);
      this.d.push(p.devices, { ringEnd: { ringId: p.ringId, reason: 'failed', detail: why } });
      this.d.audit('prep-timeout', `${p.text}:${why}`, false);
      return;
    }
    p.timer = this.set(() => this.step(), PREP_POLL_MS);
  }

  private startRinging(p: Prep): void {
    this.prep = null;
    // 準備時收到「準備中」的裝置也要收到就緒(就算它此刻剛好斷線,連回來時補送)
    const devices = [...new Set([...p.devices, ...this.d.devices()])];
    if (!this.d.devices().length) {
      this.forget(p);
      this.d.release(p.ringId);
      this.d.push(p.devices, { ringEnd: { ringId: p.ringId, reason: 'failed', detail: '準備好時手機的 App 沒有連線主控台' } });
      this.d.notifyUser('Nexus 來電改成通知', `${p.text}。手機的 App 沒有連線主控台。`);
      this.d.audit('no-device', `${p.text}:準備好時手機的 App 沒有連線主控台`, false);
      return;
    }
    const now = this.now();
    const ev: RingEvent = { ...p.ev, phase: 'ready', note: '', ttlMs: RING_TTL_MS, expiresAt: now + RING_TTL_MS };
    this.active = { ev, devices, timer: this.set(() => this.end('timeout'), RING_TTL_MS) };
    if (p.by === 'chief') this.rang.push(now);
    this.d.push(devices, { ring: ev });
    this.d.audit('rang', `${ev.byName}:${ev.text}(準備 ${Math.round((now - p.startedAt) / 1000)} 秒;${devices.length} 支裝置)`, true);
  }

  /** 手機拒接。ringId 不是目前這通時回傳 false。 */
  decline(ringId: string): boolean {
    // 準備中就拒接:取消準備、放掉預約(這件事算處理過,冷卻照算)
    const p = this.prep;
    if (p && p.ringId === ringId) {
      this.prep = null;
      if (p.timer) this.clear(p.timer);
      this.d.release(p.ringId);
      this.d.push(p.devices, { ringEnd: { ringId, reason: 'declined' } });
      this.d.audit('declined', `${p.ev.byName}:${p.text}(準備中拒接)`, false);
      return true;
    }
    if (!this.active || this.active.ev.ringId !== ringId) return false;
    this.end('declined');
    return true;
  }

  /** 有裝置撥號成功(撥號已接手預約):響給這支裝置的算接聽;別的裝置先撥通了,這通響鈴也收掉。準備中被撥號就取消準備。 */
  answered(deviceId: string): void {
    if (this.prep) {
      const p = this.prep; this.prep = null; if (p.timer) this.clear(p.timer);
      this.d.push(p.devices, { ringEnd: { ringId: p.ringId, reason: 'superseded' } });
      this.d.audit('superseded', `${p.text}(準備中有裝置先撥通了)`, true);
      return;
    }
    if (this.active) this.end(this.active.devices.includes(deviceId) ? 'answered' : 'superseded', true);
  }

  private end(reason: Exclude<RingEndReason, 'failed'>, adopted = false): void {
    const a = this.active;
    if (!a) return;
    this.active = null;
    this.clear(a.timer);
    // 接聽時撥號已經接手預約;其他結束方式放掉預約,排隊的指令接著送出
    if (!adopted) this.d.release(a.ev.ringId);
    this.d.push(a.devices, { ringEnd: { ringId: a.ev.ringId, reason } });
    const label = reason === 'answered' ? '接聽' : reason === 'superseded' ? '另一支裝置先撥通了' : reason === 'declined' ? '拒接' : '60 秒沒接,到期';
    this.d.audit(reason, `${a.ev.byName}:${a.ev.text}(${label})`, reason === 'answered' || reason === 'superseded');
    // 到期才補一則桌面通知(拒接是使用者自己按的,不再打擾)
    if (reason === 'timeout') this.d.notifyUser('Nexus 來電沒有接', `${a.ev.text}(${label})。`);
  }
}

/**
 * 可以響的裝置:App 的串流(前景 app=1 或背景通知 bg=1)連著、或剛斷線(recent)還可能連回來;
 * 角色是完整或操作(唯讀不響),而且看得到總管(接聽要撥號給總管)。同一支裝置只算一次。
 */
export function ringTargets(
  conns: Array<{ deviceId: string; app: boolean; bg?: boolean; recent?: boolean }>,
  devices: Array<{ id: string; role: 'full' | 'operator' | 'viewer'; seesChief: boolean }>,
): string[] {
  const out: string[] = [];
  for (const c of conns) {
    if (!(c.app || c.bg || c.recent) || out.includes(c.deviceId)) continue;
    const d = devices.find(x => x.id === c.deviceId);
    if (d && d.seesChief && (d.role === 'full' || d.role === 'operator')) out.push(d.id);
  }
  return out;
}

const SETTINGS_KEYS = new Set(['chiefAllowed', 'dnd', 'perHour', 'prepareSec']);
/** 修改來電設定:只接受認得的欄位與合法的值,不合法就丟出錯誤(不悄悄改回預設)。 */
export function patchRingSettings(cur: RingSettings, patch: unknown): RingSettings {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('來電設定的格式不對');
  const p = patch as Record<string, unknown>;
  for (const k of Object.keys(p)) if (!SETTINGS_KEYS.has(k)) throw new Error(`不認得的來電設定:${k}`);
  const next: RingSettings = { ...cur, dnd: { ...cur.dnd } };
  if ('chiefAllowed' in p) { if (typeof p.chiefAllowed !== 'boolean') throw new Error('chiefAllowed 要是 true 或 false'); next.chiefAllowed = p.chiefAllowed; }
  if ('perHour' in p) {
    const n = p.perHour;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > PER_HOUR_MAX) throw new Error(`每小時上限要是 1 到 ${PER_HOUR_MAX} 的整數`);
    next.perHour = n;
  }
  if ('prepareSec' in p) {
    if (!okPrepare(p.prepareSec)) throw new Error(`準備上限要是 ${PREPARE_MIN_SEC} 到 ${PREPARE_MAX_SEC} 秒的整數`);
    next.prepareSec = p.prepareSec;
  }
  if ('dnd' in p) {
    const d = p.dnd as Record<string, unknown>;
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('勿擾設定的格式不對');
    for (const k of Object.keys(d)) if (!['enabled', 'start', 'end'].includes(k)) throw new Error(`不認得的勿擾設定:${k}`);
    if ('enabled' in d) { if (typeof d.enabled !== 'boolean') throw new Error('勿擾的 enabled 要是 true 或 false'); next.dnd.enabled = d.enabled; }
    for (const k of ['start', 'end'] as const) {
      if (!(k in d)) continue;
      if (typeof d[k] !== 'string' || !HHMM.test(d[k] as string)) throw new Error(`勿擾的${k === 'start' ? '開始' : '結束'}時間要是 HH:MM(00:00~23:59)`);
      next.dnd[k] = d[k] as string;
    }
  }
  return next;
}
