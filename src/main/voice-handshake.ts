import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, closeSync, ftruncateSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Windows 內建工具用完整路徑,不被 PATH 裡同名的程式(例如 Git Bash 的 whoami)取代。 */
const sys32 = (exe: string) => join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe);

/**
 * 語音服務的交握檔:讓同一台電腦、同一個使用者的其他程式(project hoshimi 的桌面角色)共用主控台正在執行的
 * 語音服務(tools/voice-server/server.py),不必另開一份佔顯示卡記憶體的服務。
 * - 只在語音服務就緒時存在;服務停止、重新啟動、出錯或主控台關閉時刪除(重新啟動就緒後用新的連接埠與權杖重寫)。
 * - 檔案權限只給目前使用者:Windows 先建空檔、把存取清單換成只允許目前使用者的 SID(不繼承),再寫內容、改名;
 *   其他系統用 0600。權限設不起來就不寫(不留下別人讀得到的權杖)。
 * - 先寫 .tmp 再改名,讀的一方不會讀到半截 JSON。
 * - 主控台當掉時檔案可能留著:讀的一方要用 pid 確認服務還活著,並以 /health 為準;主控台下次啟動會先刪掉舊檔。
 * 這個檔案不依賴 Electron,可以單獨測試(tests/voice-handshake.test.mjs)。
 */

export const VOICE_HANDSHAKE_FILE = 'voice-server.json';
export const VOICE_HANDSHAKE_VERSION = 1;

export interface VoiceHandshake {
  version: typeof VOICE_HANDSHAKE_VERSION;
  host: '127.0.0.1';
  port: number;
  /** 每個請求都要帶 Authorization: Bearer <token>;語音服務每次啟動都會換。 */
  token: string;
  baseUrl: string;
  /** 語音服務(Python)的行程 id;不在了就表示這份檔案過期。 */
  pid: number;
  /** 主控台的行程 id。 */
  consolePid: number;
  /** 語音服務就緒、寫出這份檔案的時間(毫秒)。 */
  startedAt: number;
  endpoints: { health: string; transcribe: string; tts: string; translate: string };
}

export function voiceHandshake(o: { port: number; token: string; pid: number; consolePid: number; startedAt: number }): VoiceHandshake {
  return {
    version: VOICE_HANDSHAKE_VERSION,
    host: '127.0.0.1',
    port: o.port,
    token: o.token,
    baseUrl: `http://127.0.0.1:${o.port}`,
    pid: o.pid,
    consolePid: o.consolePid,
    startedAt: o.startedAt,
    endpoints: { health: 'GET /health', transcribe: 'POST /transcribe', tts: 'POST /tts', translate: 'POST /translate' },
  };
}

const run = promisify(execFile);

let sid: string | null = null;
/** 目前使用者的 SID(whoami /user 的 CSV 輸出第二欄)。 */
async function currentSid(): Promise<string> {
  if (sid) return sid;
  const { stdout } = await run(sys32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const m = /"(S-1-[\d-]+)"/.exec(stdout);
  if (!m) throw new Error('找不到目前使用者的 SID');
  sid = m[1];
  return sid;
}

/**
 * 檔案只給目前使用者讀寫。Windows 把存取清單整份換成「受保護(不繼承)、只允許目前使用者完全控制」(SDDL D:PAI(A;;FA;;;<SID>))。
 * 不用 icacls:/grant:r 只取代同一個帳號的授權,建檔時帶進來的其他帳號明確授權會留著;/restore 又需要額外的權限。
 * 路徑經環境變數傳給 PowerShell(不拼進指令);SID 已經用格式檢查過。非同步執行,不卡住主行程。
 */
export async function restrictToCurrentUser(file: string): Promise<void> {
  if (process.platform !== 'win32') { chmodSync(file, 0o600); return; }
  const script = `$a = New-Object System.Security.AccessControl.FileSecurity; $a.SetSecurityDescriptorSddlForm('D:PAI(A;;FA;;;${await currentSid()})', 'Access'); [System.IO.File]::SetAccessControl($env:NEXUS_ACL_FILE, $a)`;
  await run(sys32(join('WindowsPowerShell', 'v1.0', 'powershell.exe')), ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 15000, env: { ...process.env, NEXUS_ACL_FILE: file },
  });
}

export interface HandshakeIo {
  /** 設定權限(預設 restrictToCurrentUser);測試用。 */
  restrict?(file: string): Promise<void> | void;
}

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/**
 * 寫出只給目前使用者讀寫的 JSON(交握檔);權限設不起來或寫入失敗時回傳 false,不留下暫存檔。
 * 先建空的暫存檔並設好權限,再寫入權杖、改名(同一個資料夾,權限跟著檔案走)。
 * 寫入權杖用 r+ 開啟:暫存檔在設權限期間被刪掉(服務停了)時直接失敗,不會用資料夾的一般權限重建一份帶權杖的檔案。
 * 注意:權限設好之前已經開著空暫存檔的程式仍讀得到之後寫入的內容,所以資料夾本身要是只有這個使用者能進的
 * (%LOCALAPPDATA% 是;NEXUS_DATA_DIR 只用在測試與獨立資料夾)。
 */
export async function writeSecureJson(file: string, data: unknown, io: HandshakeIo = {}): Promise<boolean> {
  const restrict = io.restrict ?? restrictToCurrentUser;
  const tmp = `${file}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, '', { mode: 0o600 });
    await restrict(tmp);
    const fd = openSync(tmp, 'r+');
    try { ftruncateSync(fd, 0); writeSync(fd, JSON.stringify(data, null, 1)); } finally { closeSync(fd); }
  } catch {
    try { unlinkSync(tmp); } catch { /* 沒建出來或已經被刪 */ }
    return false;
  }
  // 讀的一方開著舊檔時改名會暫時失敗:稍等重試
  for (let k = 0; k < 5; k++) {
    try { renameSync(tmp, file); return true; } catch (e) {
      if (!RETRY_CODES.has((e as NodeJS.ErrnoException)?.code ?? '') || k === 4) break;
      await sleep(60 * (k + 1));
    }
  }
  try { unlinkSync(tmp); } catch { /* 已經不在 */ }
  return false;
}

/**
 * 刪除交握檔(與暫存檔);本來就不在也沒關係。讀的一方剛好開著檔案時刪不掉,在背景稍等重試幾次。
 * 回傳的 promise 在重試都結束後才完成:接著要重寫同一個檔案的呼叫端要等它,免得晚到的重試把新檔刪掉。
 */
export function removeSecureJson(file: string): Promise<void> {
  const retries: Promise<void>[] = [];
  for (const f of [file, `${file}.tmp`]) {
    try { unlinkSync(f); } catch (e) {
      if (!RETRY_CODES.has((e as NodeJS.ErrnoException)?.code ?? '')) continue;
      retries.push((async () => {
        for (let k = 1; k <= 5; k++) {
          await sleep(100 * k);
          try { unlinkSync(f); return; } catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return; }
        }
      })());
    }
  }
  return Promise.all(retries).then(() => {});
}

/** 語音服務的交握檔(寫法與桌面助手的 companion.json 共用,見 companion.ts)。 */
export const writeVoiceHandshake = (file: string, data: VoiceHandshake, io: HandshakeIo = {}): Promise<boolean> => writeSecureJson(file, data, io);
export const removeVoiceHandshake = removeSecureJson;
