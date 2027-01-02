import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Backend } from '../shared/types';

/**
 * 初次安裝時自動安裝 CLI(2.0 白板 #245,docs/2.0規劃.md 項目 A;調查見 docs/研究/CLI官方安裝方式.md)。
 * - 只用三家官方的使用者層級 PowerShell 安裝腳本(網址寫死在這裡,不接受外部輸入),不需要系統管理員,也不需要 Node.js。
 * - 一定由使用者在精靈裡按下才執行;執行前畫面會列出完整指令與官方來源。
 * - 裝完重新讀取使用者層級的 PATH(主控台啟動時拿到的是舊的),再重新探測。
 * - 登入一律由使用者自己在 CLI 裡做:主控台只開一個新的 PowerShell 視窗帶出登入指令,不碰憑證。
 * 這個檔案只用 node 內建模組,不依賴 Electron;純函式可以直接單元測試。
 */

export interface CliSpec {
  backend: Backend;
  label: string;
  /** 官方安裝腳本的網址(寫死)。 */
  script: string;
  /** 官方說明文件。 */
  docs: string;
  /** 畫面上顯示的完整安裝指令(和實際執行的相同)。 */
  command: string;
  /** 登入指令(畫面顯示用;在新視窗裡由使用者自己完成)。會直接開瀏覽器登入,不經過 CLI 的互動介面。 */
  login: string;
  /** 執行檔名稱與登入參數(實際執行時用找到的完整路徑,不靠 PATH:剛裝好時 PATH 可能還沒生效)。 */
  exe: string;
  loginArgs: string[];
  /** 安裝後的預設位置(%LOCALAPPDATA%、%USERPROFILE% 由 env 展開);PATH 還沒更新時用來確認裝好了。 */
  paths: (env: NodeJS.ProcessEnv) => string[];
  /** 安裝後要注意的事。 */
  note: string;
}

const local = (env: NodeJS.ProcessEnv) => env.LOCALAPPDATA || join(env.USERPROFILE || '', 'AppData', 'Local');
const home = (env: NodeJS.ProcessEnv) => env.USERPROFILE || '';

export const CLI_SPECS: Record<Backend, CliSpec> = {
  claude: {
    backend: 'claude',
    label: 'Claude Code',
    script: 'https://claude.ai/install.ps1',
    docs: 'https://code.claude.com/docs/en/setup',
    command: 'irm https://claude.ai/install.ps1 | iex',
    login: 'claude auth login',
    exe: 'claude',
    loginArgs: ['auth', 'login'],
    paths: env => [join(home(env), '.local', 'bin', 'claude.exe')],
    note: '官方原生安裝會在背景自動更新。登入:按下面的按鈕會開一個視窗並打開瀏覽器,在瀏覽器裡登入。',
  },
  codex: {
    backend: 'codex',
    label: 'Codex CLI',
    script: 'https://chatgpt.com/codex/install.ps1',
    docs: 'https://github.com/openai/codex',
    command: 'irm https://chatgpt.com/codex/install.ps1 | iex',
    login: 'codex login',
    exe: 'codex',
    loginArgs: ['login'],
    paths: env => [join(local(env), 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')],
    note: '重新執行同一個安裝指令就是更新。登入:按下面的按鈕會開一個視窗並打開瀏覽器,用 ChatGPT 帳號登入。',
  },
  antigravity: {
    backend: 'antigravity',
    label: 'Antigravity CLI(agy)',
    script: 'https://antigravity.google/cli/install.ps1',
    docs: 'https://antigravity.google/docs/cli/install',
    command: 'irm https://antigravity.google/cli/install.ps1 | iex',
    login: 'agy login',
    exe: 'agy',
    loginArgs: ['login'],
    paths: env => [join(local(env), 'agy', 'bin', 'agy.exe'), join(home(env), '.gemini', 'bin', 'agy.exe')],
    note: '會在背景自動更新。登入:按下面的按鈕會開一個視窗並打開瀏覽器,在瀏覽器裡登入。',
  },
};

export const CLI_BACKENDS: Backend[] = ['claude', 'codex', 'antigravity'];

/** 安裝時實際執行的程式與參數:不載入使用者的 PowerShell 設定檔、只對這次執行放寬執行原則,指令和畫面顯示的相同。 */
export function installInvocation(b: Backend): { file: string; args: string[] } {
  const spec = CLI_SPECS[b];
  if (!spec) throw new Error('不支援的後台');
  return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ProgressPreference='SilentlyContinue'; ${spec.command}`] };
}

/** 安裝後的預設位置裡有沒有執行檔(PATH 還沒更新時用)。 */
export function installedPath(b: Backend, env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): string | null {
  return CLI_SPECS[b].paths(env).find(p => !!p && exists(p)) ?? null;
}

/**
 * 合併 PATH:保留目前行程的,補上登錄檔裡使用者與系統層級新增的(安裝腳本寫進使用者 PATH 後,主控台不用重開就找得到)。
 * 不分大小寫、去掉結尾斜線比對,不重複。%VAR% 用目前的環境變數展開。
 */
export function mergePath(current: string, ...fromRegistry: Array<string | null>): string {
  const norm = (p: string) => p.trim().replace(/[\\/]+$/, '').toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => { const k = norm(p); if (!k || seen.has(k)) return; seen.add(k); out.push(p.trim()); };
  for (const p of current.split(';')) add(p);
  for (const r of fromRegistry) for (const p of (r ?? '').split(';')) add(expandEnv(p));
  return out.join(';');
}

/** 展開 %VAR%(找不到的變數保持原樣)。 */
export function expandEnv(s: string, env: NodeJS.ProcessEnv = process.env): string {
  return s.replace(/%([^%;]+)%/g, (m, k: string) => {
    const hit = Object.keys(env).find(x => x.toLowerCase() === k.toLowerCase());
    return hit ? String(env[hit]) : m;
  });
}

/** 從 reg query 的輸出取出 Path 的值。 */
export function parseRegPath(out: string): string | null {
  const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(out);
  return m ? m[1].trim() : null;
}

const regPath = (key: string): Promise<string | null> => new Promise(resolve => {
  execFile('reg.exe', ['query', key, '/v', 'Path'], { windowsHide: true, timeout: 10000 }, (err, stdout) => resolve(err ? null : parseRegPath(stdout)));
});

/** 重新讀取使用者與系統層級的 PATH,補進目前行程的 PATH(之後啟動的 CLI 都會繼承)。 */
export async function refreshPath(): Promise<void> {
  if (process.platform !== 'win32') return;
  const [user, machine] = await Promise.all([regPath('HKCU\\Environment'), regPath('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')]);
  const key = Object.keys(process.env).find(k => k.toLowerCase() === 'path') ?? 'Path';
  process.env[key] = mergePath(process.env[key] ?? '', user, machine);
}

/** 安裝輸出只留最後這麼多字(顯示給使用者看失敗原因)。 */
const LOG_MAX = 6000;
export const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

export interface InstallResult { ok: boolean; code: number | null; log: string; path: string | null }

/** 執行官方安裝腳本。逾時(10 分鐘)就結束行程。輸出只留最後一段。 */
export function runInstall(b: Backend, onLine?: (line: string) => void): Promise<InstallResult> {
  const inv = installInvocation(b);
  return new Promise(resolve => {
    let log = '';
    const push = (d: Buffer | string) => {
      const t = String(d);
      log = (log + t).slice(-LOG_MAX);
      if (onLine) for (const line of t.split(/\r?\n/)) if (line.trim()) onLine(line.trim().slice(0, 300));
    };
    const child = spawn(inv.file, inv.args, { windowsHide: true, env: process.env });
    const timer = setTimeout(() => { push('\n(安裝超過 10 分鐘,已停止)'); try { child.kill(); } catch { /* 已結束 */ } }, INSTALL_TIMEOUT_MS);
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', e => { clearTimeout(timer); resolve({ ok: false, code: null, log: `${log}\n無法執行 PowerShell:${e.message}`.slice(-LOG_MAX), path: null }); });
    child.on('exit', code => { clearTimeout(timer); const path = installedPath(b); resolve({ ok: code === 0, code, log, path }); });
  });
}

/** PowerShell 單引號字串(內容裡的單引號要寫兩次)。 */
const psQuote = (t: string): string => `'${t.split("'").join("''")}'`;

/**
 * 登入視窗執行的 PowerShell 指令:先說明,再用執行檔的完整路徑(找得到時)執行登入指令。
 * 剛裝好時 PATH 可能還沒生效,所以不只靠指令名稱(白板 #263)。
 */
export function loginScript(b: Backend, exePath: string | null): string {
  const spec = CLI_SPECS[b];
  if (!spec) throw new Error('不支援的後台');
  const msg = `正在開啟 ${spec.label} 的登入:瀏覽器會自動打開,請在瀏覽器裡登入。沒有自動打開時,把視窗裡顯示的網址貼到瀏覽器。完成後可以關掉這個視窗,回到主控台按「重新檢查」。`;
  return `Write-Host ${psQuote(msg)}; & ${psQuote(exePath ?? spec.exe)} ${spec.loginArgs.join(' ')}`;
}

/** 開一個新的 PowerShell 視窗執行登入指令,登入由使用者在瀏覽器裡自己完成(主控台不讀輸出、不碰憑證)。exePath 是找到的執行檔完整路徑。 */
export function openLoginWindow(b: Backend, exePath: string | null = installedPath(b)): void {
  // Windows 上 detached 的主控台程式會開自己的新視窗
  const child = spawn('powershell.exe', ['-NoExit', '-NoProfile', '-Command', loginScript(b, exePath)], { detached: true, stdio: 'ignore', windowsHide: false, env: process.env });
  child.unref();
}
