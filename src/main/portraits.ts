import { app, nativeImage, net, protocol } from 'electron';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { L2D_LIMITS, parseL2dManifest, staticFallback, type L2dManifest, type L2dMood } from '../shared/l2d';

/**
 * 可替換的立繪資料夾。
 * 每個角色一個子資料夾,裡面放各表情的圖檔:neutral、thinking、busy、asking、troubled、asleep。
 * 只有 neutral 是必要的,缺少的表情會改用 neutral。沒有任何角色時畫面使用內建的 [REDACTED] 預設圖。
 */
export const MOODS = ['neutral', 'thinking', 'busy', 'asking', 'troubled', 'asleep'] as const;
const EXTS = ['png', 'webp', 'jpg', 'jpeg'];
export const PORTRAIT_SCHEME = 'nexus-portrait';

let root = '';
/** 主控台內建的角色資料夾(唯讀,例如 L2D 範例角色);同名時使用者自己的資料夾優先。 */
let bundled: string[] = [];

const README = `立繪資料夾

每個角色建立一個子資料夾,資料夾名稱就是角色名稱。裡面放各表情的圖檔:

  neutral   平常(必要)
  thinking  思考
  busy      忙碌
  asking    詢問
  troubled  困擾
  asleep    休眠

支援 png、webp、jpg。缺少的表情會改用 neutral。建議直式、去背、高度 600 像素以上。

Q 版頭像(選用):在角色資料夾裡放 avatar.png(也接受 chibi_avatar.png,以及 webp、jpg),
主面板上使用這個角色的節點會在六角形裡顯示這張頭像。建議正方形、臉在中間偏上;頂部的「頭像」可以開關。
放好之後重新開啟新增節點面板,就能在「角色」欄位選到。

角色卡:在角色資料夾裡放 persona.md(或 persona.txt,兩者都有時以 .md 為準),
寫下這個角色的身分、說話風格與職責,選用這個角色的節點會帶著這份設定工作。
也可以在新增節點面板或對話視窗的「設定」裡直接編輯。只有角色卡、沒有圖檔的資料夾也能選,畫面會用預設圖。

動態立繪(L2D,選用):在角色資料夾裡建立 l2d 子資料夾,放 psd2live 輸出的模型(.p2lrt)、
manifest.json(狀態對應表)與 poster.png。顯示設定的「立繪」選「動態(自動)」時,
目前選取的對話視窗與會議室的發言者會播放動畫;其他情況、或載入失敗時顯示靜態圖
(該表情的圖 → neutral → l2d 的 poster)。manifest 的寫法見主控台內建的範例角色。
`;

/**
 * 角色的資料夾:使用者的立繪資料夾裡有這個角色就只用它(不和內建的混用,使用者的 manifest 壞掉也不會偷偷改用內建模型);
 * 沒有才用內建的角色資料夾。
 */
function dirsOf(character: string): string[] {
  const mine = join(root, character);
  if (existsSync(mine)) return [mine];
  const b = bundled.map(r => join(r, character)).find(d => existsSync(d));
  return b ? [b] : [];
}

function find(character: string, mood: string): string | null {
  for (const dir of dirsOf(character)) {
    for (const ext of EXTS) {
      const p = join(dir, `${mood}.${ext}`);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

/** 靜態立繪的退回順序:這個表情 → neutral → l2d 的 poster。 */
function staticFile(character: string, mood: string): string | null {
  return staticFallback(mood as L2dMood, m => find(character, m), () => l2dPath(character, 'poster'));
}

/** bundledDirs:主控台內建的角色資料夾(唯讀),找不到的略過。 */
export function initPortraits(dir: string, bundledDirs: string[] = []): void {
  bundled = bundledDirs.filter(d => existsSync(d));
  root = join(dir, 'portraits');
  mkdirSync(root, { recursive: true });
  const readme = join(root, '說明.txt');
  if (!existsSync(readme)) writeFileSync(readme, README);
}

export function portraitsDir(): string {
  return root;
}

/** 資料夾裡有 neutral 圖檔或角色卡的才算一個可用的角色;只有角色卡的,畫面改用預設圖。 */
export function listCharacters(): string[] {
  let mine: string[] = [];
  try {
    mine = readdirSync(root, { withFileTypes: true })
      .filter(d => d.isDirectory() && (find(d.name, 'neutral') || personaFile(d.name) || existsSync(join(root, d.name, 'voice.wav')) || existsSync(join(root, d.name, 'voice.en.wav')) || existsSync(join(root, d.name, 'clips')) || existsSync(join(root, d.name, 'l2d', 'manifest.json'))))
      .map(d => d.name);
  } catch { /* 資料夾讀不到 */ }
  // 內建的角色(L2D 範例):有 l2d/manifest.json 或 neutral 圖檔的才列出
  const extra: string[] = [];
  for (const b of bundled) {
    try {
      for (const d of readdirSync(b, { withFileTypes: true })) {
        if (d.isDirectory() && (existsSync(join(b, d.name, 'l2d', 'manifest.json')) || EXTS.some(e => existsSync(join(b, d.name, `neutral.${e}`))))) extra.push(d.name);
      }
    } catch { /* 讀不到就略過 */ }
  }
  return [...new Set([...mine, ...extra])].sort((a, b) => a.localeCompare(b));
}

// ---------- L2D(白板 #252):角色資料夾的 l2d/ 子資料夾

export type L2dKind = 'manifest' | 'model' | 'poster';

/** 讀角色的 l2d/manifest.json 並檢查;使用者的資料夾優先。格式不對、太大、讀不到都回傳 null。 */
function l2dManifest(character: string): { dir: string; manifest: L2dManifest } | null {
  for (const d of dirsOf(character)) {
    const dir = join(d, 'l2d');
    const file = join(dir, 'manifest.json');
    try {
      if (!existsSync(file) || statSync(file).size > L2D_LIMITS.manifest) continue;
      const r = parseL2dManifest(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
      if (r.ok) return { dir, manifest: r.manifest };
    } catch { /* 格式不對:這個資料夾不算 */ }
  }
  return null;
}

/** 檔案在 dir 裡面(不能用 .. 或絕對路徑跳出去),而且不超過大小上限。 */
function inside(dir: string, name: string, max: number): string | null {
  const p = join(dir, name);
  const rel = relative(dir, p);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  try { const st = statSync(p); return st.isFile() && st.size <= max ? p : null; } catch { return null; }
}

function l2dPath(character: string, kind: L2dKind): string | null {
  const hit = l2dManifest(character);
  if (!hit) return null;
  if (kind === 'manifest') return inside(hit.dir, 'manifest.json', L2D_LIMITS.manifest);
  if (kind === 'model') return inside(hit.dir, hit.manifest.model, L2D_LIMITS.model);
  return hit.manifest.poster ? inside(hit.dir, hit.manifest.poster, L2D_LIMITS.poster) : null;
}

/** 角色的 L2D 檔案路徑(manifest、模型、poster);角色必須在清單裡,檔名只用 manifest 裡檢查過的名稱。瀏覽器版經 /api/portrait-l2d 讀取。 */
export function l2dFile(character: string, kind: string): string | null {
  if (!character || !['manifest', 'model', 'poster'].includes(kind) || !listCharacters().includes(character)) return null;
  return l2dPath(character, kind as L2dKind);
}

/**
 * 交給畫面的 manifest:原本的內容加上 __modelVersion(模型檔的大小與修改時間)。
 * 畫面用它當模型快取的鍵,換了模型檔就重新讀取。讀不到或格式不對回傳 null。
 */
export function l2dManifestBody(character: string): string | null {
  const file = l2dFile(character, 'manifest');
  const model = file ? l2dPath(character, 'model') : null;
  if (!file) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    const st = model ? statSync(model) : null;
    return JSON.stringify({ ...raw, __modelVersion: st ? `${st.size}-${Math.round(st.mtimeMs)}` : '' });
  } catch { return null; }
}

/**
 * L2D 檔案的跨來源允許:只給桌面畫面。實測 file:// 載入的畫面 fetch 這個協定時不帶 Origin(不需要允許標頭);
 * 帶了 Origin 時只接受 null、file:// 與開發模式的本機開發伺服器。
 * 其他來源不加允許標頭,瀏覽器就讀不到內容。
 */
function corsFor(request: Request): Record<string, string> {
  const origin = request.headers.get('origin');
  if (origin === null) return {};
  const ok = origin === 'null' || origin === 'file://' || (!app.isPackaged && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  return ok ? { 'Access-Control-Allow-Origin': origin } : {};
}

/** 角色卡的長度上限(字元)。太長會佔掉 agent 的記憶空間,也可能超過命令列參數的長度限制。 */
export const PERSONA_MAX = 8000;
const PERSONA_FILES = ['persona.md', 'persona.txt'];

/** 角色名稱就是立繪資料夾底下的一層資料夾名稱;擋掉 ..、路徑分隔字元等會跳出立繪資料夾的名稱。 */
function checkCharacter(character: string): string {
  const c = typeof character === 'string' ? character.trim() : '';
  if (!c || c.length > 80 || c === '.' || c === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(c) || /[. ]$/.test(c) || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(c)) throw new Error('角色名稱不正確');
  return c;
}

function personaFile(character: string): string | null {
  for (const f of PERSONA_FILES) {
    const p = join(root, character, f);
    if (existsSync(p)) return p;
  }
  return null;
}

/** 讀取角色卡;沒有角色卡時回傳空字串。超過上限的部分截掉,truncated 讓畫面提示使用者。 */
export function readPersona(character: string): { text: string; truncated: boolean } {
  const file = personaFile(checkCharacter(character));
  if (!file) return { text: '', truncated: false };
  const text = readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n').trim();
  return text.length > PERSONA_MAX ? { text: text.slice(0, PERSONA_MAX), truncated: true } : { text, truncated: false };
}

/** 寫入角色卡。原本是 persona.txt 就寫回 .txt,否則寫 persona.md;角色資料夾不存在時建立(之後就能在角色清單選到)。 */
export function writePersona(character: string, text: string): void {
  const c = checkCharacter(character);
  const body = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (body.length > PERSONA_MAX) throw new Error(`角色卡超過 ${PERSONA_MAX} 字,請精簡後再儲存。`);
  const existing = personaFile(c);
  // 沒有角色卡又存空白時不必建立資料夾與空檔
  if (!existing && !body) return;
  const dir = join(root, c);
  mkdirSync(dir, { recursive: true });
  const file = existing ?? join(dir, 'persona.md');
  // 先寫暫存檔再換名,寫到一半當機也不會留下半份角色卡
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, body ? `${body}\n` : '');
  renameSync(tmp, file);
}

/** 角色某個表情的圖檔路徑(缺少時改用 neutral);角色必須在清單裡,表情必須是已知的名稱。瀏覽器版經 /api/portrait 讀取。 */
export function portraitFile(character: string, mood: string): string | null {
  if (!character || !listCharacters().includes(character) || !(MOODS as readonly string[]).includes(mood)) return null;
  return staticFile(character, mood);
}

const AVATAR_NAMES = ['avatar', 'chibi_avatar'];
const AVATAR_TYPES: Record<string, string> = { png: 'image/png', webp: 'image/webp', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
/** 頭像縮到這個邊長以內再交給畫面(節點上只有幾十個像素大)。 */
const AVATAR_SIZE = 192;
const AVATAR_RAW_MAX = 4 * 1024 * 1024;

/**
 * 角色的 Q 版頭像(data URL),畫在主面板節點的六角形裡。檔名是 avatar 或 chibi_avatar;沒有就回傳 null。
 * 角色必須在清單裡,不接受任意路徑。
 */
export function avatarDataUrl(character: string): string | null {
  if (!character || !listCharacters().includes(character)) return null;
  for (const name of AVATAR_NAMES) {
    for (const ext of EXTS) {
      const file = join(root, character, `${name}.${ext}`);
      if (!existsSync(file)) continue;
      try {
        const img = nativeImage.createFromPath(file);
        if (!img.isEmpty()) {
          const { width, height } = img.getSize();
          const k = AVATAR_SIZE / Math.max(width, height);
          return (k < 1 ? img.resize({ width: Math.round(width * k), height: Math.round(height * k), quality: 'best' }) : img).toDataURL();
        }
        // nativeImage 讀不了 WebP,夠小的話直接用原檔
        if (statSync(file).size <= AVATAR_RAW_MAX) return `data:${AVATAR_TYPES[ext]};base64,${readFileSync(file).toString('base64')}`;
      } catch { /* 讀不到就試下一個 */ }
    }
  }
  return null;
}

/** 必須在 app ready 之前呼叫。這個 API 只能呼叫一次,其他自訂協定(例如對話圖片)也從 extra 一起註冊。 */
export function registerPortraitScheme(extra: string[] = []): void {
  protocol.registerSchemesAsPrivileged([
    // corsEnabled:L2D 的模型與 manifest 由畫面用 fetch 讀取(畫面來源是 file://)
    { scheme: PORTRAIT_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
    ...extra.map(scheme => ({ scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } })),
  ]);
}

/**
 * nexus-portrait://c/<角色>/<表情> → 對應的圖檔(缺少時依序退回 neutral、l2d 的 poster)。
 * nexus-portrait://l2d/<角色>/<manifest|model|poster> → L2D 的檔案(畫面用 fetch 讀成位元組,所以允許跨來源)。
 * 角色必須是資料夾清單裡的名稱,不接受任意路徑。
 */
export function handlePortraitRequests(): void {
  protocol.handle(PORTRAIT_SCHEME, async request => {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const [character, what] = parts;
    if (url.hostname === 'l2d') {
      const cors = corsFor(request);
      if (what === 'manifest') {
        const body = l2dManifestBody(character);
        return body ? new Response(body, { status: 200, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' } }) : new Response('not found', { status: 404, headers: cors });
      }
      const file = l2dFile(character, what);
      if (!file) return new Response('not found', { status: 404, headers: cors });
      const r = await net.fetch(pathToFileURL(file).toString());
      const type = what === 'manifest' ? 'application/json' : what === 'model' ? 'application/octet-stream' : (r.headers.get('content-type') ?? 'image/png');
      return new Response(r.body, { status: r.status, headers: { ...cors, 'Content-Type': type, 'Cache-Control': 'no-cache' } });
    }
    if (!character || !listCharacters().includes(character) || !(MOODS as readonly string[]).includes(what)) {
      return new Response('not found', { status: 404 });
    }
    const file = staticFile(character, what);
    return file ? net.fetch(pathToFileURL(file).toString()) : new Response('not found', { status: 404 });
  });
}

/**
 * 角色的聲音(語音模式 Phase 3):角色資料夾裡的 voice.wav 是給語音合成模仿的參考錄音(建議 3 到 10 秒、單人、沒有背景音),
 * voice.txt(選用)是這段錄音說的內容,沒有就由語音服務自己辨識;style.txt(選用)是語氣指令,例如「用活潑、甜美的語氣說」。
 * 沒有 voice.wav 時回傳 null,播報改用系統語音。
 * lang 是 en 時改讀英文的一組:voice.en.wav、voice.en.txt、style.en.txt(沒有 voice.en.wav 就是 null,不改用中文的參考錄音,
 * 由播報那一層改借總管的英文聲音或系統英文語音)。
 */
export function voiceOf(character: string, lang: 'zh' | 'en' = 'zh'): { wav: string; promptText: string; style: string } | null {
  let c: string;
  try { c = checkCharacter(character); } catch { return null; }
  const suffix = lang === 'en' ? '.en' : '';
  const wav = join(root, c, `voice${suffix}.wav`);
  if (!existsSync(wav)) return null;
  const read = (f: string) => { const p = join(root, c, f); try { return existsSync(p) ? readFileSync(p, 'utf8').replace(/^﻿/, '').trim().slice(0, 500) : ''; } catch { return ''; } };
  return { wav, promptText: read(`voice${suffix}.txt`), style: read(`style${suffix}.txt`) };
}

const VOICE_MAX = 5 * 1024 * 1024;
const VOICE_MAX_MS = 30000;

/** 檢查參考錄音:要是 PCM 16-bit 的 WAV、單聲道或雙聲道、最長 30 秒。回傳長度(毫秒)。 */
export function wavInfo(buf: Buffer): { ms: number; rate: number; channels: number } {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('不是 WAV 檔');
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  let dataSize = -1;
  for (let o = 12; o + 8 <= buf.length;) {
    const id = buf.toString('ascii', o, o + 4);
    const size = buf.readUInt32LE(o + 4);
    if (id === 'fmt ' && o + 24 <= buf.length) fmt = { format: buf.readUInt16LE(o + 8), channels: buf.readUInt16LE(o + 10), rate: buf.readUInt32LE(o + 12), bits: buf.readUInt16LE(o + 22) };
    if (id === 'data') { dataSize = Math.min(size, buf.length - o - 8); break; }
    o += 8 + size + (size % 2);
  }
  if (!fmt || dataSize < 0) throw new Error('WAV 檔的格式不完整');
  if (fmt.format !== 1 && fmt.format !== 0xfffe) throw new Error('只接受未壓縮的 PCM WAV');
  if (fmt.bits !== 16) throw new Error(`只接受 16-bit 的 WAV(這個檔案是 ${fmt.bits}-bit)`);
  if (fmt.channels < 1 || fmt.channels > 2 || fmt.rate < 8000) throw new Error('WAV 的聲道或取樣率不支援');
  const ms = Math.round((dataSize / (fmt.channels * 2) / fmt.rate) * 1000);
  return { ms, rate: fmt.rate, channels: fmt.channels };
}

/** 角色的聲音設定,給角色卡編輯器顯示。 */
export function voiceProfile(character: string, lang: 'zh' | 'en' = 'zh'): { hasVoice: boolean; ms: number; promptText: string; style: string } {
  const c = checkCharacter(character);
  const v = voiceOf(c, lang);
  let ms = 0;
  if (v) { try { ms = wavInfo(readFileSync(v.wav)).ms; } catch { /* 檔案壞了就當作長度不明 */ } }
  return { hasVoice: !!v, ms, promptText: v?.promptText ?? '', style: v?.style ?? '' };
}

/** 參考錄音的內容,給畫面播放原音;沒有時回傳 null。 */
export function voiceWav(character: string, lang: 'zh' | 'en' = 'zh'): Buffer | null {
  const v = voiceOf(checkCharacter(character), lang);
  return v ? readFileSync(v.wav) : null;
}

/**
 * 儲存角色的聲音設定。wav:新的參考錄音(null 表示移除錄音與錄音內容);promptText、style:空字串表示刪掉那個檔案。
 * 沒提供的欄位不動。角色資料夾不存在時建立。
 */
export function saveVoice(character: string, patch: { wav?: Buffer | null; promptText?: string; style?: string }, lang: 'zh' | 'en' = 'zh'): void {
  const c = checkCharacter(character);
  // 英文的一組:voice.en.wav、voice.en.txt、style.en.txt
  const sfx = lang === 'en' ? '.en' : '';
  const dir = join(root, c);
  mkdirSync(dir, { recursive: true });
  const put = (f: string, text: string) => {
    const p = join(dir, f);
    const t = text.replace(/\r\n/g, '\n').trim().slice(0, 500);
    if (t) writeFileSync(p, t, 'utf8'); else if (existsSync(p)) unlinkSync(p);
  };
  if (patch.wav === null) {
    for (const f of [`voice${sfx}.wav`, `voice${sfx}.txt`]) { const p = join(dir, f); if (existsSync(p)) unlinkSync(p); }
  } else if (patch.wav) {
    if (patch.wav.length > VOICE_MAX) throw new Error('錄音檔太大(上限 5 MB)');
    const info = wavInfo(patch.wav);
    if (info.ms < 2000) throw new Error('錄音太短,至少要 2 秒(建議 3 到 10 秒)');
    if (info.ms > VOICE_MAX_MS) throw new Error('錄音太長,最多 30 秒(建議 3 到 10 秒)');
    const tmp = join(dir, `voice${sfx}.wav.tmp`);
    writeFileSync(tmp, patch.wav);
    renameSync(tmp, join(dir, `voice${sfx}.wav`));
  }
  if (typeof patch.promptText === 'string') put(`voice${sfx}.txt`, patch.promptText);
  if (typeof patch.style === 'string') put(`style${sfx}.txt`, patch.style);
}
