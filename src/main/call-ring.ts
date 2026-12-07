/**
 * 來電(白板 #83,評估見 docs/研究/來電功能評估.md,使用者 2026-12-07 的決定):主控台主動「打給」手機。
 * - 只響給**前景開著 App、連著主控台**的裝置(角色完整或操作);沒有這種裝置就不響,改用桌面系統通知並記紀錄。
 *   不做背景服務、鎖定畫面的全螢幕來電,也不用任何雲端推播。
 * - 來電只是請使用者回電:接聽時手機照現有的 /api/call/dial 撥號(通話預約不變);響鈴期間總管不被預約。
 * - 總管只能在兩種情況來電:有白板項目需要使用者處理(needsUser),或有節點在等授權;「允許總管來電」預設關。
 *   同一件事(同一項目、同一個授權請求)冷卻時間內只響一次;已經在響時,新的事件併進這一通。
 * - 勿擾時段(可跨午夜,預設關)與每小時上限(預設 3)只限制總管的來電;勿擾或超過上限時改用一般通知。
 *   使用者自己按的「打給手機」(測試)不受這兩項限制。
 * - 同時只有一通響鈴;通話進行中不響。響鈴 60 秒沒接就到期。每次的結果都寫進稽核紀錄。
 * 這個檔案不依賴 Electron(依賴由 RingDeps 注入),可以單獨測試(tests/call-ring.test.mjs)。
 */

export interface RingDnd { enabled: boolean; start: string; end: string }
export interface RingSettings { chiefAllowed: boolean; dnd: RingDnd; perHour: number }
export const DEFAULT_RING_SETTINGS: RingSettings = { chiefAllowed: false, dnd: { enabled: false, start: '23:00', end: '08:00' }, perHour: 3 };
export const RING_TTL_MS = 60_000;
/** 同一件事多久內不再響。 */
export const RING_COOLDOWN_MS = 30 * 60_000;
export const PER_HOUR_MAX = 20;

export type RingReason = { kind: 'board'; itemId: string } | { kind: 'approval'; requestId: string } | { kind: 'test' };
export interface RingEvent { ringId: string; by: 'chief' | 'user'; byName: string; text: string; expiresAt: number }
export type RingOutcome = 'rang' | 'merged' | 'answered' | 'superseded' | 'declined' | 'timeout' | 'dnd' | 'limited' | 'no-device' | 'refused';
export interface RingResult { status: 'rang' | 'merged' | 'fallback'; ringId?: string; message: string }
export type RingEndReason = 'answered' | 'superseded' | 'declined' | 'timeout';
export type RingPush = { ring: RingEvent } | { ringEnd: { ringId: string; reason: RingEndReason } };

export interface RingDeps {
  settings(): RingSettings;
  /** 可以響的裝置:前景開著 App、連著主控台、角色完整或操作。 */
  devices(): string[];
  callActive(): boolean;
  /** 這個理由現在還成立嗎(白板項目需要使用者處理、授權請求還在等);不成立時回傳原因。 */
  reasonError(r: RingReason): string | null;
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

export function normalizeRingSettings(v: unknown): RingSettings {
  const x = (v ?? {}) as Record<string, unknown>;
  const d = (x.dnd ?? {}) as Record<string, unknown>;
  const hm = (s: unknown, def: string) => (typeof s === 'string' && HHMM.test(s) ? s : def);
  const n = Number(x.perHour);
  return {
    chiefAllowed: x.chiefAllowed === true,
    dnd: { enabled: d.enabled === true, start: hm(d.start, DEFAULT_RING_SETTINGS.dnd.start), end: hm(d.end, DEFAULT_RING_SETTINGS.dnd.end) },
    perHour: Number.isInteger(n) && n >= 1 && n <= PER_HOUR_MAX ? n : DEFAULT_RING_SETTINGS.perHour,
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

interface Active { ev: RingEvent; devices: string[]; timer: unknown }

export class CallRing {
  private d: RingDeps;
  private active: Active | null = null;
  /** 事件鍵 → 最近一次響(或併進響鈴)的時間。 */
  private recent = new Map<string, number>();
  /** 總管來電真的響出去的時間(每小時上限用)。 */
  private rang: number[] = [];

  constructor(d: RingDeps) { this.d = d; }

  private now(): number { return this.d.now?.() ?? Date.now(); }

  /** 目前的響鈴(沒有就是 null)。 */
  current(): RingEvent | null { return this.active?.ev ?? null; }

  /** 響給這支裝置的響鈴(App 重新連上串流時補送;不是響給它的不補,免得接了也收不掉)。 */
  ringingFor(deviceId: string): RingEvent | null { return this.active?.devices.includes(deviceId) ? this.active.ev : null; }

  /**
   * 來電。不符條件(沒開放總管來電、理由不成立、冷卻中、通話中、正在響給別的理由的使用者測試……)丟出說明清楚的錯誤;
   * 勿擾、超過上限、沒有可以響的裝置時回傳 fallback(已改用桌面通知)。
   */
  ring(by: 'chief' | 'user', reason: RingReason): RingResult {
    try {
      return this.tryRing(by, reason);
    } catch (e) {
      // 被擋下的來電也記一筆(誰、什麼理由、為什麼沒響)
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
    // 已經在響:同類的事件併進這一通(使用者接起來看白板就知道),不另外響
    if (this.active) {
      if (by === 'user') throw new Error('手機正在響,等這通結束再試。');
      if (key) this.recent.set(key, now);
      this.d.audit('merged', `${TEXT[reason.kind]}(併進正在響的來電)`, true);
      return { status: 'merged', ringId: this.active.ev.ringId, message: '手機正在響,這件事併進同一通來電。' };
    }
    const text = TEXT[reason.kind];
    const fallback = (outcome: RingOutcome, why: string): RingResult => {
      if (key) this.recent.set(key, now);
      this.d.notifyUser('Nexus 來電改成通知', `${text}。${why}`);
      this.d.audit(outcome, `${text}:${why}`, false);
      return { status: 'fallback', message: `沒有響:${why};已改用桌面通知。` };
    };
    if (by === 'chief') {
      if (inDnd(s.dnd, new Date(now))) return fallback('dnd', `現在是勿擾時段(${s.dnd.start}~${s.dnd.end})`);
      this.rang = this.rang.filter(t => now - t < 3600_000);
      if (this.rang.length >= s.perHour) return fallback('limited', `一小時內已經打了 ${s.perHour} 次(上限)`);
    }
    const devices = this.d.devices();
    if (!devices.length) return fallback('no-device', '手機沒有開著 App 連線主控台');
    const ev: RingEvent = {
      ringId: this.d.newId?.() ?? `r-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      by, byName: by === 'chief' ? this.d.chiefName?.() || '總管' : '主控台', text, expiresAt: now + RING_TTL_MS,
    };
    const set = this.d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.active = { ev, devices, timer: set(() => this.end('timeout'), RING_TTL_MS) };
    if (key) this.recent.set(key, now);
    if (by === 'chief') this.rang.push(now);
    this.d.push(devices, { ring: ev });
    this.d.audit('rang', `${ev.byName}:${text}(${devices.length} 支裝置)`, true);
    return { status: 'rang', ringId: ev.ringId, message: `手機響了(${devices.length} 支裝置),等使用者接聽。` };
  }

  /** 手機拒接。ringId 不是目前這通時回傳 false。 */
  decline(ringId: string): boolean {
    if (!this.active || this.active.ev.ringId !== ringId) return false;
    this.end('declined');
    return true;
  }

  /** 有裝置撥號成功:響給這支裝置的算接聽;別的裝置先撥通了,這通響鈴也收掉(通話中不響)。 */
  answered(deviceId: string): void {
    if (this.active) this.end(this.active.devices.includes(deviceId) ? 'answered' : 'superseded');
  }

  private end(reason: RingEndReason): void {
    const a = this.active;
    if (!a) return;
    this.active = null;
    (this.d.clearTimer ?? (t => clearTimeout(t as ReturnType<typeof setTimeout>)))(a.timer);
    this.d.push(a.devices, { ringEnd: { ringId: a.ev.ringId, reason } });
    const label = reason === 'answered' ? '接聽' : reason === 'superseded' ? '另一支裝置先撥通了' : reason === 'declined' ? '拒接' : '60 秒沒接,到期';
    this.d.audit(reason, `${a.ev.byName}:${a.ev.text}(${label})`, reason === 'answered' || reason === 'superseded');
    // 到期才補一則桌面通知(拒接是使用者自己按的,不再打擾)
    if (reason === 'timeout') this.d.notifyUser('Nexus 來電沒有接', `${a.ev.text}(${label})。`);
  }
}

/**
 * 可以響的裝置:有前景 App 連線(串流帶 app=1)、角色是完整或操作(唯讀不響),而且看得到總管
 * (接聽要撥號給總管,節點範圍不含總管的裝置接了也打不通);同一支裝置只算一次。
 */
export function ringTargets(conns: Array<{ deviceId: string; app: boolean }>, devices: Array<{ id: string; role: 'full' | 'operator' | 'viewer'; seesChief: boolean }>): string[] {
  const out: string[] = [];
  for (const c of conns) {
    if (!c.app || out.includes(c.deviceId)) continue;
    const d = devices.find(x => x.id === c.deviceId);
    if (d && d.seesChief && (d.role === 'full' || d.role === 'operator')) out.push(d.id);
  }
  return out;
}

const SETTINGS_KEYS = new Set(['chiefAllowed', 'dnd', 'perHour']);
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
