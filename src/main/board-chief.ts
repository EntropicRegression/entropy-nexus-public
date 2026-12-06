import type { AgentInfo } from '../shared/types';
import { BOARD_STATUS_LABEL, type BoardItem, type BoardProjectSettings } from '../shared/board';

/**
 * 白板變化 → 通知總管(docs/總任務白板規劃.md「流程」第 4 步)。
 * - 30 秒內的變化合併成一則,總管待命時才排進它的佇列(來源 board,不念);總管忙或休眠時先累積,等它待命再送。
 * - 總管自己做的動作、暫停中的專案、提議(還沒上白板)不通知。
 * - 防呆:一小時最多送 MAX_PER_HOUR 則(避免總管被白板變化一直叫起來跑回合)。超過時**不丟掉**:變化繼續累積,
 *   等一小時的窗口空出名額時合併成一則送出,並用系統通知告訴使用者一次(2026-12-06 白板 #26:原本是停止通知到使用者按恢復,
 *   凌晨連續派工時第 9 則之後的待驗收全部沒送到總管)。silenced 只留給使用者手動暫停。
 */
export interface ChiefNotifyDeps {
  chief(): AgentInfo | undefined;
  settingsOf(projectId: string): BoardProjectSettings;
  enqueue(agentId: string, text: string): string;
  /** 總管被手機通話預約中:通知先累積,掛斷後(tick)合併補送。 */
  held?(agentId: string): boolean;
  notifyUser(title: string, body: string): void;
  now?(): number;
  /** 合併的等待時間(毫秒),預設 30 秒;測試用。 */
  delayMs?: number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(t: unknown): void;
}

export const MAX_PER_HOUR = 8;
export const NOTIFY_LEAD = '(主控台:白板更新通知。這不是使用者的新指令。)';

interface Change { item: BoardItem; text: string }

export class ChiefNotifier {
  private d: ChiefNotifyDeps;
  private pending = new Map<string, Change>();
  private timer: unknown = null;
  private sent: number[] = [];
  /** 使用者手動暫停通知總管(白板上「恢復通知總管」解除)。 */
  silenced = false;
  /** 超過每小時上限,延後到這個時間合併送出(0 表示沒有延後)。 */
  deferredUntil = 0;

  constructor(d: ChiefNotifyDeps) { this.d = d; }

  private now(): number { return this.d.now?.() ?? Date.now(); }

  /** BoardService 的 changed 通知。 */
  onChange(prev: BoardItem | undefined, next: BoardItem): void {
    const last = next.log[next.log.length - 1];
    if (!last || last.actor.kind === 'chief') return;
    if (this.d.settingsOf(next.projectId).paused) return;
    const text = describe(prev, next, last.text);
    if (!text) return;
    this.pending.set(next.id, { item: next, text });
    this.schedule();
  }

  private schedule(): void {
    if (this.timer || !this.pending.size) return;
    const set = this.d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.timer = set(() => { this.timer = null; this.flush(); }, this.d.delayMs ?? 30000);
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
    if (this.timer) { (this.d.clearTimer ?? (t => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer); this.timer = null; }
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
      if (!this.timer) {
        const set = this.d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
        this.timer = set(() => { this.timer = null; this.flush(); }, Math.max(1000, until - now));
      }
      return false;
    }
    const changes = [...this.pending.values()];
    this.pending.clear();
    try {
      this.d.enqueue(chief.id, formatNotice(changes, id => this.d.settingsOf(id)));
    } catch {
      // 例如總管的佇列已滿或總管剛被刪除:變化放回去,等下一次再送(延後的時間點已經過了,清掉,下次超過上限時才會再說明)
      for (const c of changes) if (!this.pending.has(c.item.id)) this.pending.set(c.item.id, c);
      this.deferredUntil = 0;
      return false;
    }
    this.sent.push(now);
    this.deferredUntil = 0;
    return true;
  }
}

/** 一筆變化怎麼說;不必通知總管時回傳空字串。 */
function describe(prev: BoardItem | undefined, next: BoardItem, logText: string): string {
  if (next.proposal) return '';
  if (next.deleted) return prev && !prev.deleted ? '被使用者刪除' : '';
  if (!prev) return next.createdBy.kind === 'node' ? `${next.createdBy.name ?? '節點'} 發布了新項目` : '使用者發布了新項目';
  if (prev.proposal && !next.proposal) return '使用者讓提議上白板';
  if (prev.suggestion && !next.suggestion && next.status === prev.status) return `使用者略過你的建議(${prev.suggestion.agentName})`;
  // 派出與開工只是照計畫進行,不必叫總管起來看(否則總管自己派的每一筆都會回來佔掉每小時的額度)
  if ((prev.status === 'assigned' && next.status === 'doing') || (prev.status === 'todo' && next.status === 'assigned')) return '';
  if (prev.status !== next.status) return `${BOARD_STATUS_LABEL[prev.status]} → ${BOARD_STATUS_LABEL[next.status]}${next.lastReport && (next.status === 'review' || next.status === 'stuck') ? `(${next.lastReport.slice(0, 120)})` : ''}`;
  if (next.log.length > prev.log.length && next.log[next.log.length - 1].kind === 'reported') return `承辦節點回報:${logText.slice(0, 120)}`;
  return '';
}

export function formatNotice(changes: Change[], settingsOf: (projectId: string) => BoardProjectSettings): string {
  const lines = [NOTIFY_LEAD, '以下白板項目有變化:'];
  for (const c of changes) {
    const s = settingsOf(c.item.projectId);
    lines.push(`- 〔${c.item.projectName}・${s.mode === 'shared' ? '共同管理' : '使用者管理'}〕#${c.item.seq} ${c.item.title}${c.item.assigneeName ? `(承辦:${c.item.assigneeName})` : ''}:${c.text}`);
  }
  lines.push('', '請用 board_view 看完整白板後決定:用 board_act 派下一筆、處理卡住的項目,或用 board_act 的 notify_user 回報使用者。使用者管理的專案你只能建議(assign 會變成「總管建議」,等使用者按派出),共同管理的專案可以直接派出與驗收。沒有需要做的事就簡短回覆即可,不必回報使用者。');
  return lines.join('\n');
}
