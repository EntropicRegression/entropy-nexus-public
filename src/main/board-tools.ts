import type { AgentInfo } from '../shared/types';
import { BOARD_PRIORITY_LABEL, BOARD_STATUS_LABEL, BOARD_STATUSES, clipReport, sortItems, type BoardActor, type BoardItem, type BoardProject } from '../shared/board';
import type { BoardService } from './board';

/**
 * 總任務白板的 MCP 工具(掛在節點互相呼叫的服務上;docs/總任務白板規劃.md「總管與節點的工具」):
 * - board_view:看白板。總管看全部專案,其他節點只看自己所屬的專案。
 * - board_act:在白板上做事(action 區分);權限依身分與專案的管理模式檢查(實際檢查在 BoardService)。
 * - node_power:總管喚醒或休眠節點(設定可以關掉;使用者鎖定休眠的節點不能喚醒)。白板派給休眠節點時主控台會自動喚醒(白板 #128),不必先用 node_power。
 * 項目用白板編號指定(#12 或 12),也接受項目 id。
 */
export interface BoardToolDeps {
  board: BoardService;
  isChief(agentId: string): boolean;
  agents(): AgentInfo[];
  wake(agentId: string): Promise<void>;
  sleep(agentId: string): Promise<void>;
  /** 這個節點現在能不能被總管休眠;不行時回傳原因。 */
  sleepBlocker(agentId: string): string | null;
  /** 這個節點現在能不能被喚醒(轉移或終止中不行);不行時回傳原因。 */
  wakeBlocker?(agentId: string): string | null;
  note(agentId: string, text: string): void;
  notifyUser(title: string, body: string): void;
  /** 設定:總管可以喚醒/休眠節點(預設開啟)。 */
  chiefPower(): boolean;
  /** 使用者恢復白板通知時用(超過每小時上限停掉之後);看得到狀態就好。 */
  notifySilenced?(): boolean;
}

type Args = Record<string, unknown>;
const str = (a: Args, ...keys: string[]) => { for (const k of keys) { const v = a[k]; if (typeof v === 'string' && v.trim()) return v.trim(); if (typeof v === 'number') return String(v); } return ''; };

export const BOARD_TOOL_NAMES = ['board_view', 'board_act', 'node_power'];

export async function boardTool(d: BoardToolDeps, callerId: string, name: string, args: Args): Promise<string> {
  const caller = d.agents().find(a => a.id === callerId);
  if (!caller) throw new Error('呼叫者不是面板上的節點。');
  const chief = d.isChief(callerId);
  const actor: BoardActor = { kind: chief ? 'chief' : 'node', id: caller.id, name: caller.name };
  if (name === 'board_view') {
    const itemKey = str(args, 'item', 'item_id');
    if (itemKey) return viewItem(d, caller, chief, itemKey);
    return view(d, caller, chief, str(args, 'project', 'project_id', 'project_name'));
  }
  if (name === 'node_power') return power(d, caller, chief, str(args, 'action'), str(args, 'node', 'node_id', 'name', 'target'));
  if (name !== 'board_act') throw new Error(`沒有這個工具:${name}`);

  const action = str(args, 'action');
  const projects = await d.board.projects();
  const findProject = (key: string): BoardProject => {
    const k = key.toLowerCase();
    const p = projects.find(x => x.id.toLowerCase() === k) ?? projects.find(x => x.name.toLowerCase() === k);
    // 其他節點只列出自己所屬的專案,不透露別的專案
    const visible = chief ? projects : projects.filter(x => x.members.some(m => m.id === caller.id));
    if (!p) throw new Error(`白板上沒有專案「${key}」。${visible.length ? `可用的專案:${visible.map(x => `${x.name}(${x.id})`).join('、')}` : ''}`);
    return p;
  };
  const findItem = (): BoardItem => {
    const key = str(args, 'item', 'item_id', 'id', 'seq').replace(/^#/, '');
    if (!key) throw new Error('請用 item 指定白板項目(例如 "#12" 或 12)。');
    const list = d.board.list();
    const it = /^\d+$/.test(key) ? list.find(i => i.seq === Number(key)) : list.find(i => i.id === key);
    if (!it) throw new Error(`白板上沒有項目 ${key}。`);
    return it;
  };
  const findNode = (key: string): AgentInfo => {
    if (!key) throw new Error('請用 node 指定節點(名稱或 id)。');
    const top = d.agents().filter(a => !a.parentId);
    const a = top.find(x => x.id === key) ?? top.find(x => x.name === key) ?? top.find(x => x.name.toLowerCase() === key.toLowerCase());
    if (!a) throw new Error(`找不到節點「${key}」。`);
    return a;
  };
  const chiefOnly = () => { if (!chief) throw new Error('這個動作只有總管可以做。'); };
  const depends = () => {
    const raw = args.depends_on ?? args.dependsOn;
    const keys = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,、\s]+/) : []).map(x => String(x).replace(/^#/, '')).filter(Boolean);
    const list = d.board.list();
    return keys.map(k => (/^\d+$/.test(k) ? list.find(i => i.seq === Number(k)) : list.find(i => i.id === k))?.id).filter((x): x is string => !!x);
  };
  const label = (i: BoardItem) => `#${i.seq}「${i.title}」`;
  // 預定承辦節點與解鎖後自動派出(白板 #135):沒給就不動;planned_node 給 none 清掉
  // 一般節點不能設定(等於派工),傳了就回明確的錯誤,不靜默忽略
  if (!chief && (args.planned_node !== undefined || args.plannedNode !== undefined || args.auto_dispatch !== undefined || args.autoDispatch !== undefined)) {
    if (action === 'create' || action === 'update') throw new Error('一般節點不能設定預定承辦節點(planned_node)或解鎖後自動派出(auto_dispatch):這等於派工,請由使用者或總管設定。');
  }
  const planned = (): { plannedAssigneeId?: string | null } => {
    const key = str(args, 'planned_node', 'plannedNode');
    if (!key) return {};
    return { plannedAssigneeId: /^(none|null|-)$/i.test(key) ? null : findNode(key).id };
  };
  const autoDispatch = (): { autoDispatch?: boolean } => {
    const v = args.auto_dispatch ?? args.autoDispatch;
    if (v === true || v === 'true') return { autoDispatch: true };
    if (v === false || v === 'false') return { autoDispatch: false };
    return {};
  };
  const autoNote = (i: BoardItem) => (d.board.autoDispatchOf(i) ? `解鎖後自動派給 ${i.plannedAssigneeName || '(還沒設定預定承辦節點)'}。` : '');

  switch (action) {
    case 'create': {
      const p = findProject(str(args, 'project', 'project_id', 'project_name'));
      const input = { projectId: p.id, title: str(args, 'title', 'name'), body: str(args, 'body', 'description', 'content'), priority: str(args, 'priority'), dependsOn: depends(), ...planned(), ...autoDispatch() };
      const it = chief ? await d.board.chiefCreate(input, actor) : await d.board.nodeCreate(input, actor);
      return (it.proposal ? `已提議 ${label(it)}(專案「${p.name}」),等使用者在白板上按「上白板」。` : `已上白板 ${label(it)}(專案「${p.name}」)。`) + autoNote(it);
    }
    case 'assign': {
      chiefOnly();
      const it = await d.board.chiefAssign(findItem().id, findNode(str(args, 'node', 'node_id', 'assignee', 'to')).id, str(args, 'reason', 'note'), actor);
      return it.suggestion ? `已建議把 ${label(it)} 派給 ${it.suggestion.agentName}(使用者管理:等使用者按「派出」)。` : `已把 ${label(it)} 派給 ${it.assigneeName},排進它的佇列。`;
    }
    case 'update': {
      const patch = { title: args.title, body: args.body, priority: args.priority, status: args.status, ...planned(), ...autoDispatch() };
      // 總管:共同管理時可以改任何項目;其他節點:只能改自己發布或自己承辦的
      const it = chief ? await d.board.chiefUpdate(findItem().id, patch, actor) : await d.board.nodeUpdate(findItem().id, patch, actor);
      return `已更新 ${label(it)}:${it.proposal ? '提議(還沒上白板)' : BOARD_STATUS_LABEL[it.status]}。${autoNote(it)}`;
    }
    case 'accept': {
      chiefOnly();
      return `已驗收 ${label(d.board.chiefAccept(findItem().id, actor))}。`;
    }
    case 'reject': {
      chiefOnly();
      const it = await d.board.chiefReject(findItem().id, str(args, 'note', 'reason', 'text'), actor);
      return `已退回 ${label(it)},意見送回 ${it.assigneeName}。`;
    }
    case 'report': {
      const status = str(args, 'status') || 'progress';
      if (!['progress', 'stuck', 'done'].includes(status)) throw new Error('status 只能是 progress(補充進度)、stuck(卡住)、done(完成)。');
      const it = d.board.report(findItem().id, actor, status, str(args, 'note', 'text', 'message', 'summary'));
      return `已回報 ${label(it)}:${BOARD_STATUS_LABEL[it.status]}。`;
    }
    case 'notify_user': {
      chiefOnly();
      const text = str(args, 'text', 'message', 'note', 'summary').slice(0, 500);
      if (!text) throw new Error('請用 text 寫要回報使用者的內容。');
      d.notifyUser(`總管 ${caller.name} 的回報`, text);
      return '已用系統通知回報使用者(白板不念出來)。';
    }
    default:
      throw new Error('action 只能是 create、assign、update、accept、reject、report、notify_user 其中之一。');
  }
}

async function view(d: BoardToolDeps, caller: AgentInfo, chief: boolean, projectKey: string): Promise<string> {
  const all = (await d.board.projects()).filter(p => chief || p.members.some(m => m.id === caller.id));
  // 已關閉的專案(白板 #265)不列出,也不算「可以發布的專案」;總管另外看得到名稱
  const projects = all.filter(p => !p.closed);
  const closedLine = chief && all.some(p => p.closed) ? `已關閉的專案(不能發布,要使用者從白板叫回):${all.filter(p => p.closed).map(p => p.name).join('、')}` : '';
  const items = d.board.list();
  // 沒指定專案時只列出有任務的專案(和畫面一致);沒有任務的專案另外列名稱,可以用 board_act create 發布第一件
  const withItems = projects.filter(p => items.some(i => i.projectId === p.id));
  const shown = projectKey ? projects.filter(p => p.id.toLowerCase() === projectKey.toLowerCase() || p.name.toLowerCase() === projectKey.toLowerCase()) : withItems;
  const idle = projectKey ? [] : projects.filter(p => !withItems.includes(p));
  const idleLine = idle.length ? `還沒有任務、可以發布的專案:${idle.map(p => p.name).join('、')}` : '';
  if (!projects.length) return chief ? `白板上還沒有專案。${closedLine}` : '你不屬於白板上的任何專案。';
  if (!shown.length) return projectKey ? `沒有這個專案(或你不屬於它${all.some(p => p.closed) ? '、或它已經關閉' : ''})。` : [`白板上還沒有任務。${idleLine}`, closedLine].filter(Boolean).join('\n');
  const out: string[] = [chief ? '(你是總管:看得到所有專案。)' : `(你是 ${caller.name}:只看得到自己所屬的專案;可以發布待辦,也可以修改自己發布或自己承辦的項目。)`];
  if (idleLine) out.push(idleLine);
  if (closedLine) out.push(closedLine);
  for (const p of shown) {
    const mine = sortItems(items.filter(i => i.projectId === p.id && i.status !== 'done'));
    const done = items.filter(i => i.projectId === p.id && i.status === 'done').length;
    out.push('', `## ${p.name}(${p.mode === 'shared' ? '共同管理' : '使用者管理'}${p.paused ? `,已暫停${p.pauseReason ? `:${p.pauseReason}` : ''}` : ''};進行 ${d.board.activeCount(p.id)}/${p.limit};專案 ID ${p.id})`);
    out.push(`成員:${p.members.map(m => `${m.name}(${m.state})`).join('、') || '(沒有)'}`);
    if (!mine.length) out.push('(沒有未完成的項目)');
    for (const st of BOARD_STATUSES) {
      for (const i of mine.filter(x => x.status === st)) {
        const flags = [i.proposal ? '提議中' : '', i.suggestion ? `總管建議給 ${i.suggestion.agentName}` : '', d.board.autoDispatchOf(i) ? `解鎖後自動派給 ${i.plannedAssigneeName || '?'}` : ''].filter(Boolean).join(',');
        out.push(`- #${i.seq} [${BOARD_STATUS_LABEL[i.status]}${flags ? `|${flags}` : ''}] ${i.title}(優先度${BOARD_PRIORITY_LABEL[i.priority]}${i.assigneeName ? `,承辦 ${i.assigneeName}` : ''}${i.dependsOn.length ? `,前置 ${i.dependsOn.map(id => `#${items.find(x => x.id === id)?.seq ?? '?'}`).join(' ')}` : ''})${i.lastReport ? `:${clipReport(i.lastReport, 150, i.seq)}` : ''}`);
      }
    }
    if (done) out.push(`(另有 ${done} 項已完成)`);
  }
  return out.join('\n');
}

/** 單一項目的詳情(白板 #219):完整的說明、最新回報與最近的紀錄;只看得到自己所屬專案的項目(總管看全部)。 */
async function viewItem(d: BoardToolDeps, caller: AgentInfo, chief: boolean, key: string): Promise<string> {
  const k = key.replace(/^#/, '').trim();
  const list = d.board.list();
  const i = /^\d+$/.test(k) ? list.find(x => x.seq === Number(k)) : list.find(x => x.id === k);
  if (!i || i.deleted) throw new Error(`找不到白板項目 ${key}。`);
  if (!chief && i.assigneeId !== caller.id) {
    const p = (await d.board.projects()).find(x => x.id === i.projectId);
    if (!p?.members.some(m => m.id === caller.id)) throw new Error('你不屬於這個項目的專案,看不到它。');
  }
  const out = [
    `#${i.seq} [${BOARD_STATUS_LABEL[i.status]}] ${i.title}(專案 ${i.projectName},優先度${BOARD_PRIORITY_LABEL[i.priority]}${i.assigneeName ? `,承辦 ${i.assigneeName}` : ''})`,
    i.body ? `說明:\n${clipReport(i.body, ITEM_TEXT_MAX)}` : '說明:(沒有)',
    `最新回報:\n${i.lastReport ? clipReport(i.lastReport, ITEM_TEXT_MAX) : '(沒有)'}`,
    '最近紀錄(新的在前):',
    ...[...i.log].reverse().slice(0, ITEM_LOG_MAX).map(l => `- ${new Date(l.ts).toLocaleString('zh-TW', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} ${l.actor.name || l.actor.kind}:${clipReport(l.text, ITEM_LOG_TEXT_MAX)}`),
  ];
  if (i.log.length > ITEM_LOG_MAX) out.push(`(另有 ${i.log.length - ITEM_LOG_MAX} 筆較舊的紀錄)`);
  return out.join('\n');
}

/** board_view 單一項目時最多列幾筆紀錄。 */
const ITEM_LOG_MAX = 15;
/** 單一項目的說明、回報與每筆紀錄的上限(工具結果不要無限長)。 */
const ITEM_TEXT_MAX = 6000;
const ITEM_LOG_TEXT_MAX = 500;

async function power(d: BoardToolDeps, caller: AgentInfo, chief: boolean, action: string, key: string): Promise<string> {
  if (!chief) throw new Error('只有總管可以喚醒或休眠節點。');
  if (!d.chiefPower()) throw new Error('使用者關掉了「總管可以喚醒/休眠節點」。');
  const top = d.agents().filter(a => !a.parentId);
  const a = top.find(x => x.id === key) ?? top.find(x => x.name === key) ?? top.find(x => x.name.toLowerCase() === key.toLowerCase());
  if (!a) throw new Error(`找不到節點「${key}」。`);
  if (a.id === caller.id) throw new Error('不能對自己使用。');
  if (action === 'wake') {
    if (a.state !== 'sleeping' && a.state !== 'lost') return `「${a.name}」沒有在休眠(目前:${a.state})。`;
    if (a.sleepLock) throw new Error(`使用者鎖定了「${a.name}」的休眠,總管不能喚醒它;要用請使用者自己喚醒或解除鎖定。`);
    const why = d.wakeBlocker?.(a.id);
    if (why) throw new Error(`現在不能喚醒「${a.name}」:${why}`);
    await d.wake(a.id);
    d.note(a.id, `總管 ${caller.name} 喚醒了這個節點。`);
    return `已喚醒「${a.name}」(醒來後是待命,不會自己開始工作)。`;
  }
  if (action === 'sleep') {
    const why = d.sleepBlocker(a.id);
    if (why) throw new Error(`現在不能讓「${a.name}」休眠:${why}`);
    d.note(a.id, `總管 ${caller.name} 讓這個節點休眠(session 保留,之後可以再喚醒)。`);
    await d.sleep(a.id);
    return `已讓「${a.name}」休眠。`;
  }
  throw new Error('action 只能是 wake(喚醒)或 sleep(休眠)。');
}
