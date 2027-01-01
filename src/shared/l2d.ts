/**
 * L2D 立繪(psd2live 的 .p2lrt 格式,白板 #252)的共用規則:角色資料夾 l2d/manifest.json 的格式與檢查、
 * 主控台 6 種表情對應到模型的表情/動作/參數/視線、裁切範圍換算、同時播放的名額,以及「立繪」顯示設定的三段值。
 * 這裡只有純函式,不碰 Electron 與 DOM,主行程、畫面與單元測試共用。
 *
 * 角色資料夾:
 *   portraits/<角色>/l2d/manifest.json   狀態對應表(本檔的 L2dManifest)
 *   portraits/<角色>/l2d/<model>.p2lrt   模型(檔名寫在 manifest 的 model)
 *   portraits/<角色>/l2d/poster.png      載入中、靜態模式、沒有靜態立繪時顯示(檔名寫在 manifest 的 poster)
 */

import { L2D_REACTIONS, REACTION_MS, type L2dReaction, type L2dReactionMap } from './l2d-react.ts';

export const L2D_MOODS = ['neutral', 'thinking', 'busy', 'asking', 'troubled', 'asleep'] as const;
export type L2dMood = (typeof L2D_MOODS)[number];

/** manifest.json、模型、poster 的大小上限(位元組)。 */
export const L2D_LIMITS = { manifest: 64 * 1024, model: 160 * 1024 * 1024, poster: 16 * 1024 * 1024 } as const;
/** 一個狀態最多設定幾個參數;名稱長度上限。 */
const MAX_PARAMS = 64;
const MAX_NAME = 96;

/**
 * 版本相容的判斷(依 psd2live 作者 Imare 的說明):
 * 1. manifest 的 runtime(輸出模型時的 psd2live 版本)主版號是 3:只當提示,不是 3 就不載入、直接用靜態圖;沒寫不擋。
 * 2. 決定性的檢查是播放器 runtime 的 ABI:p2l_abi_version() 回傳 major << 16 | minor,主版號要是 1、次版號至少
 *    L2D_ABI_MINOR(p2l.js 是照 ABI 1.4 寫的)。不相容時整個 L2D 停用(abiCompatible)。
 * 3. 載入前先看模型檔頭(checkModelHeader)與 p2l_format_support() 列出的格式主版號(formatSupported)。
 * 4. 最後以 p2l_rig_load 的結果為準:載入失敗一樣退回靜態圖(該表情 → neutral → poster)。
 */
export const L2D_RUNTIME_MAJORS = [3];
export const L2D_ABI_MAJOR = 1;
export const L2D_ABI_MINOR = 4;

/**
 * 裁切範圍:模型畫布上的矩形 [x, y, 寬, 高],單位是模型畫布的像素(canvas 的座標,左上角是 0,0)。
 * 矩形的比例最好和顯示框一樣(對話視窗左欄約 168 × 300);比例不同時以短邊為準,整個矩形放進框裡、置中,
 * 另一個方向會多露出矩形外面的部分。
 */
export type L2dFocus = [number, number, number, number];
/** 立繪顯示在哪裡:對話視窗左欄,或會議室的發言者欄。兩者比例不同,可以各給一組裁切範圍。 */
export type L2dPlace = 'dialog' | 'meeting';

/** 一種表情對應到模型的什麼。名稱都是模型裡的 id;找不到的名稱載入後略過。 */
export interface L2dStateMap {
  /** 模型的表情(例如 smile、sad、sleepy);null 表示不套表情。 */
  expression: string | null;
  /** 模型的動作(clip);null 表示不播。 */
  clip: string | null;
  /** 每一幀都套用的參數(例如 asleep 把 ParamEyeLOpen、ParamEyeROpen 設成 0,自動眨眼也蓋不掉)。 */
  params: Record<string, number>;
  /** 固定的視線 [x, y](-1..1,x 向右、y 向上);null 表示跟著滑鼠。 */
  look: [number, number] | null;
}

export interface L2dManifest {
  format: 1;
  /** 輸出時的 psd2live 版本;沒寫是 null。 */
  runtime: string | null;
  name: string;
  /** 模型檔名(l2d 資料夾裡,.p2lrt)。 */
  model: string;
  /** poster 檔名(l2d 資料夾裡,png/webp/jpg);沒有是 null。 */
  poster: string | null;
  /** 模型畫布大小 [寬, 高];沒寫是 null(以載入後的模型為準)。 */
  canvas: [number, number] | null;
  /** 各處的裁切範圍;null 表示整張模型放進去。 */
  view: Record<L2dPlace, L2dFocus | null>;
  /** 6 種表情的對應;manifest 沒寫的用 DEFAULT_STATES。 */
  states: Record<L2dMood, L2dStateMap>;
  /** 點擊與上線的反應(reactions,選用);沒寫的用內建的(l2d-react.ts)。 */
  reactions: Partial<Record<L2dReaction, L2dReactionMap>>;
  /** 頭的下緣(模型畫布的 y,選用),用來分辨點到頭還是身體。 */
  headBottom: number | null;
  /** 幀率上限(fpsCap,選用);預設 LIVE_FPS,夾在 FPS_RANGE 之間。 */
  fps: number;
}

const empty = (): L2dStateMap => ({ expression: null, clip: null, params: {}, look: null });

/**
 * manifest 沒寫 states(或沒寫某個表情)時的預設對應,依 psd2live 常見的表情名稱(smile、sad、surprised、sleepy……)。
 * 模型沒有這些名稱時會被略過,只剩眨眼、呼吸、視線這些內建動態。
 */
export const DEFAULT_STATES: Record<L2dMood, L2dStateMap> = {
  neutral: empty(),
  thinking: { ...empty(), look: [0.45, 0.55] },
  busy: { ...empty(), look: [0, -0.35] },
  asking: { ...empty(), expression: 'surprised' },
  troubled: { ...empty(), expression: 'sad' },
  asleep: { ...empty(), expression: 'sleepy', params: { ParamEyeLOpen: 0, ParamEyeROpen: 0 } },
};

/** 一般的檔名:不含路徑分隔字元、冒號、..、控制字元,長度有限,副檔名要在清單裡。用來擋掉跳出 l2d 資料夾的名稱。 */
export function safeFileName(name: unknown, exts: readonly string[]): string | null {
  if (typeof name !== 'string') return null;
  const n = name.trim();
  if (!n || n.length > 100 || n === '.' || n === '..' || n.includes('..') || /[\\/:*?"<>|\x00-\x1f]/.test(n) || /[. ]$/.test(n)) return null;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) return null;
  const ext = n.slice(n.lastIndexOf('.') + 1).toLowerCase();
  return n.includes('.') && exts.includes(ext) ? n : null;
}

export const MODEL_EXTS = ['p2lrt'] as const;
export const POSTER_EXTS = ['png', 'webp', 'jpg', 'jpeg'] as const;

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function parseFocus(v: unknown): L2dFocus | null | undefined {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length !== 4 || !v.every(isNum)) return undefined;
  const [x, y, w, h] = v as number[];
  return w > 0 && h > 0 ? [x, y, w, h] : undefined;
}

function name(v: unknown): string | null | undefined {
  if (v === null || v === undefined || v === '') return null;
  return typeof v === 'string' && v.length <= MAX_NAME ? v : undefined;
}

/** 一個表情的對應;格式不對的欄位當成沒寫(記進 warnings),不讓整份 manifest 失效。 */
function parseState(v: unknown, mood: string, warnings: string[]): L2dStateMap | null {
  if (v === undefined) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) { warnings.push(`states.${mood} 不是物件,改用預設`); return null; }
  const o = v as Record<string, unknown>;
  const out = empty();
  const expression = name(o.expression);
  if (expression === undefined) warnings.push(`states.${mood}.expression 格式不對`); else out.expression = expression;
  const clip = name(o.clip);
  if (clip === undefined) warnings.push(`states.${mood}.clip 格式不對`); else out.clip = clip;
  if (o.params !== undefined) {
    if (!o.params || typeof o.params !== 'object' || Array.isArray(o.params)) warnings.push(`states.${mood}.params 不是物件`);
    else {
      for (const [k, val] of Object.entries(o.params as Record<string, unknown>).slice(0, MAX_PARAMS)) {
        if (k && k.length <= MAX_NAME && isNum(val)) out.params[k] = val;
        else warnings.push(`states.${mood}.params.${k.slice(0, 40)} 格式不對`);
      }
    }
  }
  if (o.look !== undefined && o.look !== null) {
    if (Array.isArray(o.look) && o.look.length === 2 && o.look.every(isNum)) out.look = [clamp(o.look[0], -1, 1), clamp(o.look[1], -1, 1)];
    else warnings.push(`states.${mood}.look 格式不對`);
  }
  return out;
}

export type ManifestResult = { ok: true; manifest: L2dManifest; warnings: string[] } | { ok: false; error: string };

/**
 * 檢查 manifest.json 的內容(已經 JSON.parse 過的值)。必要欄位:format 1、model(.p2lrt 檔名)。
 * 其他欄位格式不對時忽略並記進 warnings;檔名有路徑或 .. 一律拒絕。
 */
export function parseL2dManifest(raw: unknown): ManifestResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'manifest 不是 JSON 物件' };
  const o = raw as Record<string, unknown>;
  if (o.format !== 1) return { ok: false, error: `不支援的 format:${JSON.stringify(o.format)?.slice(0, 20)}` };
  const model = safeFileName(o.model, MODEL_EXTS);
  if (!model) return { ok: false, error: 'model 必須是 l2d 資料夾裡的 .p2lrt 檔名' };
  const warnings: string[] = [];
  let poster: string | null = null;
  if (o.poster !== undefined && o.poster !== null) {
    poster = safeFileName(o.poster, POSTER_EXTS);
    if (!poster) return { ok: false, error: 'poster 必須是 l2d 資料夾裡的圖檔檔名' };
  }
  const runtime = typeof o.runtime === 'string' && o.runtime.length <= 40 ? o.runtime : null;
  if (o.runtime !== undefined && runtime === null) warnings.push('runtime 格式不對');
  let canvas: [number, number] | null = null;
  if (Array.isArray(o.canvas) && o.canvas.length === 2 && o.canvas.every(isNum) && o.canvas[0] > 0 && o.canvas[1] > 0) canvas = [o.canvas[0], o.canvas[1]];
  else if (o.canvas !== undefined) warnings.push('canvas 格式不對');
  // view.focus:一個矩形(兩處共用),或 { dialog, meeting } 各一組
  const view: Record<L2dPlace, L2dFocus | null> = { dialog: null, meeting: null };
  const v = o.view as Record<string, unknown> | undefined;
  if (v && typeof v === 'object' && v.focus !== undefined) {
    const f = v.focus;
    const one = parseFocus(f);
    if (one !== undefined) { view.dialog = one; view.meeting = one; }
    else if (f && typeof f === 'object' && !Array.isArray(f)) {
      for (const place of ['dialog', 'meeting'] as const) {
        const p = (f as Record<string, unknown>)[place];
        if (p === undefined) continue;
        const r = parseFocus(p);
        if (r === undefined) warnings.push(`view.focus.${place} 格式不對`); else view[place] = r;
      }
      if (view.meeting === null && (f as Record<string, unknown>).meeting === undefined) view.meeting = view.dialog;
    } else warnings.push('view.focus 格式不對');
  }
  const states = {} as Record<L2dMood, L2dStateMap>;
  const s = o.states;
  if (s !== undefined && (!s || typeof s !== 'object' || Array.isArray(s))) warnings.push('states 不是物件,全部用預設');
  for (const mood of L2D_MOODS) {
    const mine = s && typeof s === 'object' && !Array.isArray(s) ? parseState((s as Record<string, unknown>)[mood], mood, warnings) : null;
    states[mood] = mine ?? structuredClone(DEFAULT_STATES[mood]);
  }
  const reactions: L2dManifest['reactions'] = {};
  const rs = o.reactions;
  if (rs !== undefined) {
    if (!rs || typeof rs !== 'object' || Array.isArray(rs)) warnings.push('reactions 不是物件,全部用內建的');
    else for (const k of L2D_REACTIONS) {
      const v = (rs as Record<string, unknown>)[k];
      if (v === undefined) continue;
      if (!v || typeof v !== 'object' || Array.isArray(v)) { warnings.push(`reactions.${k} 不是物件,改用內建的`); continue; }
      const r = v as Record<string, unknown>;
      const map: L2dReactionMap = { clip: null, ms: null };
      if (r.expression !== undefined) {
        const e = name(r.expression);
        if (e === undefined) warnings.push(`reactions.${k}.expression 格式不對`); else map.expression = e;
      }
      const clip = name(r.clip);
      if (clip === undefined) warnings.push(`reactions.${k}.clip 格式不對`); else map.clip = clip;
      if (r.ms !== undefined) { if (isNum(r.ms)) map.ms = Math.round(clamp(r.ms, REACTION_MS[0], REACTION_MS[1])); else warnings.push(`reactions.${k}.ms 不是數字`); }
      reactions[k] = map;
    }
  }
  let headBottom: number | null = null;
  if (o.headBottom !== undefined) { if (isNum(o.headBottom)) headBottom = o.headBottom; else warnings.push('headBottom 不是數字'); }
  const nm = typeof o.name === 'string' ? o.name.slice(0, 80) : '';
  let fps = LIVE_FPS;
  if (o.fpsCap !== undefined) {
    if (isNum(o.fpsCap)) fps = Math.round(clamp(o.fpsCap, FPS_RANGE[0], FPS_RANGE[1]));
    else warnings.push('fpsCap 不是數字');
  }
  return { ok: true, manifest: { format: 1, runtime, name: nm, model, poster, canvas, view, states, reactions, headBottom, fps }, warnings };
}

/** manifest 記的 psd2live 版本和打包的播放器相容嗎?沒寫版本視為相容(交給載入結果判斷)。 */
export function runtimeCompatible(runtime: string | null): boolean {
  if (runtime === null) return true;
  const m = /^(\d+)\.\d+(\.\d+)?/.exec(runtime.trim());
  return !!m && L2D_RUNTIME_MAJORS.includes(Number(m[1]));
}

/**
 * 模型檔頭:開頭是 "P2LRT",後面的版本是 1(v1)或低 16 位元是 2(v2)。
 * 先看檔頭,格式不對就不交給 runtime(省下複製 27 MB 進 wasm 記憶體)。
 */
export function checkModelHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 32) return false;
  if (String.fromCharCode(...bytes.subarray(0, 5)) !== 'P2LRT') return false;
  const version = bytes[8] | (bytes[9] << 8) | (bytes[10] << 16) | (bytes[11] << 24);
  return version === 1 || (version & 0xffff) === 2;
}

/** 模型實際有的名稱(載入後的 player.expressions、clips、parameters)。 */
export interface L2dRigNames { expressions: readonly string[]; clips: readonly string[]; parameters: readonly string[] }

export interface ResolvedState {
  mood: L2dMood;
  expression: string | null;
  clip: string | null;
  params: [string, number][];
  look: [number, number] | null;
  /** 模型裡沒有、被略過的名稱(除錯用)。 */
  skipped: string[];
  /** 這個表情的設定全部找不到,改用 neutral 的對應。 */
  fellBack: boolean;
}

function resolveOne(map: L2dStateMap, rig: L2dRigNames, skipped: string[]): Omit<ResolvedState, 'mood' | 'skipped' | 'fellBack'> & { named: number; found: number } {
  let named = 0, found = 0;
  const pick = (n: string | null, list: readonly string[], kind: string): string | null => {
    if (n === null) return null;
    named++;
    if (list.includes(n)) { found++; return n; }
    skipped.push(`${kind}:${n}`);
    return null;
  };
  const expression = pick(map.expression, rig.expressions, 'expression');
  const clip = pick(map.clip, rig.clips, 'clip');
  const params: [string, number][] = [];
  for (const [k, v] of Object.entries(map.params)) {
    named++;
    if (rig.parameters.includes(k)) { found++; params.push([k, v]); } else skipped.push(`param:${k}`);
  }
  return { expression, clip, params, look: map.look, named, found };
}

/**
 * 把主控台的表情換成這個模型實際可用的設定:模型裡沒有的名稱略過;
 * 這個表情有寫名稱卻一個都找不到(而且沒有固定視線)時,整組退回 neutral 的對應。
 */
export function resolveState(manifest: L2dManifest, mood: L2dMood, rig: L2dRigNames): ResolvedState {
  const skipped: string[] = [];
  const mine = resolveOne(manifest.states[mood] ?? empty(), rig, skipped);
  if (mood !== 'neutral' && mine.named > 0 && mine.found === 0 && mine.look === null) {
    const n = resolveOne(manifest.states.neutral, rig, skipped);
    return { mood, expression: n.expression, clip: n.clip, params: n.params, look: n.look, skipped, fellBack: true };
  }
  return { mood, expression: mine.expression, clip: mine.clip, params: mine.params, look: mine.look, skipped, fellBack: false };
}

/**
 * 裁切範圍換成 P2LPlayer.view(zoom、x、y,元素的 CSS 像素):把模型畫布上的 [x, y, w, h] 置中、完整放進 elW × elH 的元素。
 * 沒有範圍時整張模型放進去。算法同 Imare 的 nexus-l2d-probe(applyFocus)。
 */
export function focusView(focus: L2dFocus | null, rigW: number, rigH: number, elW: number, elH: number): { zoom: number; x: number; y: number } {
  if (!focus || rigW <= 0 || rigH <= 0 || elW <= 0 || elH <= 0) return { zoom: 1, x: 0, y: 0 };
  const base = Math.min(elW / rigW, elH / rigH);
  const [fx, fy, fw, fh] = focus;
  const s = Math.min(elW / fw, elH / fh);
  return { zoom: s / base, x: (rigW / 2 - (fx + fw / 2)) * s, y: (rigH / 2 - (fy + fh / 2)) * s };
}

// ---------- 「立繪」顯示設定:關/靜態/動態(自動)

export type PortraitMode = 'off' | 'static' | 'live';
export const PORTRAIT_MODES: readonly PortraitMode[] = ['off', 'static', 'live'];
export const PORTRAIT_MODE_LABEL: Record<PortraitMode, string> = { off: '關', static: '靜態', live: '動態(自動)' };

/**
 * 讀 localStorage 的 nexus.portrait。舊版存的是開關:'0' 是關;'1' 或沒設定改成「動態(自動)」——
 * 沒有 l2d 資料夾的角色在動態模式下顯示的就是原本的靜態圖,所以舊設定的畫面不變。
 */
export function portraitModeFrom(stored: string | null): PortraitMode {
  if (stored === '0' || stored === 'off') return 'off';
  if (stored === 'static') return 'static';
  return 'live';
}

/** 設定按鈕依序切換:動態 → 靜態 → 關 → 動態。 */
export function nextPortraitMode(m: PortraitMode): PortraitMode {
  return m === 'live' ? 'static' : m === 'static' ? 'off' : 'live';
}

// ---------- 動畫名額

/**
 * 同時最多幾個即時動畫。畫面上同時只有一個立繪:App 只會顯示選取節點的對話視窗或會議室其中一個(room && !selected),
 * 會議室也只顯示正在發言的那一位;換角色時舊元件先清理(釋放名額)再掛新的,所以 1 個就夠。其他立繪顯示靜態圖,不建立 player。
 */
export const LIVE_SLOTS = 1;
/** 即時動畫的幀率上限(預設);manifest 的 fpsCap 可以調低,範圍 FPS_RANGE。 */
export const LIVE_FPS = 30;
export const FPS_RANGE: readonly [number, number] = [10, 30];

/** 播放器 runtime 的 ABI(p2l_abi_version(),major << 16 | minor)能不能用。 */
export function abiCompatible(v: number): boolean {
  return Number.isInteger(v) && v >>> 16 === L2D_ABI_MAJOR && (v & 0xffff) >= L2D_ABI_MINOR;
}

/** 模型檔頭的格式主版號(v1 是 1、v2 是 2);不是 .p2lrt 回傳 0。 */
export function modelMajor(bytes: Uint8Array): number {
  if (!checkModelHeader(bytes)) return 0;
  const version = bytes[8] | (bytes[9] << 8) | (bytes[10] << 16) | (bytes[11] << 24);
  return version === 1 ? 1 : version & 0xffff;
}

/** p2l_format_support() 的字串(例如 "1,2 STRS/1 CANV/1 ...",開頭是支援的主版號)有沒有列出這個模型的格式主版號。 */
export function formatSupported(support: string, bytes: Uint8Array): boolean {
  const major = modelMajor(bytes);
  const majors = (support.trim().split(/\s+/)[0] ?? '').split(',').map(Number);
  return major > 0 && majors.includes(major);
}

/**
 * 動畫名額:先到先得,最多 max 個;沒拿到的排隊,有人釋放時依序補上(呼叫 onGrant)。
 * 純邏輯,不管 WebGL;畫面端每個立繪元件掛載時 request、卸載時 release。
 */
export class LiveSlots {
  private active: string[] = [];
  private waiting: { id: string; grant: () => void }[] = [];
  readonly max: number;
  constructor(max = LIVE_SLOTS) { this.max = max; }

  /** 要一個名額。拿到了馬上回傳 true(不呼叫 grant);排隊時回傳 false,之後輪到再呼叫 grant。同一個 id 重複要不會多佔。 */
  request(id: string, grant: () => void): boolean {
    if (this.active.includes(id)) return true;
    if (this.active.length < this.max) { this.active.push(id); return true; }
    const w = this.waiting.find(x => x.id === id);
    if (w) w.grant = grant; else this.waiting.push({ id, grant });
    return false;
  }

  /** 釋放名額(或取消排隊);空出來的名額交給排最前面的。 */
  release(id: string): void {
    this.waiting = this.waiting.filter(x => x.id !== id);
    const i = this.active.indexOf(id);
    if (i < 0) return;
    this.active.splice(i, 1);
    while (this.active.length < this.max && this.waiting.length) {
      const next = this.waiting.shift()!;
      this.active.push(next.id);
      try { next.grant(); } catch { /* 元件自己處理 */ }
    }
  }

  holders(): string[] { return [...this.active]; }
  queued(): string[] { return this.waiting.map(x => x.id); }
}

/**
 * 幀率上限:回傳這一刻要不要畫(與上次畫的時間差夠不夠一幀)。留 2 毫秒的餘裕,
 * 60Hz 螢幕的 rAF 間隔約 16.7 毫秒,兩次畫一次剛好約 30fps。
 */
export function dueFrame(now: number, last: number, fps = LIVE_FPS): boolean {
  return now - last >= 1000 / fps - 2;
}

/**
 * 退回順序(靜態圖):這個表情的靜態圖 → neutral 的靜態圖 → l2d 的 poster。
 * 主行程依這個順序找檔案;回傳第一個存在的。
 */
export function staticFallback<T>(mood: L2dMood, find: (mood: string) => T | null, poster: () => T | null): T | null {
  return find(mood) ?? (mood === 'neutral' ? null : find('neutral')) ?? poster();
}
