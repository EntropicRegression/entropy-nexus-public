import { randomUUID } from 'node:crypto';
import type { AgentInfo } from '../shared/types';
import { checkSchedule, SCHEDULE_LIMITS, schedulePrompt, scheduleTime, type ScheduleActor, type ScheduleItem } from '../shared/schedule';

/**
 * 排程喚醒(白板 #179):使用者、總管或節點自己設定時間,到時喚醒節點、送出提示。
 * - 到期時由 core 判斷能不能送(fire):能送就排進節點的佇列(休眠的先喚醒,在忙的等這一回合結束);
 *   額度到上限 → 留在待觸發,額度恢復後自動觸發(使用者 2026-12-10 的決定);其他原因(鎖定休眠、佇列暫停、轉移中……)→ 標成未觸發,交給使用者。
 * - 主控台沒開著時到期的,重開後標成錯過,不補跑(避免一開機同時喚醒一堆節點)。
 * - 防濫用:節點建立的每個節點最多 3 筆待觸發、至少 10 分鐘後、最遠 7 天、排程鏈最多連續 3 次、全主控台每小時最多觸發 10 次。
 * - 排程回合不帶 from.board,不會改動白板項目的狀態;節點做完要自己用 board_act 回報。
 */

export type FireResult = { ok: true } | { ok: false; reason: string; quota?: boolean };

export interface ScheduleDeps {
  load(): ScheduleItem[];
  save(s: ScheduleItem): void;
  remove(id: string): void;
  agent(id: string): AgentInfo | undefined;
  /** 實際送出:能送就排進佇列(必要時喚醒);不能送時回傳原因,quota 表示額度到上限。 */
  fire(s: ScheduleItem, text: string): FireResult;
  /** 關聯的白板項目;找不到是 undefined。 */
  boardItem(id: string): { seq: number; title: string; lastReport: string; status: string; deleted?: boolean } | undefined;
  note(agentId: string, text: string): void;
  /** 排程清單有變:推送給畫面。 */
  changed(list: ScheduleItem[]): void;
  now?(): number;
}

export class ScheduleService {
  private d: ScheduleDeps;
  private items = new Map<string, ScheduleItem>();

  constructor(d: ScheduleDeps) {
    this.d = d;
    const now = this.now();
    for (const s of d.load()) {
      if (!s?.id || typeof s.at !== 'number') continue;
      this.items.set(s.id, s);
      // 主控台沒開著時到期的:標成錯過,不補跑
      if (s.status === 'pending' && s.at <= now) this.put({ ...s, status: 'missed', result: '主控台當時沒有開著,沒有補觸發;要補跑請按「補觸發」。', waitingQuota: undefined, updatedAt: now });
    }
    this.prune(now);
  }

  private now(): number { return this.d.now?.() ?? Date.now(); }

  list(): ScheduleItem[] { return [...this.items.values()].sort((a, b) => a.at - b.at); }
  get(id: string): ScheduleItem | undefined { return this.items.get(id); }
  /** 承辦節點替這個白板項目排了待觸發的喚醒(白板 #219:等回報的逾時檢查跳過)。別的節點掛同一個項目的排程不算。 */
  hasPendingFor(itemId: string, agentId: string): boolean {
    return [...this.items.values()].some(s => s.itemId === itemId && s.agentId === agentId && s.status === 'pending');
  }

  private put(s: ScheduleItem): void {
    this.items.set(s.id, s);
    this.d.save(s);
  }

  private emit(): void { this.d.changed(this.list()); }

  /**
   * 替這個節點新排程時的排程鏈長度:呼叫者正在跑排程回合(parentId)時接著那條鏈;
   * 另外看目標節點最近(SCHEDULE_LIMITS.chainWindowMs 內)觸發的排程,避免「請總管幫我再排一次」繞過上限。
   */
  chainFor(agentId: string, parentId: string | undefined): number {
    const now = this.now();
    const parent = parentId ? this.items.get(parentId) : undefined;
    const fromCaller = parentId ? (parent?.chain ?? 0) + 1 : 0;
    const recent = [...this.items.values()].filter(s => s.agentId === agentId && s.status === 'fired' && (s.firedAt ?? 0) > now - SCHEDULE_LIMITS.chainWindowMs);
    const fromTarget = recent.length ? Math.max(...recent.map(s => s.chain)) + 1 : 0;
    return Math.max(fromCaller, fromTarget);
  }

  /** 目標節點目前由節點(含總管)建立、還沒觸發的筆數。 */
  private pendingByNodes(agentId: string, except?: string): number {
    return [...this.items.values()].filter(s => s.agentId === agentId && s.id !== except && s.status === 'pending' && s.createdBy.kind !== 'user').length;
  }

  private checkItem(itemId: string | undefined): { itemId?: string; itemSeq?: number } {
    if (!itemId) return {};
    const it = this.d.boardItem(itemId);
    if (!it || it.deleted) throw new Error('找不到這個白板項目。');
    if (it.status === 'done') throw new Error(`#${it.seq} 已經完成,不必再排程。`);
    return { itemId, itemSeq: it.seq };
  }

  /** 新增。chain 是排程鏈的長度(由排程觸發的回合裡建立的才大於 0)。 */
  create(input: { agentId: string; at: number; prompt: string; itemId?: string; by: ScheduleActor; chain?: number }): ScheduleItem {
    const a = this.d.agent(input.agentId);
    if (!a || a.parentId) throw new Error('找不到這個節點。');
    const now = this.now();
    const chain = input.by.kind === 'user' ? 0 : Math.max(0, input.chain ?? 0);
    const prompt = input.prompt.trim();
    const why = checkSchedule({ at: input.at, prompt, by: input.by, chain, pendingByNodes: this.pendingByNodes(a.id) }, now);
    if (why) throw new Error(why);
    const s: ScheduleItem = {
      id: randomUUID(), agentId: a.id, agentName: a.name, at: input.at, prompt, ...this.checkItem(input.itemId),
      createdBy: input.by, createdAt: now, updatedAt: now, status: 'pending', result: '', chain,
    };
    this.put(s);
    this.emit();
    return s;
  }

  /** 能不能改或取消這一筆:使用者都可以;總管和節點只能動自己建立的。 */
  private own(s: ScheduleItem, by: ScheduleActor): void {
    if (by.kind === 'user') return;
    if (s.createdBy.kind === 'user' || s.createdBy.id !== by.id) throw new Error('只能修改或取消自己設定的排程;使用者設定的請使用者處理。');
  }

  private find(id: string): ScheduleItem {
    const s = this.items.get(id) ?? [...this.items.values()].find(x => x.id.startsWith(id) && id.length >= 6);
    if (!s) throw new Error('找不到這筆排程。');
    return s;
  }

  /** 修改時間或提示。未觸發、錯過的改了時間就回到待觸發。 */
  update(id: string, patch: { at?: number; prompt?: string }, by: ScheduleActor): ScheduleItem {
    const s = this.find(id);
    this.own(s, by);
    if (s.status === 'fired' || s.status === 'cancelled') throw new Error('已觸發或已取消的排程不能修改,請新增一筆。');
    const now = this.now();
    const at = patch.at ?? s.at;
    const prompt = patch.prompt !== undefined ? patch.prompt.trim() : s.prompt;
    const revive = s.status !== 'pending';
    if (revive && patch.at === undefined) throw new Error('這筆排程沒有觸發,請給新的觸發時間。');
    // 只改提示時不檢查時間(等額度或延後中的排程時間已經過了);使用者改的照使用者的限制
    const why = checkSchedule({ at, prompt, by: by.kind === 'user' ? by : s.createdBy, chain: s.chain, pendingByNodes: this.pendingByNodes(s.agentId, s.id), promptOnly: patch.at === undefined }, now);
    if (why) throw new Error(why);
    // 只改提示:等額度的計時照舊(不會因為改字重新等 5 小時)
    const next: ScheduleItem = { ...s, at, prompt, updatedAt: now, status: 'pending', result: revive ? '' : s.result, waitingQuota: patch.at === undefined ? s.waitingQuota : undefined };
    this.put(next);
    this.emit();
    return next;
  }

  cancel(id: string, by: ScheduleActor, reason = ''): ScheduleItem {
    const s = this.find(id);
    this.own(s, by);
    if (s.status === 'fired' || s.status === 'cancelled') throw new Error('這筆排程已經觸發或取消了。');
    const next: ScheduleItem = { ...s, status: 'cancelled', result: reason || `${by.kind === 'user' ? '使用者' : by.name || '節點'}取消`, updatedAt: this.now(), waitingQuota: undefined };
    this.put(next);
    this.emit();
    return next;
  }

  /** 使用者按「補觸發」:未觸發、錯過或待觸發的立刻觸發一次(不受每小時上限)。 */
  fireNow(id: string): ScheduleItem {
    const s = this.find(id);
    if (s.status === 'fired' || s.status === 'cancelled') throw new Error('這筆排程已經觸發或取消了。');
    const next = this.trigger(s, this.now(), true);
    this.emit();
    return next;
  }

  /** 節點被刪除:它的排程一併取消。 */
  agentRemoved(agentId: string): void {
    let changed = false;
    for (const s of this.items.values()) {
      if (s.agentId !== agentId || s.status === 'fired' || s.status === 'cancelled') continue;
      this.put({ ...s, status: 'cancelled', result: '節點已刪除', updatedAt: this.now(), waitingQuota: undefined });
      changed = true;
    }
    if (changed) this.emit();
  }

  /** 送出一筆;回傳更新後的資料。manual 是使用者按「補觸發」(失敗時直接標成未觸發,不進入等額度)。 */
  private trigger(s: ScheduleItem, now: number, manual = false): ScheduleItem {
    const item = s.itemId ? this.d.boardItem(s.itemId) : undefined;
    const r = this.d.fire(s, schedulePrompt(s, item && !item.deleted ? item : null));
    let next: ScheduleItem;
    if (r.ok) {
      next = { ...s, status: 'fired', firedAt: now, result: manual ? '使用者補觸發,已送出' : '已送出', updatedAt: now, waitingQuota: undefined };
    } else if (r.quota && !manual && !(s.waitingQuota && now - s.waitingQuota > SCHEDULE_LIMITS.quotaWaitMs)) {
      // 額度到上限:留在待觸發,之後每次檢查再試(重置時間過了,額度上限的判斷就會放行);等太久就改成未觸發交給使用者
      if (s.waitingQuota) return s;
      next = { ...s, waitingQuota: now, result: `${r.reason};額度恢復後自動觸發`, updatedAt: now };
      this.d.note(s.agentId, `排程喚醒(${scheduleTime(s.at)})到期了,但${r.reason};額度恢復後自動觸發。`);
    } else {
      const reason = r.quota && s.waitingQuota && !manual ? `等額度恢復超過 ${Math.round(SCHEDULE_LIMITS.quotaWaitMs / 3_600_000)} 小時(${r.reason})` : r.reason;
      next = { ...s, status: 'blocked', result: reason, updatedAt: now, waitingQuota: undefined };
      this.d.note(s.agentId, `排程喚醒(${scheduleTime(s.at)})沒有觸發:${reason}。可以在排程面板按「補觸發」或取消。`);
    }
    this.put(next);
    return next;
  }

  private prune(now: number): void {
    for (const s of [...this.items.values()]) {
      if ((s.status === 'fired' || s.status === 'cancelled') && now - s.updatedAt > SCHEDULE_LIMITS.keepMs) { this.items.delete(s.id); this.d.remove(s.id); }
    }
  }

  /** 定時呼叫(每 30 秒左右):取消失效的、觸發到期的。 */
  tick(): void {
    const now = this.now();
    let changed = false;
    this.prune(now);
    // 節點刪除、關聯的白板項目刪除或完成:還沒結束的排程(含未觸發、錯過)一併取消
    const open = this.list().filter(s => s.status !== 'fired' && s.status !== 'cancelled');
    for (const s of open) {
      const a = this.d.agent(s.agentId);
      if (!a) { this.put({ ...s, status: 'cancelled', result: '節點已刪除', updatedAt: now, waitingQuota: undefined }); changed = true; continue; }
      if (s.itemId) {
        const it = this.d.boardItem(s.itemId);
        if (!it || it.deleted || it.status === 'done') { this.put({ ...s, status: 'cancelled', result: !it || it.deleted ? '關聯的白板項目已刪除' : `#${it.seq} 已完成`, updatedAt: now, waitingQuota: undefined }); changed = true; continue; }
      }
    }
    const firedLastHour = () => [...this.items.values()].filter(s => s.status === 'fired' && (s.firedAt ?? 0) > now - 3_600_000 && !s.result.startsWith('使用者補觸發')).length;
    for (const s of this.list().filter(x => x.status === 'pending' && x.at <= now)) {
      if (firedLastHour() >= SCHEDULE_LIMITS.perHour) {
        const why = `全主控台每小時最多觸發 ${SCHEDULE_LIMITS.perHour} 次,延後到有名額時`;
        if (s.result !== why) { this.put({ ...s, result: why, updatedAt: now }); changed = true; }
        continue;
      }
      const next = this.trigger(s, now);
      if (next !== s) changed = true;
    }
    if (changed) this.emit();
  }
}
