import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { SpeechClipKind, SpeechNotice } from '../shared/types';

/**
 * 固定語音(語音播報的 clips 引擎):角色資料夾的 clips/ 裡預先錄好的短句,依事件挑一條播放。
 * 檔名是 <事件>.wav、<事件>.mp3,或 <事件>-<任意>.wav(同一事件可以放好幾條,播報時隨機挑一條)。
 * 這個檔案只用 node:fs,不依賴 Electron,單元測試可以直接載入。
 */

export const CLIP_MAX = 5 * 1024 * 1024;
// 和 shared/types.ts 的 SPEECH_CLIP_KINDS 相同;這裡只用型別匯入,讓 node 能直接載入這個檔案做單元測試
const KINDS: readonly SpeechClipKind[] = ['done', 'approval', 'question', 'failed', 'lost', 'quota'];
const NAME = /^([a-z]+)(?:-[^.]*)?\.(wav|mp3)$/i;

/** 一則通知要找哪些事件的固定語音(依序找,找到就用):失聯、額度沒有專屬錄音時改用一般的出錯。 */
export function clipKindsFor(n: SpeechNotice): SpeechClipKind[] {
  switch (n.kind) {
    case 'done': return ['done'];
    case 'approval': return ['approval'];
    case 'question': return ['question'];
    case 'failed': return n.reason === 'lost' ? ['lost', 'failed'] : n.reason === 'quota' || n.reason === 'budget' ? ['quota', 'failed'] : ['failed'];
  }
}

/** 列出 clips 資料夾裡各事件的檔案(完整路徑,依檔名排序);資料夾不存在時回傳空物件。太大或不是檔案的略過。 */
export function listClips(dir: string): Partial<Record<SpeechClipKind, string[]>> {
  const out: Partial<Record<SpeechClipKind, string[]>> = {};
  let names: string[];
  try { names = readdirSync(dir).sort((a, b) => a.localeCompare(b)); } catch { return out; }
  for (const name of names) {
    const m = NAME.exec(name);
    const kind = m?.[1].toLowerCase() as SpeechClipKind | undefined;
    if (!kind || !KINDS.includes(kind)) continue;
    const file = join(dir, name);
    try { const st = statSync(file); if (!st.isFile() || st.size <= 44 || st.size > CLIP_MAX) continue; } catch { continue; }
    (out[kind] ??= []).push(file);
  }
  return out;
}

/** 挑一條這則通知要播的固定語音;沒有對應的錄音時回傳 null。rand 給測試用。 */
export function pickClip(dir: string, n: SpeechNotice, rand: () => number = Math.random): string | null {
  const all = listClips(dir);
  for (const kind of clipKindsFor(n)) {
    const files = all[kind];
    if (files?.length) return files[Math.min(files.length - 1, Math.floor(rand() * files.length))];
  }
  return null;
}

export const clipMime = (file: string): string => (/\.mp3$/i.test(file) ? 'audio/mpeg' : 'audio/wav');

/**
 * 這次播報要依序找哪些固定語音資料夾的語言(白板 #32):中文找 clips/,英文找 clips/en/。
 * 只有英文參考錄音(voice.en.wav 有、voice.wav 沒有)的角色,clips/ 裡的錄音當成英文,英文播報找不到 clips/en/ 時改找 clips/
 * (例如總管角色 claude 的固定語音都是英文、放在 clips/)。有中文參考錄音的角色維持原本的行為。
 */
export function clipLangsFor(lang: 'zh' | 'en', voices: { zh: boolean; en: boolean }): Array<'zh' | 'en'> {
  if (lang === 'en' && voices.en && !voices.zh) return ['en', 'zh'];
  return [lang];
}

/**
 * 依來源順序產生聲音(白板 #266):角色依序(自己的、總管的)、每個角色依序試排在 system 前面的來源,第一個有聲音的就用它。
 * 都沒有時:清單裡排了 system 就回傳 'system'(畫面念系統語音);沒排就看 fallback(true 也回傳 'system',否則 'skip')。
 * 清單是空的(全部不勾)一律用系統語音。try 丟例外或回傳 null 都當作這個來源這次沒有聲音,換下一個。
 */
export async function renderInOrder<E extends string, R>(
  engines: readonly E[],
  characters: readonly string[],
  tryEngine: (id: E, character: string) => Promise<R | null>,
  fallback: boolean,
): Promise<{ engine: E; result: R } | 'system' | 'skip'> {
  if (!engines.length) return 'system';
  const cut = engines.indexOf('system' as E);
  const voiced = cut >= 0 ? engines.slice(0, cut) : engines;
  for (const character of characters) {
    for (const id of voiced) {
      try {
        const result = await tryEngine(id, character);
        if (result !== null && result !== undefined) return { engine: id, result };
      } catch { /* 這個來源失敗,試下一個 */ }
    }
  }
  return cut >= 0 || fallback ? 'system' : 'skip';
}

/**
 * 引擎清單補上固定語音當備援(白板 #32):只做一次(migrated 為 true 時不動),加在最後面,
 * 本機語音合成還沒準備好時,有固定語音的角色仍然是自己的聲音;使用者之後拿掉就照使用者的。
 */
export function withClipsFallback<T extends string>(engines: T[], migrated: boolean): T[] {
  if (migrated || engines.includes('clips' as T)) return engines;
  return [...engines, 'clips' as T];
}
