// 後台插件(2.0 白板 #249,docs/2.0規劃.md 項目 E)。
// 每家後台是一個插件:描述(ID、顯示名稱、外框顏色)加上轉接器。內建三家是內建插件;
// 使用者另外新增的是「設定型插件」:支援 ACP 的 CLI 填好執行檔與參數,由通用 ACP 轉接器啟動,沒有程式碼。
// 主行程與畫面共用這份登記表:主行程載入插件後登記,畫面從後台能力(Capability)取得名稱與顏色再登記。

export type BuiltinBackend = 'claude' | 'codex' | 'antigravity';
export const BUILTIN_BACKENDS: readonly BuiltinBackend[] = ['claude', 'codex', 'antigravity'];
export const isBuiltinBackend = (id: string): id is BuiltinBackend => (BUILTIN_BACKENDS as readonly string[]).includes(id);

/** 後台ID 規則(和記憶寶庫對齊):小寫英文字母開頭,只有小寫英文、數字與連字號,2–32 字;建立後不能改名。 */
export const BACKEND_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const COLOR_RE = /^#[0-9a-f]{6}$/;
/** 保留的後台ID:記憶寶庫把格式不對的後台記成 other,使用者不能用這個名字(和寶庫對齊,2026-12-17)。 */
// constructor:會撞到物件原型上的名稱(各處用物件當查表)
export const RESERVED_BACKEND_IDS: readonly string[] = ['other', 'constructor'];
/** 會改變實際執行哪個程式的環境變數:設定畫面上特別提醒。 */
export const RISKY_ENV = ['PATH', 'PATHEXT', 'COMSPEC', 'NODE_OPTIONS'];
/** .cmd/.bat 經由 cmd 啟動,這些字元會被 cmd 解讀(串接或執行其他指令),參數裡不允許。 */
const CMD_META = /[&|<>^%!"]/;
const viaCmd = (bin: string) => { const b = bin.toLowerCase(); return b.endsWith('.cmd') || b.endsWith('.bat'); };
/** 顯示名稱上限(和寶庫的驗證一致)。 */
export const BACKEND_LABEL_MAX = 32;

/** 顯示用的資訊(畫面、統計檔的後台表都只用這些)。 */
export interface BackendInfo { id: string; label: string; color: string; builtin: boolean }

/** 設定型插件(ACP)。檔案格式見 docs/後台插件.md。 */
export interface CustomBackend {
  id: string;
  label: string;
  /** 外框顏色 #rrggbb(小寫)。 */
  color: string;
  /** 執行檔:PATH 上的指令名稱或絕對路徑。 */
  bin: string;
  /** 啟動 ACP stdio 伺服器的參數,例如 ["acp"] 或 ["--experimental-acp"]。 */
  args: string[];
  /** 額外的環境變數(不要放權杖;這份設定會原樣存在本機)。 */
  env: Record<string, string>;
  /** agent 提供的模式代號:每次詢問與自動各對應哪一個;不填就不切換。 */
  modes: { ask?: string; auto?: string };
  /** 沒有指定模型時改用的模型;空字串表示用 CLI 的預設。 */
  defaultModel: string;
}

/** 預設色盤(新增時挑選;也可以自訂)。避開內建三家與警示用的琥珀、紅色。 */
export const BACKEND_PALETTE = ['#ff8fc8', '#ffd166', '#7ee0e0', '#a0e86c', '#ff9f6e', '#c8a0ff', '#6ea8ff', '#e8e8e8'];

const BUILTIN_INFO: BackendInfo[] = [
  { id: 'claude', label: 'Claude Code', color: '#b48cff', builtin: true },
  { id: 'codex', label: 'Codex', color: '#5ce0a0', builtin: true },
  { id: 'antigravity', label: 'Antigravity', color: '#5cb8ff', builtin: true },
];
/** 找不到的後台(插件被刪掉了)用的顏色。 */
export const UNKNOWN_BACKEND_COLOR = '#6f8f9c';

const registry = new Map<string, BackendInfo>(BUILTIN_INFO.map(b => [b.id, b]));

/** 登記自訂後台(取代先前登記的自訂後台;內建三家不受影響)。 */
export function registerBackends(list: Array<Pick<BackendInfo, 'id' | 'label' | 'color'>>): void {
  for (const id of [...registry.keys()]) if (!isBuiltinBackend(id)) registry.delete(id);
  for (const b of list) {
    if (isBuiltinBackend(b.id) || RESERVED_BACKEND_IDS.includes(b.id) || !BACKEND_ID_RE.test(b.id)) continue;
    registry.set(b.id, { id: b.id, label: b.label || b.id, color: COLOR_RE.test(b.color) ? b.color : UNKNOWN_BACKEND_COLOR, builtin: false });
  }
}

export function backendInfos(): BackendInfo[] { return [...registry.values()]; }
export function backendLabel(id: string): string { return registry.get(id)?.label ?? id; }
export function backendColor(id: string): string { return registry.get(id)?.color ?? UNKNOWN_BACKEND_COLOR; }
export function isKnownBackend(id: string): boolean { return registry.has(id); }

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * 驗證並整理一份自訂後台設定(使用者填的或匯入的檔案)。不合格就丟出說明原因的錯誤。
 * taken:已經被用掉的 ID(內建三家一律保留)。
 */
export function parseCustomBackend(raw: unknown, taken: Iterable<string> = []): CustomBackend {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('後台設定格式不正確。');
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  if (!BACKEND_ID_RE.test(id)) throw new Error('後台ID 只能用小寫英文字母開頭,接小寫英文、數字或連字號,長度 2–32。');
  if (RESERVED_BACKEND_IDS.includes(id)) throw new Error(`後台ID「${id}」是保留字,請換一個。`);
  if (isBuiltinBackend(id) || [...taken].includes(id)) throw new Error(`後台ID「${id}」已經有人用了。`);
  const label = str(r.label);
  // 控制字元與不可見字元會讓寶庫略過這一筆,這裡就先擋下
  if (!label || [...label].length > BACKEND_LABEL_MAX || /[\p{Cc}\p{Cf}]/u.test(label)) throw new Error(`請填顯示名稱(${BACKEND_LABEL_MAX} 字以內,不能有控制字元)。`);
  const color = str(r.color).toLowerCase();
  if (!COLOR_RE.test(color)) throw new Error('外框顏色要是 #RRGGBB 格式。');
  const bin = str(r.bin);
  if (!bin || bin.length > 1024 || /[\r\n\0]/.test(bin)) throw new Error('請填執行檔(指令名稱或完整路徑)。');
  const args = r.args === undefined ? [] : r.args;
  if (!Array.isArray(args) || args.length > 32 || args.some(a => typeof a !== 'string' || a.length > 512 || /[\r\n\0]/.test(a))) throw new Error('參數要是文字清單(最多 32 個)。');
  if (viaCmd(bin) && (args as string[]).some(a => CMD_META.test(a))) throw new Error('執行檔是 .cmd/.bat 時,參數不能有 & | < > ^ % ! " 這些字元(cmd 會把它們當成指令)。');
  const env: Record<string, string> = {};
  if (r.env !== undefined) {
    if (!r.env || typeof r.env !== 'object' || Array.isArray(r.env)) throw new Error('環境變數格式不正確。');
    const entries = Object.entries(r.env as Record<string, unknown>);
    if (entries.length > 32) throw new Error('環境變數最多 32 個。');
    for (const [k, v] of entries) {
      if (!ENV_KEY.test(k) || typeof v !== 'string' || v.length > 2048 || /[\r\n\0]/.test(v)) throw new Error(`環境變數「${k}」格式不正確。`);
      env[k] = v;
    }
  }
  const m = (r.modes && typeof r.modes === 'object' && !Array.isArray(r.modes) ? r.modes : {}) as Record<string, unknown>;
  const modes: CustomBackend['modes'] = {};
  for (const k of ['ask', 'auto'] as const) { const v = str(m[k]); if (v) { if (v.length > 64) throw new Error('模式代號太長。'); modes[k] = v; } }
  const defaultModel = str(r.defaultModel);
  if (defaultModel.length > 128) throw new Error('預設模型名稱太長。');
  return { id, label, color, bin, args: (args as string[]).map(a => a), env, modes, defaultModel };
}

/** 統計檔頂層的後台表(和寶庫對齊):只放顯示用的資訊。 */
export function backendTable(list: BackendInfo[] = backendInfos()): Record<string, { 名稱: string; 外框顏色: string }> {
  return Object.fromEntries(list.map(b => [b.id, { 名稱: b.label, 外框顏色: b.color }]));
}
