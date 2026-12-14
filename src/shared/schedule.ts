/**
 * 排程喚醒(白板 #179)的資料型別與純函式:時間解析、建立時的限制檢查、送出的提示文字。
 * 服務本體(保存、到期觸發、重啟時判定錯過)在 src/main/schedule.ts。
 */

/** 誰設定的:使用者、總管(替成員設定)、節點自己。 */
export interface ScheduleActor { kind: 'user' | 'chief' | 'node'; id?: string; name?: string }

/** pending 待觸發、fired 已觸發、blocked 未觸發(附原因,交給使用者處理)、missed 錯過(主控台當時沒開)、cancelled 已取消。 */
export type ScheduleStatus = 'pending' | 'fired' | 'blocked' | 'missed' | 'cancelled';

export const SCHEDULE_STATUS_LABEL: Record<ScheduleStatus, string> = { pending: '待觸發', fired: '已觸發', blocked: '未觸發', missed: '錯過', cancelled: '已取消' };

export interface ScheduleItem {
  id: string;
  /** 要喚醒的節點。 */
  agentId: string;
  agentName: string;
  /** 觸發時間(毫秒)。 */
  at: number;
  /** 到時送給節點的提示。 */
  prompt: string;
  /** 關聯的白板項目(選填):項目刪除或完成時自動取消。 */
  itemId?: string;
  itemSeq?: number;
  createdBy: ScheduleActor;
  createdAt: number;
  updatedAt: number;
  status: ScheduleStatus;
  /** 最近的結果或原因(未觸發、錯過、延後、取消時寫原因)。 */
  result: string;
  firedAt?: number;
  /** 排程鏈:由排程觸發的回合裡再建立的排程,這個數字加一(使用者建立的是 0)。 */
  chain: number;
  /** 額度到上限而等待中(開始等的時間):額度恢復後自動觸發。 */
  waitingQuota?: number;
}

/** 防濫用的限制(使用者 2026-12-10 確認的預設值)。 */
export const SCHEDULE_LIMITS = {
  /** 節點(含總管)替某個節點建立、還沒觸發的排程最多幾筆;使用者建立的不受限。 */
  nodePending: 3,
  /** 節點建立的排程至少在多久之後。 */
  nodeMinAheadMs: 10 * 60 * 1000,
  /** 使用者建立的排程至少在多久之後。 */
  userMinAheadMs: 60 * 1000,
  /** 最遠能排到多久之後。 */
  maxAheadMs: 7 * 24 * 60 * 60 * 1000,
  /** 排程鏈最多連續幾次(由排程觸發的回合裡再排下一次)。 */
  chain: 3,
  /** 全主控台每小時最多觸發幾次,超過延到下一個小時。 */
  perHour: 10,
  /** 提示最多幾個字。 */
  promptMax: 2000,
  /** 等額度恢復最多等多久,超過就標成未觸發交給使用者(額度資料可能一直沒更新)。 */
  quotaWaitMs: 5 * 60 * 60 * 1000,
  /** 排程觸發後這段時間內,節點(或總管)替同一個節點再排的算同一條排程鏈。 */
  chainWindowMs: 2 * 60 * 60 * 1000,
  /** 完成(已觸發、取消)的排程保留多久。 */
  keepMs: 7 * 24 * 60 * 60 * 1000,
};

/** 相對時間:90m、2h、1h30m、45 分鐘、2 小時、1d。解析不出來是 null。 */
export function parseAfter(text: string): number | null {
  const s = text.trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return null;
  const re = /(\d+(?:\.\d+)?)(d|天|h|hr|hrs|hour|hours|小時|時|m|min|mins|minute|minutes|分鐘|分)/g;
  let total = 0, used = 0;
  for (const m of s.matchAll(re)) {
    const n = Number(m[1]);
    const u = m[2];
    total += n * (/^(d|天)$/.test(u) ? 86_400_000 : /^(h|hr|hrs|hour|hours|小時|時)$/.test(u) ? 3_600_000 : 60_000);
    used += m[0].length;
  }
  if (!used || used !== s.length) return null;
  return Math.round(total);
}

/**
 * 絕對時間:2026-12-11 09:00、2026/12/11 9:00、12/11 09:00(今年)、09:00(今天,已經過了就是明天),都以本機時間解讀;
 * 也接受 ISO 格式(帶時區)。解析不出來是 null。
 */
export function parseAt(text: string, now: number): number | null {
  const s = text.trim();
  if (!s) return null;
  const full = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(s);
  const md = /^(\d{1,2})[-/.](\d{1,2})[ T](\d{1,2}):(\d{2})$/.exec(s);
  const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
  const make = (y: number, mo: number, d: number, h: number, mi: number) => {
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
    const t = new Date(y, mo - 1, d, h, mi, 0, 0);
    return t.getMonth() === mo - 1 ? t.getTime() : null;
  };
  if (full) return make(Number(full[1]), Number(full[2]), Number(full[3]), Number(full[4] ?? 9), Number(full[5] ?? 0));
  const year = new Date(now).getFullYear();
  if (md) {
    // 年底寫明年初的日期:今年的這一天已經過了就算明年
    const t = make(year, Number(md[1]), Number(md[2]), Number(md[3]), Number(md[4]));
    return t !== null && t < now - 86_400_000 ? make(year + 1, Number(md[1]), Number(md[2]), Number(md[3]), Number(md[4])) : t;
  }
  if (hm) {
    const d = new Date(now);
    const t = make(d.getFullYear(), d.getMonth() + 1, d.getDate(), Number(hm[1]), Number(hm[2]));
    return t === null ? null : t <= now ? t + 86_400_000 : t;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { const t = Date.parse(s); return Number.isFinite(t) ? t : null; }
  return null;
}

/** 建立或修改時的檢查:不行時回傳原因。pendingByNodes 是目標節點目前由節點(含總管)建立、還沒觸發的筆數(不含這一筆)。 */
export function checkSchedule(input: { at: number; prompt: string; by: ScheduleActor; chain: number; pendingByNodes: number; promptOnly?: boolean }, now: number): string | null {
  if (!input.prompt.trim()) return '請寫到時要送給節點的提示(prompt)。';
  if (input.prompt.length > SCHEDULE_LIMITS.promptMax) return `提示最多 ${SCHEDULE_LIMITS.promptMax} 字。`;
  if (input.promptOnly) return null;
  if (!Number.isFinite(input.at)) return '觸發時間看不懂。';
  const byNode = input.by.kind !== 'user';
  const minAhead = byNode ? SCHEDULE_LIMITS.nodeMinAheadMs : SCHEDULE_LIMITS.userMinAheadMs;
  if (input.at < now + minAhead) return `觸發時間至少要在 ${Math.round(minAhead / 60000)} 分鐘之後。`;
  if (input.at > now + SCHEDULE_LIMITS.maxAheadMs) return '觸發時間最遠只能排到 7 天之後。';
  if (byNode && input.pendingByNodes >= SCHEDULE_LIMITS.nodePending) return `這個節點已經有 ${SCHEDULE_LIMITS.nodePending} 筆由節點設定、還沒觸發的排程;請先取消不需要的,或請使用者設定。`;
  if (byNode && input.chain > SCHEDULE_LIMITS.chain) return `排程鏈已經連續 ${SCHEDULE_LIMITS.chain} 次(由排程喚醒的回合裡再排下一次);要繼續請使用者確認並由使用者設定。`;
  return null;
}

/** 時間的顯示:12/11 09:00。 */
export function scheduleTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 誰設定的(送給節點的提示用):你、使用者、總管「X」。agentId 是被喚醒的節點。 */
function byText(s: ScheduleItem): string {
  if (s.createdBy.kind === 'user') return '使用者';
  if (s.createdBy.id === s.agentId) return '你';
  return `${s.createdBy.kind === 'chief' ? '總管' : '節點'}「${s.createdBy.name || s.createdBy.id || '?'}」`;
}

/** 到期時送給節點的提示:開頭一行來源說明,接著是提示;有關聯白板項目時附上標題與最新回報。 */
export function schedulePrompt(s: ScheduleItem, item?: { seq: number; title: string; lastReport: string } | null): string {
  const head = `(主控台:排程喚醒。這是${byText(s)}在 ${scheduleTime(s.createdAt)} 設定、${scheduleTime(s.at)} 觸發的排程。)`;
  const board = item ? `\n\n關聯白板項目 #${item.seq}「${item.title}」${item.lastReport ? `,最新回報:${item.lastReport.slice(0, 300)}` : ''}。做完請用 board_act 的 report(status: done)回報;還沒做完用 progress 補充進度。` : '';
  return `${head}\n${s.prompt}${board}`;
}

/** 需要使用者處理的排程(未觸發、錯過)。 */
export const scheduleNeedsUser = (s: ScheduleItem): boolean => s.status === 'blocked' || s.status === 'missed';
