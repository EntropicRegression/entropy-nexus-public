/**
 * L2D 立繪的互動:點角色的反應,以及上線(剛醒來、剛打開主控台)、收到指令、任務完成的動畫。純邏輯,不碰播放器。
 *
 * 動作用標準參數(ParamAngleX、ParamBodyAngleX、ParamEyeLOpen……)的關鍵影格做成,不依賴模型裡有沒有動作片段;
 * 模型沒有的參數與表情略過。manifest 的 reactions 可以換成模型自己的表情或動作片段。
 */

export const L2D_REACTIONS = ['head', 'body', 'annoyed', 'asleep', 'online', 'order', 'done'] as const;
export type L2dReaction = (typeof L2D_REACTIONS)[number];

/** manifest 的 reactions 裡一種反應的設定;沒寫的欄位用內建的。 */
export interface L2dReactionMap {
  /** undefined 用內建的表情;null 不換表情。 */
  expression?: string | null;
  /** 模型的動作片段;有的話播它,不做內建的動作。 */
  clip: string | null;
  /** 持續多久(毫秒);null 用內建的長度。 */
  ms: number | null;
}
export const REACTION_MS: readonly [number, number] = [300, 10000];

/** 關鍵影格 [時間(0..1), 值]。眼睛開合是「預設值的倍數」,其他是「加在原本的值上」。 */
export type Track = readonly (readonly [number, number])[];
export interface Gesture {
  ms: number;
  /** 依序找模型有的第一個。 */
  expressions: readonly string[];
  /** 表情從哪個時間點開始套用(0..1)。 */
  exprAt: number;
  tracks: Readonly<Record<string, Track>>;
}

const both = (l: string, r: string, t: Track): Record<string, Track> => ({ [l]: t, [r]: t });
const eyes = (t: Track) => both('ParamEyeLOpen', 'ParamEyeROpen', t);

export const GESTURES: Record<L2dReaction, Gesture> = {
  // 摸頭:歪頭、瞇眼笑
  head: {
    ms: 1900, expressions: ['shy', 'smile'], exprAt: 0,
    tracks: {
      ParamAngleZ: [[0, 0], [0.2, 14], [0.45, -6], [0.7, 9], [1, 0]],
      ParamAngleY: [[0, 0], [0.2, -8], [0.7, -5], [1, 0]],
      ParamBodyAngleZ: [[0, 0], [0.25, 4], [0.5, -3], [0.75, 2], [1, 0]],
      ...eyes([[0, 1], [0.15, 0.35], [0.7, 0.35], [0.9, 1], [1, 1]]),
    },
  },
  // 點身體:小小嚇一跳,再點點頭
  body: {
    ms: 1500, expressions: ['surprised', 'smile'], exprAt: 0,
    tracks: {
      ParamAngleY: [[0, 0], [0.12, 14], [0.35, 4], [0.55, -12], [0.75, 3], [1, 0]],
      ParamBodyAngleY: [[0, 0], [0.12, 6], [0.4, -2], [1, 0]],
      ParamBodyAngleX: [[0, 0], [0.15, -5], [0.5, 3], [1, 0]],
      ...eyes([[0, 1], [0.1, 1.25], [0.35, 1], [1, 1]]),
    },
  },
  // 連續一直點:搖頭抗議
  annoyed: {
    ms: 1900, expressions: ['angry', 'sad'], exprAt: 0,
    tracks: {
      ParamAngleX: [[0, 0], [0.12, -22], [0.3, 22], [0.48, -18], [0.66, 14], [0.84, -5], [1, 0]],
      ParamBodyAngleX: [[0, 0], [0.15, 4], [0.33, -4], [0.5, 3], [0.7, -2], [1, 0]],
      ParamAngleY: [[0, 0], [0.15, -8], [0.8, -6], [1, 0]],
    },
  },
  // 休眠中被點:眼睛睜開一點又睡著(眼睛的基準是 0,所以這裡直接寫預設值的倍數)
  asleep: {
    ms: 2200, expressions: [], exprAt: 0,
    tracks: {
      ParamAngleZ: [[0, 0], [0.2, 7], [0.6, 4], [1, 0]],
      ParamAngleY: [[0, 0], [0.25, 7], [0.55, 3], [1, 0]],
      ...eyes([[0, 0], [0.22, 0.4], [0.4, 0.15], [0.52, 0.35], [0.75, 0], [1, 0]]),
    },
  },
  // 上線:低頭閉眼 → 抬頭睜眼 → 微笑點頭
  online: {
    ms: 2600, expressions: ['smile'], exprAt: 0.5,
    tracks: {
      ParamAngleY: [[0, -24], [0.16, -24], [0.44, 9], [0.56, 0], [0.7, -14], [0.84, 3], [1, 0]],
      ParamAngleZ: [[0, 7], [0.16, 7], [0.44, 0], [1, 0]],
      ParamBodyAngleY: [[0, -6], [0.16, -6], [0.44, 3], [0.6, 0], [1, 0]],
      ...eyes([[0, 0], [0.2, 0], [0.3, 0.45], [0.35, 0.1], [0.46, 1.1], [0.55, 1], [1, 1]]),
    },
  },
  // 收到指令、任務完成:沒有內建動作,manifest 有寫才播(觸發規則見 l2d-cues.ts)
  order: { ms: 1500, expressions: [], exprAt: 0, tracks: {} },
  done: { ms: 2000, expressions: [], exprAt: 0, tracks: {} },
};

/** 眼睛開合用倍數,其他參數用加的。 */
export const isScaled = (param: string): boolean => param === 'ParamEyeLOpen' || param === 'ParamEyeROpen';

/** 關鍵影格在時間 t(0..1)的值,兩格之間平滑過渡;頭尾之外停在頭尾的值。 */
export function trackAt(track: Track, t: number): number {
  if (!track.length) return 0;
  if (t <= track[0][0]) return track[0][1];
  for (let i = 1; i < track.length; i++) {
    const [t1, v1] = track[i];
    if (t > t1) continue;
    const [t0, v0] = track[i - 1];
    const u = t1 > t0 ? (t - t0) / (t1 - t0) : 1;
    return v0 + (v1 - v0) * (u * u * (3 - 2 * u));
  }
  return track[track.length - 1][1];
}

export interface ResolvedGesture { kind: L2dReaction; ms: number; expression: string | null; exprAt: number; clip: string | null; tracks: [string, Track][] }

/**
 * 換成這個模型實際能做的:有設定動作片段而且模型有,就播片段;否則做內建的動作,略過沒有的參數。
 * still(使用者關掉動態,或系統設定減少動態)時只換表情;什麼都做不了就是 null。
 */
export function resolveGesture(kind: L2dReaction, map: L2dReactionMap | undefined, rig: { expressions: readonly string[]; clips: readonly string[]; parameters: readonly string[] }, still = false): ResolvedGesture | null {
  const g = GESTURES[kind];
  const wanted = map?.expression === undefined ? g.expressions : map.expression === null ? [] : [map.expression];
  const expression = wanted.find(e => rig.expressions.includes(e)) ?? null;
  const clip = !still && map?.clip && rig.clips.includes(map.clip) ? map.clip : null;
  const tracks = still || clip ? [] : Object.entries(g.tracks).filter(([p]) => rig.parameters.includes(p));
  if (!expression && !clip && !tracks.length) return null;
  return { kind, ms: map?.ms ?? g.ms, expression, exprAt: still || clip ? 0 : g.exprAt, clip, tracks };
}

/** 連點的計數:windowMs 內點到第 limit 下算「一直點」,之後重新計數。 */
export class TapCounter {
  private taps: number[] = [];
  readonly limit: number;
  readonly windowMs: number;
  constructor(limit = 5, windowMs = 4000) { this.limit = limit; this.windowMs = windowMs; }
  /** 記一下;回傳這一下算不算「一直點」。 */
  tap(now: number): boolean {
    this.taps = [...this.taps.filter(t => now - t < this.windowMs), now];
    if (this.taps.length < this.limit) return false;
    this.taps = [];
    return true;
  }
}

/**
 * 點到的是不是頭。模型的點擊區域名稱看得出是頭就算;否則看高度:manifest 有寫 headBottom(畫布像素)就用它,
 * 沒寫時有裁切範圍(通常是半身)取上面一半,整張模型取上面四分之一。
 */
export function isHead(y: number, area: string | null, focus: readonly number[] | null, rigHeight: number, headBottom: number | null): boolean {
  if (area && /head|face|hair|頭|臉|髮/i.test(area)) return true;
  if (headBottom !== null) return y < headBottom;
  return focus ? y < focus[1] + focus[3] * 0.5 : y < rigHeight * 0.25;
}
