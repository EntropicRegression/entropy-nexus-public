/**
 * 節點健康檢查(2.0 白板 #244,docs/2.0規劃.md 第 6 項)。純函式與小型狀態,不依賴 Electron,單元測試可以直接載入。
 *
 * - 認出「卡死在同一個錯誤」:同一個節點連續幾個回合都失敗在同一種錯誤上(中間沒有成功的回合)。
 * - 依節點的狀況列出問題與一鍵修復的方式(實際修復由 core 執行,修復前一律備份或不動原檔)。
 */
import { isMediaBudgetError } from './agy-media.ts';
import type { Backend, HealthFix, HealthIssue } from '../shared/types';

/** 對話歷史超過模型上限(記憶空間滿)。各家的說法不同,只認常見的幾種。 */
export const isContextFullError = (text: string): boolean =>
  /prompt is too long|context[ _-]?(?:length|window)[ _-]?(?:exceeded|limit)|context_length_exceeded|exceeds? the (?:model'?s? )?(?:maximum )?context|maximum context length|input is too long|conversation is too long|too many tokens/i.test(text);

export type ErrorKind = 'media' | 'context' | 'other';

export function classifyError(text: string): ErrorKind {
  if (isMediaBudgetError(text)) return 'media';
  if (isContextFullError(text)) return 'context';
  return 'other';
}

/** 錯誤的特徵:同一種已知錯誤算同一個;其他錯誤把數字、十六進位與路徑換掉後比對(避免每次的時間、編號不同)。 */
export function errorSignature(text: string): string {
  const k = classifyError(text);
  if (k !== 'other') return k;
  return String(text ?? '')
    .toLowerCase()
    .replace(/[a-z]:\\[^\s"']+|\/[^\s"']+/g, '<path>')
    .replace(/\b[0-9a-f]{8,}\b/g, '<id>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/** 連續失敗幾次算卡住:已知錯誤(媒體、記憶空間滿)每次都會失敗,兩次就算;其他錯誤要三次。 */
export const STUCK_KNOWN = 2;
export const STUCK_OTHER = 3;

export interface StuckState { signature: string; kind: ErrorKind; count: number; message: string; at: number; /** 失敗時的對話 ID(換新對話之後的卡住紀錄就不算)。 */ sessionId: string | null }

/**
 * 每個節點最近連續失敗的紀錄。回合成功就清掉;失敗的錯誤和上一次不同就從 1 重算。
 * 回合中途的錯誤訊息(error 事件)先記下來,回合以失敗結束時用它當這次失敗的原因(結束時的說明常常只有「失敗」)。
 */
export class StuckTracker {
  private last = new Map<string, string>();
  private runs = new Map<string, StuckState>();

  /** 回合中途收到錯誤訊息。 */
  error(id: string, message: string): void {
    if (message) this.last.set(id, message.slice(0, 2000));
  }

  /** 回合以失敗結束。回傳這次是不是剛好達到「卡住」(只在跨過門檻的那一次回傳 true,避免每次都提醒)。 */
  failed(id: string, detail: string, now: number, sessionId: string | null = null): boolean {
    const message = this.last.get(id) || detail || '';
    this.last.delete(id);
    if (!message) return false;
    const signature = errorSignature(message);
    const kind = classifyError(message);
    const prev = this.runs.get(id);
    const count = prev && prev.signature === signature && prev.sessionId === sessionId ? prev.count + 1 : 1;
    this.runs.set(id, { signature, kind, count, message: message.slice(0, 400), at: now, sessionId });
    return count === (kind === 'other' ? STUCK_OTHER : STUCK_KNOWN);
  }

  /** 回合成功結束。 */
  ok(id: string): void {
    this.last.delete(id);
    this.runs.delete(id);
  }

  forget(id: string): void { this.ok(id); }

  /** 目前是不是卡住(達到門檻);沒有就是 null。 */
  stuck(id: string): StuckState | null {
    const r = this.runs.get(id);
    if (!r) return null;
    return r.count >= (r.kind === 'other' ? STUCK_OTHER : STUCK_KNOWN) ? { ...r } : null;
  }
}

/** 健康檢查要看的節點狀況(core 收集)。 */
export interface HealthInput {
  backend: Backend;
  /** 模擬的後台不檢查工具資料夾。 */
  simulated: boolean;
  sessionId: string | null;
  cwd: string;
  cwdExists: boolean;
  /** 工具資料夾裡還有沒有這段對話的主檔(沒有 sessionId 時是 null)。 */
  sessionFileExists: boolean | null;
  /** 這段對話有沒有可還原(沒損壞)的存點。 */
  restorable: boolean;
  /** 已知損壞的存點有幾份(這段對話的)。 */
  damagedSavepoints: number;
  /** 最新一份存點暫時讀不到(被鎖住):不往較舊的找,請使用者稍後再試。 */
  savepointLocked?: boolean;
  /** Antigravity 的對話歷史裡還有可以移除的內嵌媒體(唯讀數過)。 */
  mediaRemovable?: boolean;
  /** 工作目錄是能在原位置重建的獨立工作區。 */
  worktreeRebuildable: boolean;
  stuck: StuckState | null;
}

/** 額度、速率限制、登入失效這類錯誤:重新啟動沒有幫助。 */
const NO_RESTART = /\b429\b|rate.?limit|quota|usage limit|credit|unauthori[sz]ed|\b401\b|not logged in|log ?in again|authentication|expired token|額度|登入/i;

/** 列出問題(嚴重的在前)。每個問題最多一個一鍵修復;fix 是 null 表示要使用者自己處理,detail 說明怎麼做。 */
export function diagnose(i: HealthInput): HealthIssue[] {
  const out: HealthIssue[] = [];
  if (!i.cwdExists) {
    out.push(i.worktreeRebuildable
      ? { kind: 'cwd-missing', title: '工作目錄不見了', detail: `原本的獨立工作區「${i.cwd}」已經不在,可以在原位置重建(從原本的分支重新建立,不會動到版本庫裡的其他東西)。`, fix: 'rebuild-worktree' }
      : { kind: 'cwd-missing', title: '工作目錄不見了', detail: `原本的工作目錄「${i.cwd}」已經不在。請用「轉移工作區」換到別的資料夾${i.backend === 'antigravity' ? '(Antigravity 要勾選實驗功能「改寫對話檔記住的工作區」,否則仍以原本的資料夾為主)' : ''}。`, fix: null });
  }
  if (!i.simulated && i.sessionId && i.sessionFileExists === false) {
    out.push(i.savepointLocked
      ? { kind: 'session-missing', title: '對話檔不見了', detail: '工具資料夾裡已經找不到這段對話;最新的存點暫時讀不到(可能被同步或防毒軟體鎖住)。為了不誤用較舊的存點,請稍後再按「重新檢查」。', fix: null }
      : i.restorable
      ? { kind: 'session-missing', title: '對話檔不見了', detail: '工具資料夾裡已經找不到這段對話(可能被工具清掉了)。可以從對話存點放回(不覆蓋任何現有檔案);最新一份存點損壞時會改用較舊的。', fix: 'restore-savepoint' }
      : { kind: 'session-missing', title: '對話檔不見了', detail: `工具資料夾裡已經找不到這段對話,也沒有可以還原的存點${i.damagedSavepoints ? `(有 ${i.damagedSavepoints} 份存點損壞)` : ''}。可以換新對話(節點 ID 不變)。`, fix: 'renew' });
  }
  const s = i.stuck;
  if (s) {
    const times = `連續 ${s.count} 個回合`;
    if (s.kind === 'media') {
      out.push(i.backend === 'antigravity' && i.mediaRemovable
        ? { kind: 'media', title: '對話歷史的內嵌媒體太大', detail: `${times}都因為歷史裡內嵌的音訊、影片超過上限而失敗。可以移除歷史中的內嵌媒體(先備份對話檔),其餘對話不變。`, fix: 'strip-media' }
        : { kind: 'media', title: '對話歷史的內嵌媒體太大', detail: `${times}都因為內嵌媒體超過上限而失敗,歷史裡已經沒有可以移除的音訊或影片。可以換新對話(節點 ID 不變)。`, fix: 'renew' });
    } else if (s.kind === 'context') {
      out.push({ kind: 'context', title: '對話歷史超過上限', detail: `${times}都因為對話太長而失敗,節點已經寫不出交接摘要。可以直接換新對話(節點 ID 不變,舊對話保留在工具資料夾,可以從「開啟舊 session」查看)。`, fix: 'renew' });
    } else if (NO_RESTART.test(s.message)) {
      // 額度、速率限制、登入失效:重新啟動也沒用,只說明
      out.push({ kind: 'repeat', title: '一直失敗在同一個錯誤', detail: `${times}都失敗在:「${s.message.slice(0, 200)}」。這是額度、速率限制或登入的問題,重新啟動沒有幫助;請等額度恢復,或在 CLI 裡重新登入。`, fix: null });
    } else {
      out.push({ kind: 'repeat', title: '一直失敗在同一個錯誤', detail: `${times}都失敗在:「${s.message.slice(0, 200)}」。可以重新啟動這個節點的行程(用同一段對話續接);還是不行再換新對話。`, fix: 'restart' });
    }
  }
  return out;
}

export const FIX_LABEL: Record<HealthFix, string> = {
  'rebuild-worktree': '重建工作區',
  'restore-savepoint': '從存點還原',
  renew: '換新對話',
  'strip-media': '移除內嵌媒體',
  restart: '重新啟動',
};
