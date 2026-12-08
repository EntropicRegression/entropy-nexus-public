/**
 * 花費記帳(白板 #138):把轉接器回報的用量換算成「這一回合」的 token 與金額。
 *
 * 各家 CLI 回報的方式不同:
 * - Claude Code 的 total_cost_usd 是整段 session 的累計(用 --resume 接回的新行程,第一回合就包含過去所有行程的金額)。
 * - Codex 的 thread token 數是整個 thread 的累計(thread/resume 接回也一樣)。
 * - Antigravity(agy)每回合的 usage.total_tokens 是整段對話的累計。
 *
 * 以前轉接器在行程內記「上次的累計」取差,行程重開後從 0 算起,第一回合就被記成整段累計(Antigravity 甚至每回合都記累計)。
 * 現在由主控台依 session id 記住上次看到的累計值(存進資料庫),接回時以它為基準;拿不到基準時改用估算值,不記成累計。
 */

/** 一種用量:轉接器知道的這一回合的值、整段 session 的累計值、拿不到基準時的估算值。 */
export interface SpendMetrics { tokens?: number; usd?: number }

export interface SpendReport {
  /** 轉接器直接知道的這一回合用量(沒有對應的累計值時採用)。 */
  tokens?: number;
  usd?: number;
  /** 整段 session 的累計值:有值的項目改用「累計 − 基準」計算。 */
  total?: SpendMetrics;
  /** 這個行程開的是全新的 session(不是接回或分支):沒有基準時,累計值就是這一回合的值。 */
  fresh?: boolean;
  /** 有累計值、但拿不到基準又不是全新 session 時採用的估算值;沒有就記 0。 */
  estimate?: SpendMetrics;
}

export interface SpendResult {
  tokens: number;
  usd: number;
  /** 有項目用了估算值(接回的 session 沒有基準、或累計值比基準小)。 */
  estimated: boolean;
  /** 要存起來當下次基準的累計值;沒有累計值時是 null。 */
  next: SpendMetrics | null;
}

const KEYS = ['tokens', 'usd'] as const;
const nonNeg = (n: number | undefined) => (Number.isFinite(n) && (n as number) > 0 ? (n as number) : 0);

/** 依基準(上次存下的累計值,沒有是 null)算出這一回合的用量。 */
export function settleSpend(r: SpendReport, base: SpendMetrics | null): SpendResult {
  const out: SpendResult = { tokens: 0, usd: 0, estimated: false, next: null };
  for (const k of KEYS) {
    const total = r.total?.[k];
    if (total === undefined || !Number.isFinite(total)) { out[k] = nonNeg(r[k]); continue; }
    out.next = { ...out.next, [k]: total };
    const b = base?.[k];
    if (b !== undefined && total >= b) out[k] = total - b;
    else if (b === undefined && r.fresh) out[k] = nonNeg(total);
    else { out[k] = nonNeg(r.estimate?.[k]); out.estimated = true; }
  }
  return out;
}

/** Claude Code 回報的各類 token(result 的 usage 或 modelUsage 的一個模型)。 */
interface ClaudeTokens {
  input?: number; output?: number; cacheRead?: number; cacheWrite5m?: number; cacheWrite1h?: number; cacheWriteOther?: number; webSearch?: number;
}

/**
 * 以「輸入 token」為單位的權重:Claude 各模型的價格比例固定(輸出 5 倍、快取讀取 0.1 倍、5 分鐘快取寫入 1.25 倍、1 小時快取寫入 2 倍),
 * 沒標明期限的快取寫入當 5 分鐘。網路搜尋按次計費,另外處理。
 */
function weight(t: ClaudeTokens): number {
  return nonNeg(t.input) + 5 * nonNeg(t.output) + 0.1 * nonNeg(t.cacheRead) + 1.25 * (nonNeg(t.cacheWrite5m) + nonNeg(t.cacheWriteOther)) + 2 * nonNeg(t.cacheWrite1h);
}

const WEB_SEARCH_USD = 0.01;

function fromUsage(u: any): ClaudeTokens {
  const w5 = Number(u?.cache_creation?.ephemeral_5m_input_tokens) || 0, w1 = Number(u?.cache_creation?.ephemeral_1h_input_tokens) || 0;
  const all = Number(u?.cache_creation_input_tokens) || 0;
  return { input: Number(u?.input_tokens) || 0, output: Number(u?.output_tokens) || 0, cacheRead: Number(u?.cache_read_input_tokens) || 0, cacheWrite5m: w5, cacheWrite1h: w1, cacheWriteOther: Math.max(0, all - w5 - w1), webSearch: Number(u?.server_tool_use?.web_search_requests) || 0 };
}

function fromModelUsage(m: any): ClaudeTokens {
  const w5 = Number(m?.cacheCreationEphemeral5mInputTokens) || 0, w1 = Number(m?.cacheCreationEphemeral1hInputTokens) || 0;
  const all = Number(m?.cacheCreationInputTokens) || 0;
  return { input: Number(m?.inputTokens) || 0, output: Number(m?.outputTokens) || 0, cacheRead: Number(m?.cacheReadInputTokens) || 0, cacheWrite5m: w5, cacheWrite1h: w1, cacheWriteOther: Math.max(0, all - w5 - w1), webSearch: Number(m?.webSearchRequests) || 0 };
}

/**
 * 從 Claude Code 的回合結果估算這一回合的金額:用整段 session 的累計金額與累計 token(modelUsage)反推「每單位權重的價格」,
 * 再乘上這一回合的 token(usage)。只用一個模型時是精確值;用了多個模型(例如子代理)時是加權平均的近似值。算不出來時回傳 undefined。
 */
export function estimateClaudeTurnUsd(result: any): number | undefined {
  const total = Number(result?.total_cost_usd);
  const models = Object.values((result?.modelUsage ?? {}) as Record<string, any>).map(fromModelUsage);
  if (!Number.isFinite(total) || total <= 0 || !models.length) return undefined;
  const searches = models.reduce((s, m) => s + nonNeg(m.webSearch), 0);
  const w = models.reduce((s, m) => s + weight(m), 0);
  if (w <= 0) return undefined;
  const unit = Math.max(0, total - searches * WEB_SEARCH_USD) / w;
  const turn = fromUsage(result?.usage);
  return unit * weight(turn) + nonNeg(turn.webSearch) * WEB_SEARCH_USD;
}
