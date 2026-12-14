import type { AgentInfo } from '../shared/types';
import { BOARD_STATUS_LABEL, clipReport, type BoardItem, type BoardProjectSettings } from '../shared/board';

/** 通知裡的回報最多幾個字(白板 #219:原本 120 字常把關鍵資訊切掉);更長的標明已截斷,全文用 board_view 的 item 查看。 */
export const NOTICE_REPORT_MAX = 400;

/**
 * 白板變化 → 通知總管(docs/總任務白板規劃.md「流程」第 4 步)。
 * - 30 秒內的變化合併成一則,總管待命時才排進它的佇列(來源 board,不念);總管忙或休眠時先累積,等它待命再送。
 * - 總管自己做的動作、暫停中的專案、提議(還沒上白板)不通知。
 * - 防呆:一小時最多送 MAX_PER_HOUR 則(避免總管被白板變化一直叫起來跑回合)。超過時**不丟掉**:變化繼續累積,
 *   等一小時的窗口空出名額時合併成一則送出,並用系統通知告訴使用者一次(2026-12-06 白板 #26:原本是停止通知到使用者按恢復,
 *   凌晨連續派工時第 9 則之後的待驗收全部沒送到總管)。silenced 只留給使用者手動暫停。
 * - 精簡通知(白板 #42,設定 board:notifyQuiet,預設開;關掉就是上面的原行為):
 *   1. 承辦節點的純進度回報(狀態沒變)不叫醒總管;最新回報仍寫在項目上,總管用 board_view 看得到。
 *   2. 同一項目、同一狀態、同一段說明已經通知過,就不再列。
 *   3. 待驗收、卡住走快路徑:合併等待縮成 URGENT_DELAY_MS(一般變化仍是 30 秒)。每小時上限照舊適用於所有通知,
 *      上限期間的延後合併不被快路徑提前(兩者不互相打架:快路徑只縮短合併等待,不繞過上限)。
 */
export interface ChiefNotifyDeps {
  chief(): AgentInfo | undefined;
  settingsOf(projectId: string): BoardProjectSettings;
  enqueue(agentId: string, text: string): string;
  /** 總管被手機通話預約中:通知先累積,掛斷後(tick)合併補送。 */
  held?(agentId: string): boolean;
  notifyUser(title: string, body: string): void;
  now?(): number;
  /** 精簡通知是否開啟(白板 #42);沒給就當作關(原行為)。 */
  quiet?(): boolean;
  /** 合併的等待時間(毫秒),預設 30 秒;測試用。 */
  delayMs?: number;
  /** 精簡通知時,待驗收與卡住的合併等待(毫秒),預設 URGENT_DELAY_MS;測試用。 */
  urgentDelayMs?: number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(t: unknown): void;
}

export const MAX_PER_HOUR = 8;
export const URGENT_DELAY_MS = 3000;
export const NOTIFY_LEAD = '(主控台:白板更新通知。這不是使用者的新指令。)';
export const QUIET_NOTE = '(承辦節點的純進度回報不另外通知;各項目的最新回報在 board_view 看得到。)';

interface Change { item: BoardItem; text: string }
/** 同一項目、同一狀態、同一段說明算重複。 */
const changeKey = (c: Change) => `${c.item.status}\u0000${c.text}`;
const isUrgent = (item: BoardItem) => !item.deleted && (item.status === 'review' || item.status === 'stuck' || (item.status === 'doing' && !!item.reportOverdue));

export class ChiefNotifier {
  private d: ChiefNotifyDeps;
  private pending = new Map<string, Change>();
  private timer: unknown = null;
  /** 目前計時器預定觸發的時間(快路徑判斷要不要提前用)。 */
  private timerAt = 0;
  private sent: number[] = [];
  /** 每個項目最後一次送到總管的內容(精簡通知用來略過重複)。 */
  private delivered = new Map<string, string>();
  /** 使用者手動暫停通知總管(白板上「恢復通知總管」解除)。 */
  silenced = false;
  /** 超過每小時上限,延後到這個時間合併送出(0 表示沒有延後)。 */
  deferredUntil = 0;

  constructor(d: ChiefNotifyDeps) { this.d = d; }

  private now(): number { return this.d.now?.() ?? Date.now(); }
  private quiet(): boolean { return this.d.quiet?.() ?? false; }

  /** BoardService 的 changed 通知。 */
  onChange(prev: BoardItem | undefined, next: BoardItem): void {
    const quiet = this.quiet();
    // 狀態離開上次通知的狀態(例如總管退回、改派)就忘掉那次的內容:之後再交件,即使說明一樣也要通知
    const was = this.delivered.get(next.id);
    if (!quiet) this.delivered.clear();
    else if (was !== undefined && !was.startsWith(`${next.status}\u0000`)) this.delivered.delete(next.id);
    // 太久沒回報的記號清掉了(補充進度、重新開工):忘掉上次的通知,之後再逾時要照常通知(白板 #178)
    if (prev?.reportOverdue && !next.reportOverdue) this.delivered.delete(next.id);
    const last = next.log[next.log.length - 1];
    if (!last || last.actor.kind === 'chief') return;
    if (this.d.settingsOf(next.projectId).paused) return;
    const text = describe(prev, next, last.text, quiet);
    if (!text) return;
    const change = { item: next, text };
    // 精簡通知:和上次送給總管的一模一樣(同狀態、同說明)就不再列
    if (quiet && this.delivered.get(next.id) === changeKey(change)) { this.pending.delete(next.id); return; }
    this.pending.set(next.id, change);
    this.schedule(quiet && isUrgent(next));
  }

  private arm(ms: number): void {
    const set = this.d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.timerAt = this.now() + ms;
    this.timer = set(() => { this.timer = null; this.flush(); }, ms);
  }

  private disarm(): void {
    if (!this.timer) return;
    (this.d.clearTimer ?? (t => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = null;
  }

  /** 排合併的計時器;urgent(精簡通知下的待驗收、卡住)時把較晚的合併計時器提前,但不提前每小時上限的延後。 */
  private schedule(urgent = false): void {
    if (!this.pending.size) return;
    const ms = urgent ? (this.d.urgentDelayMs ?? URGENT_DELAY_MS) : (this.d.delayMs ?? 30000);
    if (this.timer) {
      if (!urgent || this.deferredUntil || this.timerAt - this.now() <= ms) return;
      this.disarm();
    }
    this.arm(ms);
  }

  /** 節點狀態有變時呼叫:總管剛回到待命、還有累積的通知,就試著送出(延後中的等時間到)。 */
  tick(): void {
    if (this.pending.size && !this.timer && this.now() >= this.deferredUntil) this.flush();
  }

  /** 使用者恢復通知(手動暫停之後);順便清掉延後,累積的變化馬上合併送出。 */
  resume(): void {
    this.silenced = false;
    this.sent = [];
    this.deferredUntil = 0;
    this.disarm();
    this.tick();
  }

  /** 送出累積的通知;總管不在待命時留著,等下一次 tick。回傳是否送出。 */
  flush(): boolean {
    if (!this.pending.size || this.silenced) return false;
    const chief = this.d.chief();
    if (!chief || (chief.state !== 'idle' && chief.state !== 'error') || chief.terminal || chief.queuePaused || this.d.held?.(chief.id)) return false;
    const now = this.now();
    // 先拿掉累積期間被暫停的專案的變化:都被拿掉了就沒有要送的(也不必延後或跳「幾點會送」的通知)
    for (const [id, c] of this.pending) if (this.d.settingsOf(c.item.projectId).paused) this.pending.delete(id);
    if (!this.pending.size) { this.deferredUntil = 0; return false; }
    this.sent = this.sent.filter(t => now - t < 3600_000);
    if (this.sent.length >= MAX_PER_HOUR) {
      // 超過上限:不丟掉,等最早那一則滿一小時、窗口空出名額時合併送出(這段期間的變化都會收在同一則)
      const until = this.sent[0] + 3600_000;
      if (!this.deferredUntil) {
        const hhmm = new Date(until).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
        this.d.notifyUser('白板通知延後合併', `一小時內已經通知總管 ${MAX_PER_HOUR} 次,為了避免總管一直跑回合,接下來的白板變化會在 ${hhmm} 左右合併成一則再通知(不會漏掉)。急的話可以直接跟總管說。`);
      }
      this.deferredUntil = until;
      if (!this.timer) this.arm(Math.max(1000, until - now));
      return false;
    }
    const changes = [...this.pending.values()];
    this.pending.clear();
    try {
      this.d.enqueue(chief.id, formatNotice(changes, id => this.d.settingsOf(id), this.quiet()));
    } catch {
      // 例如總管的佇列已滿或總管剛被刪除:變化放回去,等下一次再送(延後的時間點已經過了,清掉,下次超過上限時才會再說明)
      for (const c of changes) if (!this.pending.has(c.item.id)) this.pending.set(c.item.id, c);
      this.deferredUntil = 0;
      return false;
    }
    if (this.quiet()) for (const c of changes) {
      if (c.item.deleted) this.delivered.delete(c.item.id);
      else this.delivered.set(c.item.id, changeKey(c));
    }
    this.sent.push(now);
    this.deferredUntil = 0;
    return true;
  }
}

/** 一筆變化怎麼說;不必通知總管時回傳空字串。 */
function describe(prev: BoardItem | undefined, next: BoardItem, logText: string, quiet = false): string {
  if (next.proposal) return '';
  if (next.deleted) return prev && !prev.deleted ? '被使用者刪除' : '';
  if (!prev) return next.createdBy.kind === 'node' ? `${next.createdBy.name ?? '節點'} 發布了新項目` : '使用者發布了新項目';
  if (prev.proposal && !next.proposal) return '使用者讓提議上白板';
  if (prev.suggestion && !next.suggestion && next.status === prev.status) return `使用者略過你的建議(${prev.suggestion.agentName})`;
  // 派出與開工只是照計畫進行,不必叫總管起來看(否則總管自己派的每一筆都會回來佔掉每小時的額度)
  if ((prev.status === 'assigned' && next.status === 'doing') || (prev.status === 'todo' && next.status === 'assigned')) return '';
  // 回合結束後太久沒回報(白板 #178)
  if (next.status === 'doing' && next.reportOverdue && !prev.reportOverdue) return `承辦節點回合結束後太久沒回報完成或進度(可能還有背景工作在跑)。可以問承辦節點;確認做完的話,共同管理的專案可以用 board_act update status=review 標成待驗收`;
  if (prev.status !== next.status) return `${BOARD_STATUS_LABEL[prev.status]} → ${BOARD_STATUS_LABEL[next.status]}${next.lastReport && (next.status === 'review' || next.status === 'stuck') ? `(${clipReport(next.lastReport, NOTICE_REPORT_MAX, next.seq)})` : ''}`;
  // 精簡通知:狀態沒變的純進度回報不叫醒總管(最新回報留在項目上,board_view 看得到)
  if (quiet) return '';
  if (next.log.length > prev.log.length && next.log[next.log.length - 1].kind === 'reported') return `承辦節點回報:${clipReport(logText, NOTICE_REPORT_MAX, next.seq)}`;
  return '';
}

export function formatNotice(changes: Change[], settingsOf: (projectId: string) => BoardProjectSettings, quiet = false): string {
  const lines = [NOTIFY_LEAD, '以下白板項目有變化:'];
  for (const c of changes) {
    const s = settingsOf(c.item.projectId);
    lines.push(`- 〔${c.item.projectName}・${s.mode === 'shared' ? '共同管理' : '使用者管理'}〕#${c.item.seq} ${c.item.title}${c.item.assigneeName ? `(承辦:${c.item.assigneeName})` : ''}:${c.text}`);
  }
  lines.push('', '請用 board_view 看完整白板後決定:用 board_act 派下一筆、處理卡住的項目,或用 board_act 的 notify_user 回報使用者。使用者管理的專案你只能建議(assign 會變成「總管建議」,等使用者按派出),共同管理的專案可以直接派出與驗收。沒有需要做的事就簡短回覆即可,不必回報使用者。');
  if (quiet) lines.push(QUIET_NOTE);
  return lines.join('\n');
}
