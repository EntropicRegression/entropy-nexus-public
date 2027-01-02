import { useEffect, useRef, useState } from 'react';
import type { AgentState, Backend } from '../../shared/types';
import { LIVE_SLOTS, LiveSlots, parseL2dManifest, runtimeCompatible, type L2dManifest, type L2dPlace } from '../../shared/l2d';
import { backendColorNum, STATE_COLOR, hex } from './theme';
import { getPortraitMode, subscribePortraitMode, usePortraitMode } from './portrait-mode';
import { onCue } from './l2d-cue';
import type { LiveHandle } from './l2d-live';

type Mood = 'neutral' | 'thinking' | 'busy' | 'asking' | 'troubled' | 'asleep';

const MOOD: Record<AgentState, Mood> = {
  idle: 'neutral',
  planning: 'thinking',
  working: 'busy',
  awaiting: 'asking',
  error: 'troubled',
  lost: 'troubled',
  sleeping: 'asleep',
};

// ---------- L2D 動態立繪(白板 #252)

/** 動畫名額:畫面上同時只有一個立繪(對話視窗或會議室的發言者),名額 1 個;換角色時舊的先釋放再交給新的。 */
const slots = new LiveSlots(LIVE_SLOTS);
let serial = 0;

type LoadedManifest = { manifest: L2dManifest; version: string };
/**
 * 角色的 l2d/manifest.json(檢查過);沒有或格式不對是 null。讀過的留 30 秒,剛放進資料夾的很快就讀得到。
 * version 是主行程附上的模型檔版本(大小與修改時間,__modelVersion),換了模型檔就不會用到舊的快取。
 */
const manifests = new Map<string, { at: number; p: Promise<LoadedManifest | null> }>();
function loadManifest(character: string): Promise<LoadedManifest | null> {
  const hit = manifests.get(character);
  if (hit && Date.now() - hit.at < 30000) return hit.p;
  const url = window.nexus.uploadFile ? `/api/portrait-l2d?c=${encodeURIComponent(character)}&f=manifest` : `nexus-portrait://l2d/${encodeURIComponent(character)}/manifest`;
  const p = fetch(url).then(async r => {
    if (!r.ok) return null;
    const raw = await r.json();
    const res = parseL2dManifest(raw);
    if (!res.ok) { console.warn(`L2D 立繪(${character}):manifest 不正確,改用靜態圖:${res.error}`); return null; }
    if (res.warnings.length) console.warn(`L2D 立繪(${character}):manifest 有些欄位被忽略:${res.warnings.join(';')}`);
    return { manifest: res.manifest, version: typeof raw?.__modelVersion === 'string' ? raw.__modelVersion : '' };
  }).catch(() => null);
  manifests.set(character, { at: Date.now(), p });
  return p;
}

/** 這台電腦能不能建立 WebGL(關閉硬體加速、GPU 被擋時不行)。只測一次,測完馬上釋放。 */
let webgl: boolean | null = null;
function webglAvailable(): boolean {
  if (webgl !== null) return webgl;
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    webgl = !!gl;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch { webgl = false; }
  return webgl;
}

/** 動態立繪目前的狀況(畫在 data-l2d 上,除錯與測試用):none 沒有 L2D、wait 排隊等名額、loading 載入中、live 播放中、failed 失敗改用靜態圖。 */
type LiveState = 'none' | 'wait' | 'loading' | 'live' | 'failed';

/** 正在播放的那一個(自我檢查用)。 */
let current: LiveHandle | null = null;
/** 已經載入的播放端模組;切到靜態或關時用它放掉留著的模型位元組。 */
let liveModule: typeof import('./l2d-live') | null = null;
subscribePortraitMode(() => { if (getPortraitMode() !== 'live') liveModule?.clearModelCache(); });

// 除錯與測試用:目前的名額與排隊
(window as unknown as { __nexusL2d?: unknown }).__nexusL2d = { act: () => current?.info().act ?? null, playing: () => current?.info().playing ?? null, holders: () => slots.holders(), queued: () => slots.queued() };

/**
 * 立繪。節點有指定角色且立繪資料夾裡有對應圖檔時顯示圖檔,表情隨狀態切換;否則顯示內建的 [REDACTED] 預設圖。
 * 顯示設定是「動態(自動)」而且角色有 l2d/manifest.json 時,拿到動畫名額就在圖檔上面疊一層 L2D 動畫;
 * 任何一步失敗(manifest 不對、版本不相容、沒有 WebGL、載入失敗、沒有名額、WebGL 被收回)都留在靜態圖
 * (這個表情的圖 → neutral → poster,由主行程依序找)。
 */
export function Portrait({ backend, state, character, place = 'dialog', agentId = '', still = false, greet = false }: { backend: Backend; state: AgentState; character: string; place?: L2dPlace; agentId?: string; /** 這次打開主控台第一次出現時播上線動畫(基地的秘書官)。 */ greet?: boolean; /** 只用靜態圖(同時會出現很多張的地方),不佔動態立繪的名額。 */ still?: boolean }) {
  const mood = MOOD[state] ?? 'neutral';
  const setting = usePortraitMode();
  const mode = still && setting === 'live' ? 'still' : setting;
  const [broken, setBroken] = useState(false);
  const [live, setLive] = useState<LiveState>('none');
  const canvas = useRef<HTMLCanvasElement>(null);
  // 每次掛載 player 都用一個新的 canvas(卸載時 loseContext 過的 canvas 不能再用):key 是這個計數
  const [gen, setGen] = useState(0);
  const frame = useRef<HTMLDivElement>(null);
  const handle = useRef<LiveHandle | null>(null);
  const moodRef = useRef(mood);
  moodRef.current = mood;
  useEffect(() => setBroken(false), [character]);

  useEffect(() => {
    setLive('none');
    if (frame.current) delete frame.current.dataset.l2dState;
    if (mode !== 'live' || !character) return;
    const id = `${place}-${++serial}`;
    const myGen = serial;
    setGen(myGen);
    let cancelled = false;
    let stopWaiting: (() => void) | null = null;
    void (async () => {
      const loaded = await loadManifest(character);
      if (cancelled) return;
      if (!loaded) { setLive('none'); return; }
      const { manifest, version } = loaded;
      if (!runtimeCompatible(manifest.runtime)) { console.warn(`L2D 立繪(${character}):模型是 psd2live ${manifest.runtime} 輸出的,和主控台的播放器不相容,改用靜態圖`); setLive('failed'); return; }
      if (!webglAvailable()) { setLive('failed'); return; }
      // 動畫名額:拿不到就排隊,先顯示靜態圖
      if (!slots.request(id, () => stopWaiting?.())) {
        setLive('wait');
        const granted = await new Promise<boolean>(r => { stopWaiting = () => r(true); });
        if (!granted || cancelled) return;
      }
      if (cancelled) { slots.release(id); return; }
      setLive('loading');
      try {
        const mod = await import('./l2d-live');
        liveModule = mod;
        // 等畫面把這次的新 canvas 放上去(沒有靜態圖時,這時才從預設圖換成立繪框)
        const mine = () => (canvas.current?.dataset.gen === String(myGen) ? canvas.current : null);
        for (let i = 0; i < 10 && !mine() && !cancelled; i++) await new Promise(r => requestAnimationFrame(r));
        const cv = mine();
        if (cancelled || !cv) { slots.release(id); if (!cancelled) setLive('failed'); return; }
        // 還在休眠的等它醒來時才播(setMood)
        const online = greet && !greeted.has(agentId) && moodRef.current !== 'asleep';
        const h = await mod.mountLive({
          canvas: cv, character, manifest, version, place, mood: moodRef.current, agentId, online,
          onLost: () => { handle.current = null; slots.release(id); setLive('failed'); },
        });
        if (cancelled) { h.dispose(); slots.release(id); return; }
        if (greet) greeted.add(agentId);
        handle.current = h;
        setLive('live');
      } catch (e) {
        console.warn(`L2D 立繪(${character})載入失敗,改用靜態圖`, e);
        slots.release(id);
        if (!cancelled) setLive('failed');
      }
    })();
    return () => {
      cancelled = true;
      stopWaiting = null;
      handle.current?.dispose();
      handle.current = null;
      slots.release(id);
    };
  }, [character, mode, place, agentId]);

  useEffect(() => {
    const h = handle.current;
    if (!h) return;
    h.setMood(mood);
    // 除錯與測試用:目前套用的表情(表情:模型的表情名稱)
    const s = h.info().state;
    if (frame.current) frame.current.dataset.l2dState = `${s.mood}:${s.expression ?? ''}`;
  }, [mood, live]);

  useEffect(() => { if (live !== 'live') return; const h = handle.current; current = h; return () => { if (current === h) current = null; }; }, [live]);
  // 收到指令、任務完成
  useEffect(() => (live === 'live' && agentId ? onCue(agentId, cue => handle.current?.cue(cue) ?? false) : undefined), [live, agentId]);
  const showLive = live === 'live';
  const pending = mode === 'live' && (live === 'wait' || live === 'loading' || live === 'live');
  if (character && (!broken || pending)) {
    return (
      <div ref={frame} className={`portrait-frame mood-${mood} ${showLive ? 'l2d-on' : ''}`} data-l2d={mode === 'live' ? live : 'off'} onClick={showLive ? e => { handle.current?.tap(e.clientX, e.clientY); } : undefined} style={{ borderColor: hex(backendColorNum(backend)) }}>
        {!broken && <img src={window.nexus.uploadFile ? `/api/portrait?c=${encodeURIComponent(character)}&mood=${mood}` : `nexus-portrait://c/${encodeURIComponent(character)}/${mood}`} alt={`${character} 的立繪`} onError={() => setBroken(true)} draggable={false} />}
        {mode === 'live' && live !== 'failed' && <canvas key={gen} data-gen={gen} ref={canvas} className="l2d-canvas" aria-label={`${character} 的動態立繪`} />}
      </div>
    );
  }
  return <Silhouette backend={backend} state={state} mood={mood} />;
}

/** 這次打開主控台已經播過上線動畫的首頁秘書(離開首頁再回來不重播)。 */
const greeted = new Set<string>();

/** 沒有自訂立繪時的預設圖:[REDACTED] 字樣,上方保留隨狀態切換的指示(平常、思考、忙碌、詢問、困擾)。 */
function Silhouette({ backend, state, mood }: { backend: Backend; state: AgentState; mood: Mood }) {
  const frame = hex(backendColorNum(backend));
  const core = hex(STATE_COLOR[state]);
  return (
    <svg className={`portrait mood-${mood}`} viewBox="0 0 160 220" role="img" aria-label={`尚未設定立繪([REDACTED]),${mood}`}>
      <defs>
        <linearGradient id={`pg-${backend}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={frame} stopOpacity="0.38" />
          <stop offset="1" stopColor={frame} stopOpacity="0.06" />
        </linearGradient>
      </defs>
      <path d="M2 2H158V218H2Z" fill="#121518" stroke={frame} strokeOpacity="0.6" />
      {[40, 80, 120, 160, 200].map(y => <line key={y} x1="2" x2="158" y1={y} y2={y} stroke={frame} strokeOpacity="0.07" />)}
      <rect x="3" y="3" width="154" height="214" fill={`url(#pg-${backend})`} fillOpacity="0.35" />
      {/* 還沒有正式立繪:整張以「已遮蔽」的樣式呈現,只留上方的狀態指示 */}
      <g transform="translate(0,-48)">
        <rect x="56" y="74" width="48" height="20" fill="#0e1012" stroke={core} strokeOpacity="0.8" />
        {mood === 'neutral' && <line x1="64" x2="96" y1="84" y2="84" stroke={core} strokeWidth="2.5" strokeLinecap="round" />}
        {mood === 'asleep' && <line x1="68" x2="92" y1="86" y2="86" stroke={core} strokeWidth="2" strokeLinecap="round" strokeOpacity="0.5" />}
        {mood === 'thinking' && [68, 80, 92].map((x, i) => <circle key={x} className="blink" style={{ animationDelay: `${i * 0.22}s` }} cx={x} cy="84" r="3" fill={core} />)}
        {mood === 'busy' && <rect className="scan" x="60" y="78" width="8" height="12" fill={core} />}
        {mood === 'asking' && <text x="80" y="90" textAnchor="middle" fontSize="16" fontWeight="700" fill={core}>?</text>}
        {mood === 'troubled' && <path d="M62 88L70 80L78 88L86 80L94 88L98 84" fill="none" stroke={core} strokeWidth="2.2" strokeLinejoin="round" />}
      </g>
      {[[20, 70, 120], [20, 82, 84], [20, 142, 104], [20, 154, 120], [20, 166, 62], [20, 186, 92]].map(([x, y, w]) => <rect key={y} x={x} y={y} width={w} height="6" fill={frame} fillOpacity="0.16" />)}
      <rect x="12" y="98" width="136" height="34" fill="#0e1012" stroke={frame} strokeOpacity="0.85" strokeWidth="1.5" />
      <text x="80" y="121" textAnchor="middle" fontSize="18" fontWeight="700" letterSpacing="1" fontFamily='"Cascadia Mono", Consolas, monospace' fill={frame}>[REDACTED]</text>
    </svg>
  );
}
