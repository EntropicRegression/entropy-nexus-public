import type { AgentInfo, TaskFrom } from '../shared/types';
import { parseAfter, parseAt, SCHEDULE_STATUS_LABEL, scheduleTime, type ScheduleActor, type ScheduleItem } from '../shared/schedule';
import type { ScheduleService } from './schedule';

/**
 * 節點用的排程工具 schedule_act(白板 #179):
 * - create:替自己設定排程喚醒(at 絕對時間或 after 相對時間擇一、prompt 必填、item 關聯白板項目選填);
 *   總管可以用 node 替其他節點設定(使用者關掉「總管可以喚醒/休眠節點」時不行)。
 * - list:列出自己的排程(總管看全部)。update / cancel:只能改或取消自己設定的。
 * 使用者可以關掉「允許節點自行設定排程喚醒」,關掉後這個工具一律拒絕。
 */
export interface ScheduleToolDeps {
  schedules: ScheduleService;
  agents(): AgentInfo[];
  isChief(agentId: string): boolean;
  /** 設定:允許節點自行設定排程喚醒(預設開啟)。 */
  nodesAllowed(): boolean;
  /** 設定:總管可以喚醒/休眠節點(預設開啟)。 */
  chiefPower(): boolean;
  /** 呼叫者目前這個回合的來源(排程鏈的判斷用)。 */
  currentFrom(agentId: string): TaskFrom | undefined;
  /** 白板編號(#12 或 12)或項目 id 換成項目 id;找不到是 null。 */
  findItem(key: string): string | null;
  now?(): number;
}

type Args = Record<string, unknown>;
const str = (a: Args, ...keys: string[]) => { for (const k of keys) { const v = a[k]; if (typeof v === 'string' && v.trim()) return v.trim(); if (typeof v === 'number') return String(v); } return ''; };

export const SCHEDULE_TOOL_NAMES = ['schedule_act'];

const line = (s: ScheduleItem) => `- ${s.id.slice(0, 8)} [${SCHEDULE_STATUS_LABEL[s.status]}] ${scheduleTime(s.at)} → ${s.agentName}${s.itemSeq ? `(#${s.itemSeq})` : ''}:${s.prompt.replace(/\s+/g, ' ').slice(0, 80)}${s.result ? `(${s.result.slice(0, 80)})` : ''}`;

export async function scheduleTool(d: ScheduleToolDeps, callerId: string, args: Args): Promise<string> {
  const caller = d.agents().find(a => a.id === callerId);
  if (!caller) throw new Error('找不到呼叫的節點。');
  if (!d.nodesAllowed()) throw new Error('使用者關掉了「允許節點自行設定排程喚醒」,現在不能用排程工具;需要的話請使用者在主控台設定。');
  const chief = d.isChief(callerId);
  const by: ScheduleActor = { kind: chief ? 'chief' : 'node', id: caller.id, name: caller.name };
  const now = d.now?.() ?? Date.now();
  const action = str(args, 'action').toLowerCase();
  const when = (): number | undefined => {
    const at = str(args, 'at', 'time', 'when');
    const after = str(args, 'after', 'in', 'delay');
    if (at && after) throw new Error('at(絕對時間)和 after(相對時間)請擇一。');
    if (at) { const t = parseAt(at, now); if (t === null) throw new Error(`看不懂時間「${at}」。請用 2026-12-11 09:00、12/11 09:00 或 09:00(本機時間)。`); return t; }
    if (after) { const ms = parseAfter(after); if (ms === null) throw new Error(`看不懂「${after}」。請用 90m、2h、1h30m 這種寫法。`); return now + ms; }
    return undefined;
  };

  switch (action) {
    case 'create': {
      const nodeKey = str(args, 'node', 'agent', 'target');
      let target = caller;
      if (nodeKey && nodeKey !== caller.id && nodeKey !== caller.name) {
        if (!chief) throw new Error('只能替自己設定排程;要喚醒別的節點請交給總管。');
        if (!d.chiefPower()) throw new Error('使用者關掉了「總管可以喚醒/休眠節點」,總管不能替其他節點設定排程。');
        const found = d.agents().find(a => !a.parentId && (a.id === nodeKey || a.name === nodeKey));
        if (!found) throw new Error(`找不到節點「${nodeKey}」。`);
        target = found;
      }
      const at = when();
      if (at === undefined) throw new Error('請給觸發時間:at(例如 2026-12-11 09:00)或 after(例如 90m、2h)。');
      const prompt = str(args, 'prompt', 'message', 'text', 'note');
      const itemKey = str(args, 'item', 'board_item');
      const itemId = itemKey ? d.findItem(itemKey) : undefined;
      if (itemKey && !itemId) throw new Error(`找不到白板項目 ${itemKey}。`);
      // 排程鏈:在排程喚醒的回合裡再排下一次,或目標節點剛被排程喚醒過,鏈長加一
      const chain = d.schedules.chainFor(target.id, d.currentFrom(callerId)?.schedule?.id);
      const s = d.schedules.create({ agentId: target.id, at, prompt, ...(itemId ? { itemId } : {}), by, chain });
      return `已設定排程喚醒 ${s.id.slice(0, 8)}:${scheduleTime(s.at)} 喚醒「${s.agentName}」${s.itemSeq ? `,關聯 #${s.itemSeq}` : ''}。到時主控台會把提示送進它的佇列(休眠的先喚醒)。`;
    }
    case 'list': {
      const mine = d.schedules.list().filter(s => chief || s.agentId === caller.id || s.createdBy.id === caller.id);
      const open = mine.filter(s => s.status === 'pending' || s.status === 'blocked' || s.status === 'missed');
      if (!open.length) return '目前沒有待觸發或需要處理的排程。';
      return `排程(依觸發時間):\n${open.map(line).join('\n')}`;
    }
    case 'update': {
      const id = str(args, 'id', 'schedule_id');
      if (!id) throw new Error('請給排程的 id(list 看得到前 8 碼)。');
      const at = when();
      const prompt = str(args, 'prompt', 'message', 'text');
      if (at === undefined && !prompt) throw new Error('要改什麼?請給新的 at / after 或 prompt。');
      const s = d.schedules.update(id, { ...(at !== undefined ? { at } : {}), ...(prompt ? { prompt } : {}) }, by);
      return `已修改排程 ${s.id.slice(0, 8)}:${scheduleTime(s.at)} 喚醒「${s.agentName}」。`;
    }
    case 'cancel': {
      const id = str(args, 'id', 'schedule_id');
      if (!id) throw new Error('請給排程的 id(list 看得到前 8 碼)。');
      const s = d.schedules.cancel(id, by);
      return `已取消排程 ${s.id.slice(0, 8)}。`;
    }
    default:
      throw new Error('action 只能是 create、list、update 或 cancel。');
  }
}
