import { resetLabel } from '../shared/reset-label';
import type { AgentInfo, Backend, SpeechSource, TaskFrom, UsageWindow } from '../shared/types';

/**
 * 額度恢復後自動繼續(白板 #218,設定開關,預設關)。
 * 兩種「因為額度停下來」的節點,記成一筆等待(hold),過了額度的重置時間就自動接著做:
 * - paused:主控台自己的額度上限(quotaStop)擋下佇列 → 重置後解除佇列暫停。
 * - failed:後台真的把額度用完、回合中途出錯 → 重置後送一句「額度已恢復,請接著剛才中斷的工作」(沿用原任務的來源),再恢復佇列。
 * 防止一恢復就把額度燒光:同一家後台一次只放一個節點、守同時執行上限;接續的那個回合又因額度停下就不再自動重試。
 * 純邏輯與計時判斷放在這裡(單元測試),實際送出、喚醒、寫說明由 core 注入。
 */

export interface QuotaHold {
  agentId: string;
  backend: Backend;
  kind: 'paused' | 'failed';
  /** 額度重置的時間(毫秒);不知道時是 null,改成定期檢查用量。 */
  resetsAt: number | null;
  /** 開始等的時間。 */
  since: number;
  /** 不知道重置時間時,上次檢查用量的時間。 */
  lastCheck: number;
  /** failed:原本中斷的任務來源(接續的那句沿用它,白板項目才會回到進行中)。 */
  from?: TaskFrom;
  /** failed:原本任務的來源(桌面、遠端、白板),接續的那句沿用。 */
  source?: SpeechSource;
  /** failed:中斷的那個任務(白板項目要確認仍是被它卡住的才接續)。 */
  taskId?: string;
}

export interface QuotaResumeDeps {
  /** 設定開關。 */
  on(): boolean;
  agent(id: string): AgentInfo | undefined;
  /** 這個節點(依模型)相關的額度視窗。 */
  windows(agent: AgentInfo): UsageWindow[];
  /** 這家後台的額度資料最後更新的時間(毫秒;沒有資料是 0)。 */
  usageAt(backend: Backend): number;
  /** 算「用完」的比例(0 到 1):有設主控台額度上限時用它,否則用 FAILED_USED。 */
  threshold(): number;
  /** 現在可不可以再開一個回合(同時執行上限)。 */
  canStart(): boolean;
  /** 時間到了:實際讓節點繼續(解除佇列暫停,或送出接續的那句)。 */
  release(hold: QuotaHold): void;
  /** 等待有變(新增、移除):存起來並更新畫面上的節點。 */
  changed(holds: QuotaHold[], agentId: string): void;
  note(agentId: string, text: string): void;
  now?(): number;
  /** 過了重置時間再等多久(毫秒),預設 GRACE_MS;測試用。 */
  graceMs?: number;
  /** 不知道重置時間時多久檢查一次(毫秒),預設 POLL_MS;測試用。 */
  pollMs?: number;
  /** 不知道重置時間、資料也沒更新時最多等多久(毫秒),預設 FALLBACK_MS;測試用。 */
  fallbackMs?: number;
}

export const GRACE_MS = 2 * 60 * 1000;
export const POLL_MS = 10 * 60 * 1000;
/** 讀不到重置時間、額度資料也一直沒更新時,最多等這麼久就試一次(各家最短的額度視窗是 5 小時)。 */
export const FALLBACK_MS = 5 * 60 * 60 * 1000;
/** 後台額度用完的判斷:相關額度至少用了這麼多。 */
export const FAILED_USED = 0.9;
/** 主控台額度上限擋下佇列時,佇列暫停原因的開頭(core.ts 的 pauseQueue 用同一段文字)。 */
export const QUOTA_PAUSE_PREFIX = '額度已達上限';

/** 錯誤訊息看起來是「額度用完」(各家 CLI 的說法)。 */
export function isQuotaError(message: string | undefined | null): boolean {
  if (!message) return false;
  // 「Context limit reached」是記憶空間滿了,不是額度
  return /(usage|rate|quota)[ _-]?limit|(?<!context )limit (reached|exceeded|hit)|hit your [\w ]*limit|out of (extra )?usage|RESOURCE_EXHAUSTED|quota (exceeded|exhausted|reached)|exhausted your [\w ]*(quota|capacity)|usageLimitExceeded|額度(已)?用(完|盡)/i.test(message);
}

/**
 * 錯誤訊息裡附的重置時間;沒有就是 null。認得:Claude Code 的「limit reached|<秒>」、「resets 3pm」「resets at 15:30」(本機時間的下一個這個時刻)、
 * 「try again in 2 hours」「reset after 1h30m」。
 */
export function resetFromMessage(message: string | undefined | null, now: number): number | null {
  const msg = message ?? '';
  const ok = (ms: number) => (ms > now - 60_000 && ms < now + 8 * 86_400_000 ? ms : null);
  const epoch = /\|(\d{10})\b/.exec(msg);
  if (epoch) return ok(Number(epoch[1]) * 1000);
  const clock = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(msg);
  if (clock && (clock[2] || clock[3])) {
    let h = Number(clock[1]);
    const min = Number(clock[2] ?? 0);
    if (clock[3]) h = (h % 12) + (clock[3].toLowerCase() === 'pm' ? 12 : 0);
    if (h > 23 || min > 59) return null;
    const d = new Date(now);
    d.setHours(h, min, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return ok(d.getTime());
  }
  const rel = /(?:try again|reset[s]?)\s+(?:in|after)\s+(?:(\d+)\s*(?:h|hours?)\s*)?(?:(\d+)\s*(?:m|min|minutes?))?/i.exec(msg);
  if (rel && (rel[1] || rel[2])) return ok(now + (Number(rel[1] ?? 0) * 60 + Number(rel[2] ?? 0)) * 60_000);
  return null;
}

/** 重置時間已經過了的視窗當成歸零(用量資料常常要等下一個回合才更新)。 */
export const liveUsed = (w: UsageWindow, now: number): number => (w.resetsAt !== null && w.resetsAt * 1000 <= now ? 0 : w.used);

/** 用到門檻的視窗都重置的時間(毫秒):取最晚的那一個;有用到門檻、卻不知道重置時間的,回傳 null。 */
export function holdResetAt(windows: UsageWindow[], threshold: number, now: number): number | null {
  const full = windows.filter(w => liveUsed(w, now) >= threshold);
  if (!full.length || full.some(w => w.resetsAt === null)) return null;
  return Math.max(...full.map(w => (w.resetsAt as number) * 1000));
}

/** 相關額度都低於門檻了。 */
export const recovered = (windows: UsageWindow[], threshold: number, now: number): boolean => windows.every(w => liveUsed(w, now) < threshold);

/** 用量最高的相關視窗用了多少(不知道時 0)。 */
export const worstUsed = (windows: UsageWindow[], now: number): number => windows.reduce((m, w) => Math.max(m, liveUsed(w, now)), 0);

/** 接續的那一句。 */
export const RESUME_TEXT = '(主控台:額度已恢復,自動繼續。這不是使用者的新指令。)上一個回合因為額度用完而中斷。請接著剛才中斷的工作繼續做;如果其實已經做完,簡短說明結果即可。';

/** 中斷的任務能不能自動接續:只接續使用者自己交辦的與白板交辦的;協作流程、會議、通話、節點互相呼叫、主控台自己發出的請求都不接。 */
export function resumable(from: TaskFrom | undefined, source: string): boolean {
  if (from?.resume) return false;
  if (from?.flow || from?.meeting || from?.call) return false;
  if (from && !from.board) return false;
  return source === 'desktop' || source === 'remote' || source === 'board';
}

/** 給對話與卡片看的等待說明。 */
export const waitText = (resetsAt: number | null): string => (resetsAt ? `約 ${resetLabel(resetsAt)} 額度重置後自動繼續` : '讀不到重置時間,額度資料更新顯示恢復後(最晚 5 小時後試一次)自動繼續');

export class QuotaResume {
  private d: QuotaResumeDeps;
  private holds = new Map<string, QuotaHold>();

  constructor(d: QuotaResumeDeps, saved: QuotaHold[] = []) {
    this.d = d;
    for (const h of saved) if (h && typeof h.agentId === 'string' && (h.kind === 'paused' || h.kind === 'failed')) this.holds.set(h.agentId, h);
  }

  private now(): number { return this.d.now?.() ?? Date.now(); }

  list(): QuotaHold[] { return [...this.holds.values()]; }
  get(agentId: string): QuotaHold | undefined { return this.holds.get(agentId); }

  /** 記下一筆等待(同一個節點只留最新的一筆)。設定關著時不記。 */
  add(h: Omit<QuotaHold, 'since' | 'lastCheck'>): QuotaHold | null {
    if (!this.d.on()) return null;
    const now = this.now();
    const hold: QuotaHold = { ...h, since: now, lastCheck: now };
    this.holds.set(h.agentId, hold);
    this.d.changed(this.list(), h.agentId);
    return hold;
  }

  /** 不再等(使用者自己處理了、節點被刪、設定關掉……);note 有值時在節點對話留言。 */
  drop(agentId: string, note?: string): void {
    if (!this.holds.delete(agentId)) return;
    if (note) this.d.note(agentId, note);
    this.d.changed(this.list(), agentId);
  }

  /** 某家後台的額度資料更新了:原本不知道重置時間的等待,現在算得出來就補上。 */
  usageUpdated(backend: Backend): void {
    const now = this.now();
    for (const h of this.holds.values()) {
      if (h.backend !== backend || h.resetsAt !== null) continue;
      const a = this.d.agent(h.agentId);
      if (!a) continue;
      const at = holdResetAt(this.d.windows(a), h.kind === 'paused' ? this.d.threshold() : FAILED_USED, now);
      if (at === null) continue;
      h.resetsAt = at;
      this.d.changed(this.list(), h.agentId);
    }
  }

  /** 設定關掉:全部取消。 */
  clear(): void {
    for (const id of [...this.holds.keys()]) this.drop(id, '「額度恢復後自動繼續」已關閉,這個節點不再自動繼續。');
  }

  /** 定時呼叫:時間到、額度恢復、有名額時,依開始等的先後放行;同一家後台一次只放一個。 */
  tick(): void {
    if (!this.holds.size) return;
    if (!this.d.on()) { this.clear(); return; }
    const now = this.now();
    const grace = this.d.graceMs ?? GRACE_MS;
    const poll = this.d.pollMs ?? POLL_MS;
    const released = new Set<Backend>();
    for (const h of [...this.holds.values()].sort((a, b) => a.since - b.since)) {
      if (released.has(h.backend)) continue;
      const a = this.d.agent(h.agentId);
      if (!a || a.parentId) { this.drop(h.agentId); continue; }
      if (a.sleepLock) { this.drop(h.agentId, '節點被鎖定休眠,不再等額度恢復後自動繼續。'); continue; }
      // 主控台額度上限擋下的佇列:使用者自己按了繼續、清掉佇列,就沒有要接著做的
      if (h.kind === 'paused' && !a.queuePaused?.startsWith(QUOTA_PAUSE_PREFIX)) { this.drop(h.agentId); continue; }
      if (h.resetsAt !== null) {
        if (now < h.resetsAt + grace) continue;
      } else if (now - h.since < (this.d.fallbackMs ?? FALLBACK_MS)) {
        // 不知道重置時間:只相信等待開始之後才更新的額度資料(用量要等某個回合跑完才會更新)
        if (now - h.lastCheck < poll) continue;
        const w = this.d.windows(a);
        if (!(this.d.usageAt(h.backend) > h.since && w.length && recovered(w, h.kind === 'paused' ? this.d.threshold() : FAILED_USED, now))) { h.lastCheck = now; continue; }
      }
      if (!this.d.canStart()) return;
      this.holds.delete(h.agentId);
      this.d.changed(this.list(), h.agentId);
      released.add(h.backend);
      this.d.release(h);
    }
  }
}
