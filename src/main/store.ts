import { DatabaseSync } from 'node:sqlite';
import type { AdapterEvent, AgentInfo, AuditEntry, Backend, NexusEvent, QueuedPrompt, TaskInfo } from '../shared/types';
import type { DispatchEntry, MemoryEntry } from '../shared/types';
import type { QuotaBaseline, SpendRow } from '../shared/dashboard';
import type { BoardItem } from '../shared/board';
import type { ScheduleItem } from '../shared/schedule';
import { isReport, REPORT_MAX, type NodeReport } from '../shared/report-line.ts';

/** 一段經歷結束的原因(docs/統計檔v2格式.md)。 */
export type SegmentEndReason = '換對話' | '搬資料夾' | '換後台' | '封存' | '修復';
/** 節點經歷的一段:用過的一個 session(同一個 session 換了工作目錄也算新的一段)。 */
/** 節點別名(2.0 白板 #243):舊 ID 指向現在的 ID。merge 是合併現役側寫時的紀錄(JSON,撤銷時用來還原);沒合併是 null。 */
export interface AliasRow { oldId: string; newId: string; createdAt: number; merge: string | null }

export interface NodeSegment { sessionId: string; backend: Backend; cwd: string; startedAt: number; endedAt: number | null; endReason: SegmentEndReason | null; handoff: string | null }

function parseJson<T>(v: unknown): T | null {
  if (typeof v !== 'string' || !v) return null;
  try { return JSON.parse(v) as T; } catch { return null; }
}

function parseQueue(v: unknown): QueuedPrompt[] {
  const list = parseJson<QueuedPrompt[]>(v);
  return Array.isArray(list) ? list.filter(q => q && typeof q.id === 'string' && typeof q.text === 'string').map(q => ({ ...q, images: Array.isArray(q.images) ? q.images : [] })) : [];
}

/** 事件資料庫。畫面上的一切都是這份資料的呈現,重開後由這裡還原。 */
export class Store {
  private db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        backend TEXT NOT NULL,
        cwd TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        session_id TEXT,
        state TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        removed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_agent ON events (agent_id, seq);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, ended_at INTEGER, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        device_id TEXT NOT NULL,
        device TEXT NOT NULL,
        role TEXT NOT NULL,
        action TEXT NOT NULL,
        agent_id TEXT NOT NULL DEFAULT '',
        agent_name TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        ok INTEGER NOT NULL
      );
      -- 總任務白板的項目(docs/總任務白板規劃.md);刪除只標記,紀錄保留
      CREATE TABLE IF NOT EXISTS board_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
      -- 排程喚醒(白板 #179);已觸發、取消的保留 7 天
      CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
      -- 花費記帳(白板 #138):每段 session 上次看到的累計 token 與金額,接回時當基準
      CREATE TABLE IF NOT EXISTS session_spend (session_id TEXT PRIMARY KEY, tokens REAL, usd REAL, updated_at INTEGER NOT NULL);
      -- 總覽儀表:每天、每個後台、每個節點的花費累計
      CREATE TABLE IF NOT EXISTS spend_daily (
        date TEXT NOT NULL,
        backend TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL DEFAULT '',
        tokens INTEGER NOT NULL DEFAULT 0,
        usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (date, backend, agent_id)
      );
      -- 總覽儀表:各後台每天的每週額度起點(今天的用量 = last − base)
      CREATE TABLE IF NOT EXISTS quota_baseline (
        date TEXT NOT NULL,
        backend TEXT NOT NULL,
        base REAL NOT NULL,
        last REAL NOT NULL,
        resets_at INTEGER,
        warned INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (date, backend)
      );
      -- 總覽儀表:每個任務是哪一天交辦的、最後的狀態;任務面板清除已結束的任務後,今天的統計仍然算得出來
      CREATE TABLE IF NOT EXISTS task_daily (id TEXT PRIMARY KEY, date TEXT NOT NULL, agent_id TEXT NOT NULL, status TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS task_daily_date ON task_daily (date);
      -- 分派紀錄:節點用 ask_node 交辦給其他節點的每一筆(保留 30 天)
      CREATE TABLE IF NOT EXISTS dispatch_log (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS dispatch_log_started ON dispatch_log (started_at);
      -- 記憶庫索引:memory-vault 資料夾裡每個 .md 檔一筆;檔案才是正本,這張表隨時可以由掃描重建
      CREATE TABLE IF NOT EXISTS memory_index (
        path TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        node_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT '',
        subtype TEXT NOT NULL DEFAULT '',
        supersedes TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS memory_project ON memory_index (project_id);
    `);
    // 記憶索引新增 subtype、supersedes 欄位:舊表補欄位後清空,下次掃描時整個重建(索引隨時可由檔案重建)
    const memCols = this.db.prepare('PRAGMA table_info(memory_index)').all() as Array<{ name: string }>;
    if (!memCols.some(c => c.name === 'subtype')) {
      this.db.exec("ALTER TABLE memory_index ADD COLUMN subtype TEXT NOT NULL DEFAULT ''");
      this.db.exec("ALTER TABLE memory_index ADD COLUMN supersedes TEXT NOT NULL DEFAULT ''");
      this.db.exec('DELETE FROM memory_index');
    }
    // 舊版資料庫沒有 character 欄位
    const cols = this.db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'character')) this.db.exec("ALTER TABLE agents ADD COLUMN character TEXT NOT NULL DEFAULT ''");
    if (!cols.some(c => c.name === 'worktree')) this.db.exec('ALTER TABLE agents ADD COLUMN worktree TEXT');
    if (!cols.some(c => c.name === 'spent')) this.db.exec('ALTER TABLE agents ADD COLUMN spent TEXT');
    if (!cols.some(c => c.name === 'model')) this.db.exec("ALTER TABLE agents ADD COLUMN model TEXT NOT NULL DEFAULT ''");
    // 排隊中的指令(JSON 陣列)與佇列暫停原因;舊版資料庫沒有這兩欄,讀出時當作空佇列
    if (!cols.some(c => c.name === 'queue')) this.db.exec('ALTER TABLE agents ADD COLUMN queue TEXT');
    // 任務面板「清除已結束」只是隱藏(cleared = 1),任務紀錄仍保留給節點統計使用
    const taskCols = this.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
    if (!taskCols.some(c => c.name === 'cleared')) this.db.exec('ALTER TABLE tasks ADD COLUMN cleared INTEGER NOT NULL DEFAULT 0');
    if (!cols.some(c => c.name === 'queue_paused')) this.db.exec('ALTER TABLE agents ADD COLUMN queue_paused TEXT');
    // 鎖定休眠(白板 #128):舊版資料庫沒有這欄,讀出時當作沒鎖
    if (!cols.some(c => c.name === 'sleep_lock')) this.db.exec('ALTER TABLE agents ADD COLUMN sleep_lock INTEGER NOT NULL DEFAULT 0');
    // 節點經歷(2.0 白板 #238,docs/統計檔v2格式.md):節點用過的每一段 session(同一段換了工作目錄也算新的一段)。
    // 第一次建表時,用 agents 表補上每個節點目前那一段(開始 = 建立時間;已終止的結束在終止時間、原因「封存」),之後由 recordSegment 維護
    const hadSegments = (this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'node_sessions'").get() as unknown) !== undefined;
    // 建表與回填放在同一個交易:中途失敗就整個重來，不會留下空表而永遠不回填
    this.db.exec('BEGIN');
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS node_sessions (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          agent_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          backend TEXT NOT NULL,
          cwd TEXT NOT NULL DEFAULT '',
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          end_reason TEXT,
          handoff TEXT
        );
        CREATE INDEX IF NOT EXISTS node_sessions_agent ON node_sessions (agent_id, seq);
      `);
      if (!hadSegments) {
        this.db.exec(`INSERT INTO node_sessions (agent_id, session_id, backend, cwd, started_at, ended_at, end_reason)
          SELECT id, session_id, backend, cwd, created_at, removed_at, CASE WHEN removed_at IS NULL THEN NULL ELSE '封存' END
          FROM agents WHERE session_id IS NOT NULL AND session_id <> ''`);
      }
      // 已終止的節點不該有開著的一段(例如退回 1.x 期間終止的節點):結束在終止時間、原因「封存」
      this.db.exec(`UPDATE node_sessions SET ended_at = (SELECT removed_at FROM agents WHERE agents.id = node_sessions.agent_id), end_reason = '封存'
        WHERE ended_at IS NULL AND agent_id IN (SELECT id FROM agents WHERE removed_at IS NOT NULL)`);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    // 節點別名(2.0 白板 #243,docs/統計檔v2格式.md 的 節點別名):舊檔不改寫，由這張表把舊 ID 摺進現在的 ID;撤銷就是刪掉一列
    this.db.exec(`CREATE TABLE IF NOT EXISTS node_aliases (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL, created_at INTEGER NOT NULL, merge TEXT)`);
  }

  /**
   * 記下節點目前所在的那一段:最新一段還開著、而且 session、後台、工作目錄都相同就不動;
   * 否則把開著的那段結束,再開新的一段。結束原因沒指定時依差異判斷:後台不同是「換後台」、session 不同是「換對話」、只有工作目錄不同是「搬資料夾」。
   * 已終止的節點被接回時,最新一段已經結束,直接開新的一段。
   */
  recordSegment(agentId: string, seg: { sessionId: string | null; backend: Backend; cwd: string }, reason?: SegmentEndReason, at = Date.now()): boolean {
    if (!seg.sessionId) return false;
    const open = this.db.prepare('SELECT seq, session_id, backend, cwd FROM node_sessions WHERE agent_id = ? AND ended_at IS NULL ORDER BY seq DESC LIMIT 1').get(agentId) as { seq: number; session_id: string; backend: string; cwd: string } | undefined;
    if (open && open.session_id === seg.sessionId && open.backend === seg.backend && open.cwd === seg.cwd) return false;
    const why: SegmentEndReason = reason ?? (open && open.backend !== seg.backend ? '換後台' : open && open.session_id !== seg.sessionId ? '換對話' : '搬資料夾');
    if (open) this.db.prepare('UPDATE node_sessions SET ended_at = ?, end_reason = ? WHERE seq = ?').run(at, why, open.seq);
    this.db.prepare('INSERT INTO node_sessions (agent_id, session_id, backend, cwd, started_at) VALUES (?, ?, ?, ?, ?)').run(agentId, seg.sessionId, seg.backend, seg.cwd, at);
    return true;
  }

  /** 結束節點開著的那一段(例如終止時，原因「封存」;原地換新對話時是「換對話」並記下交接摘要的路徑);沒有開著的就不動。 */
  closeSegment(agentId: string, reason: SegmentEndReason, at = Date.now(), handoff: string | null = null): void {
    this.db.prepare('UPDATE node_sessions SET ended_at = ?, end_reason = ?, handoff = COALESCE(?, handoff) WHERE agent_id = ? AND ended_at IS NULL').run(at, reason, handoff, agentId);
  }

  /** 別名的每一列(建立時間新的在前)。 */
  aliasRows(): AliasRow[] {
    return (this.db.prepare('SELECT * FROM node_aliases ORDER BY created_at DESC').all() as Array<Record<string, unknown>>)
      .map(r => ({ oldId: String(r.old_id), newId: String(r.new_id), createdAt: Number(r.created_at), merge: (r.merge ?? null) as string | null }));
  }

  /** 別名表:每個舊 ID 指向最終的 ID(跟著鏈走到底;A→B、B→C 時 A 也指向 C)。 */
  loadAliases(): Record<string, string> {
    const edge = new Map(this.aliasRows().map(r => [r.oldId, r.newId]));
    const out: Record<string, string> = {};
    for (const from of edge.keys()) {
      let to = edge.get(from)!;
      const seen = new Set([from]);
      while (edge.has(to) && !seen.has(to)) { seen.add(to); to = edge.get(to)!; }
      if (to !== from) out[from] = to;
    }
    return out;
  }

  /**
   * 新增別名 oldId → newId。不能指向自己、舊 ID 已有別名時要先撤銷、不能形成循環(newId 最後指回 oldId)。
   * 不合規則時丟出說明。
   */
  addAlias(oldId: string, newId: string, at = Date.now()): void {
    if (!oldId || !newId || oldId === newId) throw new Error('舊 ID 和新 ID 不能相同。');
    if (this.aliasRows().some(r => r.oldId === oldId)) throw new Error('這個舊 ID 已經有別名了，要改請先撤銷原本的。');
    const resolved = this.loadAliases();
    if ((resolved[newId] ?? newId) === oldId) throw new Error('這樣會形成循環(新 ID 最後又指回舊 ID)。');
    this.db.prepare('INSERT INTO node_aliases (old_id, new_id, created_at, merge) VALUES (?, ?, ?, NULL)').run(oldId, newId, at);
  }

  /** 撤銷別名:刪掉這一列並回傳它;沒有這個別名回傳 null。 */
  removeAlias(oldId: string): AliasRow | null {
    const row = this.aliasRows().find(r => r.oldId === oldId) ?? null;
    if (row) this.db.prepare('DELETE FROM node_aliases WHERE old_id = ?').run(oldId);
    return row;
  }

  /** 記下(或清掉)合併現役側寫的紀錄。 */
  setAliasMerge(oldId: string, merge: string | null): void {
    this.db.prepare('UPDATE node_aliases SET merge = ? WHERE old_id = ?').run(merge, oldId);
  }

  /** 所有節點的經歷,依節點分組、新的在前。 */
  loadSegments(): Map<string, NodeSegment[]> {
    const rows = this.db.prepare('SELECT * FROM node_sessions ORDER BY seq DESC').all() as Array<Record<string, unknown>>;
    const out = new Map<string, NodeSegment[]>();
    for (const r of rows) {
      const id = String(r.agent_id);
      const list = out.get(id) ?? [];
      list.push({
        sessionId: String(r.session_id), backend: String(r.backend) as Backend, cwd: String(r.cwd ?? ''),
        startedAt: Number(r.started_at), endedAt: r.ended_at === null || r.ended_at === undefined ? null : Number(r.ended_at),
        endReason: (r.end_reason ?? null) as SegmentEndReason | null, handoff: (r.handoff ?? null) as string | null,
      });
      out.set(id, list);
    }
    return out;
  }

  loadAgents(): AgentInfo[] {
    const rows = this.db.prepare('SELECT * FROM agents WHERE removed_at IS NULL ORDER BY created_at').all() as Array<Record<string, unknown>>;
    return rows.map(r => ({
      id: r.id as string,
      name: r.name as string,
      character: (r.character as string | null) ?? '',
      model: (r.model as string | null) ?? '',
      context: null,
      parentId: null,
      backend: r.backend as AgentInfo['backend'],
      cwd: r.cwd as string,
      permissionMode: r.permission_mode as AgentInfo['permissionMode'],
      sessionId: (r.session_id as string | null) ?? null,
      state: r.state as AgentInfo['state'],
      detail: r.detail as string,
      pendingApproval: null,
      pendingQuestion: null,
      worktree: parseJson(r.worktree),
      spent: parseJson(r.spent) ?? { tokens: 0, usd: 0 },
      terminal: false,
      simulated: false,
      createdAt: Number(r.created_at),
      queued: parseQueue(r.queue),
      queuePaused: (r.queue_paused as string | null) ?? null,
      ...(Number(r.sleep_lock) === 1 ? { sleepLock: true } : {}),
    }));
  }

  /** 已終止但還留著 session 的節點,最近終止的排前面。名稱、角色、模型都還在,可以復原。 */
  loadRemovedAgents(): Array<{ agent: AgentInfo; removedAt: number }> {
    const rows = this.db.prepare('SELECT * FROM agents WHERE removed_at IS NOT NULL AND session_id IS NOT NULL ORDER BY removed_at DESC LIMIT 200').all() as Array<Record<string, unknown>>;
    return rows.map(r => ({
      removedAt: Number(r.removed_at),
      agent: {
        id: r.id as string,
        name: r.name as string,
        character: (r.character as string | null) ?? '',
        model: (r.model as string | null) ?? '',
        context: null,
        parentId: null,
        backend: r.backend as AgentInfo['backend'],
        cwd: r.cwd as string,
        permissionMode: r.permission_mode as AgentInfo['permissionMode'],
        sessionId: r.session_id as string,
        state: 'sleeping',
        detail: '',
        pendingApproval: null,
      pendingQuestion: null,
      worktree: parseJson(r.worktree),
      spent: parseJson(r.spent) ?? { tokens: 0, usd: 0 },
      terminal: false,
        simulated: false,
        createdAt: Number(r.created_at),
        queued: [],
        queuePaused: null,
      },
    }));
  }

  updateAgentMeta(a: AgentInfo): void {
    this.db.prepare('UPDATE agents SET name = ?, character = ?, model = ?, permission_mode = ?, sleep_lock = ? WHERE id = ?').run(a.name, a.character, a.model, a.permissionMode, a.sleepLock ? 1 : 0, a.id);
  }

  /**
   * 延續已終止的節點(2.0 白板 #240):沿用同一筆紀錄,換上新的設定、清掉 session(之後開新的對話)。
   * 建立時間保留(節點的生日);只對已終止的節點有效,回傳有沒有改到。
   */
  reviveAgent(a: AgentInfo): boolean {
    const r = this.db.prepare('UPDATE agents SET removed_at = NULL, name = ?, character = ?, model = ?, worktree = ?, backend = ?, cwd = ?, permission_mode = ?, session_id = NULL, state = ?, detail = ?, queue_paused = NULL, sleep_lock = 0 WHERE id = ? AND removed_at IS NOT NULL')
      .run(a.name, a.character, a.model, a.worktree ? JSON.stringify(a.worktree) : null, a.backend, a.cwd, a.permissionMode, a.state, a.detail, a.id);
    return Number(r.changes) > 0;
  }

  restoreAgent(id: string, name: string): void {
    this.db.prepare('UPDATE agents SET removed_at = NULL, name = ? WHERE id = ?').run(name, id);
  }

  firstUserMessage(agentId: string): string {
    const rows = this.db.prepare("SELECT payload FROM events WHERE agent_id = ? AND type = 'message' ORDER BY seq LIMIT 6").all(agentId) as Array<{ payload: string }>;
    for (const r of rows) {
      try { const p = JSON.parse(r.payload); if (p.role === 'user') return String(p.text); } catch { /* 略過壞掉的紀錄 */ }
    }
    return '';
  }

  insertAgent(a: AgentInfo): void {
    this.db.prepare('INSERT INTO agents (id, name, character, model, worktree, backend, cwd, permission_mode, session_id, state, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.id, a.name, a.character, a.model, a.worktree ? JSON.stringify(a.worktree) : null, a.backend, a.cwd, a.permissionMode, a.sessionId, a.state, a.detail, a.createdAt);
  }

  updateAgent(a: AgentInfo): void {
    this.db.prepare('UPDATE agents SET session_id = ?, state = ?, detail = ?, spent = ? WHERE id = ?').run(a.sessionId, a.state, a.detail, JSON.stringify(a.spent), a.id);
  }

  /** 轉移工作區:更新節點的工作目錄與獨立工作區資訊。 */
  updateAgentPlace(a: AgentInfo): void {
    this.db.prepare('UPDATE agents SET cwd = ?, worktree = ? WHERE id = ?').run(a.cwd, a.worktree ? JSON.stringify(a.worktree) : null, a.id);
  }

  updateQueue(a: AgentInfo): void {
    this.db.prepare('UPDATE agents SET queue = ?, queue_paused = ? WHERE id = ?').run(a.queued.length ? JSON.stringify(a.queued) : null, a.queuePaused, a.id);
  }

  markRemoved(id: string): void {
    this.db.prepare('UPDATE agents SET removed_at = ? WHERE id = ?').run(Date.now(), id);
  }

  appendEvent(agentId: string, e: AdapterEvent): NexusEvent {
    const ts = Date.now();
    const res = this.db.prepare('INSERT INTO events (agent_id, ts, type, payload) VALUES (?, ?, ?, ?)').run(agentId, ts, e.type, JSON.stringify(e));
    return { ...e, seq: Number(res.lastInsertRowid), agentId, ts };
  }

  /**
   * 分支對話用:把一個節點到目前為止的對話相關事件(訊息、工具、授權、提問、說明、錯誤)複製給另一個節點。
   * 狀態、session、用量、計畫、子代理事件不複製,以免影響新節點的狀態與任務。保留原本的時間,回傳複製的筆數。
   */
  copyConversation(fromId: string, toId: string): number {
    const res = this.db.prepare(`INSERT INTO events (agent_id, ts, type, payload) SELECT ?, ts, type, payload FROM events
      WHERE agent_id = ? AND type IN ('message', 'tool', 'approval_request', 'approval_resolved', 'question', 'question_resolved', 'note', 'error') ORDER BY seq`).run(toId, fromId);
    return Number(res.changes);
  }

  recentEvents(limit: number): NexusEvent[] {
    const rows = this.db.prepare('SELECT seq, agent_id, ts, payload FROM events ORDER BY seq DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.reverse().map(r => ({
      ...(JSON.parse(r.payload as string) as AdapterEvent),
      seq: Number(r.seq),
      agentId: r.agent_id as string,
      ts: Number(r.ts),
    }));
  }

  /** 節點最近一次有內容的回覆(太長的只留開頭)。 */
  lastReply(agentId: string): NodeReport | null {
    const rows = this.db.prepare("SELECT seq, ts, payload FROM events WHERE agent_id = ? AND type = 'message' ORDER BY seq DESC LIMIT 20").all(agentId) as Array<{ seq: number; ts: number; payload: string }>;
    for (const r of rows) {
      try { const p = JSON.parse(r.payload); if (p.role === 'agent' && isReport(String(p.text))) return { seq: Number(r.seq), ts: Number(r.ts), text: String(p.text).slice(0, REPORT_MAX) }; } catch { /* 略過壞掉的紀錄 */ }
    }
    return null;
  }

  agentEvents(agentId: string, limit: number): NexusEvent[] {
    const rows = this.db.prepare('SELECT seq, agent_id, ts, payload FROM events WHERE agent_id = ? ORDER BY seq DESC LIMIT ?').all(agentId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map(r => ({
      ...(JSON.parse(r.payload as string) as AdapterEvent),
      seq: Number(r.seq),
      agentId: r.agent_id as string,
      ts: Number(r.ts),
    }));
  }

  saveBoardItem(item: BoardItem): void {
    this.db.prepare('INSERT INTO board_items (id, project_id, updated_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, updated_at = excluded.updated_at, data = excluded.data')
      .run(item.id, item.projectId, item.updatedAt, JSON.stringify(item));
  }

  saveSchedule(s: ScheduleItem): void {
    this.db.prepare('INSERT INTO schedules (id, updated_at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data').run(s.id, s.updatedAt, JSON.stringify(s));
  }

  deleteSchedule(id: string): void {
    this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
  }

  loadSchedules(): ScheduleItem[] {
    const rows = this.db.prepare('SELECT data FROM schedules ORDER BY updated_at').all() as Array<{ data: string }>;
    const out: ScheduleItem[] = [];
    for (const r of rows) { try { out.push(JSON.parse(r.data) as ScheduleItem); } catch { /* 存壞的略過 */ } }
    return out;
  }

  loadBoardItems(): BoardItem[] {
    const rows = this.db.prepare('SELECT data FROM board_items ORDER BY updated_at').all() as Array<{ data: string }>;
    const out: BoardItem[] = [];
    for (const r of rows) { try { out.push(JSON.parse(r.data) as BoardItem); } catch { /* 存壞的略過 */ } }
    return out;
  }

  saveTask(t: TaskInfo): void {
    this.db.prepare('INSERT INTO tasks (id, started_at, ended_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ended_at = excluded.ended_at, data = excluded.data')
      .run(t.id, t.startedAt, t.endedAt, JSON.stringify(t));
  }

  loadTasks(limit: number): TaskInfo[] {
    const rows = this.db.prepare('SELECT data FROM tasks WHERE cleared = 0 ORDER BY started_at DESC LIMIT ?').all(limit) as Array<{ data: string }>;
    return rows.reverse().map(r => JSON.parse(r.data) as TaskInfo);
  }

  /** 任務面板「清除已結束」:只隱藏,不刪除,節點統計還要用。 */
  deleteFinishedTasks(): void {
    this.db.exec('UPDATE tasks SET cleared = 1 WHERE ended_at IS NOT NULL');
  }

  /** 節點統計用:包含被清除的任務,只取 since 之後交辦的(最多 limit 筆,新的優先)。 */
  loadTasksForStats(since: number, limit = 5000): TaskInfo[] {
    const rows = this.db.prepare('SELECT data FROM tasks WHERE started_at >= ? ORDER BY started_at DESC LIMIT ?').all(since, limit) as Array<{ data: string }>;
    return rows.map(r => JSON.parse(r.data) as TaskInfo);
  }

  /** 超過這個時間的任務紀錄直接刪掉(統計只看近期)。 */
  pruneTasks(before: number): void {
    this.db.prepare('DELETE FROM tasks WHERE started_at < ? AND ended_at IS NOT NULL').run(before);
  }

  memoryAll(): MemoryEntry[] {
    const rows = this.db.prepare('SELECT * FROM memory_index ORDER BY path').all() as Array<Record<string, unknown>>;
    return rows.map(r => ({
      path: String(r.path), kind: String(r.kind) as MemoryEntry['kind'], scope: String(r.scope) as MemoryEntry['scope'], projectId: String(r.project_id), nodeId: String(r.node_id),
      title: String(r.title), updatedAt: Number(r.updated_at), mtime: Number(r.mtime), size: Number(r.size), status: String(r.status),
      subtype: String(r.subtype ?? ''), supersedes: String(r.supersedes ?? ''),
    }));
  }

  memoryPut(e: MemoryEntry): void {
    this.db.prepare(`INSERT INTO memory_index (path, kind, scope, project_id, node_id, title, updated_at, mtime, size, status, subtype, supersedes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET kind = excluded.kind, scope = excluded.scope, project_id = excluded.project_id, node_id = excluded.node_id, title = excluded.title,
        updated_at = excluded.updated_at, mtime = excluded.mtime, size = excluded.size, status = excluded.status, subtype = excluded.subtype, supersedes = excluded.supersedes`)
      .run(e.path, e.kind, e.scope, e.projectId, e.nodeId, e.title, e.updatedAt, e.mtime, e.size, e.status, e.subtype, e.supersedes);
  }

  memoryDelete(path: string): void {
    this.db.prepare('DELETE FROM memory_index WHERE path = ?').run(path);
  }

  /** 這段 session 上次看到的累計值(白板 #138);沒有紀錄是 null。 */
  sessionSpend(sessionId: string): { tokens?: number; usd?: number } | null {
    const r = this.db.prepare('SELECT tokens, usd FROM session_spend WHERE session_id = ?').get(sessionId) as { tokens: number | null; usd: number | null } | undefined;
    if (!r) return null;
    return { ...(r.tokens !== null ? { tokens: r.tokens } : {}), ...(r.usd !== null ? { usd: r.usd } : {}) };
  }

  /** 記下這段 session 最新的累計值;只更新有給的項目。 */
  setSessionSpend(sessionId: string, v: { tokens?: number; usd?: number }): void {
    this.db.prepare(`INSERT INTO session_spend (session_id, tokens, usd, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET tokens = COALESCE(excluded.tokens, tokens), usd = COALESCE(excluded.usd, usd), updated_at = excluded.updated_at`)
      .run(sessionId, v.tokens ?? null, v.usd ?? null, Date.now());
  }

  /** 把一筆花費加進當天的累計(同一天、同一個後台、同一個節點一筆);節點名稱記最新的。 */
  addSpend(date: string, backend: Backend, agentId: string, agentName: string, tokens: number, usd: number): void {
    this.db.prepare(`INSERT INTO spend_daily (date, backend, agent_id, agent_name, tokens, usd) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(date, backend, agent_id) DO UPDATE SET tokens = tokens + excluded.tokens, usd = usd + excluded.usd, agent_name = excluded.agent_name`)
      .run(date, backend, agentId, agentName, Math.max(0, Math.round(tokens)), Math.max(0, usd));
  }

  /** from(含)之後每天的花費,依日期排序。 */
  spendSince(from: string): SpendRow[] {
    const rows = this.db.prepare('SELECT * FROM spend_daily WHERE date >= ? ORDER BY date, backend, agent_id').all(from) as Array<Record<string, unknown>>;
    return rows.map(r => ({ date: String(r.date), backend: r.backend as Backend, agentId: String(r.agent_id), agentName: String(r.agent_name), tokens: Number(r.tokens), usd: Number(r.usd) }));
  }

  /** 某個後台最近一天的額度起點紀錄;還沒有任何紀錄時是 null。 */
  latestBaseline(backend: Backend): QuotaBaseline | null {
    const r = this.db.prepare('SELECT * FROM quota_baseline WHERE backend = ? ORDER BY date DESC LIMIT 1').get(backend) as Record<string, unknown> | undefined;
    if (!r) return null;
    return { date: String(r.date), backend, base: Number(r.base), last: Number(r.last), resetsAt: r.resets_at === null ? null : Number(r.resets_at), warned: Number(r.warned) === 1 };
  }

  saveBaseline(b: QuotaBaseline): void {
    this.db.prepare(`INSERT INTO quota_baseline (date, backend, base, last, resets_at, warned) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(date, backend) DO UPDATE SET base = excluded.base, last = excluded.last, resets_at = excluded.resets_at, warned = excluded.warned`)
      .run(b.date, b.backend, b.base, b.last, b.resetsAt, b.warned ? 1 : 0);
  }

  /** 記下任務是哪一天交辦的與目前的狀態(任務每次更新都會呼叫;日期以第一次記下的為準)。 */
  recordTask(id: string, date: string, agentId: string, status: string): void {
    this.db.prepare('INSERT INTO task_daily (id, date, agent_id, status) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status').run(id, date, agentId, status);
  }

  /** 某一天交辦的任務(節點與狀態)。 */
  tasksOn(date: string): Array<{ agentId: string; status: string }> {
    const rows = this.db.prepare('SELECT agent_id, status FROM task_daily WHERE date = ?').all(date) as Array<Record<string, unknown>>;
    return rows.map(r => ({ agentId: String(r.agent_id), status: String(r.status) }));
  }

  /** 儀表的每日紀錄只保留一段時間(before 之前的日期刪掉)。 */
  pruneDaily(before: string): void {
    this.db.prepare('DELETE FROM spend_daily WHERE date < ?').run(before);
    this.db.prepare('DELETE FROM quota_baseline WHERE date < ?').run(before);
    this.db.prepare('DELETE FROM task_daily WHERE date < ?').run(before);
  }

  saveDispatch(d: DispatchEntry): void {
    this.db.prepare('INSERT INTO dispatch_log (id, started_at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data').run(d.id, d.startedAt, JSON.stringify(d));
  }

  /** 最近的分派紀錄,新的在前。 */
  loadDispatches(limit: number): DispatchEntry[] {
    const rows = this.db.prepare('SELECT data FROM dispatch_log ORDER BY started_at DESC, id DESC LIMIT ?').all(limit) as Array<{ data: string }>;
    return rows.map(r => parseJson<DispatchEntry>(r.data)).filter((d): d is DispatchEntry => !!d && typeof d.id === 'string');
  }

  pruneDispatches(before: number): void {
    this.db.prepare('DELETE FROM dispatch_log WHERE started_at < ?').run(before);
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  agentEventsBetween(agentId: string, from: number, to: number): NexusEvent[] {
    const rows = this.db.prepare('SELECT seq, agent_id, ts, payload FROM events WHERE agent_id = ? AND ts >= ? AND ts <= ? ORDER BY seq').all(agentId, from, to) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      ...(JSON.parse(r.payload as string) as AdapterEvent),
      seq: Number(r.seq),
      agentId: r.agent_id as string,
      ts: Number(r.ts),
    }));
  }

  /** 遠端裝置的操作紀錄。 */
  addAudit(e: Omit<AuditEntry, 'id'>): void {
    this.db.prepare('INSERT INTO audit (ts, device_id, device, role, action, agent_id, agent_name, detail, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(e.ts, e.deviceId, e.device, e.role, e.action, e.agentId, e.agentName, e.detail, e.ok ? 1 : 0);
  }

  listAudit(limit: number): AuditEntry[] {
    const rows = this.db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      id: Number(r.id), ts: Number(r.ts), deviceId: String(r.device_id), device: String(r.device), role: String(r.role) as AuditEntry['role'],
      action: String(r.action), agentId: String(r.agent_id), agentName: String(r.agent_name), detail: String(r.detail), ok: Number(r.ok) === 1,
    }));
  }

  /** 操作紀錄只保留一段時間。 */
  pruneAudit(before: number): void {
    this.db.prepare('DELETE FROM audit WHERE ts < ?').run(before);
  }

  close(): void {
    this.db.close();
  }
}
