import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SPEECH_CLIP_KINDS, SPEECH_ENGINES, type SpeechClipKind, type SpeechClipSet, type SpeechEngineId, type SpeechEngineState, type SpeechLang, type SpeechNotice, type SpeechSettings } from '../shared/types';
import { applyPronounce, englishSummary, normalizePronounce, normalizeSpeechLang, speechCharacters } from '../shared/speech-phrases';
import type { Store } from './store';
import { listCharacters, portraitsDir } from './portraits';
import { clipLangsFor, clipMime, listClips, pickClip, renderInOrder, withClipsFallback } from './speech-clips';
import { localTranslate, localTts, localTtsState } from './voice';

/**
 * 語音播報的引擎層:畫面決定「什麼時候念、念哪一則」(sound.ts 的佇列),這裡決定「用什麼聲音念」。
 * 依使用者排的順序逐一嘗試啟用的引擎,第一個產生出聲音的就用它;全部都沒有時回傳 null,畫面改用系統語音。
 *
 * 新增引擎(例如雲端語音):在 SpeechEngineId 加一個 id、在 ENGINES 實作 state 與 render,畫面的設定會自動列出來。
 * 這組函式只註冊給桌面畫面的 IPC,瀏覽器版的遠端介面呼叫不到。
 */

interface SpeechRequest { character: string; notice: SpeechNotice; text: string; lang: SpeechLang }
interface Rendered { audio: ArrayBuffer; mime: string }
interface Engine {
  state(): { ready: boolean; detail: string };
  render(req: SpeechRequest): Promise<Rendered | null>;
}

const DEFAULTS: SpeechSettings = { engines: ['clips', 'local'], lang: 'zh', pronounce: [], systemFallback: false };
/** 本機語音合成一次最多等多久(毫秒);太久就換下一個引擎(固定語音),不讓畫面等到放棄、改念系統語音。 */
export const LOCAL_RENDER_MS = 20000;

let store: Store | null = null;
let settings: SpeechSettings = { ...DEFAULTS, engines: [...DEFAULTS.engines], pronounce: [] };
/** 測試用:換掉本機語音合成的等待上限。 */
let localRenderMs = LOCAL_RENDER_MS;
/** 節點 id → 節點自己的角色與總管的角色(沒有就是 null)。 */
let rolesOf: (agentId: string) => { own: string | null; chief: string | null } = () => ({ own: null, chief: null });

/** 固定語音的資料夾:中文在 clips/,英文在 clips/en/(不能用 done-en.wav 這種檔名,會被當成中文 done 的另一條)。 */
const clipDir = (character: string, lang: SpeechLang = 'zh') => join(portraitsDir(), character, 'clips', ...(lang === 'en' ? ['en'] : []));
const toArrayBuffer = (b: Buffer): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

function clipSets(): SpeechClipSet[] {
  const out: SpeechClipSet[] = [];
  for (const character of listCharacters()) {
    const all = listClips(clipDir(character));
    const counts: SpeechClipSet['counts'] = {};
    for (const k of SPEECH_CLIP_KINDS) if (all[k]?.length) counts[k] = all[k]!.length;
    if (Object.keys(counts).length) out.push({ character, counts });
  }
  return out;
}

const ENGINES: Record<SpeechEngineId, Engine> = {
  clips: {
    state: () => {
      const n = clipSets().length;
      return n ? { ready: true, detail: `${n} 個角色有固定語音` } : { ready: false, detail: '還沒有角色錄固定語音(角色資料夾的 clips/)' };
    },
    render: async ({ character, notice, lang }) => {
      // 只有英文參考錄音的角色,英文播報找不到 clips/en/ 時用 clips/(那些錄音是英文的)
      // 只有英文播報才需要看參考錄音(中文播報一律只找 clips/),而且只看 wav 在不在,不讀逐字稿
      const has = (l: 'zh' | 'en') => existsSync(join(portraitsDir(), character, l === 'en' ? 'voice.en.wav' : 'voice.wav'));
      const langs = lang === 'en' ? clipLangsFor(lang, { zh: has('zh'), en: has('en') }) : [lang];
      let file: string | null = null;
      for (const l of langs) { file = pickClip(clipDir(character, l), notice); if (file) break; }
      if (!file) return null;
      return { audio: toArrayBuffer(readFileSync(file)), mime: clipMime(file) };
    },
  },
  local: {
    state: localTtsState,
    render: async ({ character, text, lang }) => {
      const audio = await localTts(character, text, lang);
      return audio ? { audio, mime: 'audio/wav' } : null;
    },
  },
  // 系統語音由畫面播放(speechRender 排到它就回傳 null),這裡不產生聲音
  system: {
    state: () => ({ ready: true, detail: '作業系統內建的語音,一定念得出來;排在它後面的來源不會用到' }),
    render: async () => null,
  },
};

/** 只留認得的引擎、去掉重複,保持使用者排的順序。 */
export function normalizeEngines(list: unknown): SpeechEngineId[] {
  if (!Array.isArray(list)) return [...DEFAULTS.engines];
  const out: SpeechEngineId[] = [];
  for (const id of list) if (SPEECH_ENGINES.includes(id) && !out.includes(id)) out.push(id);
  return out;
}

export function initSpeechEngines(s: Store, roles: (agentId: string) => { own: string | null; chief: string | null }): void {
  store = s;
  rolesOf = roles;
  try {
    const saved = JSON.parse(s.getSetting('speech') ?? 'null');
    if (saved && typeof saved === 'object') settings = { engines: normalizeEngines(saved.engines), lang: normalizeSpeechLang(saved.lang), pronounce: normalizePronounce(saved.pronounce), systemFallback: saved.systemFallback === true };
  } catch { /* 設定壞了就用預設值 */ }
  // 白板 #32:固定語音補回引擎清單最後面當備援(只做一次,之後使用者拿掉就照使用者的)
  const migrated = s.getSetting('speech:clipsFallback') === '1';
  const engines = withClipsFallback(settings.engines, migrated);
  if (engines !== settings.engines) { settings = { ...settings, engines }; s.setSetting('speech', JSON.stringify(settings)); }
  if (!migrated) s.setSetting('speech:clipsFallback', '1');
}

export const speechLang = (): SpeechLang => settings.lang;

/**
 * 主行程送出播報通知前的處理:填上播報語言;英文時把完成通知的中文摘要翻成英文(本機翻譯 + 防呆,
 * 不能用就把摘要清成 null,畫面改念固定的英文句)。
 */
export async function prepareNotice(n: SpeechNotice): Promise<SpeechNotice> {
  const lang = settings.lang;
  // 念法表:節點名稱與摘要裡的名稱換成念法(英文時在翻譯之前換,翻譯模型會保留英文的念法)
  const say = (t: string) => applyPronounce(t, settings.pronounce, lang);
  const named = { ...n, lang, agentName: say(n.agentName) } as SpeechNotice;
  if (named.kind !== 'done') return named;
  const summary = named.summary ? say(named.summary) : named.summary;
  if (lang !== 'en') return { ...named, summary };
  return { ...named, summary: await englishSummary(summary, t => localTranslate(t)) };
}

export function speechSettings(): { settings: SpeechSettings; engines: SpeechEngineState[]; clips: SpeechClipSet[] } {
  return {
    settings: { engines: [...settings.engines], lang: settings.lang, pronounce: settings.pronounce.map(p => ({ ...p })), systemFallback: settings.systemFallback },
    engines: SPEECH_ENGINES.map(id => ({ id, ...ENGINES[id].state() })),
    clips: clipSets(),
  };
}

export function speechSet(patch: Partial<SpeechSettings>): ReturnType<typeof speechSettings> {
  if (patch && 'engines' in patch) settings = { ...settings, engines: normalizeEngines(patch.engines) };
  if (patch && 'lang' in patch) settings = { ...settings, lang: normalizeSpeechLang(patch.lang) };
  if (patch && 'pronounce' in patch) settings = { ...settings, pronounce: normalizePronounce(patch.pronounce) };
  if (patch && 'systemFallback' in patch) settings = { ...settings, systemFallback: patch.systemFallback === true };
  store?.setSetting('speech', JSON.stringify(settings));
  return speechSettings();
}

/** 本機語音合成加上等待上限:超過就當作這次沒有聲音(合成在背景跑完也不用)。 */
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>(r => { t = setTimeout(() => r(null), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(t));
}

/**
 * 依引擎順序產生一則播報的聲音;引擎失敗或本機合成太久就換下一個。
 * 都沒有聲音(或節點沒有角色)時:只用系統語音(沒有啟用引擎)或使用者打開「改用系統語音」才回傳 null(畫面改念系統語音),
 * 否則回傳 { skip: true },這則不念(2026-12-06:使用者不希望播報有時跳回系統預設語音)。
 */
export async function speechRender(notice: SpeechNotice, text: string): Promise<(Rendered & { engine: SpeechEngineId }) | { skip: true } | null> {
  if (!notice || typeof notice.agentId !== 'string') return null;
  const lang = normalizeSpeechLang(notice.lang);
  const body = String(text ?? '').slice(0, 500);
  // 依使用者排的順序試(白板 #266:系統語音也能排進順序,排到它就交給畫面念)
  const out = await renderInOrder(settings.engines, speechCharacters(rolesOf(notice.agentId), lang), async (id, character) => {
    const job = ENGINES[id].render({ character, notice, text: body, lang });
    const r = id === 'local' ? await withDeadline(job, localRenderMs) : await job;
    return r && r.audio.byteLength > 44 ? r : null;
  }, settings.systemFallback);
  if (out === 'system') return null;
  if (out === 'skip') return { skip: true };
  return { ...out.result, engine: out.engine as Exclude<SpeechEngineId, 'system'> };
}

/** 測試用。 */
export function _setLocalRenderMsForTest(ms: number): void { localRenderMs = ms; }

/** 試聽:一個角色某個事件的固定語音(有好幾條時挑第一條)。 */
export function speechClip(character: string, kind: SpeechClipKind): Rendered | null {
  if (!listCharacters().includes(character) || !SPEECH_CLIP_KINDS.includes(kind)) return null;
  const file = listClips(clipDir(character))[kind]?.[0];
  return file ? { audio: toArrayBuffer(readFileSync(file)), mime: clipMime(file) } : null;
}
