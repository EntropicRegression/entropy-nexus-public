// 地圖上角色頭像的動作(純函式,不碰 PixiJS;tests/board-pose.test.mjs 直接載入這個檔案驗證)。
import type { AgentState } from '../../shared/types';

/** 角色現在做的動作。report:做完了、有還沒看的回報;terminal:終端機模式;meeting:開會中。 */
export type Act = AgentState | 'report' | 'terminal' | 'meeting';
/** 動作幅度:完整、簡潔(只有需要留意的狀態會動,幅度減半)、關。對應「動態效果」設定。 */
export type PoseLevel = 'full' | 'lite' | 'off';
/** 頭像格的位移、旋轉(弧度)、縮放與透明度;以下緣中央為支點。 */
export interface Pose { x: number; y: number; rot: number; sx: number; sy: number; alpha: number }

const REST: Pose = { x: 0, y: 0, rot: 0, sx: 1, sy: 1, alpha: 1 };
/** 頭像上緣離卡片上緣只有 5 像素,跳起來不超出卡片。 */
export const MAX_HOP = 5;
/** 剛做完時慶祝的兩下跳躍(毫秒)。 */
export const CHEER_MS = 900;

/** 依狀態決定動作。需要使用者處理的(等授權、異常)優先於開會與回報。 */
export function actOf(a: { state: AgentState; terminal: boolean; meeting: boolean; report: boolean }): Act {
  if (a.terminal) return 'terminal';
  if (a.state === 'awaiting' || a.state === 'error' || a.state === 'lost') return a.state;
  if (a.meeting) return 'meeting';
  return a.state === 'idle' && a.report ? 'report' : a.state;
}

/** 0 到 1 的一次跳躍(拋物線)。 */
const hop = (p: number): number => (p <= 0 || p >= 1 ? 0 : 4 * p * (1 - p));

/**
 * 某個時刻的姿勢。t 是毫秒(各節點錯開起點,才不會整排同步);cheer 是慶祝還剩多少毫秒。
 * 待命:慢慢呼吸;規劃中:左右歪頭想;執行中:小步快跳;等你處理:每兩秒連跳兩下;異常:一陣一陣發抖;
 * 失聯:忽明忽暗;有新回報:偶爾點一下;開會中:輕輕搖擺;終端機模式、休眠:不動。
 */
export function poseOf(act: Act, t: number, level: PoseLevel, cheer = 0): Pose {
  if (level === 'off') return REST;
  const k = level === 'lite' ? 0.5 : 1;
  if (cheer > 0) {
    const p = ((CHEER_MS - cheer) / (CHEER_MS / 2)) % 1;
    return { ...REST, y: -MAX_HOP * k * hop(p), rot: 0.06 * k * Math.sin(p * Math.PI * 2) };
  }
  const wave = (ms: number) => Math.sin((t / ms) * Math.PI * 2);
  switch (act) {
    case 'working': {
      const h = hop((t % 520) / 520);
      return { ...REST, y: -3 * k * h, sx: 1 + 0.03 * k * (1 - h), sy: 1 - 0.04 * k * (1 - h) };
    }
    case 'awaiting': {
      const p = t % 2000;
      return { ...REST, y: -MAX_HOP * k * (p < 300 ? hop(p / 300) : hop((p - 300) / 300)) };
    }
    case 'error': {
      const p = t % 2400;
      return { ...REST, x: p < 480 ? 2 * k * Math.sin(p / 22) * (1 - p / 480) : 0, rot: 0.07 * k };
    }
    case 'lost': return { ...REST, alpha: 0.55 + 0.25 * wave(2600) };
    default: break;
  }
  // 其餘是低調的小動作,「簡潔」時不播
  if (level === 'lite') return REST;
  switch (act) {
    case 'planning': return { ...REST, rot: 0.08 * wave(2800) };
    case 'meeting': return { ...REST, rot: 0.03 * wave(2200) };
    case 'report': { const p = t % 3200; return { ...REST, y: -3 * hop(p / 420), sy: 1 + 0.012 * wave(3200) }; }
    case 'idle': return { ...REST, sy: 1.0125 + 0.0125 * wave(3600) };
    default: return REST;
  }
}
