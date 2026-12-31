import type { AgentState, Backend, Capability, Zone } from '../../shared/types';
import { backendColor, registerBackends } from '../../shared/backends';

// 主面板(PixiJS)的配色,和 styles.css 的 :root 對應:深碳灰基底;琥珀只給選取中,橘是需要你處理,紅是故障,鋼青是執行中
export const COLOR = {
  bg: 0x16191c,
  void: 0x0e1012,
  panel: 0x1b1f23,
  card: 0x282d33,
  sink: 0x121518,
  line: 0xffffff,
  edge: 0x8a939c,
  grid: 0xffffff,
  accent: 0xffaa00,
  head: 0xdfe3e7,
  text: 0xf0f2f4,
  dim: 0xa3acb5,
  mute: 0x6b747d,
  run: 0x5bc0de,
  warn: 0xff8c1a,
  warnText: 0xffb066,
  bad: 0xf87174,
  chief: 0xa9c46c,
};

/** 後台的外框顏色(白板 #249:查後台登記表,自訂後台用新增時選的顏色)。 */
export const backendColorNum = (backend: Backend): number => parseInt(backendColor(backend).slice(1), 16);

/** 收到後台能力時登記自訂後台的名稱與顏色(主行程附在 Capability 上)。要在 setState 之前呼叫,畫面重畫時才查得到。 */
export function registerCaps(caps: Capability[]): void {
  registerBackends(caps.filter(c => c.custom).map(c => ({ id: c.backend, label: c.label ?? c.backend, color: c.color ?? '' })));
}

export const ZONE_COLOR: Record<Zone, number> = {
  standby: COLOR.edge,
  planning: COLOR.run,
  active: COLOR.run,
  auth: COLOR.warn,
  fault: COLOR.bad,
  chief: COLOR.chief,
};

export const ZONE_TITLE: Record<Zone, string> = {
  planning: '規劃 PLANNING',
  active: '執行 ACTIVE',
  standby: '待命 STANDBY',
  auth: '待授權 AUTH',
  fault: '異常 FAULT',
  chief: '總管 COMMAND',
};

export const STATE_COLOR: Record<AgentState, number> = {
  idle: 0xc5ccd3,
  sleeping: COLOR.dim,
  planning: COLOR.run,
  working: COLOR.run,
  awaiting: COLOR.warn,
  error: COLOR.bad,
  lost: COLOR.bad,
};

/** 節點卡片上的狀態代號(等寬短碼)。完整的狀態文字在名稱下方的讀數與資訊卡裡,代號只是輔助辨識。 */
export const STATE_CODE: Record<AgentState, string> = {
  idle: 'STBY', sleeping: 'SLP', planning: 'PLAN', working: 'RUN', awaiting: 'WAIT', error: 'ERR', lost: 'LOST',
};

/** 會議室虛擬節點(任務清單 2-7):暗金外框、鋼青內框、直播綠燈,和一般節點一眼分得開;member 用在開會中的參與者。 */
export const MEETING_COLOR = {
  gold: 0xc9a45c,
  goldText: 0xecd9a8,
  cyan: 0x5bc0de,
  live: 0x8fbf3f,
  member: 0xc9a45c,
};

export const hex = (n: number) => `#${n.toString(16).padStart(6, '0')}`;
