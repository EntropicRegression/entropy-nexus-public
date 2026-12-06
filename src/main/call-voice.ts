import { SEGMENT_MAX, SEGMENT_MAX_EN, speakable, splitSegments } from '../shared/speakable';

/**
 * 通話回覆的角色語音(白板 #15):通話回合結束、記下回覆時,在背景用主控台的本機語音合成(總管角色的參考錄音)
 * 把回覆一段一段合成成 WAV,手機邊抓邊播;沒辦法用角色語音(語音服務沒開、總管沒有參考錄音)時回報 off,手機改用系統語音。
 * 音檔只放在記憶體、只留目前這一通(下一通開始、或超過 KEEP_MS 就清掉),總量有上限。
 * 這個檔案不依賴 Electron(依賴由 CallVoiceDeps 注入),可以單獨測試(tests/call-voice.test.mjs)。
 */
export interface CallVoiceDeps {
  /** 這個節點現在能不能用角色語音;不能時回傳原因。 */
  blocker(agentId: string): string | null;
  /** 用這個節點的角色聲音合成一段話;合成不出來回傳 null,出錯丟例外。 */
  tts(agentId: string, text: string): Promise<ArrayBuffer | null>;
  /** 合成用的語言(通話回覆用英文:總管被要求用英文回覆,讀角色的 voice.en.wav);手機的系統語音退回時也照這個語系。 */
  lang?: 'zh' | 'en';
  now?(): number;
}

export type CallVoiceState = 'off' | 'generating' | 'ready' | 'failed';
export interface CallVoiceInfo {
  state: CallVoiceState;
  /** 語言:手機退回系統語音時用(en → en-US、zh → zh-TW)。 */
  lang: 'zh' | 'en';
  reason?: string;
  segments: Array<{ text: string; ready: boolean; failed: boolean }>;
}

interface Segment { text: string; audio: Buffer | null; failed: boolean }
interface Job { callId: string; key: string; state: CallVoiceState; reason: string; segments: Segment[]; at: number; bytes: number; cancelled: boolean }

/**
 * 第一段的長度上限(白板 #55):手機只等第一段幾秒,等不到就整段改用系統語音;本機合成英文約每字 0.3 秒
 * (RTX 4060 Ti 實測),220 字元的一段要 12 秒以上。第一段切短(英文約 15 個字、中文約 40 字),先念得出來,
 * 後面的段落在手機念第一段時繼續合成。
 */
export const FIRST_SEGMENT_MAX_EN = 90;
export const FIRST_SEGMENT_MAX = 40;

/** 切段:第一段用較短的上限,其餘照一般上限重新合併。 */
export function callSegments(text: string, lang: 'zh' | 'en'): string[] {
  const max = lang === 'en' ? SEGMENT_MAX_EN : SEGMENT_MAX;
  const first = lang === 'en' ? FIRST_SEGMENT_MAX_EN : FIRST_SEGMENT_MAX;
  const short = splitSegments(text, first);
  if (short.length <= 1) return short;
  return [short[0], ...splitSegments(short.slice(1).join(lang === 'en' ? ' ' : ''), max)];
}

/** 結果保留多久(和通話結束後保留結果的時間一樣)。 */
export const KEEP_MS = 10 * 60_000;
/** 一通電話的音檔總量上限;超過的段落標成失敗(手機那段改用系統語音)。 */
export const MAX_BYTES = 24 * 1024 * 1024;

export class CallVoice {
  private d: CallVoiceDeps;
  private job: Job | null = null;

  constructor(d: CallVoiceDeps) { this.d = d; }

  get lang(): 'zh' | 'en' { return this.d.lang ?? 'zh'; }

  private now(): number { return this.d.now?.() ?? Date.now(); }

  private current(callId: string): Job | null {
    const j = this.job;
    if (j && this.now() - j.at > KEEP_MS) { this.clear(); return null; }
    return j && j.callId === callId ? j : null;
  }

  /** 定時呼叫:過期的音檔清掉。 */
  sweep(): void { const j = this.job; if (j && this.now() - j.at > KEEP_MS) this.clear(); }

  /** 清掉目前的音檔(下一通開始時、或過期)。進行中的合成會停在下一段之前。 */
  clear(): void {
    if (this.job) this.job.cancelled = true;
    this.job = null;
  }

  /** 回覆好了:開始在背景合成。同一通同一段回覆重複呼叫不會重做。 */
  start(callId: string, agentId: string, reply: string): void {
    const text = speakable(reply);
    const key = `${reply.length}|${reply.slice(0, 60)}`;
    const old = this.job;
    if (old && old.callId === callId && old.key === key) return;
    this.clear();
    const parts = callSegments(text, this.lang);
    const why = parts.length ? this.d.blocker(agentId) : '回覆沒有可以念的文字';
    const job: Job = { callId, key, state: why ? 'off' : 'generating', reason: why ?? '', segments: parts.map(t => ({ text: t, audio: null, failed: false })), at: this.now(), bytes: 0, cancelled: false };
    this.job = job;
    if (!why) void this.run(job, agentId);
  }

  private async run(job: Job, agentId: string): Promise<void> {
    for (const seg of job.segments) {
      if (job.cancelled) return;
      if (job.bytes >= MAX_BYTES) { seg.failed = true; continue; }
      try {
        const wav = await this.d.tts(agentId, seg.text);
        if (job.cancelled) return;
        if (!wav || wav.byteLength <= 44) { seg.failed = true; continue; }
        seg.audio = Buffer.from(wav);
        job.bytes += seg.audio.length;
      } catch (e) {
        if (job.cancelled) return;
        seg.failed = true;
        if (!job.reason) job.reason = String((e as Error)?.message ?? e);
      }
    }
    if (job.cancelled) return;
    job.state = job.segments.some(s => s.audio) ? 'ready' : 'failed';
    if (job.state === 'failed' && !job.reason) job.reason = '角色語音合成失敗';
  }

  /** 給 /api/call/status:這通的角色語音狀態;還沒開始(回覆還沒好)時回傳 null。 */
  info(callId: string): CallVoiceInfo | null {
    const j = this.current(callId);
    if (!j) return null;
    return { state: j.state, lang: this.lang, ...(j.reason ? { reason: j.reason } : {}), segments: j.segments.map(s => ({ text: s.text, ready: !!s.audio, failed: s.failed })) };
  }

  /** 第 index 段的 WAV;還沒好、失敗或沒有這一段時回傳 null。 */
  audio(callId: string, index: number): Buffer | null {
    const j = this.current(callId);
    return j?.segments[index]?.audio ?? null;
  }
}

/** 測試用的 WAV:16 kHz、16-bit、單聲道的一段很小聲的 440 Hz 音(seconds 秒)。 */
export function fakeWav(seconds: number): ArrayBuffer {
  const rate = 16000, n = Math.max(1, Math.round(rate * seconds));
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 1200), 44 + i * 2);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
}
