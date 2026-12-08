import type { AgentState, CallPhase, CallView } from '../shared/types';

/**
 * Nexus 通話第一階段(docs/Nexus通話規劃.md):手機「打電話」給總管。
 * - 撥號(dial)= 把總管預約給這通電話;預約期間其他入口送給總管的指令改排隊或被拒絕(檢查在 Core.send 與 pump)。
 * - 通話中送一段文字(say),總管回一段文字;第一階段一通電話只能說一次。
 * - 掛斷(hangup):確認這通電話的回合真的停了才釋放;停不下來 30 秒後仍釋放並留說明。
 * 這個檔案不依賴 Electron 或核心服務(依賴由 CallDeps 注入),可以單獨測試(tests/call-hold.test.mjs)。
 * 主控台記憶體裡最多同時一通電話;主控台重開時預約不保留(等於全部掛斷)。
 */
export interface CallAgent {
  id: string; name: string; state: AgentState; parentId: string | null;
  pendingApproval: { requestId: string; tool: string; summary: string } | null;
}

export interface CallDeps {
  agent(id: string): CallAgent | undefined;
  chiefId(): string | null;
  /** 主控台其他狀態造成的不能接(終端機、轉移、終止、協作流程、會議、正在送出、待授權或待回答);能接時回傳 null。 */
  blocker(agentId: string): string | null;
  deviceName(deviceId: string): string;
  wake(agentId: string): Promise<void>;
  /** 用通話身分送出文字(略過預約檢查);回傳這次開的任務 id,沒有開任務時丟出錯誤。 */
  send(agentId: string, text: string, callId: string): Promise<string>;
  interrupt(agentId: string): void;
  /** 任務是否已結束(找不到也當成結束)。 */
  taskEnded(taskId: string): boolean;
  /** 這個任務回合裡總管最後一則回覆。 */
  replyOf(agentId: string, taskId: string): string;
  note(agentId: string, text: string): void;
  /** 預約有變(撥號、狀態改變、掛斷):廣播給畫面;released 為 true 時順便讓佇列與白板通知繼續。 */
  changed(view: CallView | null, released: boolean): void;
  /** 這通電話的回合結束、記下回覆時(角色語音在背景開始合成)。 */
  replied?(callId: string, agentId: string, reply: string): void;
  /** 掛斷時沒送進通話的通知,改走一般的佇列。 */
  fallback?(agentId: string, text: string): void;
  now?(): number;
  sleep?(ms: number): Promise<void>;
}

interface CallHold {
  callId: string; agentId: string; deviceId: string; phase: CallPhase;
  taskId: string | null; reply: string | null; lastSeen: number; startedAt: number;
  /** 正在送出的 say(掛斷要等它有結果,才知道有沒有開出任務要停)。 */
  saying: Promise<unknown> | null;
  /** 通話中要讓總管接著處理的通知(節點回報、白板更新);總管回完上一段才送,回覆照樣念給手機。 */
  followUps: string[];
  /** 使用者那一段話開出的任務(重送同一段話時回這個,不會回成後續通知的任務)。 */
  sayTaskId: string | null;
  /** 這通電話說過的那段話(手機重送同一段時回原本的任務,不當成第二次)。 */
  said: string | null;
  /** 進行中的掛斷;重複掛斷等同一個結果。 */
  ending: Promise<HangupResult> | null;
  /** 結束的原因(喚醒失敗、總管休眠、手機沒回應…);沒有就是一般掛斷。 */
  endReason: string | null;
}

/** 結束的通話保留的結果:重送掛斷、查狀態時照實回答(保留 ENDED_KEEP_MS)。 */
interface EndedCall { at: number; agentId: string; deviceId: string; reason: string; stuck: boolean; reply: string | null; said: string | null; taskId: string | null }

export type HangupResult = { ok: true; stuck?: true; reason: string };

export type DialResult = { ok: true; phase: CallPhase } | { ok: false; reason: string };

/** 手機超過這麼久沒有查詢狀態,就當成斷線掛斷。 */
export const CALL_IDLE_MS = 2 * 60_000;
/** 已結束的 callId 保留多久(重送時回「已掛斷」)。 */
export const ENDED_KEEP_MS = 10 * 60_000;
/** 掛斷時重送中斷的間隔與最長等待。 */
export const STOP_RETRY_MS = 3000;
export const STOP_MAX_MS = 30_000;
/** 休眠的總管喚醒最久等多久;超過就結束這通電話並回原因。 */
export const WAKE_MAX_MS = 90_000;
/** 來電預約最久保留多久(準備最多 5 分鐘 + 響 1 分鐘,再多留一點);超過就由 sweep 放掉,不讓總管的佇列卡住。 */
export const RESERVE_MAX_MS = 7 * 60_000;
const MAX_TEXT = 4000;
const CALL_ID = /^[\w-]{8,80}$/;

export class CallHolds {
  private d: CallDeps;
  private hold: CallHold | null = null;
  private ended = new Map<string, EndedCall>();
  /**
   * 來電的預約(白板 #88):主控台準備打給手機時先把總管預約起來,新的指令先排隊、不開新回合
   * (正在跑的回合不打斷);手機撥號(接聽)時由 dial 接手,拒接、到期或準備失敗時由 releaseReservation 放掉。
   */
  private reserved: { ringId: string; agentId: string; at: number } | null = null;

  constructor(d: CallDeps) { this.d = d; }

  private now(): number { return this.d.now?.() ?? Date.now(); }

  /** 這個節點被哪一通電話預約(沒有就是 null);Core.send 與 pump 用。 */
  heldBy(agentId: string): string | null {
    if (this.hold) return this.hold.agentId === agentId ? this.hold.callId : null;
    return this.reserved && this.reserved.agentId === agentId ? `ring:${this.reserved.ringId}` : null;
  }

  /** 為來電預約總管(不檢查總管忙不忙:正在跑的回合照跑,之後的指令排隊)。不能預約時回傳原因。 */
  reserve(ringId: string): string | null {
    if (this.hold) return '總管正在通話';
    if (this.reserved && this.reserved.ringId !== ringId) return '正在準備另一通來電';
    const chiefId = this.d.chiefId();
    const a = chiefId ? this.d.agent(chiefId) : undefined;
    if (!a || a.parentId) return '目前沒有設定總管';
    if (this.reserved) return null;
    this.reserved = { ringId, agentId: a.id, at: this.now() };
    this.d.note(a.id, '主控台準備打給手機:總管的新指令先排隊,等來電接聽、拒接或取消後再送出。');
    return null;
  }

  /** 放掉來電的預約(已經被撥號接手、或不是這一通時不做事);排隊的指令接著送出。 */
  releaseReservation(ringId: string): void {
    const r = this.reserved;
    if (!r || r.ringId !== ringId) return;
    this.reserved = null;
    this.d.note(r.agentId, '來電沒有接通,排隊的指令繼續送出。');
    this.d.changed(this.view(), true);
  }

  /** 目前預約總管的來電 id(沒有就是 null)。 */
  reservedRing(): string | null { return this.reserved?.ringId ?? null; }

  /** 給畫面的目前通話(卡片顯示「通話中」、對話視窗的強制掛斷)。 */
  view(): CallView | null {
    const h = this.hold;
    return h ? { callId: h.callId, agentId: h.agentId, deviceName: this.d.deviceName(h.deviceId), phase: h.phase, startedAt: h.startedAt } : null;
  }

  private emit(released = false): void { this.d.changed(this.view(), released); }

  private prune(): void {
    const now = this.now();
    for (const [id, e] of this.ended) if (now - e.at > ENDED_KEEP_MS) this.ended.delete(id);
  }

  /**
   * 撥號(同步,中間沒有 await,單執行緒下就是原子的):通過時把總管預約給這通電話。
   * 同一個 callId 再撥一次回傳同一筆的目前狀態;已結束的回「已掛斷」。
   */
  dial(callId: string, deviceId: string, ringId?: string): DialResult {
    this.prune();
    if (!CALL_ID.test(callId)) return { ok: false, reason: 'callId 格式不正確' };
    const done = this.ended.get(callId);
    if (done) return { ok: false, reason: `這通電話已經掛斷(${done.reason})` };
    const h = this.hold;
    if (h && h.callId === callId) {
      if (h.deviceId !== deviceId) return { ok: false, reason: '這通電話不是這支裝置撥的' };
      h.lastSeen = this.now();
      return { ok: true, phase: h.phase };
    }
    if (h) return { ok: false, reason: h.deviceId === deviceId ? '這支裝置還有一通沒掛斷的電話,請先掛斷' : '總管正在和別的裝置通話' };
    // 接聽來電:帶著來電 id 撥號時,這通來電的預約要還在(到期、被拒接或取消就說清楚)
    const r = this.reserved;
    if (ringId && (!r || r.ringId !== ringId)) return { ok: false, reason: r ? '這通來電已經換成新的一通,請接最新的來電' : '這通來電已經結束(到期、被拒接或取消),可以直接撥號給總管' };
    const chiefId = this.d.chiefId();
    const a = chiefId ? this.d.agent(chiefId) : undefined;
    if (!a || a.parentId) return { ok: false, reason: '目前沒有設定總管' };
    if (r && r.agentId !== a.id) return { ok: false, reason: '來電準備好之後總管換人了,請直接撥號給現在的總管' };
    const why = this.d.blocker(a.id);
    if (why) return { ok: false, reason: `總管現在不能接:${why}` };
    if (a.state === 'lost') return { ok: false, reason: '總管失聯了,請在電腦上處理' };
    if (a.state !== 'idle' && a.state !== 'error' && a.state !== 'sleeping') return { ok: false, reason: r ? '總管還在執行回合(來電還在準備,或總管又開始工作了),請等手機響了再接' : '總管正在忙,請稍後再撥' };
    // 撥號接手來電的預約(預約期間排隊的指令要等這通電話掛斷才送)
    if (r) this.reserved = null;
    const now = this.now();
    this.hold = { callId, agentId: a.id, deviceId, phase: a.state === 'sleeping' ? 'waking' : 'ready', taskId: null, reply: null, lastSeen: now, startedAt: now, saying: null, ending: null, said: null, endReason: null, followUps: [], sayTaskId: null };
    this.d.note(a.id, `手機「${this.d.deviceName(deviceId)}」撥號給總管,通話期間其他指令會先排隊。`);
    if (a.state === 'sleeping') {
      // 休眠中的總管直接喚醒接聽(使用者 2026-12-05 裁示);回到待命後由 agentState 改成 ready
      const h = this.hold;
      this.d.wake(a.id).catch(e => { if (this.hold === h && h.phase === 'waking') this.endNow(h, `喚醒總管失敗:${String((e as Error)?.message ?? e)}`); });
    }
    this.emit();
    return { ok: true, phase: this.hold.phase };
  }

  private mine(callId: string, deviceId: string | null): CallHold {
    const h = this.hold;
    if (!h || h.callId !== callId) throw new Error(this.ended.has(callId) ? '這通電話已經掛斷' : '沒有這通電話');
    if (deviceId !== null && h.deviceId !== deviceId) throw new Error('這通電話不是這支裝置撥的');
    return h;
  }

  /** 通話中送一段文字;只有 ready 而且這通還沒說過話才接受。 */
  async say(callId: string, deviceId: string, text: string): Promise<{ taskId: string }> {
    const h = this.mine(callId, deviceId);
    h.lastSeen = this.now();
    const body = String(text ?? '').trim().slice(0, MAX_TEXT);
    if (!body) throw new Error('沒有內容');
    // 手機沒收到回應而重送同一段話:回原本的任務(送出還在路上就等它)
    if (h.said === body) {
      if (h.sayTaskId) return { taskId: h.sayTaskId };
      if (h.saying) { await h.saying; if (h.sayTaskId) return { taskId: h.sayTaskId }; }
    }
    if (h.phase === 'waking') throw new Error('總管還在醒來,請稍候');
    if (h.phase !== 'ready') throw new Error(h.phase === 'ending' ? '這通電話正在掛斷' : '總管還在回覆上一段');
    // 使用者這一通只能說一次(第一階段);總管自己接著處理通知的回合不算
    if (h.said) throw new Error('第一階段一通電話只能說一次,請掛斷後再撥');
    h.phase = 'talking';
    h.said = body;
    this.emit();
    const sending = this.d.send(h.agentId, body, callId);
    h.saying = sending.catch(() => {});
    try {
      const taskId = await sending;
      if (this.hold === h) {
        // 掛斷中的 hangup 會等 saying,再負責停下這個任務
        h.taskId = taskId;
        h.sayTaskId = taskId;
        // 回合在送出回來之前就結束了(taskEnded 那時還不知道 taskId)
        if (h.phase === 'talking' && this.d.taskEnded(taskId)) this.taskEnded(taskId);
      } else this.d.interrupt(h.agentId);
      return { taskId };
    } catch (e) {
      if (this.hold === h && !h.sayTaskId) h.said = null;
      if (this.hold === h && h.phase === 'talking') { h.phase = 'ready'; this.emit(); void this.runFollowUp(h); }
      throw e;
    } finally {
      h.saying = null;
    }
  }

  /** 這通電話(進行中或剛結束)的接聽節點;遠端用來檢查裝置有沒有它的權限。 */
  agentOf(callId: string): string | null {
    this.prune();
    if (this.hold?.callId === callId) return this.hold.agentId;
    return this.ended.get(callId)?.agentId ?? null;
  }

  /** 這通電話(進行中或剛結束)是哪支裝置撥的;角色語音的音檔只給它。 */
  deviceOf(callId: string): string | null {
    this.prune();
    if (this.hold?.callId === callId) return this.hold.deviceId;
    return this.ended.get(callId)?.deviceId ?? null;
  }

  /**
   * 查狀態(也當心跳)。reply 是 null 表示還沒有回覆;回合結束但沒有文字時是空字串。
   * said 是這通電話已經說過的那段話(還沒說是 null),手機重新整理後靠它決定要不要顯示輸入框;agentId 是接聽節點,授權要送給它。
   */
  status(callId: string, deviceId: string): { phase: CallPhase; reply: string | null; said: string | null; taskId: string | null; agentId: string; pendingApproval: CallAgent['pendingApproval']; reason?: string; stuck?: true } {
    this.prune();
    // 已經結束的通話:照實回答結束的原因(喚醒失敗、被電腦掛斷、逾時…),手機才知道為什麼
    const done = this.hold?.callId === callId ? undefined : this.ended.get(callId);
    if (done) {
      if (done.deviceId !== deviceId) throw new Error('這通電話不是這支裝置撥的');
      return { phase: 'ended', reply: done.reply, said: done.said, taskId: done.taskId, agentId: done.agentId, pendingApproval: null, reason: done.reason, ...(done.stuck ? { stuck: true as const } : {}) };
    }
    const h = this.mine(callId, deviceId);
    h.lastSeen = this.now();
    const a = this.d.agent(h.agentId);
    return { phase: h.phase, reply: h.reply, said: h.said, taskId: h.taskId, agentId: h.agentId, pendingApproval: a?.pendingApproval ? { requestId: a.pendingApproval.requestId, tool: a.pendingApproval.tool, summary: a.pendingApproval.summary } : null };
  }

  /** 節點狀態改變時呼叫(Core 的狀態更新):喚醒完成 → ready;喚醒後出錯 → 結束並回原因;通話中總管休眠或失聯 → 掛斷。 */
  agentState(agentId: string, state: AgentState): void {
    const h = this.hold;
    if (!h || h.agentId !== agentId || h.phase === 'ending') return;
    if (state === 'sleeping' || state === 'lost') {
      const why = `總管${state === 'lost' ? '失聯' : '休眠'}了,通話自動掛斷`;
      this.d.note(agentId, `${why}。`);
      void this.hangup(h.callId, null, why).catch(() => {});
      return;
    }
    if (h.phase !== 'waking') return;
    if (state === 'idle') { h.phase = 'ready'; this.emit(); void this.runFollowUp(h); }
    // 喚醒途中出錯:不能當成可以說話(送出去也會失敗),結束這通並告訴手機原因
    else if (state === 'error') this.endNow(h, '總管喚醒後出錯,請在電腦上看一下');
  }

  /** 還沒開出任務就結束(喚醒失敗、喚醒逾時):直接釋放,記下原因。 */
  private endNow(h: CallHold, reason: string): void {
    if (this.hold !== h || h.ending) return;
    h.endReason = reason;
    this.d.note(h.agentId, `通話結束:${reason}。`);
    h.ending = this.stop(h);
  }

  /** 任務結束時呼叫(Core.finishTask):這通電話的回合結束 → 記下回覆,回到 ready 等手機掛斷。 */
  taskEnded(taskId: string): void {
    const h = this.hold;
    if (!h || h.taskId !== taskId || h.phase !== 'talking') return;
    h.reply = this.d.replyOf(h.agentId, taskId);
    h.phase = 'ready';
    this.emit();
    if (h.reply) { try { this.d.replied?.(h.callId, h.agentId, h.reply); } catch { /* 語音合成的問題不影響通話 */ } }
    // 回合中累積的通知(節點回報、白板更新):接著讓總管處理
    void this.runFollowUp(h);
  }

  /** 這個節點正在通話,而且通知可以送進這通電話(還沒在掛斷)。 */
  followUpOpen(agentId: string): boolean {
    const h = this.hold;
    return !!h && h.agentId === agentId && h.phase !== 'ending';
  }

  /**
   * 通話中收到要總管處理的通知(白板更新、節點回報):放進這通電話,總管回完目前這段就接著處理,
   * 回覆照樣用語音念給手機(白板 #96:通話中總管能自己接著做下一步並回報)。不是這通電話的節點時回傳 false。
   */
  followUp(agentId: string, text: string): boolean {
    const h = this.hold;
    if (!h || !this.followUpOpen(agentId)) return false;
    h.followUps.push(String(text ?? '').slice(0, MAX_TEXT));
    void this.runFollowUp(h);
    return true;
  }

  /**
   * 送出累積的通知。要等使用者這一通先說過話(手機只在說過話之後才念回覆,也不會擋到使用者那一次說話);
   * 使用者還沒說話就掛斷時,release 會把通知改走一般佇列。
   */
  private async runFollowUp(h: CallHold): Promise<void> {
    if (this.hold !== h || h.phase !== 'ready' || h.saying || !h.said || !h.followUps.length) return;
    const texts = h.followUps.splice(0);
    const body = texts.join('\n\n').slice(0, MAX_TEXT);
    h.phase = 'talking';
    // 新的回覆出來前先清掉上一段(手機看到的是「回覆中」,不會把舊的當新的)
    h.reply = null;
    this.emit();
    const sending = this.d.send(h.agentId, body, h.callId);
    h.saying = sending.catch(() => {});
    try {
      const taskId = await sending;
      if (this.hold !== h) { this.d.interrupt(h.agentId); return; }
      h.taskId = taskId;
      if (h.phase === 'talking' && this.d.taskEnded(taskId)) this.taskEnded(taskId);
    } catch {
      // 送不進通話(例如總管剛好出錯):通知改走一般佇列,不要弄丟
      for (const t of texts) { try { this.d.fallback?.(h.agentId, t); } catch { /* 送不出去就算了 */ } }
      if (this.hold === h && h.phase === 'talking') { h.phase = 'ready'; this.emit(); }
    } finally {
      h.saying = null;
    }
  }

  /**
   * 掛斷:不再接受 say;這通電話的任務還在跑就每 3 秒重送中斷直到結束,最多 30 秒。
   * 停不下來仍然釋放(節點忙碌本來就會擋新任務),並在總管的對話裡留說明。deviceId 為 null 表示桌面強制掛斷。
   */
  async hangup(callId: string, deviceId: string | null, reason?: string): Promise<HangupResult> {
    this.prune();
    // 手機重送掛斷(例如沒收到回應):已經結束的回當時的結果(stuck、原因)
    const done = this.hold?.callId === callId ? undefined : this.ended.get(callId);
    if (done) {
      if (deviceId !== null && done.deviceId !== deviceId) throw new Error('這通電話不是這支裝置撥的');
      return done.stuck ? { ok: true, stuck: true, reason: done.reason } : { ok: true, reason: done.reason };
    }
    const h = this.mine(callId, deviceId);
    if (h.ending) return h.ending;
    if (reason && !h.endReason) h.endReason = reason;
    else if (!h.endReason) h.endReason = deviceId === null ? '在電腦上掛斷' : '手機掛斷';
    h.phase = 'ending';
    this.emit();
    h.ending = this.stop(h);
    return h.ending;
  }

  private async stop(h: CallHold): Promise<HangupResult> {
    if (h.phase !== 'ending') { h.phase = 'ending'; this.emit(); }
    // 送出中的 say 先等它有結果,才知道有沒有開出要停的任務
    if (h.saying) await h.saying;
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
    let stuck = false;
    if (h.taskId && !this.d.taskEnded(h.taskId)) {
      const start = this.now();
      for (;;) {
        this.d.interrupt(h.agentId);
        await sleep(STOP_RETRY_MS);
        if (this.d.taskEnded(h.taskId)) break;
        if (this.now() - start >= STOP_MAX_MS) { stuck = true; break; }
      }
    }
    if (stuck) this.d.note(h.agentId, `通話已掛斷,但總管的回合 ${STOP_MAX_MS / 1000} 秒內沒有停下來,請在電腦上看一下(可以再按中斷)。`);
    const reason = h.endReason ?? '已掛斷';
    this.release(h, stuck);
    return stuck ? { ok: true, stuck: true, reason } : { ok: true, reason };
  }

  private release(h: CallHold, stuck = false): void {
    if (this.hold !== h) return;
    this.hold = null;
    // 掛斷時還沒送進通話的通知:改走一般的佇列,掛斷後照常交給總管
    for (const t of h.followUps.splice(0)) { try { this.d.fallback?.(h.agentId, t); } catch { /* 送不出去就算了 */ } }
    this.ended.set(h.callId, { at: this.now(), agentId: h.agentId, deviceId: h.deviceId, reason: h.endReason ?? '已掛斷', stuck, reply: h.reply, said: h.said, taskId: h.taskId });
    this.d.note(h.agentId, '通話結束,排隊的指令繼續送出。');
    this.emit(true);
  }

  /** 定時呼叫:手機超過 2 分鐘沒查詢就當成掛斷;總管被刪除時直接釋放;來電的預約超過上限就放掉(保險)。 */
  sweep(): void {
    this.prune();
    const r = this.reserved;
    if (r && this.now() - r.at > RESERVE_MAX_MS) this.releaseReservation(r.ringId);
    const h = this.hold;
    if (!h || h.phase === 'ending') return;
    if (!this.d.agent(h.agentId)) { h.endReason = '總管已經不在面板上'; this.release(h); return; }
    if (h.phase === 'waking' && this.now() - h.startedAt > WAKE_MAX_MS) { this.endNow(h, `總管 ${WAKE_MAX_MS / 1000} 秒內沒有醒來`); return; }
    if (this.now() - h.lastSeen > CALL_IDLE_MS) {
      this.d.note(h.agentId, `手機超過 ${CALL_IDLE_MS / 60000} 分鐘沒有回應,自動掛斷。`);
      void this.hangup(h.callId, null, '手機太久沒有回應').catch(() => {});
    }
  }
}
