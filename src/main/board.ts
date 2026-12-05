import { randomUUID } from 'node:crypto';
import type { AgentInfo, TaskFrom, TaskInfo, Update } from '../shared/types';
import {
  BOARD_STATUS_LABEL, DEFAULT_PROJECT, blockedBy, dispatchPrompt, normalizeCreate, normalizePriority, normalizeProject, onTaskEnd, onTaskStart, withLog,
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
  now?(): number;
}

const USER: BoardActor = { kind: 'user', name: '使用者' };

export class BoardService {
  private items = new Map<string, BoardItem>();
  /** 白板自己取消佇列時為 true:core 的取消通知是白板自己造成的,不要再處理一次。 */
  private cancelling = false;

  /** 依賴(公開唯讀,測試重建服務時沿用)。不用建構子參數屬性:單元測試用 Node 直接載入 .ts,不支援那種寫法。 */
  readonly d: BoardDeps;

  constructor(d: BoardDeps) {
    this.d = d;
    for (const i of d.load()) this.items.set(i.id, i);
  }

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
    this.items.set(item.id, item);
    this.d.save(item);
    this.d.broadcast({ board: item });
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
    const next = normalizeProject({ ...this.settingsOf(projectId), ...(patch ?? {}) });
    this.d.setSetting(`board:project:${projectId}`, JSON.stringify(next));
    const projects = await this.projects();
    this.d.broadcast({ boardProjects: projects });
    return projects;
  }

  async create(input: unknown, actor: BoardActor = USER): Promise<BoardItem> {
    const x = (input ?? {}) as Record<string, unknown>;
    const projectId = typeof x.projectId === 'string' ? x.projectId : '';
    const project = (await this.projects()).find(p => p.id === projectId);
    if (!project) throw new Error('請選擇白板上的專案');
    const v = normalizeCreate(input);
    const assigneeId = typeof x.assigneeId === 'string' ? x.assigneeId : '';
    // 要同時分派時先檢查,免得項目建好了才分派失敗(使用者重試會建出重複的項目)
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
      log: [{ ts, actor, kind: 'created', text: '發布到白板' }],
    };
    this.put(item);
    if (!assigneeId) return item;
    try { return this.assign(item.id, assigneeId, actor); } catch (e) {
      // 例如佇列已滿:項目留在待辦,說明為什麼沒派出去
      return this.put(withLog(this.must(item.id), { ts: this.now(), actor, kind: 'status', text: `沒有派出:${(e as Error).message}` }));
    }
  }

  /** 修改標題、說明、優先度、前置項目。 */
  update(id: string, patch: unknown, actor: BoardActor = USER): BoardItem {
    const item = this.must(id);
    const x = (patch ?? {}) as Record<string, unknown>;
    const next: Partial<BoardItem> = {};
    if (typeof x.title === 'string') { const t = x.title.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX); if (!t) throw new Error('標題不能是空的'); next.title = t; }
    if (typeof x.body === 'string') next.body = x.body.replace(/\r\n?/g, '\n').trim().slice(0, BODY_MAX);
    if (x.priority !== undefined) next.priority = normalizePriority(x.priority);
    if (Array.isArray(x.dependsOn)) next.dependsOn = [...new Set(x.dependsOn.filter((d): d is string => typeof d === 'string' && d !== id && !!this.get(d)))].slice(0, 20);
    // 值沒有變的欄位不算修改(例如按目前的優先度、失焦時內容相同)
    for (const k of Object.keys(next) as Array<keyof BoardItem>) if (JSON.stringify(next[k]) === JSON.stringify(item[k])) delete next[k];
    if (!Object.keys(next).length) return item;
    return this.put(withLog(item, { ts: this.now(), actor, kind: 'edited', text: '修改了內容' }, next));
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
  assign(id: string, agentId: string, actor: BoardActor = USER, opts: { reject?: string } = {}): BoardItem {
    const item = this.must(id);
    if (item.status === 'done' && !opts.reject) throw new Error('這個項目已經完成了');
    if (item.status === 'doing') throw new Error('這個項目正在進行中,等它結束或先擱置再改派');
    const blocked = blockedBy(item, this.list());
    if (blocked.length) throw new Error(`要先完成前置項目:${blocked.map(b => `#${b.seq} ${b.title}`).join('、')}`);
    const agent = this.d.agents().find(a => a.id === agentId && !a.parentId);
    if (!agent) throw new Error('找不到這個節點');
    const prompt = dispatchPrompt(item, opts);
    const from: TaskFrom = { id: 'board', name: '白板', board: { itemId: item.id }, project: { id: item.projectId, name: item.projectName } };
    // 先排進新節點,成功了才取消原本還在佇列裡的那一筆:排不進去(佇列已滿等)時項目維持原狀,不會指向已經取消的佇列
    const queuedId = this.d.enqueue(agent.id, prompt, from);
    const cleared = this.dropQueued(item);
    const ts = this.now();
    return this.put(withLog({ ...item, ...cleared }, { ts, actor, kind: opts.reject ? 'rejected' : 'assigned', text: opts.reject ? `退回給 ${agent.name}:${opts.reject}` : `分派給 ${agent.name}` },
      { status: 'assigned', assigneeId: agent.id, assigneeName: agent.name, queued: { agentId: agent.id, queuedId }, ...(opts.reject ? { lastReport: `退回意見:${opts.reject}` } : {}) }));
  }

  /** 驗收:待驗收 → 完成。 */
  accept(id: string, actor: BoardActor = USER): BoardItem {
    const item = this.must(id);
    if (item.status !== 'review') throw new Error('只有待驗收的項目可以驗收');
    return this.put(withLog(item, { ts: this.now(), actor, kind: 'accepted', text: '驗收完成' }, { status: 'done' }));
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

  /** 使用者手動改狀態:擱置、恢復成待辦、直接標成完成。 */
  setStatus(id: string, status: BoardStatus, actor: BoardActor = USER): BoardItem {
    const item = this.must(id);
    if (!['todo', 'shelved', 'done'].includes(status)) throw new Error('這個狀態只能由流程自動變更');
    if (item.status === status) return item;
    if (item.status === 'doing' && status !== 'done') throw new Error('項目正在進行中,請先在節點的對話中斷再改狀態');
    const cleared = this.dropQueued(item);
    const kind = status === 'shelved' ? 'shelved' : status === 'todo' ? 'restored' : 'status';
    return this.put(withLog({ ...item, ...cleared }, { ts: this.now(), actor, kind, text: `改成${BOARD_STATUS_LABEL[status]}` }, { status, ...(status === 'todo' ? { assigneeId: null, assigneeName: '' } : {}) }));
  }

  /** 刪除:只標記,紀錄保留;佇列裡還沒送出的交辦一併取消。 */
  remove(id: string, actor: BoardActor = USER): void {
    const item = this.must(id);
    if (item.status === 'doing') throw new Error('項目正在進行中,請先在節點的對話中斷再刪除');
    const cleared = this.dropQueued(item);
    this.put(withLog({ ...item, ...cleared }, { ts: this.now(), actor, kind: 'deleted', text: '刪除' }, { deleted: true }));
  }

  // ---- core 通知 ----

  /** 帶 from.board 的任務開始:項目變成進行中,清掉佇列記號。 */
  taskStarted(task: TaskInfo): void {
    const itemId = task.from?.board?.itemId;
    const item = itemId ? this.items.get(itemId) : undefined;
    if (!item || item.deleted) return;
    const next = onTaskStart({ ...item, queued: undefined }, task.id, this.now(), { kind: 'node', id: task.agentId, name: task.agentName });
    if (next !== item) this.put(next);
  }

  /** 任務結束:正常完成 → 待驗收(附回覆摘要);出錯、失聯、中斷 → 卡住。 */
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
