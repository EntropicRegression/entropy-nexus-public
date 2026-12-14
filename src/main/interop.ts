import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { BACKEND_LABEL, STATE_LABEL, type AgentInfo, type Backend, type DispatchEntry, type MeetingView, type Update } from '../shared/types';
import type { Core } from './core';
import { memoryRead, memorySearch, memoryWrite } from './memory-tools';
import { buildLinks, dispatchTitle } from '../shared/collab';
import { projectOf } from './project';
import { chooseProject, folderHint, type KnownProject } from './project-choice';
import { meetingRecordOf } from './meeting-record';
import { reportBody, reportsText } from './report-text';

/**
 * 節點互相呼叫:主控台開一個只聽本機迴路的 MCP 伺服器(Streamable HTTP,單純的 JSON 回應),
 * 啟動每個節點的 CLI 時把它掛上去,agent 就多了三個工具:
 *   list_nodes  列出面板上其他節點
 *   ask_node    把一段指令交給另一個節點,等它這個回合結束後拿回答覆
 *   wait_reply  ask_node 等太久先返回時,用它繼續等
 *   start_meeting 召開會議:主控台主持,參與的節點輪流發言幾輪,最後把完整紀錄交回召開者
 *   meeting_say 會議中輪到主持人時,主持人用它發言(交給所有參與者,接著進行下一輪)或結束會議
 *   case_submit 主控台請節點撰寫判例時,節點用它提交敘述的章節(只有任務自己的節點能提交;見 cases.ts)
 *   memory_draft 使用者按「儲存這段記憶」時,被請求的節點用它提交對話草稿;按「寫回憶錄」時用它提交回憶錄(kind memoir)。狀態都是未確認(見 memory-draft.ts、memoir.ts)
 *   step_report 協作流程的節點做完一步時用它回報(只有承辦該交辦的節點能回報;見 flow/service.ts)
 *
 * 設計:
 * - 每個節點有自己的網址(路徑裡帶一組亂數權杖),伺服器由權杖得知是誰在呼叫;只聽 127.0.0.1。
 * - 只能呼叫面板上已有、沒有在執行的最上層節點(待命,或上一個回合出錯停下來的);不能呼叫自己、子代理、休眠或終端機模式的節點。
 * - 防止互相呼叫成迴圈:被呼叫的節點如果正在(直接或間接)等呼叫者,就拒絕;呼叫鏈最多 MAX_DEPTH 層。
 * - 是否要使用者同意,跟著呼叫方節點的權限模式:「自動」直接送出,「每次詢問」先在呼叫方節點上跳授權。
 * - ask_node 最多等 waitMsFor(呼叫方的後台)就先返回,之後用 wait_reply 接著等。各家 CLI 對工具呼叫的逾時不同(白板 #129 實測:
 *   Claude Code 約 60 秒、Codex 照主控台設定的 120 秒、Antigravity 180 秒),所以等待上限依呼叫方的後台取「上限減 15 秒」。
 * - ask_node 傳 async: true 時送出就返回,不等;對方做完時結果由節點回報補送(白板 #134)。適合要跑很久的工作。
 * - 會議(start_meeting):召開者是主持人,參與者是其他節點。主控台每一輪依序把「自己上次發言之後其他人說了什麼」交給下一位,每人一個回合。
 *   預設(host_turns)每一輪結束、還有下一輪時,start_meeting / wait_reply 會返回「輪到主持人發言」,主持人用 meeting_say 發言
 *   (下一輪的參與者會看到)或結束會議。主持人超過 MEETING_TURN_MS 沒有回應就散會。
 *   同一輪所有參與者都表示沒有補充時直接散會,把完整紀錄交回主持人,不再進主持人回合(stop_when_quiet,預設 true,白板 #132);
 *   主持人傳 stop_when_quiet: false 時改成先交給主持人決定(舊行為)。
 *   host_turns 為 false 時主持人不發言:所有人在同一輪都表示沒有補充,或輪數用完就結束。
 *   「每次詢問」模式的召開者只在開會時問使用者一次,整場放行。每則發言即時記在召開者的對話裡,使用者看得到全程;
 *   中斷召開者(或它的回合結束)就散會,正在發言的節點也一併中斷。
 * - 被呼叫的節點照自己的權限模式與額度上限執行;送給它的指令前面會加一行,說明是哪個節點呼叫的、答覆會交還給誰。
 */
const PORT = Number(process.env.NEXUS_INTEROP_PORT) || 47617;
/** NEXUS_INTEROP_WAIT_MS 有設時一律用它(測試用)。 */
const WAIT_OVERRIDE = Number(process.env.NEXUS_INTEROP_WAIT_MS) || 0;
/** 各後台的工具呼叫等待上限(毫秒):實測的 CLI 逾時減 15 秒安全邊際(白板 #129、#134)。 */
export const WAIT_MS_BY_BACKEND: Record<Backend, number> = { claude: 45_000, codex: 105_000, antigravity: 165_000 };
/** 呼叫方是這個後台時,工具呼叫最多等多久就先返回;不認得的後台用最保守的值。 */
export function waitMsFor(backend: Backend | undefined): number {
  if (WAIT_OVERRIDE) return WAIT_OVERRIDE;
  return (backend && WAIT_MS_BY_BACKEND[backend]) || Math.min(...Object.values(WAIT_MS_BY_BACKEND));
}
const REQUEST_TTL = 30 * 60 * 1000;
const MAX_DEPTH = 3;
const MAX_PROMPT = 20000;
const MAX_REPLY = 30000;
export const INTEROP_SERVER = 'nexus';
export const INTEROP_TOOLS = ['list_nodes', 'ask_node', 'wait_reply', 'start_meeting', 'meeting_say', 'memory_search', 'memory_read', 'memory_write', 'case_submit', 'memory_draft', 'step_report', 'board_view', 'board_act', 'node_power', 'call_user', 'schedule_act', 'desktop_say'];

/** 轉接器啟動 CLI 時用來掛上工具的資訊。 */
export interface InteropOptions {
  /** MCP 伺服器名稱(工具會以它為前綴)。 */
  name: string;
  /** 這個節點專用的 Streamable HTTP 網址。 */
  url: string;
  /** 內容是 { mcpServers: { nexus: { type: 'http', url } } } 的 JSON 檔,給只收檔案路徑的 CLI 用。 */
  configFile: string;
  tools: string[];
  /**
   * Antigravity(agy)專用:agy 不能用啟動參數直接掛 MCP 伺服器,要經「工作區外掛」。
   * dir 是放了 .agents/plugins.json 與外掛的資料夾(啟動時用 --add-dir 加進工作區),
   * settings 是放行這個伺服器工具的設定檔(--settings),server 是 agy 裡看到的伺服器名稱(外掛名_伺服器名)。
   */
  agy: { dir: string; settings: string; server: string } | null;
}

interface Pending {
  id: string;
  callerId: string;
  targetId: string;
  targetName: string;
  createdAt: number;
  /** 送出後有沒有看到被呼叫的節點開始執行;在那之前的「待命」不算回合結束。 */
  started: boolean;
  parts: string[];
  status: 'running' | 'done' | 'failed';
  error: string;
  waiters: Set<() => void>;
  /** 會議裡某位參與者的發言回合:屬於哪場會議(不記進分派紀錄,連線畫在會議上)。 */
  meetingId?: string;
  /** 指令的簡短標題(分派紀錄與連線標籤)。 */
  title?: string;
  /** 這筆呼叫在被呼叫節點上產生的任務 id。 */
  taskId?: string;
  /** 建立當下呼叫者是不是總管。 */
  fromChief?: boolean;
  /** 交辦者明確指定的專案。 */
  project?: KnownProject;
  /** 呼叫者已經從 ask_node / wait_reply 拿到最後結果(拿到了就不必再另外回報)。 */
  delivered?: boolean;
}

/** 對方完成後,呼叫者沒有用 wait_reply 接著等時,最多等呼叫者回到待命多久再補回報(超過就不送)。 */
export const REPORT_WAIT_MS = 30 * 60_000;
/** 結束後先等這麼久,讓正在等的 wait_reply 先拿到結果。 */
export const REPORT_GRACE_MS = 3000;
export const REPORT_POLL_MS = 5000;

/** 同一段時間內完成的回報合併成一則的等待時間(白板 #133);通話中縮短。NEXUS_REPORT_MERGE_MS 可以改(測試用,0 表示不等)。 */
const mergeEnv = process.env.NEXUS_REPORT_MERGE_MS;
export const REPORT_MERGE_MS = mergeEnv !== undefined && mergeEnv !== '' && Number.isFinite(Number(mergeEnv)) ? Math.max(0, Number(mergeEnv)) : 5000;
export const REPORT_MERGE_CALL_MS = Math.min(2000, REPORT_MERGE_MS);
export { reportText } from './report-text';

/** ask_node 傳 async: true 時送出後立即給的回覆(白板 #134)。 */
export function asyncDispatchedText(targetName: string, requestId: string): string {
  return `已把指令交給節點「${targetName}」(request_id:${requestId}),不等它做完。它做完時,主控台會把結果當成「節點回報」補送給你(你這個回合結束、回到待命之後),到時再接著處理;不必呼叫 wait_reply。`;
}

/** 通話中 ask_node 送出後立即給的回覆(白板 #127):不在通話回合裡等,回報由補送送進通話。 */
export function callDispatchedText(targetName: string, requestId: string): string {
  return `已把指令交給節點「${targetName}」(request_id:${requestId})。你正在通話中,不用等它做完,也不要呼叫 wait_reply:它做完時,回報會自動送進這通電話,到時再接著處理。現在先用一句話告訴使用者已經安排。`;
}

/** 通話中呼叫 wait_reply 時的錯誤說明(白板 #127)。 */
export const CALL_NO_WAIT = '通話中不提供 wait_reply:交給節點的工作做完時,回報會自動送進這通電話,不用在這個回合等。先用一句話告訴使用者已經安排,結束這個回合即可。';

/** 一場會議:由主控台主持,參與者輪流發言。 */
interface Meeting {
  id: string;
  callerId: string;
  callerName: string;
  topic: string;
  participants: Array<{ id: string; name: string }>;
  rounds: number;
  createdAt: number;
  /** 召開當下主持人是不是總管。 */
  chiefHost?: boolean;
  /** 主持人指定的專案:整場每一輪都記在這個專案。 */
  project?: KnownProject;
  /** 會議紀錄;round 為 0 的是主控台的說明(略過、失敗、散會)。nodeId:發言者的節點 id(主控台的說明是 null)。 */
  transcript: Array<{ round: number; name: string; text: string; nodeId: string | null; inRound?: number }>;
  /** 主持人用 meeting_say 結束會議時附帶的結語(寫進記憶庫的「結論」);沒有就是空字串。 */
  conclusion: string;
  /** 主持人太久沒發言而自動散會(記憶庫的結束原因記成「逾時」)。 */
  timedOut?: boolean;
  /** 目前第幾輪(會議室顯示用;還沒開始是 0)。 */
  round: number;
  /** 沒指定 project 時,開會當下主持人工作目錄所屬的專案(寫會議紀錄用;散會時主持人可能已被刪除)。 */
  hostProject?: { id: string; name: string };
  status: 'running' | 'done' | 'failed';
  error: string;
  /** 正在發言的節點那一回合的請求。 */
  current: Pending | null;
  waiters: Set<() => void>;
  /** 每一輪之間是否輪到主持人發言。 */
  hostTurns: boolean;
  /** 同一輪所有參與者都沒有補充時直接散會,不進主持人回合(白板 #132,預設 true)。 */
  stopWhenQuiet: boolean;
  /** 正在等主持人發言(第 round 輪結束後);resolve(true) 表示結束會議。 */
  hostTurn: { round: number; quiet: boolean; resolve: (end: boolean) => void } | null;
  /** 主持人上次發言時的紀錄長度;輪到它時只給之後的新發言。 */
  hostSeen: number;
}

const MEETING_MAX_ROUNDS = 6;
const MEETING_MAX_PARTICIPANTS = 5;
const MEETING_TURN_MS = Number(process.env.NEXUS_MEETING_TURN_MS) || 15 * 60 * 1000;
const MEETING_STATEMENT_MAX = 6000;
/** 參與者覺得沒有要補充時,在發言最後寫這個記號;同一輪所有人都寫就提前結束。 */
const NOTHING_TO_ADD = '【無補充】';

type Json = Record<string, any>;

const TOOL_DEFS = [
  {
    name: 'list_nodes',
    description: '列出 Entropy Nexus 主控台面板上的其他節點(其他 AI agent,可能是 Claude Code、Codex 或 Antigravity)。回傳每個節點的名稱、後台、模型、目前狀態與工作目錄。要把工作交給別的節點之前,先用這個工具看有哪些節點、哪些正在待命。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ask_node',
    description: '把一段指令交給主控台面板上的另一個節點(另一個 AI agent),等它完成這個回合後取回它的答覆。適合請別家模型提供第二意見、看圖、審查或分工。對方看不到你的對話,所以 prompt 要寫完整:背景、要它做什麼、希望怎麼回覆;對方在它自己的工作目錄裡執行,需要它讀的檔案請給絕對路徑。只能呼叫正在待命的節點。對方如果要比較久,這個工具會先回傳 request_id,請接著呼叫 wait_reply 繼續等;知道會很久時可以傳 async: true,送出就返回,結果之後自動補送給你。',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: '目標節點的名稱或 id(用 list_nodes 查)。' },
        prompt: { type: 'string', description: '要交給對方的完整指令。' },
        project: { type: 'string', description: '選填:這件事屬於哪個專案(專案名稱或 ID,list_nodes 的「專案」欄)。不填就記到接手節點自己的工作目錄所屬的專案;只接受主控台已知的專案。' },
        async: { type: 'boolean', description: '選填,預設 false。true 時送出就返回、不等對方做完;對方做完時結果會當成「節點回報」補送給你。要跑很久的工作(例如實作、跑測試)建議用 true,你可以先結束這個回合或做別的事。' },
      },
      required: ['node', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait_reply',
    description: 'ask_node、start_meeting 或 meeting_say 回傳「還在執行/進行中」時,用它繼續等結果。可以重複呼叫直到拿到結果(會議輪到你發言時也會返回)。',
    inputSchema: {
      type: 'object',
      properties: { request_id: { type: 'string', description: 'ask_node 或 start_meeting 回傳的 request_id。' } },
      required: ['request_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'start_meeting',
    description: '召開一場會議,讓主控台面板上的幾個節點(其他 AI agent)針對一個主題輪流發言、互相回應,進行多輪討論。你是主持人:由你提出主題,主控台每一輪依序把其他人的發言交給下一位參與者,討論結束後把完整的會議紀錄交還給你,由你整理結論回報給使用者。適合需要多方意見、互相質疑或逐步收斂的問題;只想問一個節點一個問題時請用 ask_node。參與者看不到你的對話,所以 topic 要寫完整:背景、要討論的問題、希望得到什麼樣的結論。預設每一輪結束(還有下一輪)時會輪到你發言:工具回傳「輪到你(主持人)發言」時,用 meeting_say 提問、回應或指定下一輪的重點,或結束會議。會議通常要幾分鐘,這個工具會先回傳 request_id,請接著呼叫 wait_reply 等到輪到你或會議結束。',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: '會議主題與背景說明(完整寫出,參與者只看得到這段)。' },
        participants: { type: 'array', items: { type: 'string' }, description: '參與節點的名稱或 id(用 list_nodes 查),1 到 5 個,不含你自己。' },
        rounds: { type: 'number', description: '最多討論幾輪(每輪每位參與者發言一次),1 到 6,預設 2。' },
        host_turns: { type: 'boolean', description: '每一輪之間是否輪到你(主持人)發言,預設 true。設為 false 時你不發言,所有參與者同一輪都表示沒有補充就提前結束。' },
        stop_when_quiet: { type: 'boolean', description: '同一輪所有參與者都表示沒有補充時,是否直接散會並把完整紀錄交還給你,預設 true。設為 false 時改成先輪到你發言,由你決定追問或結束。' },
        project: { type: 'string', description: '選填:這場會議屬於哪個專案(整場每一輪都記在這個專案)(專案名稱或 ID,list_nodes 的「專案」欄)。不填就每位參與者記到自己的工作目錄所屬的專案;只接受主控台已知的專案。' },
      },
      required: ['topic', 'participants'],
      additionalProperties: false,
    },
  },
  {
    name: 'meeting_say',
    description: '會議中輪到你(主持人)發言時使用(start_meeting 或 wait_reply 回傳「輪到你(主持人)發言」之後)。text 是你的發言:提問、回應、追問或指定下一輪要討論的重點,會交給所有參與者,接著進行下一輪;end 設為 true 則結束會議並拿回完整的會議紀錄(可以同時附上 text 當結語)。之後同樣用 wait_reply 等到下一次輪到你或會議結束。',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'start_meeting 回傳的 request_id(m 開頭)。' },
        text: { type: 'string', description: '你的發言。' },
        end: { type: 'boolean', description: '設為 true 結束會議。' },
      },
      required: ['request_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'case_submit',
    description: '只在主控台請你「撰寫判例」時使用:把你剛完成的任務的解法,依固定格式提交成一份判例(寫進記憶庫,狀態先是「未確認」)。task_id 是主控台請求裡給的任務編號;只有承辦該任務的節點能提交,一個任務只能提交一次。耗時、失敗次數、改過的檔案等客觀欄位由主控台自動填,你只寫敘述的部分。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: '任務編號(主控台請求裡給的)。' },
        // 參數名稱只能用英數字與 _ . -(Anthropic API 的規定);寫進判例檔時對應回中文章節,見 cases.ts 的 CASE_ARGS
        title: { type: 'string', description: '案由:一句話描述問題。' },
        keywords: { type: 'array', items: { type: 'string' }, description: '關鍵字:3 到 6 個。' },
        facts: { type: 'string', description: '事實經過:遇到什麼狀況、錯誤訊息或症狀。' },
        issue: { type: 'string', description: '爭點:真正要解決的問題是什麼。' },
        process: { type: 'string', description: '處理經過:試過哪些方法,哪些沒用、為什麼(走過的彎路)。' },
        conclusion: { type: 'string', description: '結論:最後有效的解法:改了哪些檔案、哪些設定、哪些指令。' },
        reasoning: { type: 'string', description: '理由:為什麼這樣能解決(根本原因)。' },
        scope: { type: 'string', description: '適用範圍:適用條件,什麼情況下不適用。' },
        precedents: { type: 'string', description: '參照先例:相關的既有案號,用 [[案號]] 表示;沒有就寫「無」。' },
        summary: { type: 'string', description: '摘要:結論的一句話(會放在判例檔第一行,搜尋時最先看到);不填就取結論的第一句。' },
        review: { type: 'string', description: '回顧:2 到 3 句,事後回頭看這次處理有什麼值得記住的(要根據實際紀錄,不要美化);可省略。' },
      },
      required: ['task_id', 'title', 'keywords', 'facts', 'conclusion'],
      additionalProperties: false,
    },
  },
  {
    name: 'step_report',
    description: '只在主控台交辦「協作流程」的步驟時使用:做完這一步後呼叫一次回報結果(主控台不讀你的文字回覆,沒有回報就不算完成)。assignment_id 是交辦裡給的交辦編號;只有承辦該交辦的節點能回報,同一個交辦以第一份有效回報為準,驗證不過的回報不算數、可以修正後重送。實作步驟不要填 verdict、must_fix、suggestions、needs_ruling(要請使用者裁示的事寫在 questions);審查步驟一定要填 verdict:mergeable 時不能有 must_fix,changes_required 時 must_fix 至少一項。',
    inputSchema: {
      type: 'object',
      properties: {
        assignment_id: { type: 'string', description: '交辦編號(主控台交辦裡給的)。' },
        summary: { type: 'string', description: '這一步做了什麼、結果如何(4000 字內)。' },
        verdict: { type: 'string', enum: ['mergeable', 'changes_required'], description: '審查步驟必填:mergeable 可合併、changes_required 需修正。實作步驟不要填。' },
        must_fix: { type: 'array', items: { type: 'string' }, description: '審查步驟:必修(會退回實作者)。' },
        suggestions: { type: 'array', items: { type: 'string' }, description: '審查步驟:建議(實作者自行判斷)。' },
        needs_ruling: { type: 'array', items: { type: 'string' }, description: '審查步驟:需要使用者裁示的事(直接交給使用者,不計入退回輪數)。' },
        // 巢狀物件不寫必填清單與額外欄位限制(mcp-schema 測試以第一個出現的那兩個字當 properties 的結尾)
        commands_run: { type: 'array', items: { type: 'object', properties: { command: { type: 'string' }, result: { type: 'string' } } }, description: '實際跑過的指令與結果。' },
        not_verified: { type: 'array', items: { type: 'string' }, description: '明確列出沒驗證到的事。' },
        questions: { type: 'array', items: { type: 'string' }, description: '要請使用者裁示的問題。' },
        scope_exceptions: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, reason: { type: 'string' } } }, description: '每改一個範圍外的檔案寫一筆:path(相對專案根目錄)與 reason(原因)。' },
      },
      required: ['assignment_id', 'summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_search',
    description: '搜尋主控台的長期記憶:節點側寫(各節點的特長與解決問題的流程)、使用者已確認的判例(以前遇過的問題與解法)、專案知識、使用者偏好。開始一件不熟的工作、要決定交給哪個節點、或想知道「這個專案有什麼要注意的」「使用者偏好什麼」之前先查。範圍是全域加上你目前的專案(可用 project 指定別的專案);你自己的側寫與判例排在最前面。回傳每筆的路徑、種類、標題、狀態、更新日期與一小段摘要(只是摘要,要看全文請用 memory_read);已被新記憶取代的、使用者還沒確認的草稿都不會出現;標「可能過時」的(很久沒更新,或專案之後已改了很多)請先對照現況再採用。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '關鍵字,空白分隔(中文直接寫詞即可,不分大小寫)。' },
        kind: { type: 'string', enum: ['node', 'case', 'knowledge', 'preference', 'meeting', 'memoir'], description: '只查這個種類:node 節點側寫、case 判例、knowledge 專案知識、preference 使用者偏好、meeting 會議紀錄、memoir 回憶錄(會議紀錄與回憶錄只有使用者確認過的才查得到)。不填就全部查。' },
        node: { type: 'string', description: '只看和這個節點(名稱或 id)有關的記憶。' },
        project: { type: 'string', description: '指定專案(名稱或路徑);不填就是你目前的專案。' },
        subtype: { type: 'string', enum: ['decision', 'bookmark'], description: '只查專案知識的子類:decision 決策、bookmark 書籤(未完成的書籤排在前面)。不填就不限。' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_read',
    description: '讀一則長期記憶的全文。memory_search 只給摘要;搜尋到相關的記憶、要真的採用它之前,用這個讀完整內容(path 用搜尋結果裡的路徑)。預設不含檔案最後的「回顧」段(事後的檢討與觀察,通常不必讀);想知道這則記憶後來的結果或教訓時再把 include_review 設為 true。可見範圍和 memory_search 相同(全域加你目前的專案,草稿與未確認的判例讀不到)。讀取會被記為一次「召回」(常被讀的記憶使用者在管理畫面看得到),只是瀏覽不必每則都讀。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '記憶的路徑,用 memory_search 結果裡的那個,例如 knowledge/專案名/標題.md。' },
        include_review: { type: 'boolean', description: '是否包含「## 回顧」段,預設 false。' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_draft',
    description: '只在主控台請你「整理記憶草稿」或「寫回憶錄」時使用。記憶草稿(使用者按了「儲存這段記憶」):把你們剛才那段對話裡值得長期保留的內容,kind 填 preference 或 knowledge 整理成一份草稿提交;誰說的要寫清楚(使用者要求…、我建議…),只寫對話裡實際出現的事。回憶錄(使用者按了「寫回憶錄」):kind 填 memoir,用第一人稱寫一章你的經歷回顧,要填 period(涵蓋期間),正文一定要有「## 來源」與「## 不確定之處」兩個章節(沒有內容寫「無」),節點ID、節點名稱、後台由主控台填。都會寫進記憶庫但狀態是「未確認」,使用者確認前不會被任何節點查到。只有被請求的節點能提交,一次請求只能提交一份。不要寫金鑰或密碼。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['preference', 'knowledge', 'memoir'], description: 'preference 使用者偏好(跨專案適用)、knowledge 專案知識(這個專案的決策、慣例、踩過的坑、書籤)、memoir 回憶錄(只在主控台請你寫回憶錄時)。' },
        title: { type: 'string', description: '一句話標題(回憶錄是這一章的標題)。' },
        content: { type: 'string', description: '內容(Markdown),第一行寫最重要的一句話。回憶錄的正文一定要有「## 來源」與「## 不確定之處」兩個章節。' },
        period: { type: 'string', description: 'memoir 用:這一章涵蓋的期間,ISO 日期區間,例如 2026-11-16/2026-11-17;只有一天可只寫起日。' },
        subtype: { type: 'string', enum: ['decision', 'bookmark'], description: 'knowledge 用,可省略:decision 決策、bookmark 書籤(還沒做完的事)。' },
        supersedes: { type: 'string', description: '可省略:這則取代的舊記憶檔路徑。' },
      },
      required: ['kind', 'title', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_write',
    description: '寫入長期記憶,只有總管節點可以用(其他節點會被拒絕)。kind 為 node:更新某個節點的特長,title 填節點名稱、content 寫它擅長什麼(簡短,第一行最重要,會顯示在總管守則裡);knowledge:寫一則專案知識(本專案踩過的坑、慣例、設定),title 是標題,同標題會取代內容;preference:寫一則使用者偏好(跨專案適用)。只寫日後真的用得到、講得清楚的事;不要寫金鑰、密碼或權杖(看起來像的會被自動遮罩)。專案知識每個專案有數量上限,超過時請整理合併。判例不能用這個工具寫,請用 case_submit。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['node', 'knowledge', 'preference'], description: 'node 節點特長、knowledge 專案知識、preference 使用者偏好。' },
        title: { type: 'string', description: 'node 時是節點名稱;其餘是這則記憶的標題。' },
        content: { type: 'string', description: '內容(Markdown)。' },
        project: { type: 'string', description: 'knowledge 用:指定專案名稱;不填就是你目前的專案。' },
        subtype: { type: 'string', enum: ['decision', 'bookmark'], description: 'knowledge 用,可省略:decision 決策(做了什麼決定、為什麼)、bookmark 書籤(還沒做完、之後要回來處理的事)。' },
        supersedes: { type: 'string', description: '可省略:這則取代的舊記憶檔路徑(memory_search 查到的路徑)。' },
      },
      required: ['kind', 'title', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'board_view',
    description: '看主控台的「總任務白板」:各專案的管理模式、成員(名稱與狀態)、同時進行數與上限,以及未完成的項目(#編號、狀態、承辦節點、最新回報)。總管看得到所有專案;其他節點只看得到自己所屬的專案。加上 item(例如 "#12")只看單一項目的完整說明、最新回報與最近紀錄(清單和通知裡的回報較長時會截斷)。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '選填:只看某個專案(名稱或專案 ID)。' },
        item: { type: 'string', description: '選填:只看單一項目(例如 "#12"),回傳完整的說明、最新回報與最近的紀錄;通知或清單裡的回報被截斷時用它看全文。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'board_act',
    description: '在總任務白板上做事。action:create(新增項目;其他節點可以直接發布到自己所屬的專案,總管在共同管理的專案直接上白板、使用者管理時則是提議)、assign(總管分派;使用者管理時變成「總管建議」等使用者按派出)、update(修改標題、說明、優先度或改成 shelved/todo:總管只限共同管理;其他節點只能改自己發布或自己承辦的,擱置/恢復只限自己發布的;總管在共同管理的專案還可以用 status=review 把承辦節點沒回報的項目手動標成待驗收)、accept / reject(總管驗收或退回,只限共同管理)、report(承辦節點回報自己手上的項目:progress 補充進度、stuck 卡住、done 完成並轉成待驗收;只結束回合不會轉成待驗收,做完一定要回報 done)、notify_user(總管用系統通知回報使用者,不會念出來)。項目用 item 指定白板編號(例如 "#12")。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'assign', 'update', 'accept', 'reject', 'report', 'notify_user'], description: '要做的事。' },
        item: { type: 'string', description: '白板項目編號(例如 "#12" 或 "12");create 與 notify_user 不用。' },
        project: { type: 'string', description: 'create 用:專案名稱或專案 ID(board_view 看得到)。' },
        title: { type: 'string', description: 'create / update 用:標題。' },
        body: { type: 'string', description: 'create / update 用:說明(要做什麼、怎樣算完成)。' },
        priority: { type: 'string', enum: ['high', 'mid', 'low'], description: 'create / update 用:優先度。' },
        depends_on: { type: 'array', items: { type: 'string' }, description: 'create 用:前置項目的編號。' },
        planned_node: { type: 'string', description: 'create / update 用,只限總管:預定承辦節點(專案成員的名稱或 id;none 清掉)。搭配 auto_dispatch。' },
        auto_dispatch: { type: 'boolean', description: 'create / update 用,只限總管:解鎖後自動派出。最後一個前置項目完成時自動派給 planned_node;只在共同管理、沒暫停、未達上限的專案生效,不能派時原因寫進項目紀錄。預設關閉。' },
        node: { type: 'string', description: 'assign 用:要派給哪個節點(名稱或 id)。' },
        reason: { type: 'string', description: 'assign 用:為什麼派給這個節點(會顯示給使用者看)。' },
        status: { type: 'string', description: 'report 用:progress、stuck 或 done;update 用:shelved(擱置)、todo(恢復待辦),總管另可用 review(手動標成待驗收)。' },
        note: { type: 'string', description: 'report / reject 用:回報內容或退回意見。' },
        text: { type: 'string', description: 'notify_user 用:要回報使用者的內容(500 字內)。' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'node_power',
    description: '只有總管可以用:喚醒休眠中的節點(醒來是待命,不會自己開始工作),或讓閒置的節點休眠(session 保留,之後可以再喚醒)。正在執行、有排隊指令、在開會或跑協作流程、在等授權的節點不能休眠;不能對自己使用;使用者鎖定休眠的節點不能喚醒。使用者可以關掉這個權限。白板 assign 派給休眠中的節點時主控台會自動喚醒它,不必先喚醒。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['wake', 'sleep'], description: 'wake 喚醒、sleep 休眠。' },
        node: { type: 'string', description: '節點名稱或 id。' },
      },
      required: ['action', 'node'],
      additionalProperties: false,
    },
  },
  {
    name: 'schedule_act',
    description: '排程喚醒:設定一個時間,到時主控台把你寫的提示送進節點的佇列(休眠的會先喚醒,在忙的等這個回合結束)。適合「先結束回合,等背景工作跑完再回來確認」。action:create(at 絕對時間或 after 相對時間擇一、prompt 必填、item 可關聯白板項目;總管可以用 node 替其他節點設定)、list(列出自己的排程)、update / cancel(用 list 看到的 id,只能動自己設定的)。限制:至少 10 分鐘後、最遠 7 天;每個節點由節點設定、還沒觸發的最多 3 筆;在排程喚醒的回合裡再排下一次最多連續 3 次。排程回合不會改動白板項目的狀態,做完仍要用 board_act report 回報。使用者可以關掉這個功能。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'update', 'cancel'], description: '要做的事。' },
        at: { type: 'string', description: 'create / update 用:絕對時間(本機時間),例如 "2026-12-11 09:00"、"12/11 09:00"、"09:00"(今天,已經過了就是明天)。' },
        after: { type: 'string', description: 'create / update 用:相對時間,例如 "90m"、"2h"、"1h30m"。和 at 擇一。' },
        prompt: { type: 'string', description: 'create 必填 / update 選填:到時要送給節點的提示(2000 字內),寫清楚要回來做什麼。' },
        item: { type: 'string', description: 'create 用,選填:關聯的白板項目編號(例如 "#12"),項目刪除或完成時排程自動取消。' },
        node: { type: 'string', description: 'create 用,只限總管:替哪個節點設定(名稱或 id);不填是自己。' },
        id: { type: 'string', description: 'update / cancel 用:排程 id(list 看得到前 8 碼)。' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'desktop_say',
    description: '只有桌面助手可以用:主動對使用者電腦桌面上的桌面角色(project hoshimi)說一句話,由桌面角色念出來。適合簡短提醒或回報(例如背景工作做完了)。限制:最多 200 字、口語簡短;兩次至少間隔 60 秒(被擋下時會告訴你還要等幾秒);勿擾時段不說;桌面角色沒有連線時不能用。其他節點要讓桌面角色說話,請用 ask_node 交給桌面助手。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要說的話(200 字內,不要用 Markdown)。' },
        expr: { type: 'string', description: '選填:表情,例如 smile、sad、angry、surprised、shy、sleepy。' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'call_user',
    description: '只有總管可以用:打電話給使用者的手機(手機要前景開著 App 才會響,否則改成桌面通知)。只能在兩種情況使用:有白板項目需要使用者處理(待驗收、卡住、提議、總管建議),或有節點在等授權;擇一指定 item 或 node。使用者要先在主控台開啟「允許總管來電」;勿擾時段、每小時上限、同一件事 30 分鐘內只響一次。不符條件時會回錯誤,請改用 board_act 的 notify_user。',
    inputSchema: {
      type: 'object',
      properties: {
        item: { type: 'string', description: '需要使用者處理的白板項目編號,例如 "#12"。' },
        node: { type: 'string', description: '在等授權的節點名稱或 id。' },
      },
      additionalProperties: false,
    },
  },
];

export class Interop {
  private core: Core | null = null;
  private server: Server | null = null;
  private dir: string;
  private tokens = new Map<string, string>();
  private byAgent = new Map<string, string>();
  private pending = new Map<string, Pending>();
  private meetings = new Map<string, Meeting>();
  private enabled = process.env.NEXUS_INTEROP !== '0';
  error = '';
  /** 判例提交(case_submit);由 index.ts 接上判例服務。callerId 是權杖對應的節點,判例服務據此檢查是不是任務自己的節點。 */
  caseSubmit: ((callerId: string, args: Record<string, unknown>) => Promise<string>) | null = null;
  /** 記憶草稿提交(memory_draft);由 index.ts 接上草稿服務,只有被請求的節點能提交。 */
  memoryDraft: ((callerId: string, args: Record<string, unknown>) => Promise<string>) | null = null;
  /** 協作流程的步驟回報(step_report);由 index.ts 接上 FlowService,只有承辦該交辦的節點能回報。 */
  stepReport: ((callerId: string, args: Record<string, unknown>) => Promise<string>) | null = null;
  /** 總任務白板的工具(board_view、board_act、node_power);由 index.ts 接上 src/main/board-tools.ts。 */
  boardTool: ((callerId: string, name: string, args: Record<string, unknown>) => Promise<string>) | null = null;
  /** 排程喚醒的工具 schedule_act(白板 #179)。 */
  scheduleTool: ((callerId: string, args: Record<string, unknown>) => Promise<string>) | null = null;
  /** 總管打給使用者的手機(call_user,白板 #83);由 index.ts 接上 src/main/call-ring.ts。 */
  callUser: ((callerId: string, args: Record<string, unknown>) => Promise<string>) | null = null;
  /** 桌面助手主動說話(desktop_say,docs/桌面助手規格.md 第六節);由 index.ts 接上 companion.ts。 */
  desktopSay: ((callerId: string, args: Record<string, unknown>) => Promise<string>) | null = null;

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'interop');
    try {
      mkdirSync(this.dir, { recursive: true });
      // 上次留下的設定檔裡的權杖已經失效,清掉
      rmSync(this.dir, { recursive: true, force: true });
      mkdirSync(this.dir, { recursive: true });
    } catch { /* 清不掉不影響運作 */ }
  }

  attach(core: Core): void {
    this.core = core;
    if (!this.enabled) return;
    const server = createServer((req, res) => { void this.handle(req, res).catch(() => { try { res.writeHead(500).end(); } catch { /* 連線已斷 */ } }); });
    server.on('error', err => { this.error = `節點互相呼叫的工具服務無法在 127.0.0.1:${PORT} 聆聽:${err.message}`; this.server = null; });
    server.listen(PORT, '127.0.0.1');
    this.server = server;
  }

  /** 桌面助手服務(companion.ts);/companion/* 的請求交給它。 */
  companion: { handle(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams): Promise<void> } | null = null;

  /** 服務有在聆聽時的連接埠;沒有時是 null(桌面助手不啟用)。 */
  listeningPort(): number | null {
    return this.server?.listening && !this.error ? PORT : null;
  }

  stop(): void {
    this.server?.close();
    for (const m of this.meetings.values()) this.endMeeting(m, 'failed', '主控台結束');
    for (const p of this.pending.values()) this.finish(p, 'failed', '主控台結束');
    // 合併窗口裡還沒送出的回報立刻送進佇列(佇列會存檔),不要留著計時器在關閉後才觸發
    for (const id of [...this.reportBuf.keys()]) this.flushReports(id);
  }

  /** 啟動節點的 CLI 時掛上工具用的資訊;功能關閉或服務沒起來時回傳 null。每個節點固定一組權杖。 */
  optionsFor(agentId: string): InteropOptions | null {
    if (!this.enabled || this.error) return null;
    let token = this.byAgent.get(agentId);
    if (!token) {
      token = randomBytes(24).toString('hex');
      this.byAgent.set(agentId, token);
      this.tokens.set(token, agentId);
    }
    const url = `http://127.0.0.1:${PORT}/mcp/${token}`;
    const configFile = join(this.dir, `${agentId.replace(/[^\w-]/g, '')}.json`);
    try { writeFileSync(configFile, JSON.stringify({ mcpServers: { [INTEROP_SERVER]: { type: 'http', url } } })); } catch { return null; }
    return { name: INTEROP_SERVER, url, configFile, tools: INTEROP_TOOLS, agy: this.agyPlugin(agentId, url) };
  }

  /**
   * agy 的工作區外掛(以 agy 1.5.10 實測):<dir>/.agents/plugins.json 指向 .agents/plugins,
   * 裡面的外掛 nexus 帶一份 mcp_config.json;agy 裡的伺服器名稱是「外掛名_伺服器名」。
   * 無視窗模式會自動拒絕需要權限的工具,所以另外用 --settings 放行這個伺服器的工具。
   */
  private agyPlugin(agentId: string, url: string): InteropOptions['agy'] {
    try {
      const dir = join(this.dir, 'agy', agentId.replace(/[^\w-]/g, ''));
      const plugin = join(dir, '.agents', 'plugins', INTEROP_SERVER);
      mkdirSync(plugin, { recursive: true });
      writeFileSync(join(dir, '.agents', 'plugins.json'), JSON.stringify({ entries: [{ path: '.agents/plugins' }] }));
      writeFileSync(join(plugin, 'plugin.json'), JSON.stringify({ name: INTEROP_SERVER, version: '1.0.0', description: 'Entropy Nexus:呼叫主控台面板上的其他節點' }));
      writeFileSync(join(plugin, 'mcp_config.json'), JSON.stringify({ mcpServers: { tools: { url } } }));
      const server = `${INTEROP_SERVER}_tools`;
      const settings = join(dir, 'settings.json');
      writeFileSync(settings, JSON.stringify({ permissions: { allow: [`mcp(${server}/*)`] } }));
      return { dir, settings, server };
    } catch {
      return null;
    }
  }

  /** 核心服務的每一筆更新都經過這裡:收集被呼叫節點的回覆,並在它的回合結束時交還給呼叫者。 */
  onUpdate(u: Update): void {
    // 會議的召開者回合結束(被中斷、出錯、休眠)或被終止:散會
    if (this.meetings.size) {
      const gone = u.removedId ?? (u.event?.type === 'state' && ['idle', 'error', 'lost', 'sleeping'].includes(u.event.state) ? u.event.agentId : null);
      if (gone) for (const m of this.meetings.values()) if (m.status === 'running' && m.callerId === gone) this.endMeeting(m, 'failed', '召開會議的節點已經停下來,會議中止');
    }
    if (!this.pending.size) return;
    if (u.removedId) {
      for (const p of this.pending.values()) if (p.status === 'running' && p.targetId === u.removedId) this.finish(p, 'failed', '節點已被終止');
      this.byAgent.delete(u.removedId);
    }
    const e = u.event;
    if (!e) return;
    for (const p of this.pending.values()) {
      if (p.status !== 'running' || p.targetId !== e.agentId) continue;
      if (e.type === 'message' && e.role === 'agent') { if (p.started) p.parts.push(e.text); }
      else if (e.type === 'error' && !p.started) this.finish(p, 'failed', e.message);
      else if (e.type === 'state') {
        if (e.state === 'planning' || e.state === 'working' || e.state === 'awaiting') p.started = true;
        else if (e.state === 'idle' && p.started) this.finish(p, 'done', '');
        else if ((e.state === 'error' || e.state === 'lost') && p.started) this.finish(p, 'failed', e.detail || STATE_LABEL[e.state]);
        else if (e.state === 'sleeping') this.finish(p, 'failed', '節點進入休眠');
      }
    }
  }

  private finish(p: Pending, status: 'done' | 'failed' | 'timeout', error: string): void {
    if (p.status !== 'running') return;
    p.status = status === 'timeout' ? 'failed' : status;
    p.error = error;
    if (!p.meetingId) this.core?.recordDispatch(this.dispatchOf(p, status));
    this.publish();
    for (const w of p.waiters) w();
    p.waiters.clear();
    if (!p.meetingId) this.scheduleReport(p);
  }

  /**
   * 呼叫者沒有用 wait_reply 等到結果(回合已經結束)時,等它回到待命再把結果補送給它,讓它自己接著做下一步。
   * 呼叫者正在通話(總管)時,Core.deliverReport 會把回報送進這通電話。
   */
  private scheduleReport(p: Pending): void {
    const started = Date.now();
    const check = () => {
      if (p.delivered || !this.core) return;
      const caller = this.agents().find(a => a.id === p.callerId);
      if (!caller) return;
      const free = caller.state === 'idle' || caller.state === 'error' || this.core.calls.followUpOpen(caller.id);
      if (!free) { if (Date.now() - started < REPORT_WAIT_MS) setTimeout(check, REPORT_POLL_MS); return; }
      p.delivered = true;
      const reply = p.parts.join('\n\n').slice(-MAX_REPLY).trim();
      this.bufferReport(p.callerId, reportBody(p.targetName, p.title ?? '', p.status === 'failed' ? 'failed' : 'done', reply, p.error), this.core.calls.followUpOpen(caller.id));
    };
    setTimeout(check, REPORT_GRACE_MS);
  }

  /** 等著合併送出的回報(呼叫者 id → 各份內容與計時器;白板 #133)。 */
  private reportBuf = new Map<string, { bodies: string[]; timer: ReturnType<typeof setTimeout> | null }>();

  /** 回報先收著,合併窗結束時把這段時間的回報合併成一則送出;合併窗是 0 時直接送。 */
  private bufferReport(callerId: string, body: string, inCall: boolean): void {
    const ms = inCall ? REPORT_MERGE_CALL_MS : REPORT_MERGE_MS;
    const buf = this.reportBuf.get(callerId) ?? { bodies: [], timer: null };
    buf.bodies.push(body);
    this.reportBuf.set(callerId, buf);
    if (ms <= 0) { this.flushReports(callerId); return; }
    if (!buf.timer) buf.timer = setTimeout(() => this.flushReports(callerId), ms);
  }

  private flushReports(callerId: string): void {
    const buf = this.reportBuf.get(callerId);
    this.reportBuf.delete(callerId);
    if (!buf?.bodies.length) return;
    if (buf.timer) clearTimeout(buf.timer);
    try { this.core?.deliverReport(callerId, reportsText(buf.bodies)); } catch { /* 送不出去就算了 */ }
  }

  /** 這筆呼叫在分派紀錄裡的樣子。 */
  private dispatchOf(p: Pending, status: 'running' | 'done' | 'failed' | 'timeout'): DispatchEntry {
    const name = (id: string, fallback: string) => this.agents().find(a => a.id === id)?.name ?? fallback;
    return {
      id: p.id, startedAt: p.createdAt, endedAt: status === 'running' ? null : Date.now(), fromId: p.callerId, fromName: name(p.callerId, '(已移除)'),
      toId: p.targetId, toName: p.targetName, title: p.title ?? '', status, ...(p.taskId ? { taskId: p.taskId } : {}), ...(p.fromChief ? { fromChief: true } : {}), ...(p.project ? { project: { id: p.project.id, name: p.project.name } } : {}),
    };
  }

  /** 把進行中的呼叫與會議整理成連線,推送給畫面(內容沒變時核心服務不會重複推送)。 */
  private publish(): void {
    this.core?.setMeetings([...this.meetings.values()].filter(m => m.status === 'running').map(m => this.meetingView(m)));
    this.core?.setLinks(buildLinks(
      [...this.pending.values()].map(p => ({ id: p.id, callerId: p.callerId, targetId: p.targetId, status: p.status, createdAt: p.createdAt, meetingId: p.meetingId, label: p.title })),
      [...this.meetings.values()].map(m => ({ id: m.id, callerId: m.callerId, participantIds: m.participants.map(x => x.id), status: m.status, createdAt: m.createdAt, topic: m.topic, currentTargetId: m.current?.status === 'running' ? m.current.targetId : null })),
    ));
  }

  /** 主面板「會議室」用的即時狀態。 */
  private meetingView(m: Meeting): MeetingView {
    const speakerId = m.current?.status === 'running' ? m.current.targetId : m.hostTurn ? m.callerId : null;
    return {
      id: m.id, topic: m.topic, hostId: m.callerId, hostName: m.callerName,
      participants: m.participants.map(p => ({ id: p.id, name: p.name })),
      round: m.round, rounds: m.rounds, speakerId, startedAt: m.createdAt,
      transcript: m.transcript.map(t => ({ round: t.round, name: t.name, nodeId: t.nodeId, text: t.text, ...(t.inRound ? { inRound: t.inRound } : {}) })),
    };
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, p] of this.pending) {
      if (p.status === 'running' && now - p.createdAt > REQUEST_TTL) this.finish(p, 'timeout', '等候超過 30 分鐘');
      if (p.status !== 'running' && now - p.createdAt > REQUEST_TTL + 10 * 60 * 1000) this.pending.delete(id);
    }
    for (const [id, m] of this.meetings) if (m.status !== 'running' && now - m.createdAt > 3 * 60 * 60 * 1000) this.meetings.delete(id);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 只接受以本機位址為主機名稱的請求,避免其他網站透過瀏覽器轉送請求進來
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    const path = (req.url ?? '').split('?')[0];
    // 桌面助手的通道(docs/桌面助手規格.md):和 /mcp 分開,權杖不同,任何錯誤一律 404
    if (path.startsWith('/companion/')) {
      if ((host !== '127.0.0.1' && host !== 'localhost') || !this.companion) { res.writeHead(404).end(); return; }
      await this.companion.handle(req, res, path, new URLSearchParams((req.url ?? '').split('?')[1] ?? ''));
      return;
    }
    const m = /^\/mcp\/([0-9a-f]{48})$/.exec((req.url ?? '').split('?')[0]);
    const callerId = m ? this.tokens.get(m[1]) : undefined;
    if ((host !== '127.0.0.1' && host !== 'localhost') || !callerId) { res.writeHead(404).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) { size += (c as Buffer).length; if (size > 512 * 1024) { res.writeHead(413).end(); return; } chunks.push(c as Buffer); }
    let msg: unknown;
    try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400).end(); return; }
    const list = (Array.isArray(msg) ? msg : [msg]) as Json[];
    const out = (await Promise.all(list.map(x => this.rpc(callerId, x)))).filter(Boolean);
    if (!out.length) { res.writeHead(202).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(Array.isArray(msg) ? out : out[0]));
  }

  private async rpc(callerId: string, msg: Json): Promise<Json | null> {
    const { id, method, params } = msg ?? {};
    if (id === undefined || id === null) return null;
    const ok = (result: Json) => ({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') return ok({ protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'entropy-nexus', version: '1' } });
    if (method === 'ping') return ok({});
    if (method === 'tools/list') return ok({ tools: TOOL_DEFS });
    if (method === 'tools/call') {
      const text = (t: string, isError = false) => ok({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });
      try {
        const args: Json = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        if (params?.name === 'list_nodes') return text(await this.listNodes(callerId));
        // 模型偶爾會把參數名稱寫成別的(實測 Codex 發生過),常見的別名一併接受
        const pick = (...keys: string[]) => { for (const k of keys) if (typeof args[k] === 'string' && args[k].trim()) return args[k] as string; return ''; };
        if (params?.name === 'ask_node') {
          const node = pick('node', 'name', 'target', 'node_id', 'nodeId', 'node_name', 'id');
          const prompt = pick('prompt', 'message', 'question', 'text', 'instruction', 'instructions', 'query', 'content', 'task');
          if (!node || !prompt) throw new Error(`ask_node 需要兩個字串參數:node(目標節點的名稱或 id)與 prompt(要交給對方的完整指令)。這次收到的參數是:${JSON.stringify(Object.keys(args))}。請用正確的參數名稱再呼叫一次。`);
          const asyncMode = [true, 'true'].includes(args.async ?? args.no_wait ?? args.background);
          return text(await this.askNode(callerId, node, prompt, pick('project', 'project_id', 'projectId', 'project_name'), asyncMode));
        }
        if (params?.name === 'wait_reply') return text(await this.waitReply(callerId, pick('request_id', 'requestId', 'id')));
        if (params?.name === 'start_meeting') {
          const topic = pick('topic', 'subject', 'prompt', 'agenda', 'question', 'message');
          const raw = args.participants ?? args.nodes ?? args.members ?? args.attendees;
          const names = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,、,\n]/) : []).map((x: unknown) => String(x).trim()).filter(Boolean);
          if (!topic || !names.length) throw new Error(`start_meeting 需要 topic(字串:會議主題與背景)與 participants(字串陣列:參與節點的名稱或 id)。這次收到的參數是:${JSON.stringify(Object.keys(args))}。請用正確的參數再呼叫一次。`);
          const hostTurns = ![false, 'false'].includes(args.host_turns ?? args.hostTurns);
          const stopWhenQuiet = ![false, 'false'].includes(args.stop_when_quiet ?? args.stopWhenQuiet);
          return text(await this.startMeeting(callerId, topic, names, Number(args.rounds ?? args.max_rounds ?? 2), hostTurns, pick('project', 'project_id', 'projectId', 'project_name'), stopWhenQuiet));
        }
        if (params?.name === 'meeting_say') {
          const rid = pick('request_id', 'requestId', 'meeting_id', 'id');
          const say = pick('text', 'message', 'statement', 'content', 'prompt');
          const end = args.end === true || args.end === 'true';
          if (!rid || (!say && !end)) throw new Error(`meeting_say 需要 request_id(start_meeting 回傳的 m 開頭識別碼),以及 text(你的發言)或 end: true(結束會議)。這次收到的參數是:${JSON.stringify(Object.keys(args))}。`);
          return text(await this.meetingSay(callerId, rid, say, end));
        }
        if (params?.name === 'case_submit') {
          if (!this.caseSubmit) throw new Error('判例功能沒有啟用。');
          return text(await this.caseSubmit(callerId, args));
        }
        if (params?.name === 'memory_draft') {
          if (!this.memoryDraft) throw new Error('記憶草稿功能沒有啟用。');
          return text(await this.memoryDraft(callerId, args));
        }
        if (params?.name === 'call_user') {
          if (!this.callUser) throw new Error('來電功能沒有啟用。');
          return text(await this.callUser(callerId, args));
        }
        if (params?.name === 'board_view' || params?.name === 'board_act' || params?.name === 'node_power') {
          if (!this.boardTool) throw new Error('白板功能沒有啟用。');
          return text(await this.boardTool(callerId, params.name, args));
        }
        if (params?.name === 'desktop_say') {
          if (!this.desktopSay) throw new Error('桌面角色沒有連線。');
          return text(await this.desktopSay(callerId, args));
        }
        if (params?.name === 'schedule_act') {
          if (!this.scheduleTool) throw new Error('排程喚醒功能沒有啟用。');
          return text(await this.scheduleTool(callerId, args));
        }
        if (params?.name === 'step_report') {
          if (!this.stepReport) throw new Error('協作流程功能沒有啟用。');
          return text(await this.stepReport(callerId, args));
        }
        if (params?.name === 'memory_search' || params?.name === 'memory_read' || params?.name === 'memory_write') {
          const deps = this.core?.memoryDeps();
          const caller = this.core?.memoryCaller(callerId);
          if (!deps || !caller) throw new Error('記憶庫現在不能用。');
          const s = (...keys: string[]) => pick(...keys);
          if (params.name === 'memory_search') return text(await memorySearch(deps, caller, { query: s('query', 'q', 'keywords', 'text'), kind: s('kind', 'type'), node: s('node', 'node_name'), project: s('project'), subtype: s('subtype', 'sub_type') }));
          if (params.name === 'memory_read') return text(await memoryRead(deps, caller, { path: s('path', 'file', 'memory_path'), include_review: args.include_review === true || args.include_review === 'true' }));
          return text(await memoryWrite(deps, caller, { kind: s('kind', 'type'), title: s('title', 'name'), content: s('content', 'text', 'body'), project: s('project'), subtype: s('subtype'), supersedes: s('supersedes') }));
        }
        return text(`沒有這個工具:${String(params?.name)}`, true);
      } catch (err) {
        return text(String((err as Error)?.message ?? err).slice(0, 1000), true);
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${String(method)}` } };
  }

  private agents(): AgentInfo[] {
    return this.core?.snapshot().agents ?? [];
  }

  private describe(a: AgentInfo): string {
    return `${a.name}(${BACKEND_LABEL[a.backend]}${a.model ? ` · ${a.model}` : ''})`;
  }

  private async listNodes(callerId: string): Promise<string> {
    const peers = this.agents().filter(a => !a.parentId && a.id !== callerId);
    if (!peers.length) return '面板上沒有其他節點。';
    const projects = await Promise.all(peers.map(a => projectOf(a.cwd).catch(() => null)));
    const lines = peers.map((a, i) => {
      const ready = (a.state === 'idle' || a.state === 'error') && !a.terminal;
      const p = projects[i];
      return `- 名稱:${a.name} | id:${a.id} | 後台:${BACKEND_LABEL[a.backend]}${a.model ? ` | 模型:${a.model}` : ''} | 狀態:${a.terminal ? '終端機模式' : STATE_LABEL[a.state]}${ready ? '(可以呼叫)' : '(現在不能呼叫)'} | 工作目錄:${a.cwd}${p ? ` | 專案:${p.name}${p.isGit === false ? '(共用資料夾)' : ''}` : ''}`;
    });
    return `面板上的其他節點(只有「待命」的可以用 ask_node 呼叫):\n${lines.join('\n')}`;
  }

  /** 找出目標節點:先比對 id,再比對名稱(不分大小寫);名稱重複時要求改用 id。 */
  private resolve(callerId: string, node: string): AgentInfo {
    const peers = this.agents().filter(a => !a.parentId && a.id !== callerId);
    const key = node.trim();
    const hit = peers.find(a => a.id === key);
    if (hit) return hit;
    const named = peers.filter(a => a.name.toLowerCase() === key.toLowerCase());
    if (named.length === 1) return named[0];
    if (named.length > 1) throw new Error(`有 ${named.length} 個節點都叫「${key}」,請改用 id 指定:${named.map(a => a.id).join('、')}`);
    throw new Error(`找不到節點「${key}」。請先用 list_nodes 看有哪些節點(不能呼叫自己或子代理)。`);
  }

  private checkReady(target: AgentInfo): void {
    const held = this.core?.calls.heldBy(target.id);
    if (held) throw new Error(held.startsWith('ring:') ? `節點「${target.name}」正在準備接手機來電,請稍後再試,或改找別的節點。` : `節點「${target.name}」正在和手機通話,請稍後再試,或改找別的節點。`);
    if (target.terminal) throw new Error(`節點「${target.name}」在終端機模式,現在不能呼叫。`);
    if (target.state === 'sleeping' || target.state === 'lost') throw new Error(`節點「${target.name}」${STATE_LABEL[target.state]},要先由使用者喚醒才能呼叫。`);
    // 上一個回合出錯停下來的節點可以再接新指令(和使用者手動送指令一樣)
    if (target.state !== 'idle' && target.state !== 'error') throw new Error(`節點「${target.name}」正在忙(${STATE_LABEL[target.state]}),請稍後再試,或改找別的節點。`);
  }

  /** project 參數:空字串表示沒指定;有值時只接受主控台已知的專案,否則丟出附可用清單的錯誤。 */
  private async pickProject(arg: string): Promise<KnownProject | undefined> {
    if (!arg.trim()) return undefined;
    const choice = chooseProject(arg, await this.core!.knownProjects());
    if (!choice.ok) throw new Error(choice.error);
    return choice.project;
  }

  private async askNode(callerId: string, node: string, prompt: string, projectArg = '', asyncMode = false): Promise<string> {
    const core = this.core!;
    const since = Date.now();
    this.prune();
    const caller = this.agents().find(a => a.id === callerId);
    if (!caller) throw new Error('呼叫者不是面板上的節點。');
    const project = await this.pickProject(projectArg);
    if (!prompt.trim()) throw new Error('prompt 不能是空的。');
    if (prompt.length > MAX_PROMPT) throw new Error(`prompt 太長(上限 ${MAX_PROMPT} 字)。`);
    const target = this.resolve(callerId, node);
    this.checkReady(target);
    // 迴圈與深度:沿著「誰在等誰」往上走
    const waitingOn = new Map<string, string>();
    for (const p of this.pending.values()) if (p.status === 'running') waitingOn.set(p.targetId, p.callerId);
    let depth = 1;
    for (let cur: string | undefined = callerId; cur; cur = waitingOn.get(cur)) {
      if (cur === target.id) throw new Error(`節點「${target.name}」正在等你(或等著呼叫你的節點)的答覆,不能反過來呼叫它。`);
      if (++depth > MAX_DEPTH + 1) throw new Error(`節點互相呼叫最多 ${MAX_DEPTH} 層,不能再往下呼叫。請自己完成,或把結果回報給呼叫你的節點。`);
    }
    // 是否要使用者同意,跟著呼叫方節點的權限模式
    if (caller.permissionMode !== 'auto') {
      const decision = await core.requestApproval(callerId, '呼叫節點', `${this.describe(target)}:${prompt.replace(/\s+/g, ' ').slice(0, 100)}`, `要把下面的指令交給節點 ${this.describe(target)}(工作目錄 ${target.cwd},權限模式:${target.permissionMode === 'auto' ? '自動' : '每次詢問'}):\n\n${prompt}`);
      if (decision === 'deny') throw new Error('使用者拒絕了這次呼叫。');
      // 等待授權的期間對方可能已經開始做別的事
      const again = this.agents().find(a => a.id === target.id);
      if (!again) throw new Error(`節點「${target.name}」已經不在了。`);
      this.checkReady(again);
    }
    const p: Pending = { id: randomUUID().slice(0, 8), callerId, targetId: target.id, targetName: target.name, createdAt: Date.now(), started: false, parts: [], status: 'running', error: '', waiters: new Set(), title: dispatchTitle(prompt), fromChief: this.core?.isChief(callerId) ?? false, ...(project ? { project } : {}) };
    this.pending.set(p.id, p);
    core.recordDispatch(this.dispatchOf(p, 'running'));
    this.publish();
    // 讓被呼叫的 agent 自己也知道是誰找它、答覆會交給誰(這一行會送進 CLI,對話裡也看得到)
    const header = `(主控台:這則指令來自節點「${caller.name}」(${BACKEND_LABEL[caller.backend]}${caller.model ? ` · ${caller.model}` : ''}),不是使用者直接下的;你這個回合的答覆會交還給它。)`;
    try {
      await core.send(target.id, `${header}

${prompt}`, [], 'user', 'interop', { id: caller.id, name: caller.name, ...(project ? { project } : {}) });
      // 記下這次交辦產生的任務,分派紀錄才查得到花費
      const taskId = core.currentTaskId(target.id);
      if (taskId && p.status === 'running') { p.taskId = taskId; core.recordDispatch(this.dispatchOf(p, 'running')); }
      else if (taskId) p.taskId = taskId;
    } catch (err) {
      this.finish(p, 'failed', String((err as Error)?.message ?? err));
    }
    // 沒指定專案、對方又在共用的非 git 資料夾:回覆多一行提醒(不擋)
    const hint = project ? '' : folderHint(await projectOf(target.cwd).then(t => ({ id: t.id, name: t.name, git: t.isGit }), () => null));
    // 呼叫者正在和手機通話(白板 #127):送出就返回,不在通話回合裡等;對方做完時,補送(scheduleReport)把結果送進這通電話
    // async: true(白板 #134)也一樣送出就返回,結果由補送送回
    const inCall = core.calls.followUpOpen(callerId);
    const result = p.status === 'running' && inCall ? callDispatchedText(target.name, p.id)
      : p.status === 'running' && asyncMode ? asyncDispatchedText(target.name, p.id)
        : await this.await(p, since);
    return hint ? `${hint}\n\n${result}` : result;
  }

  private async waitReply(callerId: string, requestId: string): Promise<string> {
    this.prune();
    const meeting = this.meetings.get(requestId.trim());
    if (meeting && meeting.callerId === callerId) return this.awaitMeeting(meeting);
    const p = this.pending.get(requestId.trim());
    if (!p || p.callerId !== callerId) throw new Error(`找不到 request_id「${requestId}」(可能已經過期,或不是你發出的)。`);
    // 通話中不在回合裡等(白板 #127):結果會自動送進通話
    if (p.status === 'running' && this.core?.calls.followUpOpen(callerId)) throw new Error(CALL_NO_WAIT);
    return this.await(p);
  }

  /** 呼叫方的工具呼叫最多等多久(依它的後台)。 */
  private waitMsOf(callerId: string): number {
    return waitMsFor(this.agents().find(a => a.id === callerId)?.backend);
  }

  /** 工具呼叫從 since 開始,還能等多久:等待上限扣掉已經花掉的時間(例如等使用者允許的時間),CLI 的工具逾時算的是整個呼叫。 */
  private waitLeft(callerId: string, since: number): number {
    return Math.max(0, this.waitMsOf(callerId) - (Date.now() - since));
  }

  /** 等到對方回合結束,或等滿呼叫方後台的等待上限先返回(since:這次工具呼叫開始的時間)。 */
  private async await(p: Pending, since = Date.now()): Promise<string> {
    if (p.status === 'running') {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); p.waiters.delete(done); resolve(); };
        const timer = setTimeout(done, this.waitLeft(p.callerId, since));
        p.waiters.add(done);
      });
    }
    if (p.status !== 'running') p.delivered = true;
    if (p.status === 'running') return `節點「${p.targetName}」還在執行(已經 ${Math.round((Date.now() - p.createdAt) / 1000)} 秒)。request_id:${p.id}\n請呼叫 wait_reply,帶上這個 request_id 繼續等它的答覆。`;
    const reply = p.parts.join('\n\n').slice(-MAX_REPLY).trim();
    if (p.status === 'failed') throw new Error(`節點「${p.targetName}」沒有完成:${p.error}${reply ? `\n它在停下來之前的回覆:\n${reply}` : ''}`);
    return reply ? `節點「${p.targetName}」的答覆:\n\n${reply}` : `節點「${p.targetName}」完成了這個回合,但沒有留下文字答覆。`;
  }

  // ---------- 會議

  private async startMeeting(callerId: string, topic: string, names: string[], rounds: number, hostTurns: boolean, projectArg = '', stopWhenQuiet = true): Promise<string> {
    const core = this.core!;
    const since = Date.now();
    this.prune();
    const caller = this.agents().find(a => a.id === callerId);
    if (!caller) throw new Error('呼叫者不是面板上的節點。');
    const project = await this.pickProject(projectArg);
    if (topic.length > MAX_PROMPT) throw new Error(`topic 太長(上限 ${MAX_PROMPT} 字)。`);
    if ([...this.meetings.values()].some(m => m.status === 'running' && m.callerId === callerId)) throw new Error('你召開的上一場會議還在進行,請先用 wait_reply 等它結束。');
    const members: AgentInfo[] = [];
    for (const n of names) { const a = this.resolve(callerId, n); if (!members.some(x => x.id === a.id)) members.push(a); }
    if (members.length > MEETING_MAX_PARTICIPANTS) throw new Error(`一場會議最多 ${MEETING_MAX_PARTICIPANTS} 個參與節點。`);
    for (const a of members) this.checkReady(a);
    const total = Math.min(MEETING_MAX_ROUNDS, Math.max(1, Math.round(Number.isFinite(rounds) ? rounds : 2)));
    // 迴圈與深度:和 ask_node 相同
    const waitingOn = new Map<string, string>();
    for (const p of this.pending.values()) if (p.status === 'running') waitingOn.set(p.targetId, p.callerId);
    let depth = 1;
    for (let cur: string | undefined = callerId; cur; cur = waitingOn.get(cur)) {
      const hit = members.find(a => a.id === cur);
      if (hit) throw new Error(`節點「${hit.name}」正在等你(或等著呼叫你的節點)的答覆,不能找它開會。`);
      if (++depth > MAX_DEPTH + 1) throw new Error(`節點互相呼叫最多 ${MAX_DEPTH} 層,不能再往下召開會議。`);
    }
    const who = members.map(a => this.describe(a)).join('、');
    // 「每次詢問」模式:開會時問一次,整場放行
    if (caller.permissionMode !== 'auto') {
      const decision = await core.requestApproval(callerId, '召開會議', `${members.map(a => a.name).join('、')}(最多 ${total} 輪):${topic.replace(/\s+/g, ' ').slice(0, 80)}`, `要召開一場會議,參與的節點:${who}。最多 ${total} 輪,每輪每個節點發言一次(各算一個回合,會用到它們的額度)${hostTurns ? ',每輪之間由召開者主持發言' : ''};允許後整場會議不再逐次詢問。\n\n主題:\n${topic}`);
      if (decision === 'deny') throw new Error('使用者拒絕召開這場會議。');
    }
    const m: Meeting = { id: `m${randomUUID().slice(0, 7)}`, callerId, callerName: caller.name, topic, participants: members.map(a => ({ id: a.id, name: a.name })), rounds: total, createdAt: Date.now(), transcript: [], conclusion: '', round: 0, status: 'running', error: '', current: null, waiters: new Set(), hostTurns, stopWhenQuiet, hostTurn: null, hostSeen: 0, chiefHost: this.core?.isChief(callerId) ?? false, ...(project ? { project } : {}) };
    if (!project) { const hp = await projectOf(caller.cwd).catch(() => null); if (hp) m.hostProject = { id: hp.id, name: hp.name }; }
    this.meetings.set(m.id, m);
    this.publish();
    core.note(callerId, `會議開始(${m.id}):參與者 ${who};最多 ${total} 輪${hostTurns ? ',每輪之間輪到主持人發言' : ''}。中斷這個節點就會散會。`);
    void this.runMeeting(m, `${caller.name}(${BACKEND_LABEL[caller.backend]}${caller.model ? ` · ${caller.model}` : ''})`).catch(err => this.endMeeting(m, 'failed', String((err as Error)?.message ?? err)));
    return this.awaitMeeting(m, since);
  }

  /** 主持會議:每一輪依序請參與者發言。 */
  private async runMeeting(m: Meeting, host: string): Promise<void> {
    const core = this.core!;
    const roster = m.participants.map(x => x.name).join('、');
    const hostNote = m.hostTurns ? `主持人「${m.callerName}」會在每一輪之間發言(追問、回應或指定下一輪的重點),它的發言也會轉給你。` : '';
    // 每位參與者已經看過紀錄的哪裡(自己的 session 記得之前的內容,只給新的)
    const seen = new Map<string, number>();
    for (let round = 1; round <= m.rounds && m.status === 'running'; round++) {
      m.round = round;
      let spoke = 0, nothing = 0;
      for (const part of m.participants) {
        if (m.status !== 'running') return;
        const agent = this.agents().find(a => a.id === part.id);
        let skip = '';
        if (!agent) skip = '節點已經不在了';
        else try { this.checkReady(agent); } catch (err) { skip = String((err as Error).message).replace(/^節點「[^」]*」/, ''); }
        if (skip) { this.record(m, 0, part.name, `(第 ${round} 輪略過:${skip})`, part.id, round); continue; }
        const news = m.transcript.slice(seen.get(part.id) ?? 0).filter(t => t.round > 0 && t.name !== part.name);
        seen.set(part.id, m.transcript.length);
        const prompt = [
          `(主控台:這是一場由節點「${host}」召開的會議,不是使用者直接下的指令。參與者:${roster}。現在是第 ${round} 輪(最多 ${m.rounds} 輪),輪到你「${part.name}」發言;你的發言會記入會議紀錄,交給其他參與者與主持人。${hostNote})`,
          round === 1 || !seen.has(`${part.id}:topic`) ? `【主題】\n${m.topic}` : '',
          news.length ? `【你上次發言之後,其他人的發言】\n${news.map(t => `◆ ${t.name}(第 ${t.round} 輪):\n${t.text}`).join('\n\n')}` : round === 1 ? '【目前還沒有人發言,由你先開始】' : '【你上次發言之後,沒有新的發言】',
          `【請你發言】針對主題與其他人的發言提出你的看法:同意什麼、不同意什麼、有什麼補充或疑問。請直接講重點,不要客套,也不要重複別人說過的內容。這是討論,除非主題明確要求,否則不要修改檔案。如果你認為已經沒有需要補充的,請在發言最後單獨一行寫「${NOTHING_TO_ADD}」。`,
        ].filter(Boolean).join('\n\n');
        seen.set(`${part.id}:topic`, 1);
        const p: Pending = { id: randomUUID().slice(0, 8), callerId: m.callerId, targetId: part.id, targetName: part.name, createdAt: Date.now(), started: false, parts: [], status: 'running', error: '', waiters: new Set(), meetingId: m.id };
        this.pending.set(p.id, p);
        m.current = p;
        this.publish();
        try { await core.send(part.id, prompt, [], 'user', 'interop', { id: m.callerId, name: m.callerName, meeting: true, ...(m.project ? { project: m.project } : {}) }); } catch (err) { this.finish(p, 'failed', String((err as Error)?.message ?? err)); }
        // 等這位講完;太久就中斷它,換下一位
        if (p.status === 'running') await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); p.waiters.delete(done); resolve(); };
          const timer = setTimeout(() => { core.interrupt(part.id); this.finish(p, 'failed', `發言超過 ${Math.round(MEETING_TURN_MS / 60000)} 分鐘`); }, MEETING_TURN_MS);
          p.waiters.add(done);
        });
        m.current = null;
        this.publish();
        if (m.status !== 'running') return;
        const said = p.parts.join('\n\n').trim();
        if (p.status === 'failed') { this.record(m, 0, part.name, `(第 ${round} 輪沒有完成發言:${p.error})${said ? `\n${said.slice(-MEETING_STATEMENT_MAX)}` : ''}`, part.id, round); continue; }
        spoke++;
        if (said.includes(NOTHING_TO_ADD)) nothing++;
        this.record(m, round, part.name, said.slice(-MEETING_STATEMENT_MAX) || '(沒有文字發言)', part.id);
      }
      if (!spoke) { this.endMeeting(m, 'failed', '這一輪沒有任何參與者完成發言'); return; }
      const quiet = nothing === spoke;
      // 所有人都沒有補充:直接散會(stop_when_quiet 預設開;關掉時還有下一輪就先交給主持人決定)。
      // 這一輪有人被略過或沒完成發言時不自動散會,交給主持人決定(那位可能還有話要說)
      const everyone = spoke === m.participants.length;
      if (quiet && ((m.stopWhenQuiet && everyone) || !m.hostTurns || round >= m.rounds)) { this.record(m, 0, '主控台', `第 ${round} 輪所有人都表示沒有補充,提前結束。`, null, round); break; }
      // 還有下一輪:交給主持人發言或結束
      if (m.hostTurns && round < m.rounds) {
        const end = await this.hostTurn(m, round, quiet);
        if (m.status !== 'running') return;
        if (end) break;
        continue;
      }
    }
    this.endMeeting(m, 'done', '');
  }

  /** 第 round 輪結束,等主持人用 meeting_say 發言;回傳是否結束會議。太久沒回應就結束。 */
  private hostTurn(m: Meeting, round: number, quiet: boolean): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => {
        if (m.hostTurn?.round !== round) return;
        this.record(m, 0, '主控台', `主持人超過 ${Math.round(MEETING_TURN_MS / 60000)} 分鐘沒有發言,會議結束。`, null, round);
        m.timedOut = true;
        m.hostTurn.resolve(true);
      }, MEETING_TURN_MS);
      m.hostTurn = { round, quiet, resolve: end => { clearTimeout(timer); m.hostTurn = null; resolve(end); } };
      this.core?.note(m.callerId, `【會議 ${m.id}】第 ${round} 輪結束,輪到主持人發言。`);
      this.publish();
      for (const w of m.waiters) w();
      m.waiters.clear();
    });
  }

  private async meetingSay(callerId: string, requestId: string, text: string, end: boolean): Promise<string> {
    this.prune();
    const m = this.meetings.get(requestId.trim());
    if (!m || m.callerId !== callerId) throw new Error(`找不到會議「${requestId}」(可能已經過期,或不是你召開的)。`);
    if (m.status !== 'running') return this.awaitMeeting(m);
    const turn = m.hostTurn;
    if (!turn) throw new Error('現在還沒輪到主持人發言(參與者還在發言)。請用 wait_reply 等到工具回傳「輪到你(主持人)發言」。');
    const said = text.trim();
    if (said.length > MAX_PROMPT) throw new Error(`發言太長(上限 ${MAX_PROMPT} 字)。`);
    if (said) this.record(m, turn.round, `${m.callerName}(主持人)`, said, m.callerId);
    if (end && said) m.conclusion = said;
    if (end) this.record(m, 0, '主控台', '主持人結束了會議。');
    // 自己的發言不必再回給自己
    m.hostSeen = m.transcript.length;
    turn.resolve(end);
    return this.awaitMeeting(m);
  }

  /** 輪到主持人時回給它的內容:上次發言之後的新發言,以及怎麼繼續。 */
  private hostTurnText(m: Meeting): string {
    const turn = m.hostTurn!;
    let news = m.transcript.slice(m.hostSeen).map(t => (t.round > 0 ? `◆ ${t.name}(第 ${t.round} 輪):\n${t.text}` : `〔${t.name === '主控台' ? '' : `${t.name}:`}${t.text}〕`)).join('\n\n');
    if (news.length > MAX_REPLY) news = `(太長,只保留最後一段)\n${news.slice(-MAX_REPLY)}`;
    return [
      `會議第 ${turn.round} 輪結束(最多 ${m.rounds} 輪),輪到你(主持人)發言。request_id:${m.id}${turn.quiet ? '\n這一輪所有參與者都表示沒有補充。' : ''}`,
      `【你上次發言之後的新發言】\n${news || '(沒有新的發言)'}`,
      `請呼叫 meeting_say,帶上 request_id「${m.id}」:\n- text:你的發言(提問、回應、追問或指定下一輪的重點),會交給所有參與者,接著進行第 ${turn.round + 1} 輪;\n- 或 end 設為 true:結束會議,拿回完整的會議紀錄。\n${Math.round(MEETING_TURN_MS / 60000)} 分鐘內沒有回應,會議會自動結束。`,
    ].join('\n\n');
  }

  /** 記一則發言,並即時顯示在召開者的對話裡。 */
  private record(m: Meeting, round: number, name: string, text: string, nodeId: string | null = null, inRound?: number): void {
    m.transcript.push({ round, name, text, nodeId, ...(inRound ? { inRound } : {}) });
    if (m.status === 'running') this.publish();
    this.core?.note(m.callerId, round > 0 ? `【會議 ${m.id}|第 ${round} 輪|${name}】\n${text}` : `【會議 ${m.id}】${name === '主控台' ? '' : `${name} `}${text}`);
  }

  private endMeeting(m: Meeting, status: 'done' | 'failed', error: string): void {
    if (m.status !== 'running') return;
    m.status = status;
    m.error = error;
    // 散會時正在發言的節點一併中斷
    const cur = m.current;
    if (cur && cur.status === 'running') { this.core?.interrupt(cur.targetId); this.finish(cur, 'failed', '會議中止'); }
    m.current = null;
    m.hostTurn?.resolve(true);
    // 有人發過言才算一場會議,記下同席的節點(給記憶庫統計與判例的參與節點用)
    const endedAt = Date.now();
    if (m.transcript.some(t => t.round > 0)) {
      this.core?.recordMeeting({ id: m.id, startedAt: m.createdAt, endedAt, ids: [m.callerId, ...m.participants.map(x => x.id)], ...(m.chiefHost ? { chiefHost: true } : {}) });
      // 中止的會議把原因寫進紀錄(只放進記憶庫的紀錄,召開者的對話另有「會議中止」的說明)
      const lastRound = Math.max(1, ...m.transcript.map(t => t.round || t.inRound || 0));
      const transcript = status === 'failed' && error ? [...m.transcript, { round: 0, name: '主控台', nodeId: null, text: `會議中止:${error}`, inRound: lastRound }] : m.transcript;
      this.core?.saveMeetingRecord(meetingRecordOf({ ...m, transcript, project: m.project ?? m.hostProject }, endedAt));
    }
    this.publish();
    this.core?.note(m.callerId, status === 'done' ? `會議結束(${m.id}),共 ${m.transcript.filter(t => t.round > 0).length} 則發言。` : `會議中止(${m.id}):${error}`);
    for (const w of m.waiters) w();
    m.waiters.clear();
  }

  private async awaitMeeting(m: Meeting, since = Date.now()): Promise<string> {
    if (m.status === 'running' && !m.hostTurn) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); m.waiters.delete(done); resolve(); };
        const timer = setTimeout(done, this.waitLeft(m.callerId, since));
        m.waiters.add(done);
      });
    }
    if (m.status === 'running' && m.hostTurn) return this.hostTurnText(m);
    const said = m.transcript.filter(t => t.round > 0).length;
    if (m.status === 'running') return `會議進行中(已經 ${Math.round((Date.now() - m.createdAt) / 1000)} 秒,目前 ${said} 則發言${m.current ? `,正在發言:${m.current.targetName}` : ''})。request_id:${m.id}\n請呼叫 wait_reply,帶上這個 request_id 繼續等會議結束;結束後會拿到完整的會議紀錄。`;
    let log = m.transcript.map(t => (t.round > 0 ? `◆ ${t.name}(第 ${t.round} 輪):\n${t.text}` : `〔${t.name === '主控台' ? '' : `${t.name}:`}${t.text}〕`)).join('\n\n');
    if (log.length > MAX_REPLY) log = `(紀錄太長,只保留最後一段)\n${log.slice(-MAX_REPLY)}`;
    const head = `會議${m.status === 'done' ? '結束' : `中止:${m.error}`}。參與者:${m.participants.map(x => x.name).join('、')};共 ${said} 則發言。`;
    return `${head}\n\n【會議紀錄】\n${log || '(沒有發言)'}\n\n請依這份紀錄整理出結論、各方的分歧與建議的下一步,回報給使用者。`;
  }
}
