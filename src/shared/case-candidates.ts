// 判例候選偵測(長期記憶階段 3):任務完成時,判斷這個任務值不值得請承辦節點寫成判例。
// 純函式、不依賴 Electron 與其他模組(單元測試 tests/case-candidates.test.mjs 直接載入)。
import type { TaskInfo } from './types';

/** 耗時超過這麼多分鐘算「困難任務」。 */
export const CASE_MIN_MINUTES = 30;
/** 節點在這個任務裡說的話(agent 訊息)達到這麼多則,算對話回合特別多。 */
export const CASE_MIN_AGENT_MESSAGES = 15;
/** 每天自動請節點撰寫的判例份數上限(使用者手動標記的不算)。 */
export const CASE_DAILY_CAP = 3;

/**
 * 審查評論送回節點時的提示詞開頭(和 review.ts 的 formatCommentsPrompt 一致,測試會比對);
 * 由這個提示詞開出來的任務,就是「審查被打回後的修改」。
 */
const REVIEW_RESEND = /^使用者在變更檢視裡,對你在任務/;
/** 會議的發言提示詞開頭(和 interop.ts 一致);會議的發言不當成判例候選。 */
const MEETING_TURN = /^\(主控台:這是一場由節點/;

export interface CandidateInput {
  task: Pick<TaskInfo, 'status' | 'startedAt' | 'endedAt' | 'source' | 'from' | 'title' | 'caseId' | 'casePending'>;
  /** 節點在這個任務期間說了幾則話。 */
  agentMessages: number;
  /** 失敗次數:任務期間的錯誤事件,加上這次是重試上一次失敗的同一句指令。 */
  failures: number;
  /** 覆寫門檻(測試與 NEXUS_CASE_MIN_MINUTES 用);省略時用預設常數。 */
  minMinutes?: number;
  minMessages?: number;
  /** 任務實際改了幾個檔案(task.changes.files);省略當作 0。 */
  files?: number;
  /** true 時沿用舊規則:耗時與對話回合多不需要真的改檔案(設定裡的開關)。 */
  legacy?: boolean;
}

/** 任務不適合當候選的原因;null 表示可以進一步判斷。 */
export function notCandidateReason(task: CandidateInput['task']): string | null {
  if (task.status !== 'done' || task.endedAt === null) return '任務沒有正常完成';
  if (task.caseId || task.casePending) return '已經有判例或正在撰寫';
  // 撰寫判例的請求本身、假資料的自動運作、會議的發言,都不是值得記下來的解法
  // (archive 是刪除節點前請節點寫工作總結的提示詞)
  if (task.source === 'case' || task.source === 'autopilot' || task.source === 'archive' || task.source === 'draft' || task.source === 'flow' || task.from?.flow) return '來源不列入判例候選';
  if (task.from?.meeting || MEETING_TURN.test(task.title)) return '會議的發言';
  return null;
}

/** 各項理由;weak 的兩項(耗時、對話回合多)只憑時間與話量,沒有改檔案時不足以自動請節點寫。 */
function collectReasons(input: CandidateInput): Array<{ text: string; weak: boolean }> {
  const { task } = input;
  const out: Array<{ text: string; weak: boolean }> = [];
  const minutes = ((task.endedAt as number) - task.startedAt) / 60000;
  if (minutes > (input.minMinutes ?? CASE_MIN_MINUTES)) out.push({ text: `耗時約 ${Math.round(minutes)} 分鐘`, weak: true });
  if (input.failures > 0) out.push({ text: `中途失敗 ${input.failures} 次後才成功`, weak: false });
  if (REVIEW_RESEND.test(task.title)) out.push({ text: '審查被打回後修好', weak: false });
  if (input.agentMessages >= (input.minMessages ?? CASE_MIN_AGENT_MESSAGES)) out.push({ text: `對話回合多(${input.agentMessages} 則)`, weak: true });
  return out;
}

/**
 * 候選的理由(中文,會寫進請節點撰寫的提示詞);空陣列表示不會自動請節點寫。
 * 預設(較嚴):耗時、對話回合多還要真的改了檔案才算;失敗後成功、審查被打回後修好照舊自動。
 * legacy 為 true 時回到舊規則。要不要寫仍由節點自己判斷,這裡只決定「自動送不送去問它」。
 */
export function detectCandidate(input: CandidateInput): string[] {
  if (notCandidateReason(input.task) !== null) return [];
  const touched = (input.files ?? 0) > 0;
  return collectReasons(input).filter(r => input.legacy || !r.weak || touched).map(r => r.text);
}

/** 舊規則會自動寫、新規則不再自動寫的理由:任務卡改顯示「建議記成判例」,由使用者決定要不要記。 */
export function suggestedReasons(input: CandidateInput): string[] {
  if (notCandidateReason(input.task) !== null) return [];
  if (input.legacy || (input.files ?? 0) > 0) return [];
  const rs = collectReasons(input);
  // 只要還有強理由,任務本來就會自動送去,不需要再建議
  if (rs.some(r => !r.weak)) return [];
  return rs.map(r => r.text);
}

/**
 * 任務改了幾個檔案:結束快照算完的 git 任務用快照的數字;changes 是 null(快照逾時、大資料夾、模擬節點)、
 * 非 git 或還沒算完時,取快照數字與事件推得的檔案數較大者,避免真的改過檔的任務被當成沒改。
 */
export function caseFileCount(changes: { git: boolean; end: string | null; files: number } | null | undefined, eventFiles: number): number {
  if (changes && changes.git && changes.end !== null) return changes.files;
  return Math.max(changes?.files ?? 0, eventFiles);
}
