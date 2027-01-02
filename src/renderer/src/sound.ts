import { useSyncExternalStore } from 'react';
import type { SpeechNotice } from '../../shared/types';
import { speechUnits } from '../../shared/speech-summary';
import { speechPhrase } from '../../shared/speech-phrases';

// 提示音:只在節點進入待授權或異常時響一聲,其他狀態保持安靜。
let ctx: AudioContext | null = null;

const KEY = 'nexus.muted';

export const isMuted = (): boolean => localStorage.getItem(KEY) === '1';
export const setMuted = (m: boolean): void => localStorage.setItem(KEY, m ? '1' : '0');

function tone(freq: number, start: number, duration: number, gain: number): void {
  if (!ctx) return;
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.value = freq;
  amp.gain.setValueAtTime(0, ctx.currentTime + start);
  amp.gain.linearRampToValueAtTime(gain, ctx.currentTime + start + 0.015);
  amp.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + start + duration);
  osc.connect(amp).connect(ctx.destination);
  osc.start(ctx.currentTime + start);
  osc.stop(ctx.currentTime + start + duration + 0.02);
}

export function chime(kind: 'ask' | 'fault'): void {
  if (isMuted()) return;
  try {
    ctx ??= new AudioContext();
    // 自我檢查用:記錄提示音實際送進音訊裝置的次數與狀態
    const dbg = window as unknown as { __nexusChimes?: { count: number; state: string } };
    dbg.__nexusChimes = { count: (dbg.__nexusChimes?.count ?? 0) + 1, state: ctx.state };
    if (kind === 'ask') { tone(880, 0, 0.16, 0.07); tone(1175, 0.13, 0.22, 0.07); }
    else { tone(330, 0, 0.2, 0.08); tone(247, 0.16, 0.3, 0.08); }
  } catch { /* 沒有音訊裝置時略過 */ }
}

// 介面音效:使用者自己操作時的短促回饋(切換頁面、進出對話、送出、喚醒、驗收)。預設關閉,和提示音分開設定。
// 全部即時合成,沒有音檔;音量比提示音小,不會蓋過待授權的提醒。節點之間的派工與自動送出不出聲。
const UI_KEY = 'nexus.uiSound';
export type UiSound = 'nav' | 'open' | 'back' | 'send' | 'deploy' | 'clear';
const uiListeners = new Set<() => void>();
export const isUiSoundOn = (): boolean => localStorage.getItem(UI_KEY) === '1';
export const setUiSoundOn = (on: boolean): void => { localStorage.setItem(UI_KEY, on ? '1' : '0'); uiListeners.forEach(f => f()); if (on) uiSound('send'); };
export const useUiSoundOn = (): boolean => useSyncExternalStore(f => { uiListeners.add(f); return () => { uiListeners.delete(f); }; }, isUiSoundOn);

let noise: AudioBuffer | null = null;
/** 繼電器的「喀」聲:一小段經過帶通濾波、快速衰減的雜訊。 */
function click(freq: number, start: number, duration: number, gain: number): void {
  if (!ctx) return;
  if (!noise) {
    noise = ctx.createBuffer(1, Math.round(ctx.sampleRate * 0.2), ctx.sampleRate);
    const d = noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  const t = ctx.currentTime + start;
  const src = ctx.createBufferSource(), band = ctx.createBiquadFilter(), amp = ctx.createGain();
  src.buffer = noise;
  band.type = 'bandpass';
  band.frequency.value = freq;
  band.Q.value = 1.4;
  amp.gain.setValueAtTime(gain, t);
  amp.gain.exponentialRampToValueAtTime(0.0001, t + duration);
  src.connect(band).connect(amp).connect(ctx.destination);
  src.start(t, 0, duration + 0.02);
}

export function uiSound(kind: UiSound): void {
  if (!isUiSoundOn()) return;
  try {
    ctx ??= new AudioContext();
    // 自我檢查用:依序記下播過的音效(只留最近 20 個)
    const dbg = window as unknown as { __nexusUiSounds?: UiSound[] };
    dbg.__nexusUiSounds = [...(dbg.__nexusUiSounds ?? []), kind].slice(-20);
    switch (kind) {
      case 'nav': click(2400, 0, 0.03, 0.12); click(1100, 0.045, 0.04, 0.09); break;
      case 'open': click(1800, 0, 0.03, 0.1); tone(520, 0.03, 0.09, 0.025); tone(780, 0.08, 0.12, 0.025); break;
      case 'back': click(1300, 0, 0.04, 0.1); tone(520, 0.02, 0.09, 0.02); break;
      case 'send': click(2800, 0, 0.02, 0.08); tone(990, 0.02, 0.07, 0.03); tone(1320, 0.08, 0.1, 0.03); break;
      case 'deploy': click(420, 0, 0.09, 0.22); tone(392, 0.05, 0.12, 0.03); tone(588, 0.13, 0.18, 0.03); break;
      case 'clear': click(300, 0, 0.12, 0.28); tone(660, 0.1, 0.14, 0.035); tone(880, 0.18, 0.14, 0.035); tone(1320, 0.26, 0.26, 0.03); break;
    }
  } catch { /* 沒有音訊裝置時略過 */ }
}

// 朗讀回覆:回合完成時用系統語音念出 agent 的最後一則回覆。預設關閉,設定記在本機。
const SPEAK_KEY = 'nexus.speak';

export const isSpeakOn = (): boolean => localStorage.getItem(SPEAK_KEY) === '1';
const speakListeners = new Set<() => void>();
export const setSpeakOn = (on: boolean): void => {
  localStorage.setItem(SPEAK_KEY, on ? '1' : '0');
  if (!on) stopSpeaking();
  speakListeners.forEach(f => f());
};
/** 朗讀開關的訂閱:語音面板與其他地方的畫面透過它保持同步。 */
export const subscribeSpeakOn = (f: () => void): (() => void) => { speakListeners.add(f); return () => { speakListeners.delete(f); }; };
export const useSpeakOn = (): boolean => useSyncExternalStore(subscribeSpeakOn, isSpeakOn);

/** 拿掉程式碼區塊與 Markdown 符號,只留適合念出來的文字。 */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, '(程式碼略過)')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|[-*•]|\d+[.)])\s+/gm, '')
    .replace(/\*\*|__/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500);
}

// ---------- 語音播報佇列(Phase 2a)
// 主行程經 nexus:speech 送來通知,這裡排隊依序念出:授權與提問優先、不過期(播之前確認還在等);
// 完成通知最多 5 則、超過 60 秒就丟掉、同一節點只留最新一則;故障同一節點 60 秒最多一次,
// 最多同時排 2 則不同節點的故障,再多的只在第 2 則尾端補「另有其他節點異常」。
// 每則都有逾時保護(系統語音偶爾不送結束事件),錄音時暫停,被錄音打斷的完成通知直接丟掉。

const MAX_DONE = 5;
const DONE_TTL = 60000;
const FAIL_GAP = 60000;
const MAX_FAILS = 2;

interface Item { n: SpeechNotice; text: string; extra: boolean }

let queue: Item[] = [];
let playing: Item | null = null;
let paused = false;
let token = 0;
let watchdog: number | null = null;
/** 角色聲音都沒有時要不要改念系統語音(語音設定的 systemFallback,預設關:那一則不念)。 */
let systemFallback = false;
export const setSpeechSystemFallback = (on: boolean): void => { systemFallback = on; };
/** 等主行程產生聲音的上限(本機合成每次最多 20 秒,有兩個角色可試時會更久)。 */
const RENDER_WAIT_MS = 50000;
const lastFail = new Map<string, number>();
let pendingCheck: (n: SpeechNotice) => boolean = () => true;
let onSpeaking: (speaking: boolean) => void = () => {};

/** isPending:播之前確認這則還有意義(授權或提問還在等、故障還沒恢復)。onChange:是否正在念,給停止鈕用。 */
export function initSpeech(opts: { isPending: (n: SpeechNotice) => boolean; onChange: (speaking: boolean) => void }): void {
  pendingCheck = opts.isPending;
  onSpeaking = opts.onChange;
}

/** 一則通知要念的整句;台詞表在 shared/speech-phrases.ts,語言由主行程填在通知上。 */
const phrase = (n: SpeechNotice): string => speechPhrase(n, n.lang ?? 'zh');

const urgent = (n: SpeechNotice) => n.kind === 'approval' || n.kind === 'question';

export function enqueueSpeech(n: SpeechNotice): void {
  if (!isSpeakOn()) return;
  const item: Item = { n, text: phrase(n), extra: false };
  if (n.kind === 'approval' || n.kind === 'question') {
    const same = (x: Item) => (x.n.kind === 'approval' || x.n.kind === 'question') && x.n.requestId === n.requestId;
    if (playing && same(playing) || queue.some(same)) return;
    // 插在其他等待中的授權與提問後面、一般通知前面
    const at = queue.findIndex(x => !urgent(x.n));
    if (at < 0) queue.push(item); else queue.splice(at, 0, item);
  } else if (n.kind === 'done') {
    queue = queue.filter(x => !(x.n.kind === 'done' && x.n.agentId === n.agentId));
    queue.push(item);
    const dones = queue.filter(x => x.n.kind === 'done');
    if (dones.length > MAX_DONE) queue = queue.filter(x => x !== dones[0]);
  } else {
    const prev = lastFail.get(n.agentId) ?? 0;
    const queuedSame = queue.findIndex(x => x.n.kind === 'failed' && x.n.agentId === n.agentId);
    if (queuedSame >= 0) { queue[queuedSame] = { ...item, extra: queue[queuedSame].extra }; return; }
    if (n.ts - prev < FAIL_GAP) return;
    lastFail.set(n.agentId, n.ts);
    const fails = queue.filter(x => x.n.kind === 'failed');
    if (fails.length >= MAX_FAILS) {
      const last = fails[fails.length - 1];
      if (!last.extra) { last.extra = true; last.text = last.n.lang === 'en' ? `${last.text.replace(/\.$/, '')}, and other agents also have problems.` : `${last.text.replace(/。$/, '')},另有其他節點異常。`; }
      return;
    }
    queue.push(item);
  }
  pump();
}

function clearWatchdog(): void {
  if (watchdog !== null) { clearTimeout(watchdog); watchdog = null; }
}

function pump(): void {
  if (paused || playing) return;
  const now = Date.now();
  queue = queue.filter(x => x.n.kind !== 'done' || now - x.n.ts <= DONE_TTL);
  while (queue.length) {
    const next = queue.shift()!;
    if (!pendingCheck(next.n)) continue;
    play(next);
    return;
  }
  onSpeaking(false);
}

/** 正在播放的合成語音(Phase 3:節點自己的聲音)。 */
let audio: { el: HTMLAudioElement; url: string } | null = null;

// L2D 立繪的嘴型同步(白板 #252):有動態立繪在等這個節點的聲音時,播放的語音多接一個 AnalyserNode,立繪每幀讀音量。
// 只在 AudioContext 已經在執行時接(接上之後聲音改經過 AudioContext,暫停中的 context 會讓語音沒聲音)。
let lip: { agentId: string; src: MediaElementAudioSourceNode; analyser: AnalyserNode; buf: Uint8Array<ArrayBuffer> } | null = null;
const lipWanted = new Map<string, number>();

/** 動態立繪掛載時登記要這個節點的嘴型;回傳取消登記的函式。 */
export function wantLipSync(agentId: string): () => void {
  lipWanted.set(agentId, (lipWanted.get(agentId) ?? 0) + 1);
  return () => { const n = (lipWanted.get(agentId) ?? 1) - 1; if (n > 0) lipWanted.set(agentId, n); else lipWanted.delete(agentId); };
}

/** 這個節點的語音目前的音量(0..1);沒有在念它的語音就是 0。 */
export function speechLevel(agentId: string): number {
  if (!lip || lip.agentId !== agentId) return 0;
  lip.analyser.getByteTimeDomainData(lip.buf);
  let sum = 0;
  for (const v of lip.buf) { const d = (v - 128) / 128; sum += d * d; }
  return Math.min(1, Math.sqrt(sum / lip.buf.length) * 5);
}

function attachLip(el: HTMLAudioElement, agentId: string): void {
  if (!lipWanted.has(agentId)) return;
  try {
    ctx ??= new AudioContext();
    if (ctx.state !== 'running') return;
    const src = ctx.createMediaElementSource(el);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    analyser.connect(ctx.destination);
    lip = { agentId, src, analyser, buf: new Uint8Array(analyser.fftSize) };
  } catch { /* 接不上就不做嘴型,聲音照常 */ }
}

function detachLip(): void {
  if (!lip) return;
  try { lip.src.disconnect(); lip.analyser.disconnect(); } catch { /* 已經斷開 */ }
  lip = null;
}

function stopAudio(): void {
  detachLip();
  if (!audio) return;
  audio.el.onended = null;
  audio.el.onerror = null;
  audio.el.pause();
  URL.revokeObjectURL(audio.url);
  audio = null;
}

/**
 * 依語音引擎的順序產生聲音(固定語音、本機語音合成……,見 src/main/speech.ts)。
 * 都沒有聲音或失敗時:設定打開「改用系統語音」(或根本沒啟用引擎)才念系統語音,否則這則跳過。
 */
function play(item: Item): void {
  playing = item;
  const mine = ++token;
  onSpeaking(true);
  clearWatchdog();
  // 合成本身也要有上限,太久就放棄這則(設定允許時改用系統語音)
  const skip = { skip: true } as const;
  const giveUp = () => (systemFallback ? null : skip);
  const tooSlow = new Promise<null | typeof skip>(r => { watchdog = window.setTimeout(() => r(giveUp()), RENDER_WAIT_MS); });
  void Promise.race([window.nexus.speechRender(item.n, item.text).catch(() => giveUp()), tooSlow]).then(r => {
    if (mine !== token) return;
    clearWatchdog();
    if (r && 'audio' in r) playAudio(item, r, mine);
    else if (r) skipItem(item, mine);
    else playSystem(item, mine);
  });
}

/** 這則不念(角色聲音產生不出來,而且使用者不要系統語音)。 */
function skipItem(item: Item, mine: number): void {
  // 自我檢查用:spokenLog 與 spokenVia 一一對應,跳過的也記一筆(引擎記成 skip)
  const dbg = window as unknown as { __nexusSpokenLog?: string[]; __nexusSpokenVia?: string[] };
  (dbg.__nexusSpokenLog ??= []).push(item.text);
  (dbg.__nexusSpokenVia ??= []).push('skip');
  finisher(mine)();
}

function finisher(mine: number): () => void {
  return () => {
    if (mine !== token) return;
    clearWatchdog();
    stopAudio();
    playing = null;
    pump();
  };
}

function playAudio(item: Item, r: { audio: ArrayBuffer; mime: string; engine: string }, mine: number): void {
  const finish = finisher(mine);
  const url = URL.createObjectURL(new Blob([r.audio], { type: r.mime || 'audio/wav' }));
  const el = new Audio(url);
  audio = { el, url };
  attachLip(el, item.n.agentId);
  el.onended = finish;
  // onerror 與 play() 失敗可能都會觸發:只處理一次
  let handled = false;
  const failed = () => { if (mine !== token || handled) return; handled = true; stopAudio(); if (systemFallback) playSystem(item, mine); else skipItem(item, mine); };
  el.onerror = failed;
  el.onloadedmetadata = () => {
    clearWatchdog();
    if (Number.isFinite(el.duration)) watchdog = window.setTimeout(finish, el.duration * 1000 + 3000);
  };
  watchdog = window.setTimeout(finish, 30000);
  // 自我檢查用:真的開始播放才記下用的引擎(clips、local;被安全政策擋下或格式不支援時,記成 system 或 skip)
  const dbg = window as unknown as { __nexusSpokenLog?: string[]; __nexusSpokenVia?: string[] };
  el.onplaying = () => { if (mine !== token) return; (dbg.__nexusSpokenLog ??= []).push(item.text); (dbg.__nexusSpokenVia ??= []).push(r.engine); };
  void el.play().catch(failed);
}

function playSystem(item: Item, mine: number): void {
  const synth = window.speechSynthesis;
  const finish = finisher(mine);
  if (!synth) { finish(); return; }
  const u = utterance(item.text, item.n.lang === 'en');
  u.onend = finish;
  u.onerror = finish;
  (window as unknown as { __nexusSpokenVia?: string[] }).__nexusSpokenVia ??= [];
  (window as unknown as { __nexusSpokenVia: string[] }).__nexusSpokenVia.push('system');
  // 系統語音偶爾不送結束事件:依長度估一個上限,時間到就停掉這則、換下一則
  clearWatchdog();
  watchdog = window.setTimeout(() => { if (mine === token) { synth.cancel(); finish(); } }, Math.min(25000, 3000 + speechUnits(item.text) * 320));
  synth.speak(u);
}

/** 開始錄音:停掉正在念的;被打斷的完成通知直接丟掉,授權、提問與故障放回佇列開頭(錄完再確認一次)。 */
export function pauseSpeech(): void {
  paused = true;
  if (!playing) return;
  const cur = playing;
  playing = null;
  token++;
  clearWatchdog();
  stopAudio();
  window.speechSynthesis?.cancel();
  if (cur.n.kind !== 'done') queue.unshift(cur);
  onSpeaking(false);
}

export function resumeSpeech(): void {
  paused = false;
  pump();
}

/** 停止朗讀:停掉正在念的,並清空還沒念的。 */
export function stopSpeaking(): void {
  queue = [];
  playing = null;
  token++;
  clearWatchdog();
  stopAudio();
  window.speechSynthesis?.cancel();
  onSpeaking(false);
}

/**
 * 建立一段朗讀;有中文就挑台灣中文的語音,否則用英文。
 * forceEn:英文播報時一律用英文語音,不因為句子裡有中文的節點名稱就改成中文。
 */
function utterance(text: string, forceEn = false): SpeechSynthesisUtterance {
  const synth = window.speechSynthesis;
  const t = speakable(text);
  const u = new SpeechSynthesisUtterance(t);
  const zh = !forceEn && /[一-鿿]/.test(t);
  const voices = synth.getVoices();
  u.voice = voices.find(v => (zh ? /^zh-TW/i : /^en/i).test(v.lang)) ?? voices.find(v => zh && /^zh/i.test(v.lang)) ?? null;
  u.lang = u.voice?.lang ?? (zh ? 'zh-TW' : 'en-US');
  // 自我檢查用:記錄送去朗讀的文字與語音
  const dbg = window as unknown as { __nexusSpoken?: { text: string; voice: string }; __nexusSpokenLog?: string[] };
  dbg.__nexusSpoken = { text: t, voice: u.voice?.name ?? '' };
  (dbg.__nexusSpokenLog ??= []).push(t);
  return u;
}
