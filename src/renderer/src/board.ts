import 'pixi.js/unsafe-eval';
import { Application, Container, Graphics, Matrix, Rectangle, Text, Texture, type FederatedPointerEvent } from 'pixi.js';
import { STATE_LABEL, STATE_ZONE, type AgentInfo, type AgentState, type LinkInfo, type MeetingView, type Zone } from '../../shared/types';
import { backendColorNum, COLOR, MEETING_COLOR, STATE_CODE, STATE_COLOR, ZONE_COLOR, ZONE_TITLE } from './theme';
import { HEADER_COMPACT, MIN_ZOOM, ZONES, centerOf, planBoard, slotAt, type BoardPlan, type Rect } from './board-layout';
import { dropOrder, moveToFront, orderAgents, sameOrder, topOrder } from '../../shared/node-order';

const FONT = 'Bahnschrift, "Segoe UI", "Microsoft JhengHei UI", "Microsoft JhengHei", sans-serif';
const MONO = '"Cascadia Mono", Consolas, "Microsoft JhengHei UI", monospace';
/** 按下節點後移動超過這麼多像素才算拖動(白板 #180),否則照常是點擊。 */
const DRAG_THRESHOLD = 6;

/** 協作連線畫在面板上的一段:從呼叫者(或主持人)到一個目標;端點被收進「+N」小標記時 toBadge 為 true。 */
export interface LinkSegment { to: string; x1: number; y1: number; x2: number; y2: number; fromBadge: boolean; toBadge: boolean; speaking: boolean; box1: Rect; box2: Rect }
export interface DrawnLink { id: string; kind: LinkInfo['kind']; from: string; label: string; segments: LinkSegment[] }

/** 區塊排不下、被收進「另外 N 個」的節點:哪個區塊、哪些節點、標記在面板上的位置與縮放。 */
/** rooms 是被收起來的會議室(執行區排不下時;清單裡排在節點前面,點了打開旁聽)。 */
export interface BoardMore { zone: Zone; ids: string[]; rooms: string[]; x: number; y: number; zoom: number }

/**
 * 節點卡片在縮放 1 時的範圍(相對於節點的座標)。版面計算(board-layout.ts)替一個節點保留左右各 56、上 34、下 64,
 * 卡片與選取角標都畫在這個範圍裡,上下排之間留一點縫。
 */
const CARD: Rect = { x: -54, y: -31, w: 108, h: 91 };
/** 卡片左上的頭像格。 */
const PIC: Rect = { x: -49, y: -26, w: 50, h: 50 };
/** 頭像右側的狀態欄。 */
const COL_X = 8;
/** 名稱與讀數可以用的寬度。 */
const TEXT_W = 98;

const rectPoints = (r: Rect, grow = 0): number[] => [r.x - grow, r.y - grow, r.x + r.w + grow, r.y - grow, r.x + r.w + grow, r.y + r.h + grow, r.x - grow, r.y + r.h + grow];

/** 四角 L 型角標。 */
const brackets = (g: Graphics, r: Rect, len: number, grow = 0): Graphics => {
  const x1 = r.x - grow, y1 = r.y - grow, x2 = r.x + r.w + grow, y2 = r.y + r.h + grow;
  return g.moveTo(x1, y1 + len).lineTo(x1, y1).lineTo(x1 + len, y1)
    .moveTo(x2 - len, y1).lineTo(x2, y1).lineTo(x2, y1 + len)
    .moveTo(x2, y2 - len).lineTo(x2, y2).lineTo(x2 - len, y2)
    .moveTo(x1 + len, y2).lineTo(x1, y2).lineTo(x1, y2 - len);
};

/** 警示條紋:一列平行四邊形,不超出指定的範圍。 */
const hazard = (g: Graphics, r: Rect, color: number, alpha = 1): Graphics => {
  const step = r.h * 2.4, bar = r.h * 1.2;
  for (let x = r.x; x + bar + r.h <= r.x + r.w; x += step) g.poly([x, r.y + r.h, x + r.h, r.y, x + r.h + bar, r.y, x + bar, r.y + r.h]).fill({ color, alpha });
  return g;
};

/** 依實際寬度截斷文字,放不下時尾端加「…」。 */
const fitText = (t: Text, full: string, max: number): void => {
  t.text = full;
  if (t.width <= max) return;
  const chars = Array.from(full);
  let lo = 0, hi = chars.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    t.text = `${chars.slice(0, mid).join('')}…`;
    if (t.width <= max) lo = mid; else hi = mid - 1;
  }
  t.text = `${chars.slice(0, lo).join('').trimEnd()}…`;
};

/** 虛線多邊形(PixiJS 沒有內建虛線):沿著每條邊交替畫線段與空白。 */
const dashedPoly = (g: Graphics, pts: number[], dash: number, gap: number): Graphics => {
  for (let i = 0; i < pts.length; i += 2) {
    const x1 = pts[i], y1 = pts[i + 1], x2 = pts[(i + 2) % pts.length], y2 = pts[(i + 3) % pts.length];
    const len = Math.hypot(x2 - x1, y2 - y1);
    for (let d = 0; d < len; d += dash + gap) {
      const a = d / len, b = Math.min(len, d + dash) / len;
      g.moveTo(x1 + (x2 - x1) * a, y1 + (y2 - y1) * a).lineTo(x1 + (x2 - x1) * b, y1 + (y2 - y1) * b);
    }
  }
  return g;
};

/** 開會中的節點要不要淡化:待授權與異常(error、lost)需要使用者處理,照常顯示,只留琥珀虛線外框。 */
export const dimInMeeting = (state: AgentState): boolean => state !== 'awaiting' && state !== 'error' && state !== 'lost';

/** 系統的「減少動態」設定(prefers-reduced-motion):開著時會議室不閃爍、不淡出。 */
const motionQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
const reducedMotion = () => motionQuery?.matches ?? false;

/** 頭像蓋滿一個方格的貼圖矩陣:等比例縮放,水平置中、垂直略偏上(臉通常在圖的中間偏上)。 */
const avatarMatrix = (tex: Texture, r: Rect) => {
  const k = Math.max(r.w / tex.width, r.h / tex.height);
  return new Matrix(k, 0, 0, k, r.x + (r.w - tex.width * k) / 2, r.y + (r.h - tex.height * k) * 0.42);
};
const usable = (tex: Texture | null) => (tex && tex.width > 1 && tex.height > 1 && !tex.destroyed ? tex : null);

/**
 * 一個節點的圖形:硬邊的方形卡片。左緣色條是後台的顏色;左上是 Q 版頭像(沒有時寫名稱的第一個字);
 * 右上是狀態燈、狀態代號與 AUTO;下方是名稱與一行狀態讀數;最下緣是狀態條(執行中有掃描光帶、待授權是警示條紋)。
 */
class NodeView {
  readonly root = new Container();
  private body = new Graphics();
  /**
   * Q 版頭像:直接把圖片當成方格的填色來畫(Graphics 的貼圖填色),外框畫在它上面。
   * 不用 Sprite 加遮罩:遮罩要靠模板緩衝區,節點增減、透明度變化時曾經出現整塊白色多邊形的破圖。
   */
  private avatar = new Graphics();
  private frame = new Graphics();
  /** 會動的部分:待授權的外框閃爍、規劃中的狀態燈、執行中的掃描光帶。 */
  private pulse = new Graphics();
  private scan = new Graphics();
  /** 開會中:蓋在卡片上的灰紗(降低彩度)與虛線外框。 */
  private veil = new Graphics();
  private tex: Texture | null = null;
  private initial = new Text({ text: '', style: { fontFamily: FONT, fontSize: 24, fontWeight: '700', fill: COLOR.head } });
  private code = new Text({ text: '', style: { fontFamily: MONO, fontSize: 12, fontWeight: '700', fill: COLOR.dim } });
  private name = new Text({ text: '', style: { fontFamily: FONT, fontSize: 13, fontWeight: '600', fill: COLOR.text } });
  private readout = new Text({ text: '', style: { fontFamily: FONT, fontSize: 12, fill: COLOR.dim } });
  private auto = new Text({ text: 'AUTO', style: { fontFamily: MONO, fontSize: 12, fontWeight: '600', fill: MEETING_COLOR.gold } });
  /** 沒有截斷的讀數(檢查用)。 */
  private full = '';
  private state: AgentInfo['state'] = 'idle';
  private key = '';
  tx = 0;
  ty = 0;
  /** 區塊排不下時由版面設定的縮放。 */
  zoom = 1;
  private subScale = 1;
  placed = false;
  /** 區塊排不下時被收進「另外 N 個」:不畫出來,也點不到。 */
  hidden = false;
  /** 正在參加會議(主持人或參與者):卡片保留但淡化,標示「開會中」(任務清單 2-7)。 */
  inMeeting = false;
  /** 正在被拖動(白板 #180):直接跟著游標,不做滑動動畫。 */
  dragging = false;

  constructor(readonly id: string, onTap: (id: string) => void, onHover: (id: string | null) => void, onDown?: (id: string, e: FederatedPointerEvent) => void) {
    this.initial.anchor.set(0.5, 0.5);
    this.initial.position.set(PIC.x + PIC.w / 2, PIC.y + PIC.h / 2);
    this.code.position.set(COL_X + 11, -28);
    this.auto.position.set(COL_X, -11);
    this.name.position.set(PIC.x, 25);
    this.readout.position.set(PIC.x, 39);
    this.root.addChild(this.body, this.avatar, this.initial, this.frame, this.pulse, this.scan, this.code, this.auto, this.name, this.readout, this.veil);
    this.root.eventMode = 'static';
    this.root.cursor = 'pointer';
    this.root.hitArea = new Rectangle(CARD.x, CARD.y, CARD.w, CARD.h);
    this.root.on('pointertap', e => { e.stopPropagation(); onTap(id); });
    this.root.on('pointerover', () => onHover(id));
    this.root.on('pointerout', () => onHover(null));
    if (onDown) this.root.on('pointerdown', e => onDown(id, e));
  }

  /** 設定(或拿掉)頭像;下一次 apply 會重畫。 */
  setAvatar(tex: Texture | null): void {
    if (tex === this.tex) return;
    this.tex = tex;
    this.key = '';
  }

  /** 設定是否在開會中;下一次 apply 會重畫。 */
  setMeeting(on: boolean): void {
    if (on === this.inMeeting) return;
    this.inMeeting = on;
    this.key = '';
  }

  /** 畫面上的狀態文字與狀態(檢查用)。 */
  get label(): string { return this.full; }
  get current(): AgentState { return this.state; }

  apply(a: AgentInfo, selected: boolean): void {
    const key = `${a.name}|${a.backend}|${backendColorNum(a.backend)}|${a.state}|${a.detail}|${selected}|${a.permissionMode}|${a.parentId}|${this.inMeeting}`;
    if (key === this.key) return;
    this.key = key;
    this.state = a.state;
    const owner = backendColorNum(a.backend);
    const core = STATE_COLOR[a.state];
    const waiting = a.state === 'awaiting', fault = a.state === 'error' || a.state === 'lost';
    const bottom = CARD.y + CARD.h;

    // 卡片底、左緣的後台色條
    this.body.clear().rect(CARD.x, CARD.y, CARD.w, CARD.h).fill({ color: COLOR.card })
      .rect(CARD.x, CARD.y, 3, CARD.h).fill({ color: owner });
    // 頭像格。圖片尺寸不正常(還沒載入完、已被釋放)就當成沒有頭像
    const tex = usable(this.tex);
    this.body.rect(PIC.x, PIC.y, PIC.w, PIC.h).fill({ color: COLOR.sink });
    this.avatar.clear();
    if (tex) this.avatar.rect(PIC.x, PIC.y, PIC.w, PIC.h).fill({ texture: tex, textureSpace: 'global', matrix: avatarMatrix(tex, PIC) });
    this.initial.visible = !tex;
    this.initial.text = Array.from(a.name.trim())[0]?.toUpperCase() ?? '?';
    this.initial.style.fill = owner;

    // 外框:平常是一條細線;待授權與異常換成狀態色;選取中加琥珀角標
    this.frame.clear().rect(PIC.x + 0.5, PIC.y + 0.5, PIC.w - 1, PIC.h - 1).stroke({ width: 1, color: owner, alpha: 0.55 })
      .rect(CARD.x + 0.5, CARD.y + 0.5, CARD.w - 1, CARD.h - 1).stroke({ width: 1, color: waiting || fault ? core : COLOR.line, alpha: waiting || fault ? 0.9 : 0.2 });
    if (selected) {
      this.frame.rect(CARD.x + 0.5, CARD.y + 0.5, CARD.w - 1, CARD.h - 1).stroke({ width: 1, color: COLOR.accent, alpha: 0.9 });
      brackets(this.frame, CARD, 12, 1).stroke({ width: 2.5, color: COLOR.accent });
    }
    // 下緣的狀態條
    const strip: Rect = { x: CARD.x + 3, y: bottom - 3, w: CARD.w - 3, h: 3 };
    if (waiting) hazard(this.frame, { ...strip, y: bottom - 4, h: 4 }, core);
    else if (fault) this.frame.rect(strip.x, strip.y, strip.w, strip.h).fill({ color: core });
    else if (a.state === 'working' || a.state === 'planning') this.frame.rect(strip.x, strip.y, strip.w, strip.h).fill({ color: core, alpha: 0.22 });

    // 狀態燈與代號;規劃中是空心方塊、休眠是一條橫線,不只靠顏色分辨
    this.pulse.clear();
    if (a.state === 'planning') this.pulse.rect(COL_X + 0.75, -24.25, 6.5, 6.5).stroke({ width: 1.5, color: core });
    else if (a.state === 'sleeping') this.pulse.rect(COL_X, -22, 8, 2).fill({ color: core });
    else this.pulse.rect(COL_X, -25, 8, 8).fill({ color: core });
    if (waiting) this.pulse.rect(CARD.x + 1, CARD.y + 1, CARD.w - 2, CARD.h - 2).stroke({ width: 2, color: core, alpha: 0.9 });
    this.code.text = STATE_CODE[a.state];
    this.code.style.fill = core;
    this.scan.clear();
    if (a.state === 'working') this.scan.rect(0, strip.y, 26, 3).fill({ color: core });

    this.auto.visible = a.permissionMode === 'auto';
    // 子代理節點畫得比較小,名稱前加上箭頭
    this.subScale = a.parentId ? 0.78 : 1;
    fitText(this.name, a.parentId ? `↳ ${a.name}` : a.name, TEXT_W);
    this.full = a.detail || STATE_LABEL[a.state];
    this.readout.style.fill = waiting ? COLOR.warnText : fault ? COLOR.bad : COLOR.dim;
    // 開會中:虛線外框;平常再加灰紗降低彩度、狀態文字改成「開會中」。待授權與異常照常顯示(那些需要你處理)
    this.veil.clear();
    if (this.inMeeting) {
      if (dimInMeeting(a.state)) {
        this.veil.rect(CARD.x, CARD.y, CARD.w, CARD.h).fill({ color: COLOR.panel, alpha: 0.3 });
        this.full = '開會中';
        this.readout.style.fill = MEETING_COLOR.goldText;
      }
      dashedPoly(this.veil, rectPoints(CARD, -1), 5, 4).stroke({ width: 1.5, color: MEETING_COLOR.member, alpha: 0.9 });
    }
    fitText(this.readout, this.full, TEXT_W);
  }

  /** 畫面上的縮放:子代理節點小一號,但不會比最小縮放還小(字會讀不出來)。 */
  get scale(): number {
    return Math.max(this.zoom * this.subScale, Math.min(this.zoom, MIN_ZOOM));
  }

  tick(dt: number, t: number): void {
    this.root.visible = !this.hidden;
    // 收起來的節點重新出現時直接出現在新位置,不要從舊位置飛過來
    if (this.hidden) { this.placed = false; return; }
    if (!this.placed) { this.root.position.set(this.tx, this.ty); this.root.scale.set(this.scale); this.placed = true; }
    const k = 1 - Math.exp(-dt / 160);
    const target = this.scale;
    this.root.scale.set(this.root.scale.x + (target - this.root.scale.x) * k);
    if (this.dragging) this.root.position.set(this.tx, this.ty);
    else {
      this.root.x += (this.tx - this.root.x) * k;
      this.root.y += (this.ty - this.root.y) * k;
    }

    // 醒目的閃爍只留給待授權;其他狀態保持低調
    const still = reducedMotion();
    let alpha = this.state === 'sleeping' ? 0.62 : 1;
    // 開會中的節點淡化(約 0.6);待授權與異常照常顯示,不能被淡化蓋掉
    if (this.inMeeting && dimInMeeting(this.state)) alpha *= 0.6;
    this.root.alpha = alpha;
    this.pulse.alpha = still ? 1 : this.state === 'planning' ? 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(t / 420)) : this.state === 'awaiting' ? 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(t / 220)) : 1;
    // 執行中:光帶在下緣來回掃描;減少動態時停在左端
    if (this.state === 'working') this.scan.x = CARD.x + 3 + (still ? 0 : (0.5 - 0.5 * Math.cos(t / 520)) * (CARD.w - 3 - 26));
  }
}

/** 會議室的與會節點(主持人在最前面),畫成卡片右側的小方塊。 */
export interface RoomMember { id: string; name: string; color: number; host: boolean }

/**
 * 會議室虛擬節點(任務清單 2-7):一場進行中的會議。不是 agent,只能點開旁聽,不能派工、改設定或刪除。
 * 外型和一般節點分得開:暗金外框加鋼青內框的雙層卡片、右上「LIVE」與直播綠燈、
 * 右側一組與會節點的小方塊(主持人暗金、其他人後台色);名稱是會議主題,狀態文字是「第 N/M 輪 · 發言者」。
 */
class RoomView {
  readonly root = new Container();
  private body = new Graphics();
  private avatar = new Graphics();
  private frame = new Graphics();
  private dot = new Graphics();
  private badge = new Text({ text: 'LIVE', style: { fontFamily: MONO, fontSize: 12, fontWeight: '700', fill: MEETING_COLOR.goldText } });
  private initial = new Text({ text: '', style: { fontFamily: FONT, fontSize: 24, fontWeight: '700', fill: MEETING_COLOR.gold } });
  private name = new Text({ text: '', style: { fontFamily: FONT, fontSize: 13, fontWeight: '600', fill: MEETING_COLOR.goldText } });
  private readout = new Text({ text: '', style: { fontFamily: FONT, fontSize: 12, fill: MEETING_COLOR.cyan } });
  /** 沒有截斷的主題與讀數(檢查用)。 */
  private full = { name: '', readout: '' };
  private tex: Texture | null = null;
  private key = '';
  /** 用的是誰的頭像(主持人的角色名稱;沒有頭像時是 null)。檢查用。 */
  avatarOf: string | null = null;
  meeting: MeetingView;
  members: RoomMember[] = [];
  selected = false;
  tx = 0;
  ty = 0;
  zoom = 1;
  placed = false;
  hidden = false;
  /** 散會後的短暫淡出:不再接收點擊,透明度降到 0 後移除。 */
  leaving = false;

  constructor(meeting: MeetingView, onTap: (id: string) => void, onHover: () => void) {
    this.meeting = meeting;
    this.initial.anchor.set(0.5, 0.5);
    this.initial.position.set(PIC.x + PIC.w / 2, PIC.y + PIC.h / 2);
    this.badge.position.set(COL_X + 11, -28);
    this.name.position.set(PIC.x, 25);
    this.readout.position.set(PIC.x, 39);
    this.root.addChild(this.body, this.avatar, this.initial, this.frame, this.dot, this.badge, this.name, this.readout);
    this.root.eventMode = 'static';
    this.root.cursor = 'pointer';
    this.root.hitArea = new Rectangle(CARD.x, CARD.y, CARD.w, CARD.h);
    this.root.on('pointertap', e => { e.stopPropagation(); if (!this.leaving) onTap(this.meeting.id); });
    // 會議室沒有節點資訊卡:移進來時把其他節點的資訊卡收掉
    this.root.on('pointerover', onHover);
  }

  get id(): string { return this.meeting.id; }
  get scale(): number { return this.zoom; }
  get label(): { name: string; readout: string } { return this.full; }

  setAvatar(tex: Texture | null, character: string | null): void {
    this.avatarOf = tex ? character : null;
    if (tex === this.tex) return;
    this.tex = tex;
    this.key = '';
  }

  apply(m: MeetingView, members: RoomMember[], speakerName: string, selected: boolean): void {
    this.meeting = m;
    this.members = members;
    this.selected = selected;
    const key = `${m.topic}|${m.round}|${m.rounds}|${speakerName}|${selected}|${members.map(x => `${x.id}:${x.name}:${x.color}`).join(',')}`;
    if (key === this.key) return;
    this.key = key;
    const tex = usable(this.tex);
    this.body.clear().rect(CARD.x, CARD.y, CARD.w, CARD.h).fill({ color: COLOR.card })
      .rect(PIC.x, PIC.y, PIC.w, PIC.h).fill({ color: COLOR.sink });
    this.avatar.clear();
    if (tex) this.avatar.rect(PIC.x, PIC.y, PIC.w, PIC.h).fill({ texture: tex, textureSpace: 'global', matrix: avatarMatrix(tex, PIC) });
    // 主持人沒有頭像:寫主持人名稱的第一個字
    this.initial.visible = !tex;
    this.initial.text = Array.from(m.hostName.trim())[0] ?? '?';
    // 雙層外框:外圈暗金、內圈鋼青
    this.frame.clear()
      .rect(PIC.x + 0.5, PIC.y + 0.5, PIC.w - 1, PIC.h - 1).stroke({ width: 1, color: MEETING_COLOR.gold, alpha: 0.7 })
      .rect(CARD.x + 1, CARD.y + 1, CARD.w - 2, CARD.h - 2).stroke({ width: 2, color: MEETING_COLOR.gold })
      .rect(CARD.x + 3.5, CARD.y + 3.5, CARD.w - 7, CARD.h - 7).stroke({ width: 1, color: MEETING_COLOR.cyan, alpha: 0.45 });
    if (selected) brackets(this.frame, CARD, 12, 1).stroke({ width: 2.5, color: COLOR.accent });
    this.dot.clear().rect(COL_X, -25, 8, 8).fill({ color: MEETING_COLOR.live });
    // 與會節點:每列三個小方塊,最多兩列(主持人在最前面)
    members.slice(0, 6).forEach((x, i) => {
      this.frame.rect(COL_X + (i % 3) * 13, -8 + Math.floor(i / 3) * 13, 10, 10).fill({ color: x.host ? MEETING_COLOR.gold : x.color });
    });
    const round = m.round > 0 ? `第 ${m.round}/${m.rounds} 輪` : `開場 · 共 ${m.rounds} 輪`;
    this.full = { name: m.topic.replace(/\s+/g, ' ').trim() || '會議', readout: speakerName ? `${round} · ${speakerName}` : round };
    fitText(this.name, this.full.name, TEXT_W);
    fitText(this.readout, this.full.readout, TEXT_W);
  }

  /** 回傳 true 表示淡出結束,可以移除了。 */
  tick(dt: number, t: number): boolean {
    const still = reducedMotion();
    if (this.leaving) {
      if (still) return true;
      this.root.alpha -= dt / 220;
      return this.root.alpha <= 0;
    }
    this.root.visible = !this.hidden;
    if (this.hidden) { this.placed = false; return false; }
    if (!this.placed || still) { this.root.position.set(this.tx, this.ty); this.root.scale.set(this.scale); this.placed = true; }
    const k = 1 - Math.exp(-dt / 160);
    this.root.scale.set(this.root.scale.x + (this.scale - this.root.scale.x) * k);
    this.root.x += (this.tx - this.root.x) * k;
    this.root.y += (this.ty - this.root.y) * k;
    // 直播綠燈緩慢呼吸;減少動態時保持不動
    this.dot.alpha = still ? 1 : 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t / 500));
    return false;
  }

  leave(): void {
    this.leaving = true;
    this.root.eventMode = 'none';
    this.root.cursor = 'default';
  }
}

/** 區塊排不下時最後一格的「另外 N 個」:外型和節點一樣大,按下去列出被收起來的節點。 */
class MoreView {
  readonly root = new Container();
  private card = new Graphics();
  private num = new Text({ text: '', style: { fontFamily: MONO, fontSize: 22, fontWeight: '700', fill: COLOR.text } });
  private label = new Text({ text: '', style: { fontFamily: FONT, fontSize: 13, fontWeight: '600', fill: COLOR.text } });
  private hint = new Text({ text: '點一下列出', style: { fontFamily: FONT, fontSize: 12, fill: COLOR.dim } });
  private key = '';
  count = 0;
  zoom = 1;
  /** 小標記:只有一個方塊和「+N」(區塊收合、或唯一的格子讓給選取中的節點時)。 */
  badge = false;
  /** 檢查用:標記佔的範圍換算成節點的縮放(節點的範圍是左右各 56、上 34、下 64 乘上縮放)。 */
  get boxScale(): number { return this.badge ? 0.3 : this.zoom; }

  constructor(private color: number, onTap: () => void) {
    this.num.anchor.set(0.5, 0.5);
    this.label.position.set(PIC.x, 25);
    this.hint.position.set(PIC.x, 39);
    this.root.addChild(this.card, this.num, this.label, this.hint);
    this.root.eventMode = 'static';
    this.root.cursor = 'pointer';
    this.root.visible = false;
    this.root.on('pointertap', e => { e.stopPropagation(); onTap(); });
    this.root.on('pointerover', () => { this.card.alpha = 1; });
    this.root.on('pointerout', () => { this.card.alpha = 0.8; });
    this.card.alpha = 0.8;
  }

  set(count: number, x: number, y: number, zoom: number, open: boolean, badge = false): void {
    this.count = count;
    this.zoom = zoom;
    this.badge = badge;
    this.root.visible = count > 0;
    if (!count) return;
    this.root.position.set(x, y);
    this.root.scale.set(badge ? 0.62 : zoom);
    const key = `${count}|${open}|${badge}`;
    if (key === this.key) return;
    this.key = key;
    this.label.visible = this.hint.visible = !badge;
    this.num.style.fontSize = badge ? 19 : 22;
    this.num.position.set(0, badge ? 0 : -2);
    const box: Rect = badge ? { x: -24, y: -15, w: 48, h: 30 } : CARD;
    this.root.hitArea = new Rectangle(box.x, box.y, box.w, box.h);
    // 疊起來的兩張卡片(後面那張露出右上兩邊),表示後面還有節點
    this.card.clear();
    if (!badge) {
      this.card.rect(box.x + 5.5, box.y + 0.5, box.w - 6, box.h - 6).stroke({ width: 1, color: this.color, alpha: 0.45 })
        .rect(box.x, box.y + 5, box.w - 5, box.h - 5).fill({ color: COLOR.card }).rect(box.x + 0.5, box.y + 5.5, box.w - 6, box.h - 6).stroke({ width: 1, color: this.color, alpha: 0.8 });
      if (open) brackets(this.card, { x: box.x, y: box.y + 5, w: box.w - 5, h: box.h - 5 }, 12).stroke({ width: 2.5, color: COLOR.accent });
    } else this.card.rect(box.x, box.y, box.w, box.h).fill({ color: COLOR.card }).stroke({ width: open ? 2.5 : 1.5, color: open ? COLOR.accent : this.color });
    this.num.text = `+${count}`;
    this.label.text = `另外 ${count} 個`;
  }
}

/** 主面板:格線圖上的六個區塊,節點依狀態滑移到對應區塊;區塊大小依節點數分配(見 board-layout.ts)。 */
export class BoardScene {
  private app = new Application();
  private grid = new Graphics();
  private frames = new Graphics();
  private titles = new Map<Zone, Text>();
  private counts = new Map<Zone, Text>();
  private nodeLayer = new Container();
  /** 協作連線(節點呼叫節點、會議):畫在節點下方,不接收點擊。 */
  private linkLayer = new Graphics();
  /** 緊鄰的兩張卡片之間沒有空間畫線:短接頭與發言者的亮框畫在節點上方。 */
  private linkTop = new Graphics();
  private links: LinkInfo[] = [];
  private linksDrawn = false;
  private nodes = new Map<string, NodeView>();
  /** 會議室虛擬節點(進行中的會議,依 meeting id);散會後淡出中的移到 leavingRooms。 */
  private rooms = new Map<string, RoomView>();
  private leavingRooms = new Set<RoomView>();
  private meetings: MeetingView[] = [];
  private roomId: string | null = null;
  private rects = new Map<Zone, Rect>();
  /** 目前畫在畫面上的區塊外框:區塊大小改變時和節點一起滑過去。 */
  private drawn = new Map<Zone, Rect>();
  private plan: BoardPlan | null = null;
  /** 下一格直接把外框畫到定位(視窗大小改變時不做動畫)。 */
  private snap = true;
  private framesKey = '';
  private mores = new Map<Zone, MoreView>();
  private hiddenIds = new Map<Zone, string[]>();
  /** 執行區排不下而收進「另外 N 個」的會議室(清單裡可以點開)。 */
  private hiddenRooms = new Map<Zone, string[]>();
  /** 目前打開「另外 N 個」清單的區塊。 */
  private moreZone: Zone | null = null;
  private moreKey = '';
  /** 區塊完整標題的寬度(量一次就記住)。 */
  private titleWidths = new Map<Zone, number>();
  private agents: AgentInfo[] = [];
  private selectedId: string | null = null;
  private time = 0;
  private ready = false;
  private observer: ResizeObserver | null = null;
  private hoverId: string | null = null;
  private hoverPos = { x: 0, y: 0 };
  /** 各角色的頭像:null 表示查過了沒有;還沒查到的不在這裡。 */
  private avatars = new Map<string, Texture | null>();
  private avatarLoading = new Set<string>();
  private showAvatars = true;
  /** 總管節點;沒有指定時總管區塊顯示「+」卡片。 */
  private chiefId: string | null = null;
  private addChief = new Container();
  private addChiefZoom = 1;
  private addChiefHover = false;
  /** 節點的排列順序(白板 #180,最上層節點的 id;src/shared/node-order.ts)。 */
  private order: string[] = [];
  /** 可以拖動調換待命區的順序(完整權限才有)。 */
  private canReorder = false;
  /** 拖動中的節點:按下的位置、節點中心和游標的差距、是否已經超過門檻開始拖、預覽中排在待命區的第幾格。 */
  private drag: { id: string; sx: number; sy: number; dx: number; dy: number; active: boolean; index: number; x: number; y: number } | null = null;
  /** 剛拖完:放開時接著發生的點擊(選取節點、點空白處)不算。 */
  private suppressTap = false;
  /** 上一次排版時待命區的節點(拖動預覽中是預覽的順序),放開時依它算出新順序。 */
  private standbyList: AgentInfo[] = [];
  /** 送去存、還沒收到主行程推送回來的順序(依送出先後)。連續拖兩次時,第一次的推送不會把畫面暫時改回去。 */
  private sent: string[][] = [];

  constructor(private onSelect: (id: string | null) => void, private onHover: (hover: { id: string; x: number; y: number } | null) => void = () => {}, private onAddChief: () => void = () => {}, private onMore: (more: BoardMore | null) => void = () => {}, private onRoom: (meetingId: string) => void = () => {}, private onReorder: (ids: string[]) => void = () => {}) {}

  /** 總管區塊裡的「+」卡片:按下去開啟新增(或指定)總管節點。 */
  private buildAddChief(): void {
    const g = new Graphics();
    g.rect(CARD.x, CARD.y, CARD.w, CARD.h).fill({ color: COLOR.chief, alpha: 0.05 });
    dashedPoly(g, rectPoints(CARD, -0.5), 5, 4).stroke({ width: 1, color: COLOR.chief, alpha: 0.6 });
    brackets(g, CARD, 10).stroke({ width: 2, color: COLOR.chief });
    g.moveTo(-11, 2).lineTo(11, 2).moveTo(0, -9).lineTo(0, 13).stroke({ width: 2.5, color: COLOR.chief });
    const label = new Text({ text: '指定總管', style: { fontFamily: FONT, fontSize: 13, fontWeight: '600', fill: COLOR.chief } });
    label.anchor.set(0.5, 0);
    label.position.set(0, 30);
    this.addChief.addChild(g, label);
    this.addChief.eventMode = 'static';
    this.addChief.cursor = 'pointer';
    this.addChief.hitArea = new Rectangle(CARD.x, CARD.y, CARD.w, CARD.h);
    this.addChief.on('pointertap', e => { e.stopPropagation(); this.onAddChief(); });
    this.addChief.on('pointerover', () => { g.alpha = 1; label.alpha = 1; this.addChiefHover = true; this.addChief.scale.set(this.addChiefZoom * 1.03); });
    this.addChief.on('pointerout', () => { this.addChiefHover = false; this.addChief.scale.set(this.addChiefZoom); });
  }

  async init(host: HTMLElement): Promise<void> {
    await this.app.init({
      resizeTo: host,
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
    });
    host.appendChild(this.app.canvas);
    this.app.stage.addChild(this.grid, this.frames);
    for (const z of ZONES) {
      const title = new Text({ text: ZONE_TITLE[z], style: { fontFamily: FONT, fontSize: 13, fontWeight: '600', fill: z === 'auth' || z === 'fault' || z === 'chief' ? ZONE_COLOR[z] : COLOR.head, letterSpacing: 1 } });
      const count = new Text({ text: '0', style: { fontFamily: MONO, fontSize: 13, fontWeight: '600', fill: COLOR.dim } });
      count.anchor.set(1, 0);
      this.titles.set(z, title);
      this.counts.set(z, count);
      this.app.stage.addChild(title, count);
    }
    this.buildAddChief();
    this.linkLayer.eventMode = 'none';
    this.linkTop.eventMode = 'none';
    this.app.stage.addChild(this.addChief, this.linkLayer, this.nodeLayer, this.linkTop);
    for (const z of ZONES) {
      if (z === 'chief') continue;
      const more = new MoreView(ZONE_COLOR[z], () => this.toggleMore(z));
      this.mores.set(z, more);
      this.app.stage.addChild(more.root);
    }
    this.app.stage.eventMode = 'static';
    this.app.stage.on('pointertap', () => { if (this.suppressTap) return; this.closeMore(); this.onSelect(null); });
    // 拖動調換待命區的順序(白板 #180):按下時由節點開始,移動、放開、按 Esc、視窗失去焦點都在這裡處理
    this.app.stage.on('pointerdown', () => { if (!this.drag) this.suppressTap = false; });
    this.app.stage.on('globalpointermove', e => this.dragMove(e));
    this.app.stage.on('pointerup', () => this.endDrag(true));
    this.app.stage.on('pointerupoutside', () => this.endDrag(true));
    window.addEventListener('keydown', this.onDragKey, true);
    window.addEventListener('blur', this.onDragBlur);
    this.app.renderer.on('resize', () => this.layout());
    // 對話視窗開關時面板的高度會變;視窗大小沒變,所以要自己偵測容器尺寸
    this.observer = new ResizeObserver(() => { if (this.ready) this.app.resize(); });
    this.observer.observe(host);
    this.app.ticker.add(tk => {
      this.time += tk.deltaMS;
      for (const n of this.nodes.values()) n.tick(tk.deltaMS, this.time);
      for (const r of this.rooms.values()) r.tick(tk.deltaMS, this.time);
      for (const r of this.leavingRooms) if (r.tick(tk.deltaMS, this.time)) { this.leavingRooms.delete(r); r.root.destroy({ children: true }); }
      this.stepFrames(tk.deltaMS);
      this.drawLinks();
      this.checkHover();
    });
    this.ready = true;
    this.layout();
    // 自我檢查用:回報各節點在畫面上的位置(被收進「另外 N 個」的節點不在 positions 裡,列在 hidden)、
    // 各區塊的範圍與標題列高度、「另外 N 個」標記的位置
    (window as unknown as Record<string, unknown>).__nexusBoard = {
      positions: () => [...this.nodes.values()].filter(n => !n.hidden).map(n => ({ id: n.id, x: n.root.x, y: n.root.y, scale: n.root.scale.x })),
      avatars: () => [...this.avatars].map(([c, t]) => [c, t !== null]),
      chiefPlus: () => ({ x: this.addChief.x, y: this.addChief.y, visible: this.addChief.visible, scale: this.addChiefZoom }),
      rect: (z: Zone) => this.rects.get(z),
      size: () => ({ w: this.app.screen.width, h: this.app.screen.height }),
      mode: () => ({ mode: this.plan?.mode ?? null, compact: this.plan?.compact ?? false }),
      header: (z: Zone) => this.plan?.zones[z].header ?? 0,
      hidden: () => ZONES.map(z => ({ zone: z, count: this.hiddenIds.get(z)?.length ?? 0, ids: this.hiddenIds.get(z) ?? [] })).filter(x => x.count > 0),
      more: () => [...this.mores].filter(([, m]) => m.root.visible).map(([z, m]) => ({ zone: z, x: m.root.x, y: m.root.y, scale: m.boxScale, count: m.count, badge: m.badge })),
      // 目前畫出的協作連線與端點(節點的畫面座標,被收進「+N」的端點改用小標記的位置)
      links: () => this.resolveLinks(),
      total: () => this.nodes.size,
      // 節點都滑到定位了嗎(還在移動時,位置和區塊範圍對不起來是正常的)
      settled: () => [...this.nodes.values(), ...this.rooms.values()].every(n => n.hidden || (n.placed && Math.abs(n.root.x - n.tx) < 0.5 && Math.abs(n.root.y - n.ty) < 0.5 && Math.abs(n.root.scale.x - n.scale) < 0.005)),
      openMore: (z: Zone) => this.toggleMore(z),
      // 會議室虛擬節點(不含散會後淡出中的):位置、用了誰的頭像、輪次與發言者、與會節點
      rooms: () => [...this.rooms.values()].map(r => ({
        id: r.id, hostId: r.meeting.hostId, avatarOf: r.avatarOf, x: r.root.x, y: r.root.y, scale: r.root.scale.x, visible: r.root.visible && !r.hidden,
        round: r.meeting.round, rounds: r.meeting.rounds, speakerId: r.meeting.speakerId, members: r.members.map(m => m.id), selected: r.selected, ...r.label,
      })),
      // 開會中而淡化的節點
      inMeeting: () => [...this.nodes.values()].filter(n => n.inMeeting).map(n => ({ id: n.id, alpha: n.root.alpha, label: n.label, state: n.current, dimmed: dimInMeeting(n.current) })),
      // 開會中的節點在各狀態下要不要淡化(判斷規則本身)
      dimInMeeting: (state: AgentState) => dimInMeeting(state),
      hiddenRooms: () => ZONES.map(z => ({ zone: z, ids: this.hiddenRooms.get(z) ?? [] })).filter(x => x.ids.length > 0),
      // 和在面板上點會議室相同
      tapRoom: (id: string) => { if (!this.rooms.has(id)) return false; this.onRoom(id); return true; },
      // 節點順序(白板 #180):目前的最上層節點順序、待命區由左到右的節點、拖動中的狀態
      order: () => topOrder(this.agents, this.order),
      standby: () => this.standbyList.map(a => a.id),
      dragging: () => (this.drag ? { id: this.drag.id, active: this.drag.active, index: this.drag.index } : null),
    };
  }

  /** 更新進行中的會議(會議室虛擬節點)與目前打開的會議室。 */
  setMeetings(meetings: MeetingView[], roomId: string | null): void {
    this.meetings = meetings;
    this.roomId = roomId;
    this.sync(this.agents, this.selectedId);
  }

  /** 依目前的會議建立、更新或移除會議室;參與的節點標成開會中。 */
  private syncRooms(): void {
    const live = new Set(this.meetings.map(m => m.id));
    for (const [id, view] of this.rooms) {
      if (live.has(id)) continue;
      this.rooms.delete(id);
      // 散會:會議室立刻離開版面(其他節點馬上補位),原地短暫淡出;減少動態時直接移除
      if (reducedMotion()) view.root.destroy({ children: true });
      else { view.leave(); this.leavingRooms.add(view); }
    }
    const byId = new Map(this.agents.map(a => [a.id, a]));
    for (const m of this.meetings) {
      let view = this.rooms.get(m.id);
      if (!view) {
        view = new RoomView(m, id => { this.closeMore(); this.onRoom(id); }, () => this.setHover(null));
        this.rooms.set(m.id, view);
        this.nodeLayer.addChild(view.root);
      }
      const host = byId.get(m.hostId);
      view.setAvatar(host ? this.avatarOf(host.character) : null, host?.character || null);
      const members: RoomMember[] = [
        { id: m.hostId, name: m.hostName, color: host ? backendColorNum(host.backend) : MEETING_COLOR.gold, host: true },
        ...m.participants.map(p => { const a = byId.get(p.id); return { id: p.id, name: p.name, color: a ? backendColorNum(a.backend) : COLOR.dim, host: false }; }),
      ];
      const speaker = m.speakerId ? members.find(x => x.id === m.speakerId)?.name ?? byId.get(m.speakerId)?.name ?? '' : '';
      view.apply(m, members, speaker, m.id === this.roomId);
    }
    const busy = new Set(this.meetings.flatMap(m => [m.hostId, ...m.participants.map(p => p.id)]));
    for (const [id, view] of this.nodes) view.setMeeting(busy.has(id));
  }

  /** 更新進行中的協作連線(由核心服務推送)。 */
  setLinks(links: LinkInfo[]): void {
    this.links = links;
  }

  /** 節點在面板上的連線端點:看得到就是節點中心,被收進「另外 N 個」就是該區塊的小標記;都沒有時為 null。 */
  private endpointOf(id: string): { x: number; y: number; box: Rect; badge: boolean } | null {
    const at = (c: Container, r: Rect): Rect => ({ x: c.x + r.x * c.scale.x, y: c.y + r.y * c.scale.y, w: r.w * c.scale.x, h: r.h * c.scale.y });
    const v = this.nodes.get(id);
    if (v && !v.hidden && v.root.visible) return { x: v.root.x, y: v.root.y, box: at(v.root, CARD), badge: false };
    for (const [z, ids] of this.hiddenIds) {
      if (!ids.includes(id)) continue;
      const m = this.mores.get(z);
      if (m?.root.visible) return { x: m.root.x, y: m.root.y, box: at(m.root, m.badge ? { x: -24, y: -15, w: 48, h: 30 } : CARD), badge: true };
    }
    return null;
  }

  /** 把連線資料對到畫面座標;端點找不到的(例如節點已被移除)略過。 */
  private resolveLinks(): DrawnLink[] {
    const out: DrawnLink[] = [];
    for (const l of this.links) {
      const a = this.endpointOf(l.from);
      if (!a) continue;
      const segments: LinkSegment[] = [];
      for (const t of l.to) {
        const b = this.endpointOf(t);
        if (!b || (a.x === b.x && a.y === b.y)) continue;
        segments.push({ to: t, x1: a.x, y1: a.y, x2: b.x, y2: b.y, fromBadge: a.badge, toBadge: b.badge, speaking: l.speaker === t, box1: a.box, box2: b.box });
      }
      if (segments.length) out.push({ id: l.id, kind: l.kind, from: l.from, label: l.label ?? '', segments });
    }
    return out;
  }

  /** 每一格重畫連線:細線、流動的小方塊、目標端的箭頭;會議中正在發言的參與者外圍加一圈亮框。線從卡片的邊緣開始與結束。 */
  private drawLinks(): void {
    const g = this.linkLayer;
    if (!this.links.length) { if (this.linksDrawn) { g.clear(); this.linkTop.clear(); this.linksDrawn = false; } return; }
    g.clear();
    this.linkTop.clear();
    this.linksDrawn = true;
    for (const l of this.resolveLinks()) {
      const color = l.kind === 'meeting' ? MEETING_COLOR.gold : COLOR.run;
      for (const s of l.segments) {
        const dx = s.x2 - s.x1, dy = s.y2 - s.y1, len = Math.hypot(dx, dy);
        if (s.speaking) {
          const pulse = reducedMotion() ? 1 : 0.5 + 0.5 * Math.sin(this.time / 220);
          this.linkTop.poly(rectPoints(s.box2, 3)).stroke({ width: 2, color, alpha: 0.4 + pulse * 0.5 });
        }
        const bend = Math.min(60, len * 0.16) * (l.kind === 'meeting' ? 0.6 : 1);
        const cx = (s.x1 + s.x2) / 2 - (dy / len) * bend, cy = (s.y1 + s.y2) / 2 + (dx / len) * bend;
        const at = (t: number) => ({ x: (1 - t) ** 2 * s.x1 + 2 * (1 - t) * t * cx + t * t * s.x2, y: (1 - t) ** 2 * s.y1 + 2 * (1 - t) * t * cy + t * t * s.y2 });
        // 從端點往外找線離開卡片的位置;兩張卡片緊鄰、中間沒有空間時,改畫一個跨過接縫的箭頭
        const inside = (p: { x: number; y: number }, r: Rect) => p.x > r.x - 3 && p.x < r.x + r.w + 3 && p.y > r.y - 3 && p.y < r.y + r.h + 3;
        let t0 = 0, t1 = 1;
        while (t0 < 1 && inside(at(t0), s.box1)) t0 += 0.01;
        while (t1 > 0 && inside(at(t1), s.box2)) t1 -= 0.01;
        if ((t1 - t0) * len < 12) {
          const mx = (s.x1 + s.x2) / 2, my = (s.box1.y + s.box1.h / 2 + s.box2.y + s.box2.h / 2) / 2;
          const ux = dx / len, uy = dy / len;
          this.linkTop.moveTo(mx - ux * 14, my - uy * 14).lineTo(mx + ux * 6, my + uy * 6).stroke({ width: 3, color })
            .poly([mx + ux * 14, my + uy * 14, mx + ux * 4 - uy * 6, my + uy * 4 + ux * 6, mx + ux * 4 + uy * 6, my + uy * 4 - ux * 6]).fill({ color });
          continue;
        }
        const pts: Array<{ x: number; y: number }> = [];
        for (let i = 0; i <= 16; i++) pts.push(at(t0 + ((t1 - t0) * i) / 16));
        g.moveTo(pts[0].x, pts[0].y);
        for (const p of pts.slice(1)) g.lineTo(p.x, p.y);
        g.stroke({ width: s.speaking ? 2.4 : 1.4, color, alpha: s.speaking ? 0.9 : 0.55 });
        // 流動的小方塊(從呼叫者流向目標)
        for (let i = 0; i < 3; i++) {
          const p = at(t0 + (t1 - t0) * (((this.time / 1500 + i / 3) % 1)));
          const d = s.speaking ? 6 : 4;
          g.rect(p.x - d / 2, p.y - d / 2, d, d).fill({ color, alpha: 0.95 });
        }
        // 箭頭
        const e = at(t1), b = at(t1 - 0.04);
        const ang = Math.atan2(e.y - b.y, e.x - b.x);
        g.poly([e.x, e.y, e.x - Math.cos(ang - 0.45) * 9, e.y - Math.sin(ang - 0.45) * 9, e.x - Math.cos(ang + 0.45) * 9, e.y - Math.sin(ang + 0.45) * 9]).fill({ color, alpha: 0.9 });
      }
    }
  }

  destroy(): void {
    this.observer?.disconnect();
    window.removeEventListener('keydown', this.onDragKey, true);
    window.removeEventListener('blur', this.onDragBlur);
    if (this.ready) this.app.destroy(true, { children: true });
    this.ready = false;
  }

  /** 開關「在卡片上顯示 Q 版頭像」。打開時重新查一次先前沒有頭像的角色(可能剛放進資料夾)。 */
  setAvatars(on: boolean): void {
    if (on && !this.showAvatars) for (const [c, t] of this.avatars) if (!t) this.avatars.delete(c);
    this.showAvatars = on;
    this.sync(this.agents, this.selectedId);
  }

  /** 角色的頭像;還沒讀過就先回傳 null 並在背景讀取,讀到後重畫。 */
  private avatarOf(character: string): Texture | null {
    if (!this.showAvatars || !character) return null;
    const hit = this.avatars.get(character);
    if (hit !== undefined) return hit;
    if (this.avatarLoading.has(character)) return null;
    this.avatarLoading.add(character);
    const done = (tex: Texture | null) => { this.avatarLoading.delete(character); this.avatars.set(character, tex); if (tex && this.ready) this.sync(this.agents, this.selectedId); };
    window.nexus.getAvatar(character).then(url => {
      if (!url) { done(null); return; }
      const img = new Image();
      img.onload = () => done(this.ready ? Texture.from(img) : null);
      img.onerror = () => done(null);
      img.src = url;
    }, () => done(null));
    return null;
  }

  sync(agents: AgentInfo[], selectedId: string | null, chiefId: string | null = this.chiefId): void {
    this.agents = agents;
    this.selectedId = selectedId;
    this.chiefId = chiefId;
    if (!this.ready) return;
    const alive = new Set(agents.map(a => a.id));
    for (const [id, view] of this.nodes) {
      if (!alive.has(id)) { view.root.destroy({ children: true }); this.nodes.delete(id); }
    }
    for (const a of agents) {
      let view = this.nodes.get(a.id);
      if (!view) {
        const created = new NodeView(a.id, id => { if (!this.suppressTap) this.onSelect(id); }, id => { if (!this.drag?.active) this.setHover(id); }, (id, e) => this.startDrag(id, e));
        view = created;
        this.nodes.set(a.id, view);
        this.nodeLayer.addChild(view.root);
      }
      view.setAvatar(this.avatarOf(a.character));
    }
    this.syncRooms();
    for (const a of agents) this.nodes.get(a.id)!.apply(a, a.id === selectedId);
    this.place();
  }

  /**
   * 設定節點的排列順序。主行程推送的順序如果是較早送出、已經被後來的拖動取代的,略過(畫面維持最新的);
   * force:存不進去時改回主行程的順序,不管還有沒有送出中的。
   */
  setOrder(order: string[], force = false): void {
    if (force) this.sent = [];
    else {
      const at = this.sent.findIndex(s => sameOrder(s, order));
      if (at >= 0) { this.sent.splice(0, at + 1); if (this.sent.length) return; }
    }
    if (sameOrder(order, this.order)) return;
    this.order = [...order];
    if (this.ready) this.place();
  }

  /** 目前畫面上的最上層節點順序(含還沒存好的)。 */
  currentOrder(): string[] {
    return topOrder(this.agents, this.order);
  }

  /** 把節點移到最前面(「另外 N 個」清單的按鈕)。 */
  moveToFront(id: string): void {
    const all = this.currentOrder();
    this.commitOrder(moveToFront(all, id), all);
  }

  /** 套用新順序並交給主行程存起來;和原本一樣就不送。 */
  private commitOrder(next: string[], prev: string[]): void {
    if (sameOrder(next, prev)) return;
    this.order = next;
    this.sent.push(next);
    this.onReorder(next);
    if (this.ready) this.place();
  }

  /** 開關拖動調換順序(完整權限才開);關掉時取消進行中的拖動。 */
  setReorder(on: boolean): void {
    this.canReorder = on;
    if (!on) this.endDrag(false);
  }

  // ---- 拖動調換待命區的順序(白板 #180) ----

  /** 按下待命區看得到的最上層節點(左鍵或觸控):先記下來,移動超過門檻才算開始拖。 */
  private startDrag(id: string, e: FederatedPointerEvent): void {
    this.suppressTap = false;
    // 還沒開始拖的舊記錄(放開的事件遺失,例如 pointercancel)直接換掉,不讓它卡住
    if (this.drag && !this.drag.active) this.drag = null;
    if (!this.canReorder || this.drag || e.button !== 0) return;
    const a = this.agents.find(x => x.id === id);
    const view = this.nodes.get(id);
    if (!a || a.parentId || !view || view.hidden || !this.standbyList.some(x => x.id === id)) return;
    this.drag = { id, sx: e.global.x, sy: e.global.y, dx: view.root.x - e.global.x, dy: view.root.y - e.global.y, active: false, index: -1, x: e.global.x, y: e.global.y };
  }

  private dragMove(e: FederatedPointerEvent): void {
    const d = this.drag;
    if (!d) return;
    // 滑鼠按鍵已經放開(放開的事件沒收到):取消
    if (e.pointerType === 'mouse' && e.buttons === 0) { this.endDrag(false); return; }
    d.x = e.global.x;
    d.y = e.global.y;
    const view = this.nodes.get(d.id);
    if (!view) { this.endDrag(false); return; }
    if (!d.active) {
      if (Math.hypot(d.x - d.sx, d.y - d.sy) < DRAG_THRESHOLD) return;
      d.active = true;
      d.index = this.standbyList.findIndex(x => x.id === d.id);
      view.dragging = true;
      // 拖動中的節點畫在最上層
      this.nodeLayer.addChild(view.root);
      this.setHover(null);
      this.closeMore();
      // 游標一直在被拖的節點上:改它自己的游標樣式(Pixi 會依滑過的物件設定游標)
      view.root.cursor = 'grabbing';
    }
    view.tx = d.x + d.dx;
    view.ty = d.y + d.dy;
    const next = this.dropIndex(view.tx, view.ty);
    if (next >= 0 && next !== d.index) { d.index = next; this.place(); }
  }

  /** 拖動中的節點離哪一格最近(只算看得到的格子);待命區沒有格子可放時回傳 -1。 */
  private dropIndex(x: number, y: number): number {
    const p = this.plan?.zones.standby;
    if (!p || p.collapsed || p.shown <= 0) return -1;
    const total = p.shown + (p.hidden ? 1 : 0);
    const n = Math.min(p.shown, this.standbyList.length);
    let best = -1, dist = Infinity;
    for (let i = 0; i < n; i++) {
      const s = slotAt(p, i, total);
      const k = Math.hypot(s.x - x, s.y - y);
      if (k < dist) { dist = k; best = i; }
    }
    return best;
  }

  /** 放開(commit)或取消拖動。放開的位置在待命區裡才改順序;改了就先套用在畫面上,再交給主行程存起來。 */
  private endDrag(commit: boolean): void {
    const d = this.drag;
    if (!d) return;
    this.clearDrag();
    if (!d.active) return;
    const r = this.plan?.zones.standby.rect;
    const inside = !!r && d.x >= r.x && d.x <= r.x + r.w && d.y >= r.y && d.y <= r.y + r.h;
    const all = this.currentOrder();
    const next = commit && inside && this.standbyList.some(a => a.id === d.id) ? dropOrder(all, this.standbyList, d.id) : all;
    if (!sameOrder(next, all)) this.commitOrder(next, all);
    else if (this.ready) this.place();
    // 游標還停在節點上:資訊卡照常出現(移開時 checkHover 會收起來)
    if (this.ready && this.nodes.has(d.id)) this.setHover(d.id);
  }

  /** 結束拖動的狀態(不改順序):節點回到格位、游標還原;已經開始拖的,接著發生的點擊不算。 */
  private clearDrag(): void {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    const view = this.nodes.get(d.id);
    if (view) { view.dragging = false; view.root.cursor = 'pointer'; }
    if (d.active) this.suppressTap = true;
  }

  private onDragKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !this.drag?.active) return;
    e.stopPropagation();
    this.endDrag(false);
  };

  private onDragBlur = (): void => { this.endDrag(false); };

  /** 打開或關掉某個區塊的「另外 N 個」清單。 */
  private toggleMore(z: Zone): void {
    this.moreZone = this.moreZone === z || !(this.hiddenIds.get(z)?.length || this.hiddenRooms.get(z)?.length) ? null : z;
    this.place();
  }

  /** 關掉「另外 N 個」清單(點了面板空白處、選了節點、按 Esc)。 */
  closeMore(): void {
    if (!this.moreZone) return;
    this.moreZone = null;
    if (this.ready) this.place();
  }

  /** 把「另外 N 個」清單的內容通知外面;內容沒變就不重複通知。 */
  private emitMore(): void {
    const z = this.moreZone;
    const ids = z ? this.hiddenIds.get(z) ?? [] : [];
    const rooms = z ? this.hiddenRooms.get(z) ?? [] : [];
    const view = z ? this.mores.get(z) : undefined;
    if (!z || !(ids.length || rooms.length) || !view) {
      this.moreZone = null;
      if (this.moreKey) { this.moreKey = ''; this.onMore(null); }
      return;
    }
    const more: BoardMore = { zone: z, ids, rooms, x: view.root.x, y: view.root.y, zoom: view.zoom };
    const key = JSON.stringify(more);
    if (key === this.moreKey) return;
    this.moreKey = key;
    this.onMore(more);
  }

  /** 面板大小改變:重畫背景格線,區塊直接畫到新位置(不做動畫)。 */
  private layout(): void {
    const { width: w, height: h } = this.app.screen;
    this.app.stage.hitArea = this.app.screen;
    this.grid.clear();
    for (let x = 0; x <= w; x += 32) this.grid.moveTo(x, 0).lineTo(x, h);
    for (let y = 0; y <= h; y += 32) this.grid.moveTo(0, y).lineTo(w, y);
    this.grid.stroke({ width: 1, color: COLOR.grid, alpha: 0.03 });
    this.snap = true;
    this.place();
  }

  /** 每一格讓區塊外框往目標位置靠近(和節點同一個速度),有變動才重畫。 */
  private stepFrames(dt: number): void {
    if (!this.plan) return;
    const k = this.snap ? 1 : 1 - Math.exp(-dt / 160);
    let key = `${this.plan.mode}|${this.plan.compact}|${this.occupied('auth')}|${this.occupied('fault')}`;
    for (const z of ZONES) {
      const target = this.rects.get(z)!;
      let cur = this.drawn.get(z);
      if (!cur) { cur = { ...target }; this.drawn.set(z, cur); }
      for (const f of ['x', 'y', 'w', 'h'] as const) {
        const d = target[f] - cur[f];
        cur[f] = Math.abs(d) < 0.5 ? target[f] : cur[f] + d * k;
      }
      key += `|${cur.x},${cur.y},${cur.w},${cur.h}`;
    }
    this.snap = false;
    if (key === this.framesKey) return;
    this.framesKey = key;
    this.drawFrames();
  }

  /** 這個區塊目前有沒有節點(待授權與異常有節點時,標題列加警示條紋)。 */
  private occupied(z: Zone): boolean {
    return this.counts.get(z)!.text !== '0';
  }

  private drawFrames(): void {
    const g = this.frames.clear();
    for (const z of ZONES) {
      const r = this.drawn.get(z)!;
      const c = ZONE_COLOR[z];
      const compact = this.plan!.zones[z].header === HEADER_COMPACT;
      const narrow = r.w < 80;
      const inset = narrow ? 6 : r.w < 100 ? 7 : 12;
      const bar = compact ? 26 : 34;
      const alert = (z === 'auth' || z === 'fault') && this.occupied(z);
      // 直角外框、實色標題列;只有需要處理的區塊會染上狀態色
      g.rect(r.x, r.y, r.w, r.h).fill({ color: COLOR.panel, alpha: 0.92 });
      if (alert) g.rect(r.x, r.y, r.w, r.h).fill({ color: c, alpha: 0.05 });
      g.rect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1).stroke({ width: 1, color: alert ? c : COLOR.line, alpha: alert ? 0.6 : 0.14 });
      g.rect(r.x + 1, r.y + 1, r.w - 2, bar).fill({ color: alert ? c : COLOR.line, alpha: alert ? 0.14 : 0.045 });
      if (alert) hazard(g, { x: r.x + 1, y: r.y + bar - 3, w: r.w - 2, h: 4 }, c, 0.85);
      brackets(g, r, 9).stroke({ width: 2, color: alert || z === 'chief' ? c : COLOR.edge, alpha: 0.9, alignment: 1 });
      // 收合成窄條的區塊只放標題(沒有左邊的色塊與右邊的數量)
      if (!narrow) g.rect(r.x + inset, r.y + (compact ? 8 : 12), 4, 11).fill({ color: c });
      this.titles.get(z)!.position.set(r.x + inset + (narrow ? 1 : r.w < 100 ? 9 : 12), r.y + (compact ? 5 : 9));
      this.counts.get(z)!.visible = !narrow;
      this.counts.get(z)!.position.set(r.x + r.w - inset, r.y + (compact ? 5 : 9));
      this.counts.get(z)!.style.fill = alert ? c : COLOR.dim;
    }
  }

  private setHover(id: string | null): void {
    this.hoverId = id;
    const view = id ? this.nodes.get(id) : undefined;
    if (!view) { this.onHover(null); return; }
    this.hoverPos = { x: view.root.x, y: view.root.y };
    this.onHover({ id: view.id, ...this.hoverPos });
  }

  /** 節點會自己移動:每一格確認游標還在它上面,並讓資訊卡跟著節點走。 */
  private checkHover(): void {
    if (!this.hoverId) return;
    const view = this.nodes.get(this.hoverId);
    const p = this.app.renderer.events.pointer.global;
    const s = view?.root.scale.x ?? 1;
    const px = view ? (p.x - view.root.x) / s : 0, py = view ? (p.y - view.root.y) / s : 0;
    if (!view || view.hidden || px < CARD.x - 3 || px > CARD.x + CARD.w + 3 || py < CARD.y - 3 || py > CARD.y + CARD.h + 3) { this.setHover(null); return; }
    if (Math.abs(view.root.x - this.hoverPos.x) + Math.abs(view.root.y - this.hoverPos.y) > 2) this.setHover(this.hoverId);
  }

  /** 依狀態把節點分到各區塊,依節點數分配區塊大小,再把節點排進格位;排不下的收進「另外 N 個」。 */
  private place(): void {
    const { width: w, height: h } = this.app.screen;
    if (w < 80 || h < 60) return;
    const byZone = new Map<Zone, AgentInfo[]>(ZONES.map(z => [z, []]));
    // 依使用者排的順序(白板 #180;沒排過的依建立時間),子節點排在呼叫它的節點後面
    const ordered = orderAgents(this.agents, this.order);
    const chief = this.agents.find(a => a.id === this.chiefId && !a.parentId);
    for (const a of ordered) byZone.get(a === chief ? 'chief' : STATE_ZONE[a.state])!.push(a);
    // 拖動預覽:被拖的節點放在預覽的位置;它已經不在待命區(狀態變了)就取消拖動
    const standby = byZone.get('standby')!;
    const d = this.drag;
    if (d?.active) {
      const from = standby.findIndex(a => a.id === d.id);
      if (from < 0) this.clearDrag();
      else if (d.index >= 0 && d.index !== from) {
        const [moved] = standby.splice(from, 1);
        standby.splice(Math.min(d.index, standby.length), 0, moved);
      }
    }
    this.standbyList = standby;
    const count = (z: Zone) => byZone.get(z)!.length;
    // 會議室排在執行區的最前面(先佔格子,不會被收進「另外 N 個」)
    const rooms = [...this.rooms.values()];
    const plan = planBoard(w, h, { planning: count('planning'), active: count('active') + rooms.length, chief: count('chief'), standby: count('standby'), auth: count('auth'), fault: count('fault') });
    this.plan = plan;
    // 拖動中視窗縮小到待命區收合或只剩一格:沒有地方可放,取消拖動
    if (this.drag?.active && (plan.zones.standby.collapsed || plan.zones.standby.shown <= 0)) { this.clearDrag(); this.place(); return; }
    for (const z of ZONES) {
      const p = plan.zones[z];
      const list = byZone.get(z)!;
      this.rects.set(z, p.rect);
      this.counts.get(z)!.text = String(list.length);
      // 區塊太窄放不下完整標題時只留中文(「規劃 PLANNING」→「規劃」)
      this.titles.get(z)!.text = this.titleWidth(z) + (list.length ? 58 : 50) > p.rect.w ? ZONE_TITLE[z].split(' ')[0] : ZONE_TITLE[z];
      if (z === 'chief') {
        // 總管只有一個:放在區塊正中間(和「+」同一個位置);沒有總管時顯示「+」卡片
        const c = centerOf(p);
        this.addChief.visible = !chief;
        this.addChief.position.set(c.x, c.y);
        // 連總管區塊都只剩窄條時(視窗窄到不合理),把總管縮到放得進去
        if (p.collapsed) p.zoom = Math.max(0.4, Math.min(1, (p.rect.w - 4) / 112));
        this.addChiefZoom = p.zoom;
        this.addChief.scale.set(p.zoom * (this.addChiefHover ? 1.03 : 1));
        const view = list[0] && this.nodes.get(list[0].id);
        if (view) { view.hidden = false; view.zoom = p.zoom; view.tx = c.x; view.ty = c.y; }
        continue;
      }
      // 格位裡依序放:會議室(只有執行區有,一律優先佔格位)、節點。排不下的節點與會議室都列在「另外 N 個」的清單裡,點了照樣打開
      const slots: Array<{ id: string; view: NodeView | RoomView | undefined; room: boolean }> = [
        ...(z === 'active' ? rooms.map(r => ({ id: r.id, view: r, room: true })) : []),
        ...list.map(a => ({ id: a.id, view: this.nodes.get(a.id), room: false })),
      ];
      const roomCount = slots.filter(x => x.room).length;
      const tuck = (xs: typeof slots) => {
        this.hiddenIds.set(z, xs.filter(x => !x.room).map(x => x.id));
        this.hiddenRooms.set(z, xs.filter(x => x.room).map(x => x.id));
        return xs.length;
      };
      const sel = slots.findIndex(x => !x.room && x.id === this.selectedId);
      const more = this.mores.get(z)!;
      if (p.collapsed) {
        // 收合的區塊:節點與會議室全部收起來,標題下方放「+N」小標記
        for (const x of slots) if (x.view) x.view.hidden = true;
        more.set(tuck(slots), p.rect.x + p.rect.w / 2, p.rect.y + p.header + 22, 1, this.moreZone === z, true);
        continue;
      }
      if (p.hidden && p.shown === 0 && sel >= 0 && roomCount === 0) {
        // 只有一格、而選取中的節點在這個區塊(而且沒有會議室要佔這一格):這一格給它,其他節點的「+N」縮成小標記放在它右側的空位
        const c = centerOf(p);
        slots.forEach((x, i) => {
          if (!x.view) return;
          x.view.hidden = i !== sel;
          if (i === sel) { x.view.zoom = p.zoom; x.view.tx = c.x; x.view.ty = c.y; }
        });
        more.set(tuck(slots.filter((_, i) => i !== sel)), c.x + 34 * p.zoom, c.y + 12 * p.zoom, p.zoom, this.moreZone === z, true);
        continue;
      }
      // 選取中的節點如果排在會被收起來的位置,把它換到最後一個看得到的格子(那一格不能是會議室的)
      // 拖動中的待命區不換:放開的位置要和預覽的格子一致
      if (p.hidden && p.shown > roomCount && sel >= p.shown && !(z === 'standby' && this.drag?.active)) slots.splice(p.shown - 1, 0, ...slots.splice(sel, 1));
      const total = p.shown + (p.hidden ? 1 : 0);
      slots.forEach((x, i) => {
        const view = x.view;
        if (!view) return;
        // 拖動中的節點跟著游標,不放進格位
        if (view instanceof NodeView && view.dragging) { view.hidden = false; return; }
        view.hidden = i >= p.shown;
        if (view.hidden) return;
        const s = slotAt(p, i, total);
        view.zoom = p.zoom;
        view.tx = s.x;
        view.ty = s.y;
      });
      const at = p.shown > 0 ? slotAt(p, p.shown, total) : centerOf(p);
      more.set(tuck(slots.slice(p.shown)), at.x, at.y, p.zoom, this.moreZone === z);
    }
    this.emitMore();
  }

  private titleWidth(z: Zone): number {
    let width = this.titleWidths.get(z);
    if (width === undefined) {
      const t = this.titles.get(z)!;
      const text = t.text;
      t.text = ZONE_TITLE[z];
      width = t.width;
      t.text = text;
      this.titleWidths.set(z, width);
    }
    return width;
  }
}
