import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Backend, DispatchEntry, MemoryEntry, TaskInfo } from '../shared/types';
import { BACKEND_ID_RE, isBuiltinBackend, backendInfos, backendTable, type BackendInfo } from '../shared/backends.ts';
import { computeNodeStats, isWorkTask } from '../shared/node-stats.ts';
import { parseFrontMatter } from './memory-vault.ts';
import type { CharacterImages } from './vault-images.ts';
import { wasChief, type ChiefTerm } from './chief-tenure.ts';
import { canResume, canWake } from './wake.ts';

/**
 * .nexus-stats.json:寫在記憶庫根目錄、給記憶庫管理 app 讀的節點統計(設計見 docs/記憶設計討論.md「第二輪定案」10、11)。
 * 這個檔案不依賴 Electron:建構內容(buildVaultStats)是純函式,寫檔(atomicWriteJson)與限頻(StatsWriter)可以用假的時鐘與檔案系統測試。
 * 檔案格式:鍵名都是中文;時間用 ISO 字串(UTC);路徑都是絕對路徑或 null。內容見 buildVaultStats。
 */
export const STATS_FILE = '.nexus-stats.json';
export const STATS_MIN_INTERVAL_MS = 5000;
export const COLLAB_DAYS = 30;
/** 每個節點的「專案任務數」只算這麼多天內的任務(主星系判定用)。 */
export const PROJECT_TASK_DAYS = 90;
const DAY = 24 * 3600 * 1000;

export interface MeetingRecord {
  id: string; startedAt: number; endedAt: number; /** 主持人加參與者的節點 id。 */ ids: string[];
  /** 召開時主持人是不是總管(記錄當下決定);舊紀錄沒有這個欄位。 */ chiefHost?: boolean;
}
export interface NodeLite { id: string; name: string; character: string; backend: Backend | null; sessionId: string | null; cwd: string }
/** 從封存檔讀回來的資料(節點已經不在資料庫、或資料庫的任務紀錄已被清掉時的來源)。 */
export interface ArchiveInfo {
  nodeId: string; name: string; character: string; backend: Backend | null; sessionId: string | null; cwd: string;
  tasks: number; done: number; completionRate: number | null; accepted: number; rejected: number; cases: number;
  /** 圖像快照的絕對路徑;沒有就是 null。 */
  avatar: string | null; portrait: string | null; at: number;
  /** 封存檔的 專案ID / 專案 清單(2026-11-22 起才有;同序同長度、ID 是路徑形式的才收)。舊封存檔是空清單。 */
  projects?: Array<{ id: string; name: string }>;
}
export interface StatsInput {
  now: number;
  portraitsDir: string;
  live: Array<NodeLite & { state: string }>;
  removed: NodeLite[];
  archives: ArchiveInfo[];
  tasks: TaskInfo[];
  cases: MemoryEntry[];
  dispatches: DispatchEntry[];
  meetings: MeetingRecord[];
  /** CLI 自己紀錄裡的 session(`<後台>:<sessionId>`);還沒查到或查不了是 null。 */
  cliSessions: Set<string> | null;
  dirExists(p: string): boolean;
  images(character: string): CharacterImages;
  /** 現任總管;沒有是 null。 */
  chiefId?: string | null;
  /** 總管任期(見 chief-tenure.ts)。 */
  chiefTerms?: ChiefTerm[];
  /** 專案根目錄是 git 版本庫還是一般資料夾;任務沒記下時才會問(路徑不存在算資料夾)。 */
  projectKind?(id: string): 'git' | '資料夾';
  /** 節點的對話存點(說明檔讀得到的,新的在前);沒提供時每個節點都是空清單。見 session-savepoint.ts。 */
  savepoints?(nodeId: string): SavepointSummary[];
  /** 工具資料夾裡還有沒有這段對話的主檔(Claude、Codex 的 jsonl,Antigravity 的 .db);沒提供時不檢查(舊行為)。 */
  sessionFileExists?(backend: Backend, sessionId: string): boolean;
  /** 已終止節點的獨立工作區被刪掉、但能在原位置重建(接回時先問再重建);沒提供時不算。 */
  rebuildable?(nodeId: string): boolean;
  /** 節點的經歷(新的在前,見 store.ts 的 node_sessions);沒提供時每個節點都是空清單。 */
  segments?(nodeId: string): StatsSegment[];
  /** 工作目錄所屬的專案ID;還算不出來是 null。 */
  projectIdOf?(cwd: string): string | null;
  /** 節點別名:舊 ID → 現在的 ID(2.0 白板 #243 之後才會有);沒提供是空的。 */
  aliases?: Record<string, string>;
  /** 後台表要列的後台(白板 #249);沒提供時用目前登記的全部後台。 */
  backends?: BackendInfo[];
}

/** 經歷的一段(和 store.ts 的 NodeSegment 同形)。 */
export interface StatsSegment { sessionId: string; backend: Backend; cwd: string; startedAt: number; endedAt: number | null; endReason: string | null; handoff: string | null }

/** 統計檔格式版本(docs/統計檔v2格式.md)。只新增欄位、不改舊欄位,舊版的記憶庫管理 app 照樣讀得懂。 */
export const STATS_FORMAT_VERSION = 2;

/** 統計檔用的存點摘要(來自存點.json)。path 相對記憶庫根目錄。 */
export interface SavepointSummary { path: string; time: string; backend: Backend; size: number; sessionId: string; /** 已知損壞(白板 #244:主控台驗過 sha256 確定損壞才標;沒驗過或讀不到不算)。 */ damaged?: boolean }

/** 專案ID 是不是主控台產生的路徑形式(正規化後:磁碟代號 c:/…、或 / 開頭,含 //server/share);名稱形式的不是。 */
export const isProjectPath = (id: string | null | undefined): id is string => !!id && /^(?:[a-zA-Z]:\/|\/)/.test(id);

const round2 = (r: number | null): number | null => (r === null ? null : Math.round(r * 100) / 100);

/**
 * 組出 .nexus-stats.json 的內容。
 * - 節點:面板上的(線上或休眠)、已終止還留著 session 的、只剩封存檔的;同一個節點ID 以前面的為準。
 *   統計用任務紀錄(排除封存與判例請求);任務紀錄已被清掉的封存節點改用封存檔裡的數字。專案是做過的專案名稱(最近的在前)。
 * - session.CLI有紀錄:session 出現在後台自己的紀錄清單裡;清單還沒查到時是 null。可接回(點喚醒會有結果):不在面板上、在主控台資料庫的已終止節點清單裡、有 sessionId、工作目錄還在(wake.ts 的 canResume;只存在於封存檔的節點不算),
 *   而且工具資料夾裡還有這段對話的主檔,或有可還原的存點(存點要等 wake.ts 的 SAVEPOINT_RESTORE_SUPPORTED 為 true 才算;sessionFileExists 沒提供時不檢查主檔)。
 * - 存點:節點的對話存點(新的在前),[{路徑, 時間, 後台ID, 大小, 原檔還在, 可還原}];可還原 = 上面除了主檔以外的條件都成立,而且存點是節點目前那段對話的。不帶工作目錄。
 * - 協作:最近 30 天的交辦(ask_node),依 從→到 彙總;同席:最近 30 天的會議,依參與的節點組合彙總(含主持人)。
 */
export function buildVaultStats(i: StatsInput) {
  const stats = computeNodeStats(i.tasks, isWorkTask);
  const chiefId = i.chiefId ?? null;
  const terms = i.chiefTerms ?? [];
  // 近 90 天每個節點在各專案的任務數;專案的類型以最近一筆有記下的任務為準
  const recentSince = i.now - PROJECT_TASK_DAYS * DAY;
  const recent = new Map<string, Map<string, number>>();
  const kinds = new Map<string, { at: number; git: boolean }>();
  const projectNames = new Map<string, { at: number; name: string }>();
  for (const t of i.tasks) {
    if (!isWorkTask(t) || !t.project) continue;
    const p = t.project;
    if (typeof p.git === 'boolean' && t.startedAt >= (kinds.get(p.id)?.at ?? -Infinity)) kinds.set(p.id, { at: t.startedAt, git: p.git });
    if (t.startedAt >= (projectNames.get(p.id)?.at ?? -Infinity)) projectNames.set(p.id, { at: t.startedAt, name: p.name });
    if (t.startedAt < recentSince) continue;
    const m = recent.get(t.agentId) ?? new Map<string, number>();
    m.set(p.id, (m.get(p.id) ?? 0) + 1);
    recent.set(t.agentId, m);
  }
  const caseCount = new Map<string, number>();
  for (const c of i.cases) if (c.kind === 'case' && c.nodeId) caseCount.set(c.nodeId, (caseCount.get(c.nodeId) ?? 0) + 1);
  const latest = new Map<string, ArchiveInfo>();
  for (const a of i.archives) { const o = latest.get(a.nodeId); if (!o || a.at >= o.at) latest.set(a.nodeId, a); }

  // 別名:舊 ID → 現在的 ID。指向自己、或不是字串的不收;前身ID 是指向某個節點的所有舊 ID(排序固定)
  const aliases: Record<string, string> = {};
  for (const [from, to] of Object.entries(i.aliases ?? {})) if (typeof to === 'string' && from && to && from !== to) aliases[from] = to;
  const predecessors = new Map<string, string[]>();
  for (const [from, to] of Object.entries(aliases)) predecessors.set(to, [...(predecessors.get(to) ?? []), from].sort());

  const nodes: Record<string, unknown> = {};
  const add = (n: NodeLite, status: '線上' | '休眠' | '封存', onBoard: boolean, known: boolean) => {
    if (nodes[n.id]) return;
    const s = stats.get(n.id);
    const a = latest.get(n.id);
    const fromTasks = !!s?.tasks;
    const imgs = status === '封存' ? { avatar: a?.avatar ?? null, portrait: a?.portrait ?? null } : i.images(n.character);
    // 專案:任務紀錄有就用任務紀錄(最近做的在前);沒有(只剩封存檔)就用封存檔記下的清單
    const nodeProjects: Array<{ id: string; name: string }> = s?.projects.length ? s.projects : a?.projects ?? [];
    const sessionId = n.sessionId || a?.sessionId || null;
    const backend = n.backend ?? a?.backend ?? null;
    const dirOk = !!n.cwd && i.dirExists(n.cwd);
    // 自訂後台(白板 #249)查不到 CLI 的紀錄,當作不知道(null)
    const cli = !sessionId || !backend ? false : !isBuiltinBackend(backend) ? null : i.cliSessions ? i.cliSessions.has(`${backend}:${sessionId}`) : null;
    // 存點:可還原 = 已終止(在資料庫的已終止清單、不在面板上)、工作目錄還在、存點是這個節點目前那段對話的
    const rebuild = !onBoard && known && (i.rebuildable?.(n.id) ?? false);
    const resumable = !onBoard && canResume({ sessionId: n.sessionId, cwd: n.cwd }, known, p => i.dirExists(p) || rebuild);
    // 原檔還在:只對節點目前那段對話的存點有意義(喚醒接回的一定是目前那段);舊 session 的存點是 null,只列出
    const fileOk = !i.sessionFileExists || !n.sessionId || !n.backend ? null : i.sessionFileExists(n.backend, n.sessionId);
    const sps = (i.savepoints?.(n.id) ?? []).map(sp => {
      const current = !!n.sessionId && sp.sessionId === n.sessionId && (!n.backend || sp.backend === n.backend);
      const damaged = sp.damaged === true;
      return { 路徑: sp.path, 時間: sp.time, 後台ID: sp.backend, 大小: sp.size, 原檔還在: current ? fileOk : null, 可還原: resumable && current && !damaged, sessionId: sp.sessionId, 損壞: damaged, 還原對象: false };
    });
    // 還原對象:接回時實際會還原的那一份 = 原檔不在時，新到舊第一份可還原的(和主控台接回時的挑法相同);最多一份。
    // 原檔還在(接回直接用原檔)或沒檢查原檔(fileOk 是 null)時沒有還原對象
    const target = fileOk === false ? sps.find(sp => sp.可還原) : undefined;
    if (target) target.還原對象 = true;
    // 可接回 = 點喚醒會有結果,和喚醒網址共用 canWake(還原支援之前只看原檔)
    const wakeable = !onBoard && canWake({ sessionId: n.sessionId, cwd: n.cwd }, known, i.dirExists, fileOk, sps.some(s => s.可還原), rebuild);
    nodes[n.id] = {
      名稱: n.name, 角色: n.character || null, 狀態: status,
      任務數: fromTasks ? s!.tasks : a?.tasks ?? 0,
      完成數: fromTasks ? s!.done : a?.done ?? 0,
      完成率: fromTasks ? round2(s!.completionRate) : round2(a?.completionRate ?? null),
      驗收數: fromTasks ? s!.accepted : a?.accepted ?? 0,
      退回數: fromTasks ? s!.rejected : a?.rejected ?? 0,
      判例數: caseCount.get(n.id) || a?.cases || 0,
      專案: nodeProjects.map(p => p.name),
      // 和「專案」同序同長度;ID 是主控台的專案識別(git 版本庫與它的 worktree 共用,其他資料夾是正規化後的路徑),同名不同專案的 ID 不同
      專案ID: nodeProjects.map(p => p.id),
      // 和「專案ID」同序同長度:近 90 天(PROJECT_TASK_DAYS)在該專案的任務數,沒有就是 0
      專案任務數: nodeProjects.map(p => recent.get(n.id)?.get(p.id) ?? 0),
      總管: n.id === chiefId,
      頭像路徑: imgs.avatar, 立繪路徑: imgs.portrait,
      session: {
        後台: backend, sessionId, 主控台有紀錄: known, CLI有紀錄: cli, 工作目錄存在: dirOk,
        // 點喚醒會有結果:主控台資料庫的已終止節點才算(只存在於封存檔的不算),而且原檔還在或有可還原的存點
        可接回: wakeable,
      },
      // 對話存點(新的在前):原檔還在 → 可直接喚醒;原檔不在且可還原 → 可從存點還原(喚醒網址一律用最新一份可還原的,即 還原對象)
      存點: sps,
      // 以下是格式版本 2(docs/統計檔v2格式.md)
      經歷: (i.segments?.(n.id) ?? []).map(g => ({
        sessionId: g.sessionId, 後台ID: g.backend,
        開始: new Date(g.startedAt).toISOString(), 結束: g.endedAt === null ? null : new Date(g.endedAt).toISOString(),
        專案ID: g.cwd ? i.projectIdOf?.(g.cwd) ?? null : null,
        結束原因: g.endReason, 交接摘要: g.handoff,
      })),
      目前專案ID: n.cwd ? i.projectIdOf?.(n.cwd) ?? null : null,
      前身ID: predecessors.get(n.id) ?? [],
    };
  };
  for (const n of i.live) add(n, n.state === 'sleeping' ? '休眠' : '線上', true, !!n.sessionId);
  for (const n of i.removed) add(n, '封存', false, true);
  for (const a of latest.values()) {
    add({ id: a.nodeId, name: a.name, character: a.character, backend: a.backend, sessionId: a.sessionId, cwd: a.cwd }, '封存', false, false);
  }
  // 合計(2.0 白板 #243):自己加上所有前身ID(節點別名指過來的舊 ID)的數字，由主控台算好;沒有前身時等於自己的數字。
  // 舊 ID 那筆照樣保留自己的數字(刪掉別名就能還原),所以讀取端用 合計 就不必自己相加
  const SUM_KEYS = ['任務數', '完成數', '驗收數', '退回數', '判例數'] as const;
  for (const [id, node] of Object.entries(nodes) as Array<[string, Record<string, unknown>]>) {
    const ids = [id, ...(predecessors.get(id) ?? [])];
    const total = (k: string) => ids.reduce((s, x) => s + (Number((nodes[x] as Record<string, unknown> | undefined)?.[k]) || 0), 0);
    node.合計 = Object.fromEntries(SUM_KEYS.map(k => [k, total(k)]));
  }

  const since = i.now - COLLAB_DAYS * DAY;
  const collab = new Map<string, { 從: string; 到: string; 次數: number; last: number }>();
  for (const d of i.dispatches) {
    if (d.startedAt < since) continue;
    const k = `${d.fromId}\n${d.toId}`;
    const c = collab.get(k) ?? { 從: d.fromId, 到: d.toId, 次數: 0, last: 0 };
    c.次數++; c.last = Math.max(c.last, d.startedAt);
    collab.set(k, c);
  }
  const seats = new Map<string, { 節點: string[]; 次數: number }>();
  for (const m of i.meetings) {
    if (m.startedAt < since) continue;
    const ids = [...new Set(m.ids)].sort();
    if (ids.length < 2) continue;
    const k = ids.join('\n');
    const e = seats.get(k) ?? { 節點: ids, 次數: 0 };
    e.次數++;
    seats.set(k, e);
  }
  // 不含總管:交辦紀錄標記為總管發出、或任何一端在當時是總管的交辦不算;會議由總管召開的不算,其餘會議把當時的總管從參與者拿掉
  const chiefThen = (id: string, at: number) => wasChief(terms, chiefId, id, at);
  const collabNoChief = new Map<string, { 從: string; 到: string; 次數: number; last: number }>();
  for (const d of i.dispatches) {
    if (d.startedAt < since || d.fromChief || chiefThen(d.fromId, d.startedAt) || chiefThen(d.toId, d.startedAt)) continue;
    const k = `${d.fromId}\n${d.toId}`;
    const c = collabNoChief.get(k) ?? { 從: d.fromId, 到: d.toId, 次數: 0, last: 0 };
    c.次數++; c.last = Math.max(c.last, d.startedAt);
    collabNoChief.set(k, c);
  }
  // 依任務的專案彙總(專案星系第二版):每筆交辦的專案取它產生的任務的專案,沒有任務時取交辦時指定的專案,兩者都沒有就不算
  const taskProject = new Map(i.tasks.flatMap(t => (t.project ? [[t.id, t.project] as const] : [])));
  const collabProject = new Map<string, { 從: string; 到: string; 專案ID: string; 專案: string; 次數: number; last: number }>();
  for (const d of i.dispatches) {
    if (d.startedAt < since || d.fromChief || chiefThen(d.fromId, d.startedAt) || chiefThen(d.toId, d.startedAt)) continue;
    const p = (d.taskId ? taskProject.get(d.taskId) : undefined) ?? d.project;
    if (!p || !isProjectPath(p.id)) continue;
    const k = `${d.fromId}\n${d.toId}\n${p.id}`;
    const c = collabProject.get(k) ?? { 從: d.fromId, 到: d.toId, 專案ID: p.id, 專案: p.name, 次數: 0, last: 0 };
    c.次數++; if (d.startedAt >= c.last) { c.last = d.startedAt; c.專案 = p.name; }
    collabProject.set(k, c);
  }
  const seatsNoChief = new Map<string, { 節點: string[]; 次數: number }>();
  for (const m of i.meetings) {
    if (m.startedAt < since || m.chiefHost || chiefThen(m.ids[0] ?? '', m.startedAt)) continue;
    const ids = [...new Set(m.ids)].filter(id => !chiefThen(id, m.startedAt)).sort();
    if (ids.length < 2) continue;
    const k = ids.join('\n');
    const e = seatsNoChief.get(k) ?? { 節點: ids, 次數: 0 };
    e.次數++;
    seatsNoChief.set(k, e);
  }
  // 專案表:節點清單與判例裡出現過的專案;類型以任務記下的為準,舊任務沒記就問 projectKind(路徑不存在算資料夾)
  const table: Record<string, { 名稱: string; 類型: 'git' | '資料夾' }> = {};
  const addProject = (id: string, name: string) => {
    if (!id || table[id]) return;
    const known = kinds.get(id);
    table[id] = { 名稱: projectNames.get(id)?.name || name || id, 類型: known ? (known.git ? 'git' : '資料夾') : (i.projectKind?.(id) ?? '資料夾') };
  };
  for (const s of stats.values()) for (const p of s.projects) addProject(p.id, p.name);
  for (const a of latest.values()) for (const p of a.projects ?? []) addProject(p.id, p.name);
  // 判例只收路徑形式的專案ID:舊判例沒有 專案ID 時,主控台讀到的是專案名稱(或 cases/<資料夾> 名稱),
  // 拿名稱當鍵會在專案表多出一筆假的「資料夾」(和同一個專案的路徑鍵重複),所以不列入
  for (const c of i.cases) if (c.kind === 'case' && c.scope === '專案' && isProjectPath(c.projectId)) addProject(c.projectId, c.projectId.split('/').pop() ?? c.projectId);
  for (const c of collabProject.values()) addProject(c.專案ID, c.專案);
  return {
    格式版本: STATS_FORMAT_VERSION,
    更新時間: new Date(i.now).toISOString(),
    圖像目錄: i.portraitsDir,
    節點: nodes,
    協作: [...collab.values()].sort((a, b) => b.last - a.last).map(c => ({ 從: c.從, 到: c.到, 次數: c.次數, 最後: new Date(c.last).toISOString() })),
    同席: [...seats.values()].sort((a, b) => b.次數 - a.次數),
    協作不含總管: [...collabNoChief.values()].sort((a, b) => b.last - a.last).map(c => ({ 從: c.從, 到: c.到, 次數: c.次數, 最後: new Date(c.last).toISOString() })),
    同席不含總管: [...seatsNoChief.values()].sort((a, b) => b.次數 - a.次數),
    協作專案不含總管: [...collabProject.values()].sort((a, b) => b.last - a.last).map(c => ({ 從: c.從, 到: c.到, 專案ID: c.專案ID, 專案: c.專案, 次數: c.次數, 最後: new Date(c.last).toISOString() })),
    專案表: table,
    總管任期: terms.map(t => ({ 節點: t.id, 名稱: t.name, 開始: new Date(t.from).toISOString(), 結束: t.to === null ? null : new Date(t.to).toISOString() })),
    節點別名: aliases,
    // 後台表(白板 #249,和寶庫對齊):每個後台的顯示名稱與外框顏色,寶庫用來畫沒有廠牌立繪的後台
    後台表: backendTable(i.backends ?? backendInfos()),
  };
}

const ARCHIVE_RE = /^nodes\/封存\/.+\.md$/;
/** 封存檔的 專案ID 與 專案 清單:長度要相同、ID 要是路徑形式,否則整個不用(舊檔或手改壞的不猜)。 */
export function archiveProjects(ids: unknown, names: unknown): Array<{ id: string; name: string }> {
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : []);
  const a = list(ids), b = list(names);
  if (!a.length || a.length !== b.length || !a.every(isProjectPath)) return [];
  return a.map((id, k) => ({ id, name: b[k] || id.split('/').pop() || id }));
}
const num = (v: unknown): number => { const n = Number(Array.isArray(v) ? v[0] : v); return Number.isFinite(n) ? n : 0; };
const str = (v: unknown): string => (Array.isArray(v) ? v.join('、') : String(v ?? ''));

/** 讀封存檔的屬性(只讀檔頭);圖像路徑解析成絕對路徑,檔案不在就是 null。 */
export function readArchives(vaultDir: string, entries: MemoryEntry[]): ArchiveInfo[] {
  const out: ArchiveInfo[] = [];
  const labelToId = new Map(backendInfos().map(b => [b.label, b.id]));
  for (const e of entries) {
    if (e.kind !== 'node' || e.status !== '封存' || !e.nodeId || !ARCHIVE_RE.test(e.path)) continue;
    let meta;
    try { meta = parseFrontMatter(readFileSync(join(vaultDir, ...e.path.split('/')), 'utf8').slice(0, 64 * 1024)).meta; } catch { continue; }
    const dir = e.path.split('/').slice(0, -1);
    const abs = (v: unknown): string | null => {
      const rel = str(v).trim();
      if (!rel || rel.split('/').includes('..')) return null;
      const p = join(vaultDir, ...dir, ...rel.split('/'));
      return existsSync(p) ? p : null;
    };
    const idRaw = str(meta.get('後台ID'));
    const backend: Backend | undefined = BACKEND_ID_RE.test(idRaw) ? idRaw : labelToId.get(str(meta.get('後台')));
    const rate = meta.get('完成率');
    const character = str(meta.get('角色'));
    out.push({
      nodeId: e.nodeId, name: str(meta.get('節點')) || e.title, character: character === '(無)' ? '' : character, backend: backend ?? null,
      sessionId: str(meta.get('sessionId')) || null, cwd: str(meta.get('工作目錄')),
      tasks: num(meta.get('任務數')), done: num(meta.get('完成數')), completionRate: rate === undefined || rate === '' ? null : num(rate),
      accepted: num(meta.get('驗收數')), rejected: num(meta.get('退回數')), cases: num(meta.get('判例數')),
      avatar: abs(meta.get('頭像')), portrait: abs(meta.get('立繪')), at: e.updatedAt,
      projects: archiveProjects(meta.get('專案ID'), meta.get('專案')),
    });
  }
  return out;
}

export interface AtomicOptions {
  attempts?: number;
  delayMs?: number;
  rename?: (from: string, to: string) => void;
  write?: (file: string, data: string) => void;
  sleep?: (ms: number) => Promise<void>;
}
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * 原子寫入 JSON:先寫 <file>.tmp 再改名取代;Windows 上管理 app 正在讀、改名被拒(EPERM、EBUSY、EACCES)時短暫重試,
 * 仍然失敗就清掉暫存檔、回傳 false(留到下一輪)。其他錯誤也回傳 false,不丟出例外。
 */
// 非同步版本:統計每 5 秒最多寫一次,重試時用 setTimeout 等待,不卡住主行程。主控台關閉前要同步寫完的場合用 vault-sidecar.ts 的 writeJsonAtomic。
export async function atomicWriteJson(file: string, data: unknown, o: AtomicOptions = {}): Promise<boolean> {
  const attempts = o.attempts ?? 5, delay = o.delayMs ?? 60;
  const rename = o.rename ?? renameSync, write = o.write ?? ((f, d) => writeFileSync(f, d));
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const tmp = `${file}.tmp`;
  try { write(tmp, JSON.stringify(data, null, 1)); } catch { return false; }
  for (let k = 0; k < attempts; k++) {
    try { rename(tmp, file); return true; }
    catch (e) {
      if (!RETRY_CODES.has((e as NodeJS.ErrnoException)?.code ?? '') || k === attempts - 1) break;
      await sleep(delay * (k + 1));
    }
  }
  try { unlinkSync(tmp); } catch { /* 暫存檔不在就算了 */ }
  return false;
}

/** 限頻寫出:request() 可以隨時呼叫,距離上次寫入不到 minMs 就延後到時間到再寫一次(多次呼叫合併成一次)。 */
export class StatsWriter {
  private last = -Infinity;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private again = false;
  private build: () => unknown;
  private write: (data: unknown) => Promise<boolean>;
  private minMs: number;
  private clock: () => number;
  constructor(build: () => unknown, write: (data: unknown) => Promise<boolean>, minMs = STATS_MIN_INTERVAL_MS, clock: () => number = Date.now) {
    this.build = build; this.write = write; this.minMs = minMs; this.clock = clock;
  }

  request(): void {
    if (this.timer) return;
    const wait = Math.max(0, this.last + this.minMs - this.clock());
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, wait);
  }

  async flush(): Promise<boolean> {
    if (this.busy) { this.again = true; return false; }
    this.busy = true;
    this.last = this.clock();
    let ok = false;
    try { ok = await this.write(this.build()); } catch { ok = false; }
    this.busy = false;
    if (!ok || this.again) { this.again = false; this.request(); }
    return ok;
  }

  stop(): void { if (this.timer) { clearTimeout(this.timer); this.timer = null; } }
}
