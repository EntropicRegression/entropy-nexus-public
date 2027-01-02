/**
 * L2D 立繪的播放端(白板 #252)。這個模組連同播放器(p2l.js)與 wasm 是另外一個檔案,第一次需要動態立繪時才載入。
 *
 * - wasm 打包進這個檔案(base64),只 instantiate 一次,所有 player 共用;模型的位元組由主行程經 nexus-portrait://l2d/
 *   (瀏覽器版是 /api/portrait-l2d)交給畫面,用 P2LPlayer.fromBytes 建立,不走 p2l.js 自己的 fetch。
 * - 版本:runtime 的 ABI 要是 1.4 以上的 1.x(abiCompatible),模型的格式主版號要在 p2l_format_support() 裡;不符合就丟出錯誤,呼叫端退回靜態圖。
 * - 所有 player 共用一個 requestAnimationFrame 迴圈,各自依 manifest 的 fpsCap(預設 30fps)畫;視窗隱藏、元素不在畫面上時不畫。
 * - 卸載:stop → dispose → WEBGL_lose_context.loseContext()(只 dispose 會漏 GPU 記憶體,Imare 實測 50 次掛載 239→486 MB)。
 *   註:P2LPlayer.fromBytes 本身在載入貼圖時失敗的話,p2l.js 不會釋放已經建立的 rig(wasm 記憶體);播放器原樣使用,不在這裡修補。
 */
import { P2LPlayer, type P2LRuntime } from './vendor/p2l/p2l.js';
import wasmBase64 from './vendor/p2l/p2l_runtime.wasm?base64';
import { abiCompatible, dueFrame, focusView, formatSupported, L2D_LIMITS, resolveState, type L2dManifest, type L2dMood, type L2dPlace, type ResolvedState } from '../../shared/l2d';
import { isHead, isScaled, resolveGesture, TapCounter, trackAt, type L2dReaction, type ResolvedGesture } from '../../shared/l2d-react';
import type { L2dCue } from '../../shared/l2d-cues';
import { motionOff, onMotionChange } from './motion-mode';
import { speechLevel, wantLipSync } from './sound';

const BLINK = 1, BREATH = 2, LOOK = 4, LIP = 8;
const ALL = BLINK | BREATH | LOOK;

let runtime: Promise<P2LRuntime> | null = null;

function cString(rt: P2LRuntime, pointer: number): string {
  const b = new Uint8Array(rt.memory.buffer, pointer);
  let e = 0;
  while (b[e]) e++;
  return new TextDecoder().decode(b.subarray(0, e));
}

/** 共用的 runtime:wasm 只 instantiate 一次;ABI 不相容就不用。 */
function loadRuntime(): Promise<P2LRuntime> {
  runtime ??= (async () => {
    const bin = atob(wasmBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const rt = instance.exports as P2LRuntime;
    const abi = typeof rt.p2l_abi_version === 'function' ? rt.p2l_abi_version() : 0;
    if (!abiCompatible(abi)) throw new Error(`播放器 runtime 的 ABI ${abi >>> 16}.${abi & 0xffff} 不相容`);
    return rt;
  })();
  runtime.catch(() => { runtime = null; });
  return runtime;
}

/** L2D 檔案的網址:桌面版走 nexus-portrait://l2d/,瀏覽器版走 /api/portrait-l2d。v 是模型檔的版本(大小與修改時間),換檔後不會讀到舊的快取。 */
export function l2dUrl(character: string, file: 'manifest' | 'model' | 'poster', v = ''): string {
  const q = v ? `v=${encodeURIComponent(v)}` : '';
  return window.nexus.uploadFile
    ? `/api/portrait-l2d?c=${encodeURIComponent(character)}&f=${file}${q ? `&${q}` : ''}`
    : `nexus-portrait://l2d/${encodeURIComponent(character)}/${file}${q ? `?${q}` : ''}`;
}

/** 最近用過的模型位元組(會議室換發言者會重新掛載,留兩份免得每次重讀 27 MB)。鍵是角色加模型檔的版本。 */
const models = new Map<string, Promise<Uint8Array>>();
const MODEL_CACHE = 2;

/** 切到靜態或關時呼叫:放掉留著的模型位元組。 */
export function clearModelCache(): void {
  models.clear();
}

function modelBytes(character: string, version: string): Promise<Uint8Array> {
  const key = `${character}\n${version}`;
  const hit = models.get(key);
  if (hit) { models.delete(key); models.set(key, hit); return hit; }
  const p = (async () => {
    const r = await fetch(l2dUrl(character, 'model', version));
    if (!r.ok) throw new Error(`讀不到模型(${r.status})`);
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.length > L2D_LIMITS.model) throw new Error('模型太大');
    return buf;
  })();
  p.catch(() => models.delete(key));
  models.set(key, p);
  while (models.size > MODEL_CACHE) models.delete(models.keys().next().value!);
  return p;
}

interface Entry {
  player: P2LPlayer;
  canvas: HTMLCanvasElement;
  agentId: string;
  state: ResolvedState;
  visible: boolean;
  fps: number;
  /** 上次畫的時間(幀率上限)與上次更新的時間(動畫的時間差)。 */
  drawn: number;
  last: number;
  lipOn: boolean;
  lip: number;
  /** 正在播的反應(點擊、上線);t 是已經播了幾毫秒。 */
  act: { g: ResolvedGesture; t: number; expressed: boolean } | null;
  /** 參數的預設值與範圍。 */
  ranges: Map<string, { min: number; max: number; default: number }>;
  /** 換表情(一樣的不重設)。 */
  wear: (id: string | null) => void;
  endAct: () => void;
}

const entries = new Set<Entry>();
let frame = 0;
const mouse = { x: NaN, y: NaN };

function tick(now: number): void {
  frame = 0;
  if (!entries.size || document.hidden) return;
  for (const e of entries) {
    if (!e.visible) { e.last = now; continue; }
    if (!dueFrame(now, e.drawn, e.fps)) continue;
    e.drawn = now;
    try { step(e, now); } catch (err) { console.warn('L2D 立繪更新失敗', err); }
  }
  frame = requestAnimationFrame(tick);
}

function step(e: Entry, now: number): void {
  const p = e.player;
  const dt = Math.min((now - e.last) / 1000, 0.1);
  // 反應照實際經過的時間走,更新很慢時(視窗被蓋住)也會準時結束
  const passed = Math.min(now - e.last, 1000);
  e.last = now;
  const asleep = e.state.mood === 'asleep';
  // 每幀都套用的參數(例如 asleep 閉眼)
  for (const [k, v] of e.state.params) p.setParameter(k, v);
  if (e.act) stepAct(e, e.act, passed);
  // 視線:狀態有指定就固定,否則跟著滑鼠
  if (e.state.look && !e.act) p.lookAt(e.state.look[0], e.state.look[1]);
  else if (Number.isFinite(mouse.x)) {
    const r = e.canvas.getBoundingClientRect();
    const x = (mouse.x - (r.left + r.width / 2)) / Math.max(r.width * 2, 1);
    const y = -(mouse.y - (r.top + r.height * 0.3)) / Math.max(r.height, 1);
    p.lookAt(Math.max(-1, Math.min(1, x)), Math.max(-1, Math.min(1, y)));
  }
  // 嘴型:這個節點的語音在念時跟著音量;念完送一次 lipSync(0) 並關掉嘴型同步。
  // 休眠時不做嘴型:p2l.js 的 lipSync() 會把自動眨眼一起打開
  const level = e.agentId && !asleep ? speechLevel(e.agentId) : 0;
  e.lip = level > e.lip ? level : e.lip * 0.6 + level * 0.4;
  if (e.lip > 0.02) {
    p.lipSync(e.lip);
    e.lipOn = true;
    // lipSync() 會把自動眨眼打開;反應正在控制眼睛時關回去
    if (e.act) p.behaviors(flagsOf(e) | LIP);
  }
  else if (e.lipOn) { p.lipSync(0); p.behaviors(flagsOf(e)); e.lipOn = false; e.lip = 0; }
  p.update(dt);
  p.draw();
}

/** 休眠時、以及反應正在控制眼睛時關掉自動眨眼。 */
const flagsOf = (e: Entry): number => (e.state.mood === 'asleep' || e.act?.g.tracks.some(([k]) => isScaled(k)) ? BREATH | LOOK : ALL);

/** 反應的一幀:在狀態的參數上面疊動作,到時間就還原。開機畫面還蓋著時停在第一格。 */
function stepAct(e: Entry, act: NonNullable<Entry['act']>, ms: number): void {
  if (act.g.kind !== 'online' || !document.querySelector('.boot')) act.t += ms;
  const t = act.t / act.g.ms;
  if (t >= 1) { e.endAct(); return; }
  if (!act.expressed && t >= act.g.exprAt) {
    act.expressed = true;
    if (act.g.expression) e.wear(act.g.expression);
  }
  for (const [k, track] of act.g.tracks) {
    const r = e.ranges.get(k);
    if (!r) continue;
    const base = e.state.params.find(([n]) => n === k)?.[1] ?? r.default;
    const v = isScaled(k) ? r.default * trackAt(track, t) : base + trackAt(track, t);
    e.player.setParameter(k, Math.max(r.min, Math.min(r.max, v)));
  }
}

/** 點到的位置有沒有畫到角色(透明的地方不算)。畫完馬上讀,不需要保留繪圖緩衝區。 */
function onModel(p: P2LPlayer, clientX: number, clientY: number): boolean {
  const r = p.canvas.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  p.draw();
  const px = new Uint8Array(4);
  p.gl.bindFramebuffer(p.gl.FRAMEBUFFER, null);
  p.gl.readPixels(Math.floor(((clientX - r.left) / r.width) * p.canvas.width), Math.floor((1 - (clientY - r.top) / r.height) * p.canvas.height), 1, 1, p.gl.RGBA, p.gl.UNSIGNED_BYTE, px);
  return px[3] > 24;
}

function kick(): void {
  if (!frame && entries.size && !document.hidden) frame = requestAnimationFrame(tick);
}

let listening = false;
function listen(): void {
  if (listening) return;
  listening = true;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (frame) cancelAnimationFrame(frame); frame = 0; }
    else { const now = performance.now(); for (const e of entries) e.last = now; kick(); }
  });
  window.addEventListener('pointermove', ev => { mouse.x = ev.clientX; mouse.y = ev.clientY; }, { passive: true });
}

export interface LiveHandle {
  setMood(mood: L2dMood): void;
  /** 點了畫面上的這個位置:點到角色就做反應,回傳是哪一種;點到空白處是 null。 */
  tap(clientX: number, clientY: number): L2dReaction | null;
  /** 收到指令、任務完成:manifest 有設定而且看得到角色時播,回傳有沒有播。 */
  cue(kind: L2dCue): boolean;
  dispose(): void;
  /** 除錯與測試用:模型實際有的表情、動作,以及目前套用的設定。 */
  info(): { expressions: string[]; clips: string[]; state: ResolvedState; /** 播放器實際在播的動作片段。 */ playing: string | null; act: L2dReaction | null };
}

/** stop → dispose → loseContext;context 已經被收回時不再 loseContext。 */
function release(player: P2LPlayer, lost: boolean): void {
  try { player.stop(); player.dispose(); } catch { /* context 已經沒了 */ }
  if (!lost) { try { player.gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch { /* 略過 */ } }
}

/**
 * 在 canvas 上建立一個 player。失敗會丟出錯誤(呼叫端退回靜態圖);WebGL context 被瀏覽器收回時呼叫 onLost。
 * canvas 要已經在畫面上、有大小,而且是新的(用過 loseContext 的 canvas 不能再用)。version 是主行程給的模型檔版本。
 */
export async function mountLive(o: { canvas: HTMLCanvasElement; character: string; manifest: L2dManifest; version: string; place: L2dPlace; mood: L2dMood; agentId: string; /** 一出現就播上線動畫。 */ online?: boolean; onLost: () => void }): Promise<LiveHandle> {
  listen();
  const [rt, bytes] = await Promise.all([loadRuntime(), modelBytes(o.character, o.version)]);
  const support = typeof rt.p2l_format_support === 'function' ? cString(rt, rt.p2l_format_support()) : '';
  if (!formatSupported(support, bytes)) throw new Error(`播放器不支援這個模型的格式(支援:${support.split(' ')[0] || '未知'})`);
  const player = await P2LPlayer.fromBytes(o.canvas, rt, bytes);
  // fromBytes 之後任何一步失敗都要釋放 player 與 context,再把錯誤丟回去
  let cleanup: (() => void) | null = null;
  try {
    const focus = o.manifest.view[o.place];
    const fit = () => { player.view = focusView(focus, player.width, player.height, o.canvas.clientWidth, o.canvas.clientHeight); };
    fit();
    // 參數的預設值:離開設過參數的表情(例如 asleep 把眼睛設成 0)時要還原,setParameter 設的值會一直留著
    const ranges = new Map(player.parameterRanges().map(r => [r.id, r]));
    const e: Entry = { player, canvas: o.canvas, agentId: o.agentId, state: resolveState(o.manifest, o.mood, player), visible: true, fps: o.manifest.fps, drawn: 0, last: performance.now(), lipOn: false, lip: 0, act: null, ranges, wear: id => wear(id), endAct: () => endAct() };
    let clip: string | null = null;
    // 目前套用的表情;一樣的不重設,免得又淡入一次
    let worn: string | null = null;
    const wear = (id: string | null) => { if (id !== worn) { worn = id; player.expression(id); } };
    // 狀態的動作片段:減少動態時不播;反應正在播自己的片段時只記下來,播完(endAct)再換上
    const syncClip = () => {
      const want = motionOff() ? null : e.state.clip;
      if (want === clip) return;
      clip = want;
      if (!e.act?.g.clip) player.play(clip);
    };
    let asleep = false;
    const apply = (s: ResolvedState, first = false) => {
      const prev = first ? [] : e.state.params;
      e.state = s;
      for (const [k] of prev) if (!s.params.some(([n]) => n === k)) player.setParameter(k, ranges.get(k)?.default ?? 0);
      // 反應播到一半時表情先不換,播完再套用
      if (!e.act) wear(s.expression);
      syncClip();
      // 休眠:關掉自動眨眼(只留呼吸與視線),醒來再打開;嘴型同步也先關掉
      const sleepNow = s.mood === 'asleep';
      if (sleepNow !== asleep || first) {
        asleep = sleepNow;
        if (asleep && e.lipOn) { player.lipSync(0); e.lipOn = false; e.lip = 0; }
        player.behaviors(flagsOf(e));
      }
    };
    /** 結束反應:動過的參數、表情、動作片段與眨眼都回到目前狀態的樣子。 */
    const endAct = () => {
      const act = e.act;
      if (!act) return;
      e.act = null;
      for (const [k] of act.g.tracks) player.setParameter(k, e.state.params.find(([n]) => n === k)?.[1] ?? ranges.get(k)?.default ?? 0);
      wear(e.state.expression);
      if (act.g.clip) player.play(clip);
      player.behaviors(flagsOf(e));
    };
    const react = (kind: L2dReaction): L2dReaction | null => {
      const g = resolveGesture(kind, o.manifest.reactions[kind], player, motionOff());
      if (!g) return null;
      endAct();
      // 等你處理、出錯時的表情有意義,只做動作不換表情
      if (e.state.mood === 'asking' || e.state.mood === 'troubled') g.expression = null;
      e.act = { g, t: 0, expressed: false };
      if (kind === 'online') wear(null);
      if (g.clip) player.play(g.clip);
      player.behaviors(flagsOf(e));
      kick();
      return kind;
    };
    const taps = new TapCounter();
    apply(e.state, true);
    // 第一幀之前就擺好低頭閉眼的姿勢,才不會先看到睜眼的樣子
    // 正在等你處理或出錯的不播,表情要馬上看得到
    if (o.online && !motionOff() && o.mood !== 'asking' && o.mood !== 'troubled' && react('online')) stepAct(e, e.act!, 0);
    const resize = new ResizeObserver(fit);
    resize.observe(o.canvas);
    // 元素不在畫面上(捲走、display:none、對話視窗收起)時不畫
    const seen = new IntersectionObserver(list => { for (const it of list) e.visible = it.isIntersecting; if (e.visible) kick(); });
    seen.observe(o.canvas);
    const unwantLip = o.agentId ? wantLipSync(o.agentId) : () => {};
    // 播到一半改成減少動態:馬上停下反應與狀態的片段
    const offMotion = onMotionChange(() => { if (motionOff()) endAct(); syncClip(); });
    let disposed = false;
    const dispose = (lost = false) => {
      if (disposed) return;
      disposed = true;
      entries.delete(e);
      seen.disconnect();
      resize.disconnect();
      unwantLip();
      offMotion();
      o.canvas.removeEventListener('webglcontextlost', onLost);
      release(player, lost);
    };
    const onLost = (ev: Event) => { ev.preventDefault(); dispose(true); o.onLost(); };
    o.canvas.addEventListener('webglcontextlost', onLost);
    cleanup = () => dispose(false);
    entries.add(e);
    // 先畫一幀,避免第一個 rAF 之前看到空白
    player.update(0);
    player.draw();
    kick();
    return {
      setMood: mood => {
        if (disposed || mood === e.state.mood) return;
        const woke = e.state.mood === 'asleep' && mood !== 'asleep';
        // 睡著、等你處理、出錯要馬上看得出來,不等反應播完
        if (woke || mood === 'asleep' || mood === 'asking' || mood === 'troubled') endAct();
        apply(resolveState(o.manifest, mood, player));
        if (woke && mood !== 'asking' && mood !== 'troubled' && !motionOff()) react('online');
      },
      tap: (x, y) => {
        // 上線動畫與搖頭抗議播完之前不打斷(還在連點的話,抗議會一閃就被蓋掉)
        if (disposed || e.act?.g.kind === 'online' || e.act?.g.kind === 'annoyed' || !onModel(player, x, y)) return null;
        if (e.state.mood === 'asleep') return react('asleep');
        if (taps.tap(performance.now())) return react('annoyed');
        const head = isHead(player.toRig(x, y)[1], player.hitTest(x, y), focus, player.height, o.manifest.headBottom);
        return react(head ? 'head' : 'body');
      },
      cue: kind => {
        // 看不到、睡著、上線動畫或搖頭抗議播到一半時略過,不補播
        if (disposed || motionOff() || !e.visible || document.hidden || document.querySelector('.boot')) return false;
        if (e.state.mood === 'asleep' || e.act?.g.kind === 'online' || e.act?.g.kind === 'annoyed') return false;
        // 佇列的下一個任務緊接著開始時,讓完成的動作播完
        if (kind === 'order' && e.act?.g.kind === 'done') return false;
        if (react(kind) === null) return false;
        // 只設了表情、而現在的狀態不換表情:沒有東西可播,不算播過
        if (e.act && !e.act.g.clip && !e.act.g.expression && !e.act.g.tracks.length) { endAct(); return false; }
        return true;
      },
      dispose: () => dispose(false),
      info: () => ({ expressions: [...player.expressions], clips: [...player.clips], state: e.state, playing: player.clips[rt.p2l_clip_playing(player.rig)] ?? null, act: e.act?.g.kind ?? null }),
    };
  } catch (err) {
    if (cleanup) cleanup(); else release(player, false);
    throw err;
  }
}
