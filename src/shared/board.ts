/**
 * 總任務白板(docs/總任務白板規劃.md、docs/總任務白板設計.md)的資料形狀與狀態變化。
 * 純函式,不依賴 Electron;主行程、畫面與單元測試共用。
 *
 * 流程:使用者(或之後的總管)在白板上發布項目 → 分派給某個節點(排進它的佇列,任務帶 from.board)
 * → 節點開工時項目變成「進行中」→ 任務正常結束變成「待驗收」、出錯或被中斷變成「卡住」
 * → 使用者(共同管理下也可以是總管)驗收成「完成」,或退回(意見送回承辦節點)。
 */

export type BoardStatus = 'todo' | 'assigned' | 'doing' | 'review' | 'done' | 'stuck' | 'shelved';
export const BOARD_STATUSES: readonly BoardStatus[] = ['todo', 'assigned', 'doing', 'review', 'done', 'stuck', 'shelved'];
export const BOARD_STATUS_LABEL: Record<BoardStatus, string> = {
  todo: '待辦', assigned: '已指派', doing: '進行中', review: '待驗收', done: '完成', stuck: '卡住', shelved: '擱置',
};

export type BoardPriority = 'high' | 'mid' | 'low';
export const BOARD_PRIORITY_LABEL: Record<BoardPriority, string> = { high: '高', mid: '中', low: '低' };

/** 誰做的:使用者、總管、某個節點,或白板自己(system:解鎖後自動派出,白板 #135)。 */
export interface BoardActor { kind: 'user' | 'chief' | 'node' | 'system'; id?: string; name?: string }

export type BoardLogKind = 'created' | 'edited' | 'assigned' | 'started' | 'reported' | 'review' | 'accepted' | 'rejected' | 'stuck' | 'shelved' | 'restored' | 'deleted' | 'status';
/** 項目的紀錄:每次狀態變化、回報、退回意見。 */
export interface BoardLog { ts: number; actor: BoardActor; kind: BoardLogKind; text: string; taskId?: string }

export interface BoardItem {
  id: string;
  /** 白板上的編號(#12),跨專案遞增。 */
  seq: number;
  projectId: string;
  projectName: string;
  title: string;
  /** 說明:要做什麼、怎樣算完成。 */
  body: string;
  priority: BoardPriority;
  status: BoardStatus;
  assigneeId: string | null;
  assigneeName: string;
  createdBy: BoardActor;
  createdAt: number;
  updatedAt: number;
  /** 前置項目的 id:都完成了才能開始。 */
  dependsOn: string[];
  /** 這個項目開工後產生的任務 id(最新的在最後)。 */
  taskIds: string[];
  /** 最新的回報或說明(卡片上顯示)。 */
  lastReport: string;
  log: BoardLog[];
  /** 提議:總管(使用者管理時)或其他節點提的項目,使用者按「上白板」才算正式上白板;婉拒就刪除。 */
  proposal?: { by: BoardActor; at: number };
  /** 總管建議(使用者管理時):總管建議派給誰,使用者按「派出」才送;換人或略過都可以。 */
  suggestion?: { agentId: string; agentName: string; reason: string; by: BoardActor; at: number };
  /** 已派出、還在承辦節點佇列裡等著送出的那一筆(開工後清掉);改派、擱置、刪除時用來取消。 */
  queued?: { agentId: string; queuedId: string };
  /** 預定承辦節點(白板 #135):搭配 autoDispatch,前置項目都完成時自動派給它。要明確設定,預設沒有。 */
  plannedAssigneeId?: string;
  plannedAssigneeName?: string;
  /**
   * 解鎖後自動派出(白板 #135):最後一個前置項目完成時,自動派給預定承辦節點。
   * 只在共同管理、沒暫停、同時進行數未達上限的專案生效;不能派時把原因寫進紀錄與最新回報。
   * true / false 是明確設定;沒有值時依白板選項「自動派下游預設開啟」(白板 #151,見 autoDispatchOn)。
   */
  autoDispatch?: boolean;
  /**
   * 等承辦節點回報(白板 #178):派工的回合正常結束、但節點還沒用 board_act 回報完成時記下結束的時間。
   * 完成要由承辦節點明確回報 done(或使用者、總管手動標成待驗收),回合結束不再自動轉成待驗收。
   */
  awaitingReport?: number;
  /** 回合結束後超過 REPORT_WAIT_MS 還沒回報:已經通知過的時間(算在「等你處理」裡)。 */
  reportOverdue?: number;
  /** 已刪除:不顯示,紀錄保留。 */
  deleted?: boolean;
}

/** 專案的白板設定。管理模式與成員是第二階段(總管接手)才會用到。 */
export interface BoardProjectSettings {
  /** user:使用者管理(總管只能建議);shared:共同管理(總管和使用者權限相同)。 */
  mode: 'user' | 'shared';
  /** 暫停:不分派、不通知總管。 */
  paused: boolean;
  /** 自動暫停的原因(防呆觸發時填;使用者手動暫停時是空字串)。 */
  pauseReason: string;
  /** 同時進行(已指派 + 進行中)的上限。 */
  limit: number;
  /** 手動加入的成員(節點 id)。 */
  addMembers: string[];
  /** 手動移出的成員(自動算進來、但使用者不要的)。 */
  removeMembers: string[];
  /**
   * 已關閉(白板 #265):不顯示在白板、總管的 board_view 不列出,也不能再新增或分派;項目資料都還在,從白板的「已關閉的專案」叫回就恢復。
   * 只有沒有未完成項目(全部已完成、擱置或刪除)的專案才能關閉。
   */
  closed: boolean;
  /** 關閉的時間(毫秒);沒關閉是 0。 */
  closedAt: number;
}
export const DEFAULT_PROJECT: BoardProjectSettings = { mode: 'user', paused: false, pauseReason: '', limit: 4, addMembers: [], removeMembers: [], closed: false, closedAt: 0 };

/** 擋住關閉專案的項目:還沒完成的(已完成、擱置、刪除以外的都算,包括提議與待驗收)。 */
export function closeBlockers(projectId: string, items: readonly BoardItem[]): BoardItem[] {
  return items.filter(i => i.projectId === projectId && !i.deleted && i.status !== 'done' && i.status !== 'shelved');
}

export interface BoardMember { id: string; name: string; backend: string; state: string; character: string; source: 'auto' | 'manual' }
export interface BoardProject extends BoardProjectSettings { id: string; name: string; members: BoardMember[] }

export interface BoardState { items: BoardItem[]; projects: BoardProject[] }

export const TITLE_MAX = 120;
export const BODY_MAX = 4000;
export const LOG_MAX = 200;

const str = (v: unknown, n: number) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, n) : '');
export const normalizePriority = (v: unknown): BoardPriority => (v === 'high' || v === 'low' ? v : 'mid');

/** 新增項目的輸入檢查:標題必填;其他欄位整理成合法的值。 */
export function normalizeCreate(input: unknown): { title: string; body: string; priority: BoardPriority; dependsOn: string[]; plannedAssigneeId: string; autoDispatch?: boolean } {
  const x = (input ?? {}) as Record<string, unknown>;
  const title = str(x.title, TITLE_MAX).replace(/\s+/g, ' ');
  if (!title) throw new Error('請填寫標題');
  const dependsOn = Array.isArray(x.dependsOn) ? [...new Set(x.dependsOn.filter((d): d is string => typeof d === 'string' && !!d))].slice(0, 20) : [];
  // 預定承辦節點與自動派出都要明確給值才算(節點是否存在由主行程檢查)
  const plannedAssigneeId = typeof x.plannedAssigneeId === 'string' ? x.plannedAssigneeId.trim() : '';
  return { title, body: str(x.body, BODY_MAX), priority: normalizePriority(x.priority), dependsOn, plannedAssigneeId, ...(typeof x.autoDispatch === 'boolean' ? { autoDispatch: x.autoDispatch } : {}) };
}

/** 白板選項「自動派下游預設開啟」存在設定裡的鍵(白板 #151);沒有值或不是 '0' 都算開啟。 */
export const AUTO_DISPATCH_DEFAULT_KEY = 'board:autoDispatchDefault';
/** 升級時把既有項目定下來的標記(白板 #151,見 BoardService 建構子)。 */
export const AUTO_DISPATCH_MIGRATED_KEY = 'board:autoDispatchMigrated';

/**
 * 這個項目實際上有沒有開「解鎖後自動派出」(白板 #151):明確設定的照設定;
 * 沒設定時,白板預設開啟而且有預定承辦節點才算開(沒有預定承辦節點就沒有對象可派)。
 */
export function autoDispatchOn(i: Pick<BoardItem, 'autoDispatch' | 'plannedAssigneeId'>, defaultOn: boolean): boolean {
  return i.autoDispatch ?? (defaultOn && !!i.plannedAssigneeId);
}

export function normalizeProject(v: unknown): BoardProjectSettings {
  const x = (v ?? {}) as Record<string, unknown>;
  const ids = (a: unknown) => (Array.isArray(a) ? [...new Set(a.filter((s): s is string => typeof s === 'string' && !!s))].slice(0, 50) : []);
  const limit = Number(x.limit);
  return {
    mode: x.mode === 'shared' ? 'shared' : 'user',
    paused: x.paused === true,
    pauseReason: x.paused === true && typeof x.pauseReason === 'string' ? x.pauseReason.slice(0, 300) : '',
    limit: Number.isInteger(limit) && limit >= 1 && limit <= 20 ? limit : DEFAULT_PROJECT.limit,
    addMembers: ids(x.addMembers),
    removeMembers: ids(x.removeMembers),
    closed: x.closed === true,
    closedAt: x.closed === true && Number.isFinite(Number(x.closedAt)) && Number(x.closedAt) > 0 ? Number(x.closedAt) : 0,
  };
}

/** 加一筆紀錄(超過上限時丟掉最舊的)並更新時間。回傳新的項目,不改原本的。 */
export function withLog(item: BoardItem, log: BoardLog, patch: Partial<BoardItem> = {}): BoardItem {
  return { ...item, ...patch, updatedAt: log.ts, log: [...item.log, log].slice(-LOG_MAX) };
}

/** 前置項目都完成了沒有(找不到的前置項目當成已完成,例如被刪掉的)。 */
export function blockedBy(item: BoardItem, all: readonly BoardItem[]): BoardItem[] {
  return item.dependsOn.map(id => all.find(x => x.id === id)).filter((x): x is BoardItem => !!x && !x.deleted && x.status !== 'done');
}

/** 已指派或進行中(佔用同時進行名額)的項目。 */
export const isActive = (i: BoardItem) => !i.deleted && (i.status === 'assigned' || i.status === 'doing');

/** 「等你處理」的筆數:待驗收、卡住、提議、總管建議、回合結束後太久沒回報。 */
export const needsUser = (i: BoardItem) => !i.deleted && (i.status === 'review' || i.status === 'stuck' || !!i.proposal || (!!i.suggestion && i.status === 'todo') || (i.status === 'doing' && !!i.reportOverdue));

/** 回合結束後等承辦節點回報多久,還沒回報就通知(白板 #178)。 */
export const REPORT_WAIT_MS = 30 * 60 * 1000;

/** 自動派出時附在指令裡的前置項目回報,每筆的字數上限。 */
export const PREREQ_REPORT_MAX = 1500;

/**
 * 交給承辦節點的指令:項目內容加上回報方式。
 * prereqs:解鎖後自動派出時(白板 #135)附上前置項目的最新回報,承辦節點不必再去問上游做了什麼。
 */
export function dispatchPrompt(item: BoardItem, opts: { reject?: string; prereqs?: ReadonlyArray<Pick<BoardItem, 'seq' | 'title' | 'assigneeName' | 'lastReport'>> } = {}): string {
  const lines = [
    `(主控台白板交辦:項目 #${item.seq},專案「${item.projectName}」,優先度${BOARD_PRIORITY_LABEL[item.priority]}。)`,
    '',
    `## ${item.title}`,
  ];
  if (item.body) lines.push('', item.body);
  if (opts.prereqs?.length) {
    lines.push('', '### 前置項目的回報', '', '這個項目的前置項目都已完成,以下是它們的最新回報,請接著做:');
    for (const p of opts.prereqs) {
      const report = p.lastReport.trim().slice(0, PREREQ_REPORT_MAX) || '(沒有回報)';
      lines.push('', `- #${p.seq} ${p.title}${p.assigneeName ? `(承辦 ${p.assigneeName})` : ''}:${report}`);
    }
  }
  if (opts.reject) lines.push('', '### 使用者退回的意見', '', opts.reject, '', '請依意見修正後再回報。');
  lines.push('', `做完請用 board_act(action: report,item: ${item.seq},status: done,note: 說明)回報完成:做了什麼、驗證了什麼、還有什麼沒完成。只結束回合不會把項目轉成待驗收;還在進行(例如背景工作還在跑)就用 status: progress 補充進度,等真的做完再回報 done;遇到無法繼續的問題用 status: stuck 說明卡在哪裡。`);
  return lines.join('\n');
}

/** 承辦節點開工(帶 from.board 的任務開始)。 */
export function onTaskStart(item: BoardItem, taskId: string, ts: number, actor: BoardActor): BoardItem {
  if (item.deleted || item.taskIds.includes(taskId) || (item.status !== 'assigned' && item.status !== 'stuck')) return item;
  return withLog(item, { ts, actor, kind: 'started', text: '開工', taskId }, { status: 'doing', taskIds: [...item.taskIds, taskId] });
}

/**
 * 承辦節點的任務結束:正常結束 → 維持進行中,記下「等承辦節點回報」(回覆摘要放進最新回報);出錯、失聯或被中斷 → 卡住。
 * 完成要由承辦節點用 board_act 明確回報 done(白板 #178:回合結束不等於工作做完,例如背景工作還在跑)。
 * 項目已經被回報完成或被使用者改成別的狀態(例如擱置、完成)時不覆蓋。
 */
export function onTaskEnd(item: BoardItem, task: { id: string; status: string; note?: string }, summary: string | null, ts: number, actor: BoardActor): BoardItem {
  // 卡住也接受:失聯被標成卡住、之後同一個任務又恢復並完成時,要更新成真正的結果
  if (item.deleted || (item.status !== 'doing' && item.status !== 'stuck') || item.taskIds[item.taskIds.length - 1] !== task.id) return item;
  if (item.status === 'stuck') {
    // 只有「回合結束造成的卡住」(失聯、出錯,紀錄帶 taskId)可以被同一個任務正常結束蓋掉;承辦節點自己回報的卡住要留著
    if (task.status !== 'done') return item;
    const lastStuck = [...item.log].reverse().find(l => l.kind === 'stuck');
    if (!lastStuck?.taskId) return item;
  }
  if (task.status === 'done') {
    const said = (summary ?? '').trim();
    const text = `回合結束,等承辦節點用 board_act 回報完成${said ? `。回覆摘要:${said}` : ''}`;
    return withLog(item, { ts, actor, kind: 'reported', text, taskId: task.id }, { status: 'doing', lastReport: said || item.lastReport, awaitingReport: ts, reportOverdue: undefined });
  }
  const why = task.status === 'interrupted' ? '回合被中斷' : `回合${task.status === 'failed' ? '出錯' : '結束'}${task.note ? `:${task.note}` : ''}`;
  return withLog(item, { ts, actor, kind: 'stuck', text: why, taskId: task.id }, { status: 'stuck', lastReport: why });
}

/** 依狀態排序卡片:卡住與高優先度在前,同一組裡較新的在前。 */
export function sortItems(items: readonly BoardItem[]): BoardItem[] {
  const pr: Record<BoardPriority, number> = { high: 0, mid: 1, low: 2 };
  return [...items].sort((a, b) => (a.status === 'stuck' ? -1 : 0) - (b.status === 'stuck' ? -1 : 0) || pr[a.priority] - pr[b.priority] || b.updatedAt - a.updatedAt);
}

/** 截斷顯示的文字(白板 #219):超過時在結尾標明已截斷與看全文的方法,免得讀的人以為那就是全部。 */
export function clipReport(text: string, max: number, seq?: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max)}…(已截斷,共 ${t.length} 字${seq ? `;全文用 board_view 的 item: "#${seq}" 查看` : ''})`;
}
