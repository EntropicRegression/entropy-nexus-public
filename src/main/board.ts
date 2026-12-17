import { randomUUID } from 'node:crypto';
import type { AgentInfo, TaskFrom, TaskInfo, Update } from '../shared/types';
import {
  AUTO_DISPATCH_DEFAULT_KEY, AUTO_DISPATCH_MIGRATED_KEY, BOARD_STATUS_LABEL, DEFAULT_PROJECT, REPORT_WAIT_MS, autoDispatchOn, blockedBy, closeBlockers, isActive, dispatchPrompt, normalizeCreate, normalizePriority, normalizeProject, onTaskEnd, onTaskStart, withLog,
  BODY_MAX, TITLE_MAX,
  type BoardActor, type BoardItem, type BoardMember, type BoardProject, type BoardProjectSettings, type BoardState, type BoardStatus,
} from '../shared/board';

/**
 * 總任務白板的主行程服務(第一階段:使用者手動操作;docs/總任務白板規劃.md)。
 * 項目存在主控台資料庫(board_items),專案設定存在 settings(board:project:<專案ID>)。
 * 分派 = 把交辦排進承辦節點的佇列(任務帶 from.board,來源 'board',不念、不算使用者從桌面交辦);
 * 任務開工、結束時由 core 通知這裡更新項目狀態。
 * 依賴都從建構子注入,單元測試可以用假的資料庫與核心。
 */
export interface BoardDeps {
  load(): BoardItem[];
  save(item: BoardItem): void;
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
  /** 面板上的最上層節點。 */
  agents(): AgentInfo[];
  /** 主控台已知的專案(節點工作目錄所屬的專案與任務紀錄裡出現過的)。 */
  knownProjects(): Promise<Array<{ id: string; name: string }>>;
  /** 節點工作目錄所屬的專案(算專案成員用)。 */
  projectOf(cwd: string): Promise<{ id: string } | null>;
  enqueue(agentId: string, text: string, from: TaskFrom): string;
  cancelQueued(agentId: string, queuedId: string): void;
  /** 依 id 取任務(重開主控台時核對進行中的項目)。 */
  task(id: string): TaskInfo | undefined;
  /** 節點佇列裡目前的項目 id(重開主控台時核對已指派的項目)。 */
  queuedIds(agentId: string): string[];
  broadcast(u: Update): void;
  /** 項目有變化(新增、狀態、回報……)時通知:總管的白板通知用(src/main/board-chief.ts)。prev 是變化前的樣子,新增時沒有。 */
  changed?(prev: BoardItem | undefined, next: BoardItem): void;
  /**
   * 派出後承辦節點在休眠時自動喚醒(白板 #128,src/main/core.ts 的 autoWakeForBoard)。回傳結果寫進項目紀錄;
   * 沒喚醒時也寫進最新回報(卡片上看得到原因)。節點沒在休眠時回傳 null。
   */
  autoWake?(agentId: string, actor: BoardActor): { woke: boolean; text: string } | null;
  /** 系統通知使用者(回合結束後太久沒回報,使用者管理的專案用;白板 #178)。 */
  notifyUser?(title: string, body: string): void;
  /** 等回報多久才通知(毫秒),預設 REPORT_WAIT_MS;測試用。 */
  reportWaitMs?: number;
  /**
   * 項目其實還有工作在進行、不算太久沒回報(白板 #219):承辦節點還有執行中的子節點(背景子代理),
   * 或項目掛著待觸發的排程喚醒(#179)。回傳 true 就跳過這次檢查,之後再看。
   */
  stillWorking?(item: BoardItem): boolean;
  now?(): number;
}

const USER: BoardActor = { kind: 'user', name: '使用者' };
/** 解鎖後自動派出用的身分(白板 #135):不記成觸發它的使用者或總管,也就不算進總管的重派次數。 */
const AUTO: BoardActor = { kind: 'system', name: '白板自動派出' };
/** 回合結束後太久沒回報的提醒(白板 #178)。 */
const WATCH: BoardActor = { kind: 'system', name: '白板' };
/** 承辦節點正在跑回合(這時候不算「沒回報」,等它跑完再看)。 */
const RUNNING = new Set(['planning', 'working', 'awaiting']);
/** 還有子節點或排程在進行時,等回報的通知最多延後到門檻的幾倍(白板 #219;門檻 30 分鐘時是 4 小時)。 */
export const STILL_WORKING_MAX = 8;
/** 節點傳了預定承辦節點或自動派出時的錯誤(設定它們等於派工,節點不能派工)。 */
const NODE_NO_AUTO = '一般節點不能設定預定承辦節點(planned_node)或解鎖後自動派出(auto_dispatch):這等於派工,請由使用者或總管設定';
const hasAutoFields = (x: Record<string, unknown>) => x.plannedAssigneeId !== undefined || x.autoDispatch !== undefined;
const actorName = (a: BoardActor) => (a.kind === 'user' ? '使用者' : a.kind === 'chief' ? `總管 ${a.name ?? ''}`.trim() : a.name ?? '節點');

export class BoardService {
  private items = new Map<string, BoardItem>();
  /** 白板自己取消佇列時為 true:core 的取消通知是白板自己造成的,不要再處理一次。 */
  private cancelling = false;

  /** 依賴(公開唯讀,測試重建服務時沿用)。不用建構子參數屬性:單元測試用 Node 直接載入 .ts,不支援那種寫法。 */
  readonly d: BoardDeps;

  constructor(d: BoardDeps) {
    this.d = d;
    for (const i of d.load()) this.items.set(i.id, i);
    this.migrateAutoDispatch();
  }

  /**
   * 「自動派下游」改成預設開啟(白板 #151)之前,關掉的勾選沒有存成 false(和沒設定一樣)。
   * 升級後第一次啟動時,已經設了預定承辦節點、卻沒開自動派出的既有項目明確定為 false,行為和升級前相同;只做一次。
   */
  private migrateAutoDispatch(): void {
    if (this.d.getSetting(AUTO_DISPATCH_MIGRATED_KEY) === '1') return;
    for (const i of this.items.values()) {
      if (i.deleted || !i.plannedAssigneeId || i.autoDispatch !== undefined) continue;
      const next = { ...i, autoDispatch: false };
      this.items.set(i.id, next);
      this.d.save(next);
    }
    this.d.setSetting(AUTO_DISPATCH_MIGRATED_KEY, '1');
  }

  /** 白板選項:沒有明確設定的項目,解鎖後是否自動派出(預設開啟;白板 #151)。 */
  autoDispatchDefault(): boolean { return this.d.getSetting(AUTO_DISPATCH_DEFAULT_KEY) !== '0'; }

  /** 這個項目實際上有沒有開解鎖後自動派出(明確設定,或依白板預設)。 */
  autoDispatchOf(i: BoardItem): boolean { return autoDispatchOn(i, this.autoDispatchDefault()); }

  private now(): number { return this.d.now?.() ?? Date.now(); }

  /** 畫面用:沒有刪除的項目。 */
  list(): BoardItem[] {
    return [...this.items.values()].filter(i => !i.deleted);
  }

  get(id: string): BoardItem | undefined {
    const i = this.items.get(id);
    return i && !i.deleted ? i : undefined;
  }

  private must(id: string): BoardItem {
    const i = this.get(id);
    if (!i) throw new Error('找不到這個白板項目(可能已被刪除)');
    return i;
  }

  private put(item: BoardItem): BoardItem {
    // 總管建議只對待辦或卡住的項目有意義:狀態變了(完成、擱置、派出、開工……)就清掉,免得一直算在「等你處理」裡
    if (item.suggestion && item.status !== 'todo' && item.status !== 'stuck') item = { ...item, suggestion: undefined };
    // 等回報的記號只對進行中的項目有意義(回報完成、卡住、被改狀態就清掉)
    if (item.status !== 'doing' && (item.awaitingReport !== undefined || item.reportOverdue !== undefined)) item = { ...item, awaitingReport: undefined, reportOverdue: undefined };
    const prev = this.items.get(item.id);
    this.items.set(item.id, item);
    this.d.save(item);
    this.d.broadcast({ board: item });
    try { this.d.changed?.(prev, item); } catch { /* 通知失敗不影響白板 */ }
    return item;
  }

  private nextSeq(): number {
    const n = Number(this.d.getSetting('board:seq')) || 0;
    this.d.setSetting('board:seq', String(n + 1));
    return n + 1;
  }

  settingsOf(projectId: string): BoardProjectSettings {
    try { return normalizeProject(JSON.parse(this.d.getSetting(`board:project:${projectId}`) ?? 'null') ?? DEFAULT_PROJECT); } catch { return { ...DEFAULT_PROJECT }; }
  }

  /** 白板上的專案:已知的專案,加上已經有項目的專案;附設定與成員(自動算的,加上手動調整)。 */
  async projects(): Promise<BoardProject[]> {
    const known = await this.d.knownProjects().catch(() => []);
    const map = new Map<string, string>();
    for (const p of known) map.set(p.id, p.name);
    for (const i of this.items.values()) if (!i.deleted && !map.has(i.projectId)) map.set(i.projectId, i.projectName);
    const agents = this.d.agents().filter(a => !a.parentId);
    const projectOfAgent = new Map<string, string | null>();
    await Promise.all(agents.map(async a => projectOfAgent.set(a.id, (await this.d.projectOf(a.cwd).catch(() => null))?.id ?? null)));
    return [...map].map(([id, name]) => {
      const s = this.settingsOf(id);
      const members: BoardMember[] = [];
      for (const a of agents) {
        const auto = projectOfAgent.get(a.id) === id;
        const manual = s.addMembers.includes(a.id);
        if ((auto && !s.removeMembers.includes(a.id)) || manual) {
          members.push({ id: a.id, name: a.name, backend: a.backend, state: a.state, character: a.character, source: auto ? 'auto' : 'manual' });
        }
      }
      return { id, name, ...s, members };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  async state(): Promise<BoardState> {
    return { items: this.list(), projects: await this.projects() };
  }

  /**
   * 主控台啟動(core.init 之後)時核對一次:上次關閉時還在進行中的項目,它的任務已經被標成中斷 → 卡住;
   * 已指派、但佇列裡已經沒有那一筆的項目 → 退回待辦。否則這些項目會一直停在原地,又不能改派或刪除。
   */
  reconcile(): void {
    for (const i of [...this.items.values()]) {
      if (i.deleted) continue;
      if (i.status === 'doing') {
        // 回合已經結束、只是在等承辦節點回報(白板 #178):不是被中斷的回合,不要再處理一次
        if (i.awaitingReport !== undefined) continue;
        const id = i.taskIds[i.taskIds.length - 1];
        const t = id ? this.d.task(id) : undefined;
        if (t && t.endedAt === null) continue;
        const ended = t ?? { id: id ?? '', status: 'interrupted', note: '主控台關閉時仍在執行' };
        const next = onTaskEnd(i, { id: ended.id, status: ended.status === 'running' ? 'interrupted' : ended.status, note: ended.note || '主控台關閉時仍在執行' }, null, this.now(), USER);
        if (next !== i) this.put(next);
      } else if (i.status === 'assigned' && i.queued && !this.d.queuedIds(i.queued.agentId).includes(i.queued.queuedId)) {
        this.put(withLog(i, { ts: this.now(), actor: USER, kind: 'restored', text: '排隊中的交辦已經不在佇列裡,退回待辦' }, { status: 'todo', assigneeId: null, assigneeName: '', queued: undefined }));
      }
    }
  }

  private agentSig = '';
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 節點有變化時由 index.ts 呼叫:新增、刪除、改名、換工作目錄、換角色才在 1.5 秒後推送一次專案清單
   * (成員的即時狀態畫面直接看節點本身,不必為了狀態重算專案;重算要查專案與任務紀錄,很花時間)。
   */
  agentsChanged(): void {
    const sig = this.d.agents().filter(a => !a.parentId).map(a => `${a.id}|${a.cwd}|${a.name}|${a.character}`).sort().join(';');
    if (sig === this.agentSig) return;
    this.agentSig = sig;
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.projects().then(projects => this.d.broadcast({ boardProjects: projects })).catch(() => { /* 下次再推 */ });
    }, 1500);
  }

  /** 修改專案的白板設定(管理模式、暫停、上限、手動成員)。 */
  async setProject(projectId: string, patch: Partial<BoardProjectSettings>): Promise<BoardProject[]> {
    if (!projectId) throw new Error('沒有指定專案');
    const before = this.settingsOf(projectId);
    // 關閉與叫回(白板 #265):closedAt 由這裡填,不收畫面傳來的值
    const { closedAt: _ignored, ...rest } = (patch ?? {}) as Partial<BoardProjectSettings>;
    void _ignored;
    const next = normalizeProject({ ...before, ...rest });
    if (next.closed && !before.closed) {
      const open = closeBlockers(projectId, this.list());
      if (open.length) throw new Error(`還有 ${open.length} 項沒完成,不能關閉:${open.slice(0, 5).map(i => `#${i.seq} ${i.title}(${i.proposal ? '提議' : BOARD_STATUS_LABEL[i.status]})`).join('、')}${open.length > 5 ? ' 等' : ''}。請先完成、擱置,提議可以婉拒。`);
      next.closedAt = this.now();
    } else if (!next.closed) next.closedAt = 0;
    else next.closedAt = before.closedAt;
    this.d.setSetting(`board:project:${projectId}`, JSON.stringify(next));
    // 恢復運作:重新開始算總管重派的次數(否則同一筆一碰就又暫停)
    if (before.paused && !next.paused) this.d.setSetting(`board:resumed:${projectId}`, String(this.now()));
    // 改成共同管理(白板 #6):總管之前開的提議自動上白板(共同管理時總管新增本來就直接上白板),總管才能分派
    if (before.mode !== 'shared' && next.mode === 'shared') {
      for (const it of this.list()) {
        if (it.projectId !== projectId || it.proposal?.by.kind !== 'chief') continue;
        this.put(withLog(it, { ts: this.now(), actor: USER, kind: 'status', text: '改成共同管理,總管的提議自動上白板' }, { proposal: undefined }));
      }
    }
    const projects = await this.projects();
    this.d.broadcast({ boardProjects: projects });
    return projects;
  }

  async create(input: unknown, actor: BoardActor = USER, opts: { proposal?: boolean } = {}): Promise<BoardItem> {
    const x = (input ?? {}) as Record<string, unknown>;
    const projectId = typeof x.projectId === 'string' ? x.projectId : '';
    const project = (await this.projects()).find(p => p.id === projectId);
    if (!project) throw new Error('請選擇白板上的專案');
    if (project.closed) throw new Error(`「${project.name}」已經關閉,請先從白板的「已關閉的專案」叫回`);
    const v = normalizeCreate(input);
    const assigneeId = typeof x.assigneeId === 'string' ? x.assigneeId : '';
    // 要同時分派時先檢查,免得項目建好了才分派失敗(使用者重試會建出重複的項目)
    if (assigneeId && opts.proposal) throw new Error('提議的項目要等使用者上白板後才能指派');
    const planned = v.plannedAssigneeId ? this.plannedAgent(v.plannedAssigneeId) : null;
    if (assigneeId) {
      if (!this.d.agents().some(a => a.id === assigneeId && !a.parentId)) throw new Error('找不到要指派的節點');
      const blocked = v.dependsOn.map(id => this.get(id)).filter((d): d is BoardItem => !!d && d.status !== 'done');
      if (blocked.length) throw new Error(`有前置項目還沒完成,不能直接指派:${blocked.map(b => `#${b.seq} ${b.title}`).join('、')}`);
    }
    const ts = this.now();
    const item: BoardItem = {
      id: randomUUID(), seq: this.nextSeq(), projectId: project.id, projectName: project.name,
      title: v.title, body: v.body, priority: v.priority, status: 'todo',
      assigneeId: null, assigneeName: '', createdBy: actor, createdAt: ts, updatedAt: ts,
      dependsOn: v.dependsOn.filter(id => this.get(id)), taskIds: [], lastReport: '',
      log: [{ ts, actor, kind: 'created', text: opts.proposal ? `${actorName(actor)}提議` : '發布到白板' }],
      ...(planned ? { plannedAssigneeId: planned.id, plannedAssigneeName: planned.name } : {}),
      ...(typeof v.autoDispatch === 'boolean' ? { autoDispatch: v.autoDispatch } : {}),
      ...(opts.proposal ? { proposal: { by: actor, at: ts } } : {}),
    };
    this.put(item);
    if (!assigneeId) return item;
    try { return this.assign(item.id, assigneeId, actor); } catch (e) {
      // 例如佇列已滿:項目留在待辦,說明為什麼沒派出去
      return this.put(withLog(this.must(item.id), { ts: this.now(), actor, kind: 'status', text: `沒有派出:${(e as Error).message}` }));
    }
  }

  /** 預定承辦節點要是面板上的最上層節點(白板 #135)。 */
  private plannedAgent(agentId: string): AgentInfo {
    const a = this.d.agents().find(x => x.id === agentId && !x.parentId);
    if (!a) throw new Error('找不到預定承辦節點');
    return a;
  }

  /** 修改標題、說明、優先度、前置項目、預定承辦節點、解鎖後自動派出。 */
  update(id: string, patch: unknown, actor: BoardActor = USER): BoardItem {
    const item = this.must(id);
    const x = (patch ?? {}) as Record<string, unknown>;
    const next: Partial<BoardItem> = {};
    if (typeof x.title === 'string') { const t = x.title.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX); if (!t) throw new Error('標題不能是空的'); next.title = t; }
    if (typeof x.body === 'string') next.body = x.body.replace(/\r\n?/g, '\n').trim().slice(0, BODY_MAX);
    if (x.priority !== undefined) next.priority = normalizePriority(x.priority);
    if (Array.isArray(x.dependsOn)) next.dependsOn = [...new Set(x.dependsOn.filter((d): d is string => typeof d === 'string' && d !== id && !!this.get(d)))].slice(0, 20);
    // 預定承辦節點:給 id 就設定,空字串或 null 清掉(白板 #135)
    if (typeof x.plannedAssigneeId === 'string' && x.plannedAssigneeId.trim()) {
      const a = this.plannedAgent(x.plannedAssigneeId.trim());
      next.plannedAssigneeId = a.id; next.plannedAssigneeName = a.name;
    } else if (x.plannedAssigneeId === '' || x.plannedAssigneeId === null) {
      next.plannedAssigneeId = undefined; next.plannedAssigneeName = undefined;
    }
    // 明確存 true / false(白板 #151:沒有值的項目會依白板預設)
    if (typeof x.autoDispatch === 'boolean') next.autoDispatch = x.autoDispatch;
    // 值沒有變的欄位不算修改(例如按目前的優先度、失焦時內容相同)
    for (const k of Object.keys(next) as Array<keyof BoardItem>) if (JSON.stringify(next[k]) === JSON.stringify(item[k])) delete next[k];
    if (!Object.keys(next).length) return item;
    return this.put(withLog(item, { ts: this.now(), actor, kind: 'edited', text: editText(next) }, next));
  }

  /** 還在佇列裡的交辦取消掉(改派、擱置、刪除時)。 */
  private dropQueued(item: BoardItem): Partial<BoardItem> {
    if (item.queued) {
      this.cancelling = true;
      try { this.d.cancelQueued(item.queued.agentId, item.queued.queuedId); } catch { /* 佇列已經送出或節點不在了 */ } finally { this.cancelling = false; }
    }
    return { queued: undefined };
  }

  /** 分派(第一階段由使用者按):排進節點的佇列,節點待命時自動送出。前置項目沒完成時不能派。 */
  assign(id: string, agentId: string, actor: BoardActor = USER, opts: { reject?: string; auto?: { prereqs: BoardItem[] } } = {}): BoardItem {
    const item = this.must(id);
    if (item.status === 'done' && !opts.reject) throw new Error('這個項目已經完成了');
    if (item.status === 'doing' && !this.idleDoing(item)) throw new Error('這個項目正在進行中,等它結束或先擱置再改派');
    if (item.proposal) throw new Error('這個項目還是提議,要先上白板才能派出');
    const blocked = blockedBy(item, this.list());
    if (blocked.length) throw new Error(`要先完成前置項目:${blocked.map(b => `#${b.seq} ${b.title}`).join('、')}`);
    const agent = this.d.agents().find(a => a.id === agentId && !a.parentId);
    if (!agent) throw new Error('找不到這個節點');
    const prompt = dispatchPrompt(item, { reject: opts.reject, prereqs: opts.auto?.prereqs });
    const from: TaskFrom = { id: 'board', name: '白板', board: { itemId: item.id }, project: { id: item.projectId, name: item.projectName } };
    // 先排進新節點,成功了才取消原本還在佇列裡的那一筆:排不進去(佇列已滿等)時項目維持原狀,不會指向已經取消的佇列
    const queuedId = this.d.enqueue(agent.id, prompt, from);
    const cleared = this.dropQueued(item);
    const ts = this.now();
    const next = withLog({ ...item, ...cleared }, { ts, actor, kind: opts.reject ? 'rejected' : 'assigned', text: opts.reject ? `退回給 ${agent.name}:${opts.reject}` : opts.auto ? autoText(agent.name, opts.auto.prereqs) : `分派給 ${agent.name}` },
      { status: 'assigned', assigneeId: agent.id, assigneeName: agent.name, queued: { agentId: agent.id, queuedId }, suggestion: undefined, ...(opts.reject ? { lastReport: `退回意見:${opts.reject}` } : {}) });
    // 承辦節點在休眠:自動喚醒(或寫明為什麼沒喚醒);醒來後佇列裡的這筆交辦自動送出
    let wake: { woke: boolean; text: string } | null = null;
    try { wake = this.d.autoWake?.(agent.id, actor) ?? null; } catch { /* 喚醒失敗不影響派出 */ }
    return this.put(wake ? withLog(next, { ts, actor, kind: 'status', text: wake.text }, wake.woke || opts.reject ? {} : { lastReport: wake.text }) : next);
  }

  /** 驗收:待驗收 → 完成。 */
  accept(id: string, actor: BoardActor = USER): BoardItem {
    const item = this.must(id);
    if (item.status !== 'review') throw new Error(`只有待驗收的項目可以驗收(目前是「${BOARD_STATUS_LABEL[item.status]}」${closedBy(item)})`);
    const done = this.put(withLog(item, { ts: this.now(), actor, kind: 'accepted', text: '驗收完成' }, { status: 'done' }));
    this.queueUnlock(done);
    return done;
  }

  /** 自動派出排成一串依序跑(要查專案成員,是非同步的);驗收本身不等它,也不會因為它丟錯。 */
  private unlocking: Promise<void> = Promise.resolve();
  private queueUnlock(done: BoardItem): void {
    this.unlocking = this.unlocking.then(() => this.unlockDownstream(done)).catch(() => { /* 自動派出失敗不影響驗收 */ });
  }
  /** 等目前排著的自動派出跑完(測試用)。 */
  whenIdle(): Promise<void> { return this.unlocking; }

  /**
   * 前置項目完成(驗收或直接標成完成)之後(白板 #135):這是某個「解鎖後自動派出」項目的最後一個前置項目時,
   * 自動派給它的預定承辦節點。走一般的 assign,所以承辦節點在休眠時一樣會自動喚醒(白板 #128)。
   * 只在共同管理、沒暫停、未達同時進行上限的專案派出,預定承辦節點要還是專案成員;不能派時不派,原因寫進紀錄與最新回報。
   * 被擋下的不會自動重試(之後恢復運作、名額空出來也一樣),要手動派出。紀錄的身分是 AUTO,不是觸發它的人。
   */
  private async unlockDownstream(done: BoardItem): Promise<void> {
    const projects = await this.projects().catch(() => null);
    for (const it of this.list()) {
      if (!this.autoDispatchOf(it) || it.status !== 'todo' || !it.dependsOn.includes(done.id)) continue;
      // 只是依白板預設開啟(沒有明確勾選)的項目,在使用者管理的專案裡安靜略過,不寫「不派」的紀錄
      if (it.autoDispatch === undefined && this.settingsOf(it.projectId).mode !== 'shared') continue;
      const all = this.list();
      if (blockedBy(it, all).length) continue;
      const prereqs = it.dependsOn.map(pid => all.find(x => x.id === pid)).filter((x): x is BoardItem => !!x);
      try {
        const why = this.autoDispatchBlocker(it, projects);
        if (why) { this.noAutoDispatch(it.id, why); continue; }
        this.assign(it.id, it.plannedAssigneeId!, AUTO, { auto: { prereqs } });
      } catch (e) {
        // 例如佇列已滿:不派,原因一樣寫進紀錄
        try { this.noAutoDispatch(it.id, (e as Error).message); } catch { /* 項目可能剛被刪掉 */ }
      }
    }
  }

  /** 自動派出前的檢查;可以派時回傳空字串。 */
  private autoDispatchBlocker(it: BoardItem, projects: BoardProject[] | null): string {
    if (it.proposal) return '這個項目還是提議,要先上白板';
    const s = this.settingsOf(it.projectId);
    if (s.mode !== 'shared') return '專案是使用者管理,只有共同管理的專案會自動派出,請手動派出';
    if (s.paused) return `專案的白板已暫停${s.pauseReason ? `(${s.pauseReason})` : ''}`;
    if (this.activeCount(it.projectId) >= s.limit) return `專案同時進行的項目已達上限 ${s.limit}`;
    if (!it.plannedAssigneeId) return '沒有設定預定承辦節點';
    if (!this.d.agents().some(a => a.id === it.plannedAssigneeId && !a.parentId)) return `預定承辦節點「${it.plannedAssigneeName || it.plannedAssigneeId}」已不在面板上`;
    const project = projects?.find(p => p.id === it.projectId);
    if (!project) return '查不到專案成員,請手動派出';
    if (!project.members.some(m => m.id === it.plannedAssigneeId)) return `預定承辦節點「${it.plannedAssigneeName || it.plannedAssigneeId}」不是這個專案的成員`;
    return '';
  }

  private noAutoDispatch(id: string, why: string): void {
    const cur = this.get(id);
    if (!cur) return;
    const text = `前置項目都完成了,但沒有自動派出:${why}`;
    this.put(withLog(cur, { ts: this.now(), actor: AUTO, kind: 'status', text }, { lastReport: text }));
  }

  /** 總管設定預定承辦節點時比照 chiefAssign:只能是專案成員。 */
  private async ensurePlannedMember(projectId: string, x: Record<string, unknown>): Promise<void> {
    const id = typeof x.plannedAssigneeId === 'string' ? x.plannedAssigneeId.trim() : '';
    if (!id) return;
    const agent = this.plannedAgent(id);
    const project = (await this.projects()).find(p => p.id === projectId);
    if (!project?.members.some(m => m.id === agent.id)) throw new Error(`「${agent.name}」不是這個專案的成員,預定承辦節點只能是成員(使用者可以在白板上把節點加進成員)`);
  }

  /** 退回:意見送回承辦節點(重新排進它的佇列)。 */
  reject(id: string, note: string, actor: BoardActor = USER): BoardItem {
    const item = this.must(id);
    const text = String(note ?? '').trim().slice(0, 2000);
    if (!text) throw new Error('請填寫退回的意見');
    if (item.status !== 'review' && item.status !== 'done') throw new Error('只有待驗收或已完成的項目可以退回');
    if (!item.assigneeId) throw new Error('這個項目沒有承辦節點,請直接分派');
    return this.assign(id, item.assigneeId, actor, { reject: text });
  }

  /** 使用者手動改狀態:擱置、恢復成待辦、直接標成完成,或把進行中、卡住的項目標成待驗收。 */
  setStatus(id: string, status: BoardStatus, actor: BoardActor = USER): BoardItem {
    const item = this.must(id);
    if (status === 'review') return this.markReview(item, actor);
    if (!['todo', 'shelved', 'done'].includes(status)) throw new Error('這個狀態只能由流程自動變更');
    if (item.status === status) return item;
    if (item.status === 'doing' && status !== 'done' && !this.idleDoing(item)) throw new Error('項目正在進行中,請先在節點的對話中斷再改狀態');
    const cleared = this.dropQueued(item);
    const kind = status === 'shelved' ? 'shelved' : status === 'todo' ? 'restored' : 'status';
    const out = this.put(withLog({ ...item, ...cleared }, { ts: this.now(), actor, kind, text: `改成${BOARD_STATUS_LABEL[status]}` }, { status, ...(status === 'todo' ? { assigneeId: null, assigneeName: '' } : {}) }));
    // 直接標成完成也算前置項目完成(blockedBy 只看 status === 'done')
    if (status === 'done') this.queueUnlock(out);
    return out;
  }

  /**
   * 手動標成待驗收(白板 #178):承辦節點沒回報完成(忘了、已經不在了)時,由使用者或總管(共同管理)判斷可以驗收了。
   * 只限進行中或卡住、而且承辦節點的回合已經結束的項目。
   */
  private markReview(item: BoardItem, actor: BoardActor): BoardItem {
    if (item.status === 'review') return item;
    this.checkMarkReview(item);
    const text = `${actorName(actor)}手動標成待驗收`;
    // 承辦節點沒留下任何回報時,卡片上的「回報」寫明是手動標的
    return this.put(withLog(item, { ts: this.now(), actor, kind: 'review', text }, { status: 'review', lastReport: item.lastReport || `${text}(承辦節點沒有回報)` }));
  }

  /** 能不能手動標成待驗收;不行時丟出原因。 */
  private checkMarkReview(item: BoardItem): void {
    if (item.proposal) throw new Error('這個項目還是提議,不能標成待驗收');
    if (item.status !== 'doing' && item.status !== 'stuck') throw new Error(`只有進行中或卡住的項目可以標成待驗收(目前是「${BOARD_STATUS_LABEL[item.status]}」)`);
    if (!item.assigneeId) throw new Error('這個項目沒有承辦節點,請直接標成完成');
    if (this.turnRunning(item)) throw new Error('承辦節點的回合還在執行,等它結束再標成待驗收');
  }

  /** 承辦節點還在跑回合:這個項目最後一個任務沒結束,或承辦節點正在執行(例如使用者在對話裡接著叫它做)。 */
  private turnRunning(item: BoardItem): boolean {
    const lastTask = item.taskIds[item.taskIds.length - 1];
    if (lastTask && this.d.task(lastTask)?.endedAt === null) return true;
    const a = item.assigneeId ? this.d.agents().find(x => x.id === item.assigneeId) : undefined;
    return !!a && RUNNING.has(a.state);
  }

  /** 回合已經結束、只是在等承辦節點回報的進行中項目(白板 #178):沒有回合在跑,可以像卡住的項目一樣擱置、改派或刪除。 */
  private idleDoing(item: BoardItem): boolean {
    return item.status === 'doing' && item.awaitingReport !== undefined && !this.turnRunning(item);
  }

  /**
   * 回合結束後太久沒回報(白板 #178):承辦節點回合結束超過 REPORT_WAIT_MS、還沒用 board_act 回報,而且現在沒在跑回合,
   * 就標記一次並通知(總管走白板通知;使用者管理的專案另外發系統通知)。只通知、不自動追問節點。由 index.ts 定時呼叫。
   */
  checkOverdue(): void {
    const now = this.now();
    const wait = this.d.reportWaitMs ?? REPORT_WAIT_MS;
    const agents = new Map(this.d.agents().map(a => [a.id, a]));
    for (const i of [...this.items.values()]) {
      if (i.deleted || i.status !== 'doing' || i.awaitingReport === undefined || i.reportOverdue !== undefined) continue;
      if (now - i.awaitingReport < wait) continue;
      // 暫停中的專案不通知(總管也收不到);恢復後再檢查
      if (this.settingsOf(i.projectId).paused) continue;
      const a = i.assigneeId ? agents.get(i.assigneeId) : undefined;
      if (a && RUNNING.has(a.state)) continue;
      // 還有工作在進行最多延後到門檻的 STILL_WORKING_MAX 倍(子節點卡住、沒收到結束通知時不會永遠不通知)
      if (now - i.awaitingReport < wait * STILL_WORKING_MAX) {
        try { if (this.d.stillWorking?.(i)) continue; } catch { /* 查不到就照常檢查 */ }
      }
      const mins = Math.round((now - i.awaitingReport) / 60000);
      const who = i.assigneeName || '承辦節點';
      const text = `${who}的回合結束已經 ${mins} 分鐘,還沒回報完成或進度(可能還有背景工作在跑)。可以去問它,或確認做完後手動標成待驗收。`;
      this.put(withLog(i, { ts: now, actor: WATCH, kind: 'status', text }, { reportOverdue: now }));
      if (this.settingsOf(i.projectId).mode !== 'shared') {
        try { this.d.notifyUser?.(`白板 #${i.seq} 等回報`, `「${i.title}」:${text}`); } catch { /* 通知失敗不影響白板 */ }
      }
    }
  }

  /** 刪除:只標記,紀錄保留;佇列裡還沒送出的交辦一併取消。 */
  remove(id: string, actor: BoardActor = USER): void {
    const item = this.must(id);
    if (item.status === 'doing' && !this.idleDoing(item)) throw new Error('項目正在進行中,請先在節點的對話中斷再刪除');
    const cleared = this.dropQueued(item);
    this.put(withLog({ ...item, ...cleared }, { ts: this.now(), actor, kind: 'deleted', text: '刪除' }, { deleted: true }));
  }

  // ---- 第二階段:提議、總管建議、總管與節點的操作(管理模式在這裡檢查) ----

  /** 使用者:提議上白板。 */
  acceptProposal(id: string, actor: BoardActor = USER): BoardItem {
    const item = this.must(id);
    if (!item.proposal) throw new Error('這個項目已經在白板上了');
    return this.put(withLog(item, { ts: this.now(), actor, kind: 'status', text: '上白板' }, { proposal: undefined }));
  }

  /** 使用者:婉拒提議(刪除,紀錄保留)。 */
  declineProposal(id: string, actor: BoardActor = USER): void {
    const item = this.must(id);
    if (!item.proposal) throw new Error('這個項目不是提議');
    this.put(withLog(item, { ts: this.now(), actor, kind: 'deleted', text: '婉拒提議' }, { deleted: true }));
  }

  /** 使用者:照總管的建議派出(agentId 有值時改派給別人)。 */
  dispatchSuggestion(id: string, agentId?: string, actor: BoardActor = USER): BoardItem {
    const item = this.must(id);
    const target = agentId || item.suggestion?.agentId;
    if (!target) throw new Error('沒有總管的建議,請直接指派');
    return this.assign(id, target, actor);
  }

  /** 使用者:略過總管的建議。 */
  skipSuggestion(id: string, actor: BoardActor = USER): BoardItem {
    const item = this.must(id);
    if (!item.suggestion) return item;
    return this.put(withLog(item, { ts: this.now(), actor, kind: 'status', text: `略過總管的建議(${item.suggestion.agentName})` }, { suggestion: undefined }));
  }

  /** 專案暫停時拒絕總管的操作。 */
  private ensureOpen(projectId: string): BoardProjectSettings {
    const s = this.settingsOf(projectId);
    if (s.closed) throw new Error('這個專案已經關閉,要等使用者從白板的「已關閉的專案」叫回');
    if (s.paused) throw new Error(`這個專案的白板已暫停${s.pauseReason ? `(${s.pauseReason})` : ''},要等使用者恢復`);
    return s;
  }

  /** 專案的同時進行數(已指派 + 進行中)。 */
  activeCount(projectId: string): number {
    return this.list().filter(i => i.projectId === projectId && isActive(i)).length;
  }

  /** 這個項目在上次恢復運作之後,被總管派出或退回了幾次(防呆:超過 3 次自動暫停)。 */
  private chiefRedispatches(item: BoardItem): number {
    const since = Number(this.d.getSetting(`board:resumed:${item.projectId}`)) || 0;
    return item.log.filter(l => l.actor.kind === 'chief' && (l.kind === 'assigned' || l.kind === 'rejected') && l.ts > since).length;
  }

  /** 共同管理時總管讓項目重新進入進行名額前的檢查:上限、重派次數(超過就自動暫停)。 */
  private async chiefGate(item: BoardItem, s: BoardProjectSettings): Promise<void> {
    if (!isActive(item) && this.activeCount(item.projectId) >= s.limit) throw new Error(`這個專案同時進行的項目已達上限 ${s.limit},等有項目完成再派`);
    const times = this.chiefRedispatches(item);
    if (times >= 3) {
      await this.autoPause(item.projectId, `項目 #${item.seq}「${item.title}」總管已經派出或退回 ${times} 次`);
      throw new Error(`項目 #${item.seq} 總管已經派出或退回 ${times} 次,已自動暫停這個專案的白板,請使用者決定`);
    }
  }

  /** 自動暫停專案(防呆觸發),原因會顯示在白板上。 */
  private async autoPause(projectId: string, reason: string): Promise<void> {
    await this.setProject(projectId, { paused: true, pauseReason: reason });
  }

  /** 總管新增:共同管理直接上白板;使用者管理變成提議。 */
  async chiefCreate(input: unknown, chief: BoardActor): Promise<BoardItem> {
    const projectId = String(((input ?? {}) as Record<string, unknown>).projectId ?? '');
    const s = this.ensureOpen(projectId);
    const x = { ...((input ?? {}) as Record<string, unknown>) };
    delete x.assigneeId;
    await this.ensurePlannedMember(projectId, x);
    return this.create(x, chief, { proposal: s.mode !== 'shared' });
  }

  /**
   * 其他節點發布待辦(只能發布到自己所屬的專案):兩種管理模式都直接上白板(2026-12-06 使用者裁示);
   * 派給誰仍照管理模式(使用者管理時由使用者或總管的建議決定),所以節點發布時不能同時指派。
   */
  async nodeCreate(input: unknown, node: BoardActor): Promise<BoardItem> {
    if (hasAutoFields((input ?? {}) as Record<string, unknown>)) throw new Error(NODE_NO_AUTO);
    const projectId = String(((input ?? {}) as Record<string, unknown>).projectId ?? '');
    const project = (await this.projects()).find(p => p.id === projectId);
    if (!project || !project.members.some(m => m.id === node.id)) throw new Error('只能發布到自己所屬的專案');
    if (project.paused) throw new Error(`這個專案的白板已暫停${project.pauseReason ? `(${project.pauseReason})` : ''},要等使用者恢復`);
    const x = { ...((input ?? {}) as Record<string, unknown>) };
    delete x.assigneeId;
    return this.create(x, node);
  }

  /**
   * 節點修改自己發布或自己承辦的項目:標題、說明、優先度;自己發布、還沒開工(待辦或卡住)的可以擱置,擱置的可以恢復成待辦。
   * 別人的項目不能動(2026-12-06 使用者裁示)。
   */
  async nodeUpdate(id: string, patch: Record<string, unknown>, node: BoardActor): Promise<BoardItem> {
    if (hasAutoFields(patch)) throw new Error(NODE_NO_AUTO);
    const item = this.must(id);
    const mine = !!node.id && item.createdBy.kind === 'node' && item.createdBy.id === node.id;
    const assigned = !!node.id && item.assigneeId === node.id;
    if (!mine && !assigned) throw new Error('只能修改自己發布或自己承辦的項目');
    // 和發布一樣:要還是這個專案的成員,專案暫停時白板凍結到使用者恢復
    const project = (await this.projects()).find(p => p.id === item.projectId);
    if (!project || !project.members.some(m => m.id === node.id)) throw new Error('你已經不是這個專案的成員,不能修改它的項目');
    if (project.paused) throw new Error(`這個專案的白板已暫停${project.pauseReason ? `(${project.pauseReason})` : ''},要等使用者恢復`);
    // 等待專案資料時項目可能已被刪除或改變,重新取一次
    const cur = this.must(id);
    if (patch.status !== undefined) {
      if (!mine) throw new Error('只有發布這個項目的節點可以擱置或恢復它');
      if (patch.status === 'shelved' && cur.status !== 'todo' && cur.status !== 'stuck') throw new Error('只能擱置還沒開工的項目(待辦或卡住)');
      if (patch.status === 'todo' && cur.status !== 'shelved') throw new Error('只有擱置的項目可以恢復成待辦');
      if (patch.status !== 'shelved' && patch.status !== 'todo') throw new Error('status 只能是 shelved(擱置)或 todo(恢復待辦)');
    }
    let out = this.update(id, { title: patch.title, body: patch.body, priority: patch.priority }, node);
    if (patch.status === 'shelved' || patch.status === 'todo') out = this.setStatus(id, patch.status, node);
    return out;
  }

  /**
   * 總管分派:使用者管理 → 變成「總管建議給 X」,等使用者按派出;共同管理 → 直接派出。
   * 共同管理時檢查同時進行上限;同一筆被派超過 3 次就自動暫停這個專案,請使用者決定。
   */
  async chiefAssign(id: string, agentId: string, reason: string, chief: BoardActor): Promise<BoardItem> {
    const item = this.must(id);
    const s = this.ensureOpen(item.projectId);
    if (item.proposal) throw new Error(s.mode === 'shared' ? '這個項目還是提議:先用 update 的 status=todo 讓它上白板,再分派' : '這個項目還是提議,要等使用者上白板');
    const okStatus = item.status === 'todo' || item.status === 'stuck' || (s.mode === 'shared' && item.status === 'assigned');
    if (!okStatus) throw new Error(`項目是「${BOARD_STATUS_LABEL[item.status]}」,不能分派${item.status === 'review' ? '(待驗收要先驗收或退回)' : ''}`);
    const lastTask = item.taskIds[item.taskIds.length - 1];
    if (item.status === 'stuck' && lastTask && this.d.task(lastTask)?.endedAt === null) throw new Error('原本的回合還在執行(可能只是暫時失聯),等它結束再改派');
    const agent = this.d.agents().find(a => a.id === agentId && !a.parentId);
    if (!agent) throw new Error('找不到這個節點');
    const project = (await this.projects()).find(p => p.id === item.projectId);
    if (!project?.members.some(m => m.id === agent.id)) throw new Error(`「${agent.name}」不是這個專案的成員,只能派給成員(使用者可以在白板上把節點加進成員)`);
    const blocked = blockedBy(item, this.list());
    if (blocked.length) throw new Error(`要先完成前置項目:${blocked.map(b => `#${b.seq} ${b.title}`).join('、')}`);
    const why = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (s.mode !== 'shared') {
      return this.put(withLog(item, { ts: this.now(), actor: chief, kind: 'status', text: `總管建議派給 ${agent.name}${why ? `:${why}` : ''}` },
        { suggestion: { agentId: agent.id, agentName: agent.name, reason: why, by: chief, at: this.now() } }));
    }
    await this.chiefGate(item, s);
    return this.assign(id, agent.id, chief);
  }

  /** 總管驗收(只限共同管理)。 */
  chiefAccept(id: string, chief: BoardActor): BoardItem {
    const item = this.must(id);
    if (this.ensureOpen(item.projectId).mode !== 'shared') throw new Error('使用者管理時由使用者驗收');
    return this.accept(id, chief);
  }

  /** 總管退回(只限共同管理、只限待驗收;使用者已經驗收完成的不能由總管翻回來)。守上限與重派次數。 */
  async chiefReject(id: string, note: string, chief: BoardActor): Promise<BoardItem> {
    const item = this.must(id);
    const s = this.ensureOpen(item.projectId);
    if (s.mode !== 'shared') throw new Error('使用者管理時由使用者退回');
    if (item.status !== 'review') throw new Error('總管只能退回待驗收的項目');
    await this.chiefGate(item, s);
    return this.reject(id, note, chief);
  }

  /** 總管修改內容、預定承辦節點(只能是成員)、自動派出,或改成擱置/待辦(只限共同管理)。 */
  async chiefUpdate(id: string, patch: Record<string, unknown>, chief: BoardActor): Promise<BoardItem> {
    const item = this.must(id);
    if (this.ensureOpen(item.projectId).mode !== 'shared') throw new Error('使用者管理時只能建議,不能改項目');
    if (patch.status !== undefined && patch.status !== 'shelved' && patch.status !== 'todo' && patch.status !== 'review') throw new Error('update 的 status 只能是 shelved(擱置)、todo(恢復待辦)或 review(承辦節點沒回報時手動標成待驗收);完成請用 accept');
    if (patch.status === 'review') {
      // 先確認能標,再改內容(不能標時整筆都不動)
      if (item.status !== 'review') this.checkMarkReview(item);
      if (patch.title !== undefined || patch.body !== undefined || patch.priority !== undefined) this.update(id, { title: patch.title, body: patch.body, priority: patch.priority }, chief);
      return this.markReview(this.must(id), chief);
    }
    if (patch.status !== undefined && item.status === 'doing' && !this.idleDoing(item)) throw new Error('項目正在進行中,不能改狀態');
    // 還是提議的項目(白板 #6):status=todo 就讓它上白板(共同管理時總管可以自己轉正);提議不能擱置
    if (item.proposal && patch.status === 'shelved') throw new Error('這個項目還是提議,不能擱置;用 status=todo 讓它上白板,或請使用者婉拒');
    await this.ensurePlannedMember(item.projectId, patch);
    let out = this.update(id, { title: patch.title, body: patch.body, priority: patch.priority, plannedAssigneeId: patch.plannedAssigneeId, autoDispatch: patch.autoDispatch }, chief);
    if (item.proposal && patch.status === 'todo') return this.acceptProposal(id, chief);
    if (patch.status === 'shelved' || patch.status === 'todo') out = this.setStatus(id, patch.status, chief);
    return out;
  }

  /** 承辦節點回報:進行中補充進度、卡住、完成(變成待驗收;回合結束不會自動變,白板 #178)。只有手上那筆的承辦節點可以回報。 */
  report(id: string, node: BoardActor, status: string, note: string): BoardItem {
    const item = this.must(id);
    if (!node.id || item.assigneeId !== node.id) throw new Error('只有這個項目的承辦節點可以回報');
    const text = String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
    if (!text) throw new Error('請寫回報內容');
    const ts = this.now();
    if (status === 'done') {
      if (item.status !== 'doing' && item.status !== 'stuck') throw new Error('項目要在進行中才能回報完成');
      return this.put(withLog(item, { ts, actor: node, kind: 'review', text }, { status: 'review', lastReport: text }));
    }
    if (status === 'stuck') {
      if (item.status !== 'doing' && item.status !== 'assigned') throw new Error('項目要在進行中才能回報卡住');
      const cleared = item.status === 'assigned' ? this.dropQueued(item) : {};
      return this.put(withLog({ ...item, ...cleared }, { ts, actor: node, kind: 'stuck', text }, { status: 'stuck', lastReport: text }));
    }
    // 回合結束後補充進度:重新開始等回報的計時(還在做,就再等一段時間)
    const waiting = item.status === 'doing' && item.awaitingReport !== undefined ? { awaitingReport: ts, reportOverdue: undefined } : {};
    return this.put(withLog(item, { ts, actor: node, kind: 'reported', text }, { lastReport: text, ...waiting }));
  }

  // ---- core 通知 ----

  /** 額度恢復後的自動接續(白板 #218)能不能接這個項目:項目還在、仍是被這個任務卡住的(沒有被改派、取消、擱置或完成)。 */
  canResume(itemId: string, taskId: string): boolean {
    const item = this.items.get(itemId);
    return !!item && !item.deleted && item.status === 'stuck' && item.taskIds[item.taskIds.length - 1] === taskId && !item.queued;
  }

  /** 帶 from.board 的任務開始:項目變成進行中,清掉佇列記號。 */
  taskStarted(task: TaskInfo): void {
    const itemId = task.from?.board?.itemId;
    const item = itemId ? this.items.get(itemId) : undefined;
    if (!item || item.deleted) return;
    const next = onTaskStart({ ...item, queued: undefined }, task.id, this.now(), { kind: 'node', id: task.agentId, name: task.agentName });
    if (next !== item) this.put(next);
  }

  /** 任務結束:正常結束 → 維持進行中、等承辦節點回報完成(白板 #178);出錯、失聯、中斷 → 卡住。 */
  taskEnded(task: TaskInfo, summary: string | null): void {
    const itemId = task.from?.board?.itemId;
    const item = itemId ? this.items.get(itemId) : undefined;
    if (!item) return;
    const next = onTaskEnd(item, task, summary, this.now(), { kind: 'node', id: task.agentId, name: task.agentName });
    if (next !== item) this.put(next);
  }

  /** 使用者在節點的佇列裡手動取消了白板派出的那一筆:項目退回待辦。 */
  queueCancelled(queuedId: string): void {
    if (this.cancelling) return;
    for (const i of this.items.values()) {
      if (i.deleted || i.queued?.queuedId !== queuedId) continue;
      this.put(withLog(i, { ts: this.now(), actor: USER, kind: 'restored', text: '排隊中的交辦被取消,退回待辦' }, { status: 'todo', assigneeId: null, assigneeName: '', queued: undefined }));
    }
  }

  /** 節點被刪除:它手上還沒開工的項目退回待辦(佇列已經跟著節點一起消失)。 */
  agentRemoved(agentId: string): void {
    for (const i of this.items.values()) {
      if (i.deleted || i.assigneeId !== agentId || i.status !== 'assigned') continue;
      this.put(withLog(i, { ts: this.now(), actor: USER, kind: 'restored', text: '承辦節點已被刪除,退回待辦' }, { status: 'todo', assigneeId: null, assigneeName: '', queued: undefined }));
    }
  }
}

/** 修改紀錄的文字:預定承辦節點與自動派出寫清楚改成什麼(白板 #135),其他欄位只寫「修改了內容」。 */
function editText(next: Partial<BoardItem>): string {
  const parts: string[] = [];
  if ('plannedAssigneeId' in next) parts.push(next.plannedAssigneeId ? `預定承辦節點改成 ${next.plannedAssigneeName}` : '清掉預定承辦節點');
  if ('autoDispatch' in next) parts.push(next.autoDispatch ? '開啟解鎖後自動派出' : '關閉解鎖後自動派出');
  const other = Object.keys(next).some(k => k !== 'plannedAssigneeId' && k !== 'plannedAssigneeName' && k !== 'autoDispatch');
  return [...(other ? ['修改了內容'] : []), ...parts].join(';');
}

/** 自動派出的紀錄文字:標明是自動的,列出解鎖它的前置項目。 */
function autoText(agentName: string, prereqs: BoardItem[]): string {
  return `自動派出給 ${agentName}(解鎖後自動派出:前置項目 ${prereqs.map(p => `#${p.seq}`).join(' ')} 都完成了)`;
}

/** 驗收失敗時說明:已完成的項目是誰、什麼時候結案的(白板 #6)。 */
function closedBy(item: BoardItem): string {
  if (item.status !== 'done') return '';
  const last = [...item.log].reverse().find(l => l.kind === 'accepted' || (l.kind === 'status' && /完成/.test(l.text)));
  if (!last) return '';
  const who = last.actor.kind === 'user' ? '使用者' : last.actor.name || (last.actor.kind === 'chief' ? '總管' : '節點');
  const at = new Date(last.ts).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  return `,已由${who}在 ${at} ${last.kind === 'accepted' ? '驗收' : '標成完成'}`;
}
