import type { AgentState, Backend, Capability, Zone } from '../../shared/types';
import { backendColor, registerBackends } from '../../shared/backends';

// 配色集中在這裡:主色青藍,琥珀與紅色只留給待授權與異常
export const COLOR = {
  bg: 0x060a12,
  grid: 0x3fd8e6,
  accent: 0x3fd8e6,
  text: 0xd8f4f8,
  dim: 0x6f8f9c,
  warn: 0xffb020,
  bad: 0xff4d5e,
  chief: 0x3ee68a,
};

/** 後台的外框顏色(白板 #249:查後台登記表,自訂後台用新增時選的顏色)。 */
export const backendColorNum = (backend: Backend): number => parseInt(backendColor(backend).slice(1), 16);

/** 收到後台能力時登記自訂後台的名稱與顏色(主行程附在 Capability 上)。要在 setState 之前呼叫,畫面重畫時才查得到。 */
export function registerCaps(caps: Capability[]): void {
  registerBackends(caps.filter(c => c.custom).map(c => ({ id: c.backend, label: c.label ?? c.backend, color: c.color ?? '' })));
}

export const ZONE_COLOR: Record<Zone, number> = {
  standby: COLOR.accent,
  planning: COLOR.accent,
  active: COLOR.accent,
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
  idle: COLOR.accent,
  sleeping: COLOR.dim,
  planning: COLOR.accent,
  working: COLOR.accent,
  awaiting: COLOR.warn,
  error: COLOR.bad,
  lost: COLOR.bad,
};

/** 會議室虛擬節點(任務清單 2-7):暖金外框、青色內框、直播綠點,和一般節點一眼分得開;琥珀用在開會中的參與者。 */
export const MEETING_COLOR = {
  gold: 0xd9a441,
  cyan: 0x5ce1e6,
  live: 0x4ade80,
  member: 0xf59e0b,
};

export const hex = (n: number) => `#${n.toString(16).padStart(6, '0')}`;
