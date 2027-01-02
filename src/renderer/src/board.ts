import { motionFull, motionOff } from './motion-mode';
import 'pixi.js/unsafe-eval';
import { Application, Container, Graphics, Matrix, Rectangle, Text, Texture, type FederatedPointerEvent } from 'pixi.js';
import { STATE_LABEL, type AgentInfo, type AgentState, type LinkInfo, type MeetingView } from '../../shared/types';
import { backendColorNum, COLOR, MEETING_COLOR, STATE_COLOR } from './theme';
import { idleDetail } from '../../shared/report-line';
import { actOf, CHEER_MS, poseOf, type Act, type Pose } from './board-pose';
import { MIN_ZOOM, planMap, type MapItem, type MapPlan, type Point, type Rect } from './board-layout';
import { moveToFront, orderAgents, sameOrder, topOrder } from '../../shared/node-order';

const FONT = 'Bahnschrift, "Segoe UI", "Microsoft JhengHei UI", "Microsoft JhengHei", sans-serif';
const MONO = '"Cascadia Mono", Consolas, "Microsoft JhengHei UI", monospace';
/** 按下節點後移動超過這麼多像素才算拖動,否則照常是點擊。 */
const DRAG_THRESHOLD = 6;

/** 協作連線畫在面板上的一段:從呼叫者(或主持人)到一個目標;端點被收進「另外 N 個」時 toBadge 為 true。 */
export interface LinkSegment { to: string; x1: number; y1: number; x2: number; y2: number; fromBadge: boolean; toBadge: boolean; speaking: boolean; box1: Rect; box2: Rect }
export interface DrawnLink { id: string; kind: LinkInfo['kind']; from: string; label: string; segments: LinkSegment[] }

/** 使用者在地圖上放的位置:節點座標佔面板寬高的比例,at 是放下的時間(後放的優先留在原位)。 */
export type MapPins = Record<string, Point & { at: number }>;

/** 地圖排不下、被收進「另外 N 個」的節點與會議室,以及標記的位置與縮放。 */
export interface BoardMore { ids: string[]; rooms: string[]; x: number; y: number; zoom: number }

/**
 * 節點卡片在縮放 1 時的範圍(相對於節點的座標)。版面計算(board-layout.ts)替一個節點保留左右各 76、上 34、下 64,
 * 卡片與選取角標都畫在這個範圍裡,上下排之間留一點縫。
 */
const CARD: Rect = { x: -74, y: -31, w: 148, h: 91 };
/** 卡片左上的頭像格。 */
const PIC: Rect = { x: -69, y: -26, w: 50, h: 50 };
/** 頭像右側的狀態欄。 */
const COL_X = -11;
/** 名稱與讀數可以用的寬度。 */
const TEXT_W = 138;
/** 名稱放不下時先縮到這個字級,還是放不下才截斷(完整名稱在詳情欄與資訊卡)。 */
const NAME_MIN = 11;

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

/** 名稱:放不下先縮小字級,再截斷。 */
const fitName = (t: Text, full: string): void => {
  t.text = full;
  for (let size = 13; size >= NAME_MIN; size--) { t.style.fontSize = size; if (t.width <= TEXT_W) return; }
  fitText(t, full, TEXT_W);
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

/** 不播動態(「動態效果:關」或系統的「減少動態」):會議室不閃爍、不淡出,節點沒有一次性的動態。 */
const reducedMotion = motionOff;

/** 頭像蓋滿一個方格的貼圖矩陣:等比例縮放,水平置中、垂直略偏上(臉通常在圖的中間偏上)。 */
const avatarMatrix = (tex: Texture, r: Rect) => {
  const k = Math.max(r.w / tex.width, r.h / tex.height);
  return new Matrix(k, 0, 0, k, r.x + (r.w - tex.width * k) / 2, r.y + (r.h - tex.height * k) * 0.42);
};
const usable = (tex: Texture | null) => (tex && tex.width > 1 && tex.height > 1 && !tex.destroyed ? tex : null);

/**
 * 一個節點的圖形:硬邊的方形卡片。左緣色條是後台的顏色;左上是 Q 版頭像(沒有時寫名稱的第一個字);
 * 右上是狀態燈、狀態名稱與 AUTO;下方是名稱與一行狀態讀數(待命時是最近一次回報的重點);最下緣是狀態條(執行中有掃描光帶、待授權是警示條紋)。
 */
/** 一次性動態的長度(毫秒):節點出現、狀態改變、選取、連線長出來。 */
const ENTER_MS = 240, FLASH_MS = 520, PICK_MS = 180, LINK_MS = 320;

/** 頭像右上角的小標誌(角色正在做什麼):方框的範圍。 */
const EMOTE: Rect = { x: -30, y: -29, w: 16, h: 13 };
/** 卡片右上角的「有新回報」標誌。 */
const NOTE: Rect = { x: 50, y: -26, w: 18, h: 13 };
/** 節點的回報:line 是一行重點,fresh 是還沒看過。 */
export interface BoardReport { line: string; fresh: boolean }

class NodeView {
  readonly root = new Container();
  private body = new Graphics();
  /** 頭像格(底、圖、字、外框):整格一起做動作(board-pose.ts),以下緣中央為支點。 */
  private pic = new Container();
  private picBack = new Graphics();
  private picFrame = new Graphics();
  private emote = new Graphics();
  private emoteKey = '';
  private note = new Graphics();
  private act: Act = 'idle';
  private pose: Pose = poseOf('idle', 0, 'off');
  private cheerLeft = 0;
  /** 動作的起點錯開,才不會整排節點同步。 */
  private phase = 0;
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
  /** 一次性的動態:狀態改變時往外擴的框、選取時收攏的角標。 */
  private fx = new Graphics();
  private fxColor = 0;
  /** 各動態還剩多少毫秒。 */
  private flashLeft = 0;
  private pickLeft = 0;
  private enterLeft = ENTER_MS;
  private fxDrawn = false;
  private selected = false;
  private seen = false;
  private tex: Texture | null = null;
  private initial = new Text({ text: '', style: { fontFamily: FONT, fontSize: 24, fontWeight: '700', fill: COLOR.head } });
  private code = new Text({ text: '', style: { fontFamily: FONT, fontSize: 12, fontWeight: '700', fill: COLOR.dim } });
  private name = new Text({ text: '', style: { fontFamily: FONT, fontSize: 13, fontWeight: '600', fill: COLOR.text } });
  private readout = new Text({ text: '', style: { fontFamily: FONT, fontSize: 12, fill: COLOR.dim } });
  private auto = new Text({ text: 'AUTO', style: { fontFamily: MONO, fontSize: 12, fontWeight: '600', fill: MEETING_COLOR.gold } });
  private chief = new Text({ text: '總管', style: { fontFamily: FONT, fontSize: 12, fontWeight: '600', fill: COLOR.chief } });
  /** 沒有截斷的讀數(檢查用)。 */
  private full = '';
  private state: AgentInfo['state'] = 'idle';
  private terminal = false;
  private key = '';
  tx = 0;
  ty = 0;
  /** 由版面設定的縮放。 */
  zoom = 1;
  private subScale = 1;
  placed = false;
  /** 排不下時被收進「另外 N 個」:不畫出來,也點不到。 */
  hidden = false;
  /** 正在參加會議(主持人或參與者):卡片保留但淡化,標示「開會中」(任務清單 2-7)。 */
  inMeeting = false;
  /** 正在被拖動:直接跟著游標,不做滑動動畫。 */
  dragging = false;

  constructor(readonly id: string, onTap: (id: string) => void, onHover: (id: string | null) => void, onDown?: (id: string, e: FederatedPointerEvent) => void) {
    this.initial.anchor.set(0.5, 0.5);
    this.initial.position.set(PIC.x + PIC.w / 2, PIC.y + PIC.h / 2);
    for (const c of id) this.phase = (this.phase * 31 + c.charCodeAt(0)) % 9973;
    this.pic.pivot.set(PIC.x + PIC.w / 2, PIC.y + PIC.h);
    this.pic.position.copyFrom(this.pic.pivot);
    this.pic.addChild(this.picBack, this.avatar, this.initial, this.picFrame);
    this.code.position.set(COL_X + 11, -28);
    this.auto.position.set(COL_X, -11);
    this.chief.position.set(COL_X, 6);
    this.name.position.set(PIC.x, 25);
    this.readout.position.set(PIC.x, 39);
    this.root.addChild(this.body, this.pic, this.emote, this.frame, this.pulse, this.scan, this.code, this.auto, this.chief, this.name, this.readout, this.note, this.veil, this.fx);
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
  /** 畫面上的名稱(檢查有沒有被截斷用)。 */
  get shownName(): string { return this.name.text; }

  /** 目前的動作與姿勢(檢查用)。 */
  get motion(): { act: Act; pose: Pose; fresh: boolean } { return { act: this.act, pose: this.pose, fresh: this.note.visible }; }

  apply(a: AgentInfo, selected: boolean, chief: boolean, report: BoardReport | null): void {
    const key = `${chief}|${a.terminal}|${a.name}|${a.backend}|${backendColorNum(a.backend)}|${a.state}|${a.detail}|${selected}|${a.permissionMode}|${a.parentId}|${this.inMeeting}|${report?.fresh}|${report?.line}`;
    if (key === this.key) return;
    // 第一次畫的節點只淡入,不閃框
    if (this.seen && a.state !== this.state) this.flashLeft = FLASH_MS * (a.state === 'awaiting' ? 2 : 1);
    if (this.seen && selected && !this.selected) this.pickLeft = PICK_MS;
    const act = actOf({ state: a.state, terminal: a.terminal, meeting: this.inMeeting, report: !!report?.fresh });
    // 剛做完而且有新回報:跳兩下。打開地圖時本來就有的回報、被中斷的回合不跳
    if (this.seen && act === 'report' && !a.detail.startsWith('已中斷') && (this.state === 'working' || this.state === 'planning' || this.state === 'awaiting')) this.cheerLeft = CHEER_MS;
    else if (act !== 'report') this.cheerLeft = 0;
    this.act = act;
    this.seen = true;
    this.selected = selected;
    this.fxColor = a.terminal ? COLOR.run : STATE_COLOR[a.state];
    this.key = key;
    this.state = a.state;
    // 終端機模式:主行程把它記成休眠,但其實正在使用
    this.terminal = a.terminal;
    const owner = backendColorNum(a.backend);
    const core = a.terminal ? COLOR.run : STATE_COLOR[a.state];
    const waiting = a.state === 'awaiting', fault = a.state === 'error' || a.state === 'lost';
    const bottom = CARD.y + CARD.h;

    // 卡片底、左緣的後台色條
    this.body.clear().rect(CARD.x, CARD.y, CARD.w, CARD.h).fill({ color: COLOR.card })
      .rect(CARD.x, CARD.y, 3, CARD.h).fill({ color: owner });
    // 頭像格。圖片尺寸不正常(還沒載入完、已被釋放)就當成沒有頭像
    const tex = usable(this.tex);
    this.picBack.clear().rect(PIC.x, PIC.y, PIC.w, PIC.h).fill({ color: COLOR.sink });
    this.avatar.clear();
    if (tex) this.avatar.rect(PIC.x, PIC.y, PIC.w, PIC.h).fill({ texture: tex, textureSpace: 'global', matrix: avatarMatrix(tex, PIC) });
    this.initial.visible = !tex;
    this.initial.text = Array.from(a.name.trim())[0]?.toUpperCase() ?? '?';
    this.initial.style.fill = owner;

    // 外框:平常是一條細線;待授權與異常換成狀態色;選取中加琥珀角標
    this.picFrame.clear().rect(PIC.x + 0.5, PIC.y + 0.5, PIC.w - 1, PIC.h - 1).stroke({ width: 1, color: fault ? core : owner, alpha: fault ? 0.9 : 0.55 });
    this.frame.clear().rect(CARD.x + 0.5, CARD.y + 0.5, CARD.w - 1, CARD.h - 1).stroke({ width: 1, color: waiting || fault ? core : COLOR.line, alpha: waiting || fault ? 0.9 : 0.2 });
    if (selected) {
      this.frame.rect(CARD.x + 0.5, CARD.y + 0.5, CARD.w - 1, CARD.h - 1).stroke({ width: 1, color: COLOR.accent, alpha: 0.9 });
      brackets(this.frame, CARD, 12, 1).stroke({ width: 2.5, color: COLOR.accent });
    }
    // 下緣的狀態條
    const strip: Rect = { x: CARD.x + 3, y: bottom - 3, w: CARD.w - 3, h: 3 };
    if (waiting) hazard(this.frame, { ...strip, y: bottom - 4, h: 4 }, core);
    else if (fault) this.frame.rect(strip.x, strip.y, strip.w, strip.h).fill({ color: core });
    else if (a.state === 'working' || a.state === 'planning') this.frame.rect(strip.x, strip.y, strip.w, strip.h).fill({ color: core, alpha: 0.22 });

    // 狀態燈與狀態名稱;規劃中是空心方塊、休眠是一條橫線,不只靠顏色分辨
    this.pulse.clear();
    if (a.state === 'planning') this.pulse.rect(COL_X + 0.75, -24.25, 6.5, 6.5).stroke({ width: 1.5, color: core });
    else if (a.state === 'sleeping' && !a.terminal) this.pulse.rect(COL_X, -22, 8, 2).fill({ color: core });
    else this.pulse.rect(COL_X, -25, 8, 8).fill({ color: core });
    if (waiting) this.pulse.rect(CARD.x + 1, CARD.y + 1, CARD.w - 2, CARD.h - 2).stroke({ width: 2, color: core, alpha: 0.9 });
    this.code.text = a.terminal ? '終端機' : STATE_LABEL[a.state];
    this.code.style.fill = core;
    this.scan.clear();
    if (a.state === 'working') this.scan.rect(0, strip.y, 26, 3).fill({ color: core });

    this.auto.visible = a.permissionMode === 'auto';
    this.chief.visible = chief;
    // 子代理節點畫得比較小,名稱前加上箭頭
    this.subScale = a.parentId ? 0.78 : 1;
    fitName(this.name, a.parentId ? `↳ ${a.name}` : a.name);
    // 沒在做事時,這一行就是最近一次回報的重點;還沒看過的用亮色並加上標誌
    const told = a.state === 'idle' && idleDetail(a.detail) ? report : null;
    this.full = a.terminal ? '終端機模式' : told?.line || a.detail || STATE_LABEL[a.state];
    this.readout.style.fill = waiting ? COLOR.warnText : fault ? COLOR.bad : told?.fresh ? COLOR.text : COLOR.dim;
    this.note.visible = !!report?.fresh;
    this.note.clear();
    if (report?.fresh) {
      const { x, y, w, h } = NOTE;
      this.note.poly([x, y, x + w, y, x + w, y + h, x + 8, y + h, x + 4, y + h + 4, x + 4, y + h, x, y + h]).fill({ color: MEETING_COLOR.live })
        .rect(x + 4, y + 4, w - 8, 1.5).rect(x + 4, y + 7.5, w - 11, 1.5).fill({ color: COLOR.void });
    }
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

  /** 畫一次性的動態;沒有在播時不重畫。 */
  private drawFx(dt: number, still: boolean): void {
    this.flashLeft = still ? 0 : Math.max(0, this.flashLeft - dt);
    this.pickLeft = still || !this.selected ? 0 : Math.max(0, this.pickLeft - dt);
    if (!this.flashLeft && !this.pickLeft) { if (this.fxDrawn) { this.fx.clear(); this.fxDrawn = false; } return; }
    this.fx.clear();
    this.fxDrawn = true;
    if (this.flashLeft) {
      // 新的待授權連跳兩下
      const left = (this.flashLeft % FLASH_MS || FLASH_MS) / FLASH_MS;
      this.fx.poly(rectPoints(CARD, 2 + 12 * (1 - left * left))).stroke({ width: 2, color: this.fxColor, alpha: 0.9 * left });
    }
    if (this.pickLeft) {
      const left = this.pickLeft / PICK_MS;
      brackets(this.fx, CARD, 12, 1 + 12 * left * left).stroke({ width: 2.5, color: COLOR.accent, alpha: 1 - 0.5 * left });
    }
  }

  /** 頭像右上角的標誌:規劃中是三個點依序亮起,等你處理是驚嘆號,異常是叉。沒有變化時不重畫。 */
  private drawEmote(t: number, still: boolean): void {
    const act = this.act;
    const dots = act === 'planning' ? (still ? 3 : Math.floor(t / 420) % 4) : 0;
    const key = `${act}|${dots}`;
    if (key === this.emoteKey) return;
    this.emoteKey = key;
    const g = this.emote.clear(), { x, y, w, h } = EMOTE, cx = x + w / 2;
    if (act === 'planning') {
      g.rect(x, y, w, h).fill({ color: COLOR.void }).stroke({ width: 1, color: COLOR.run, alpha: 0.8 });
      for (let i = 0; i < 3; i++) g.rect(x + 3 + i * 4, y + 5.5, 2, 2).fill({ color: COLOR.run, alpha: i < dots ? 1 : 0.3 });
    } else if (act === 'awaiting') {
      g.rect(x + 2, y, w - 4, h).fill({ color: COLOR.warn }).rect(cx - 1, y + 2.5, 2, 5).rect(cx - 1, y + 9, 2, 2).fill({ color: COLOR.void });
    } else if (act === 'error' || act === 'lost') {
      g.rect(x + 2, y, w - 4, h).fill({ color: COLOR.bad });
      g.moveTo(cx - 3, y + 3.5).lineTo(cx + 3, y + 9.5).moveTo(cx + 3, y + 3.5).lineTo(cx - 3, y + 9.5).stroke({ width: 2, color: COLOR.void });
    }
  }

  /** 角色的動作。 */
  private drawPose(dt: number, t: number, still: boolean): void {
    this.cheerLeft = still ? 0 : Math.max(0, this.cheerLeft - dt);
    const p = this.pose = poseOf(this.act, t + this.phase, still ? 'off' : motionFull() ? 'full' : 'lite', this.cheerLeft);
    this.pic.position.set(this.pic.pivot.x + p.x, this.pic.pivot.y + p.y);
    this.pic.rotation = p.rot;
    this.pic.scale.set(p.sx, p.sy);
    this.pic.alpha = p.alpha;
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
    let alpha = this.state === 'sleeping' && !this.terminal ? 0.62 : 1;
    // 開會中的節點淡化(約 0.6);待授權與異常照常顯示,不能被淡化蓋掉
    if (this.inMeeting && dimInMeeting(this.state)) alpha *= 0.6;
    this.enterLeft = still ? 0 : Math.max(0, this.enterLeft - dt);
    this.root.alpha = alpha * (1 - 0.65 * (this.enterLeft / ENTER_MS) ** 2);
    this.drawFx(dt, still);
    this.drawPose(dt, t, still);
    this.drawEmote(t + this.phase, still);
    this.pulse.alpha = still ? 1 : this.state === 'planning' ? 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(t / 420)) : this.state === 'awaiting' ? 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(t / 220)) : 1;
    // 執行中:光帶在下緣來回掃描;減少動態時停在左端
    if (this.state === 'working') this.scan.x = CARD.x + 3 + (still ? 0 : (0.5 - 0.5 * Math.cos(t / 520)) * (CARD.w - 3 - 26));
  }
}

/** 會議室的與會節點(主持人在最前面),畫成卡片右側的小方塊。 */
export interface RoomMember { id: string; name: string; color: number; host: boolean }

/**
 * 會議室虛擬節點(任務清單 2-7):一場進行中的會議。不是 agent,只能點開旁聽,不能派工、改設定或刪除。
 * 外型和一般節點分得開:暗金外框加鋼青內框的雙層卡片、右上「會議」與綠燈、
 * 右側一組與會節點的小方塊(主持人暗金、其他人後台色);名稱是會議主題,狀態文字是「第 N/M 輪 · 發言者」。
 */
class RoomView {
  readonly root = new Container();
  private body = new Graphics();
  private avatar = new Graphics();
  private frame = new Graphics();
  private dot = new Graphics();
  private badge = new Text({ text: '會議', style: { fontFamily: FONT, fontSize: 12, fontWeight: '700', fill: MEETING_COLOR.goldText } });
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
    // 與會節點:每列五個小方塊,最多兩列(主持人在最前面)
    members.slice(0, 10).forEach((x, i) => {
      this.frame.rect(COL_X + (i % 5) * 13, -8 + Math.floor(i / 5) * 13, 10, 10).fill({ color: x.host ? MEETING_COLOR.gold : x.color });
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

/** 地圖排不下時最後一格的「另外 N 個」:外型和節點一樣大,按下去列出被收起來的節點。 */
class MoreView {
  readonly root = new Container();
  private card = new Graphics();
  private num = new Text({ text: '', style: { fontFamily: MONO, fontSize: 22, fontWeight: '700', fill: COLOR.text } });
  private label = new Text({ text: '', style: { fontFamily: FONT, fontSize: 13, fontWeight: '600', fill: COLOR.text } });
  private hint = new Text({ text: '點一下列出', style: { fontFamily: FONT, fontSize: 12, fill: COLOR.dim } });
  private key = '';
  count = 0;
  zoom = 1;

  constructor(onTap: () => void) {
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

  set(count: number, x: number, y: number, zoom: number, open: boolean): void {
    this.count = count;
    this.zoom = zoom;
    this.root.visible = count > 0;
    if (!count) return;
    this.root.position.set(x, y);
    this.root.scale.set(zoom);
    const key = `${count}|${open}`;
    if (key === this.key) return;
    this.key = key;
    this.num.position.set(0, -2);
    const box = CARD;
    this.root.hitArea = new Rectangle(box.x, box.y, box.w, box.h);
    // 疊起來的兩張卡片(後面那張露出右上兩邊),表示後面還有節點
    this.card.clear().rect(box.x + 5.5, box.y + 0.5, box.w - 6, box.h - 6).stroke({ width: 1, color: COLOR.edge, alpha: 0.45 })
      .rect(box.x, box.y + 5, box.w - 5, box.h - 5).fill({ color: COLOR.card }).rect(box.x + 0.5, box.y + 5.5, box.w - 6, box.h - 6).stroke({ width: 1, color: COLOR.edge, alpha: 0.8 });
    if (open) brackets(this.card, { x: box.x, y: box.y + 5, w: box.w - 5, h: box.h - 5 }, 12).stroke({ width: 2.5, color: COLOR.accent });
    this.num.text = `+${count}`;
    this.label.text = `另外 ${count} 個`;
  }
}

/** 「指定總管」空位在版面裡的代號。 */
const ADD_CHIEF = '+chief';
/** 排不下時先留誰:選取中 → 總管 → 會議室 → 等你處理 → 進行中 → 其他 → 子代理。 */
const rankOf = (a: AgentInfo): number => (a.state === 'awaiting' || a.state === 'error' || a.state === 'lost' ? 3 : a.parentId ? 6 : a.state === 'planning' || a.state === 'working' ? 4 : 5);

/** 地圖:節點自由分布、可以拖到任何位置,以連線表示進行中的派工與會議(版面計算見 board-layout.ts)。 */
export class BoardScene {
  private app = new Application();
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
  private plan: MapPlan | null = null;
  private planKey = '';
  /** 下一格直接到定位(視窗大小改變時不做動畫)。 */
  /** 各連線出現的時間:新的連線從呼叫的一方長到目標。 */
  private linkBorn = new Map<string, number>();
  private snap = true;
  private more = new MoreView(() => this.toggleMore());
  private hiddenIds: string[] = [];
  /** 排不下而收進「另外 N 個」的會議室(清單裡可以點開)。 */
  private hiddenRooms: string[] = [];
  /** 「另外 N 個」的清單有沒有打開。 */
  private moreOpen = false;
  private moreKey = '';
  private agents: AgentInfo[] = [];
  private reports: Record<string, BoardReport> = {};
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
  /** 總管節點;沒有指定時最上方顯示「+」卡片。 */
  private chiefId: string | null = null;
  private addChief = new Container();
  private addChiefZoom = 1;
  private addChiefHover = false;
  /** 節點的排列順序(白板 #180,最上層節點的 id;src/shared/node-order.ts):沒拖過的節點照它自動排。 */
  private order: string[] = [];
  /** 使用者拖過的節點放在哪裡。 */
  private pins: MapPins = {};
  /** 拖動中的節點:按下的位置、節點中心和游標的差距、是否已經超過門檻開始拖。 */
  private drag: { id: string; sx: number; sy: number; dx: number; dy: number; active: boolean } | null = null;
  /** 剛拖完:放開時接著發生的點擊(選取節點、點空白處)不算。 */
  private suppressTap = false;
  /** 送去存、還沒收到主行程推送回來的順序(依送出先後)。連續改兩次時,第一次的推送不會把畫面暫時改回去。 */
  private sent: string[][] = [];

  constructor(private onSelect: (id: string | null) => void, private onHover: (hover: { id: string; x: number; y: number } | null) => void = () => {}, private onAddChief: () => void = () => {}, private onMore: (more: BoardMore | null) => void = () => {}, private onRoom: (meetingId: string) => void = () => {}, private onReorder: (ids: string[]) => void = () => {}, private onPin: (id: string, at: Point) => void = () => {}) {}

  /** 沒有總管時最上方的「+」卡片:按下去開啟新增(或指定)總管節點。 */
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
    this.buildAddChief();
    this.linkLayer.eventMode = 'none';
    this.linkTop.eventMode = 'none';
    this.app.stage.addChild(this.linkLayer, this.addChief, this.more.root, this.nodeLayer, this.linkTop);
    this.app.stage.eventMode = 'static';
    this.app.stage.on('pointertap', () => { if (this.suppressTap) return; this.closeMore(); this.onSelect(null); });
    // 拖動節點:按下時由節點開始,移動、放開、按 Esc、視窗失去焦點都在這裡處理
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
      this.drawLinks();
      this.checkHover();
    });
    this.ready = true;
    this.layout();
    // 自我檢查用:回報各節點在畫面上的位置(被收進「另外 N 個」的節點不在 positions 裡,列在 hidden)與「另外 N 個」標記的位置
    (window as unknown as Record<string, unknown>).__nexusBoard = {
      positions: () => [...this.nodes.values()].filter(n => !n.hidden).map(n => ({ id: n.id, x: n.root.x, y: n.root.y, scale: n.root.scale.x, name: n.shownName })),
      // 各節點的角色正在做的動作、姿勢、狀態列文字與有沒有新回報的標誌
      motion: () => [...this.nodes.values()].filter(n => !n.hidden).map(n => ({ id: n.id, label: n.label, ...n.motion })),
      avatars: () => [...this.avatars].map(([c, t]) => [c, t !== null]),
      chiefPlus: () => ({ x: this.addChief.x, y: this.addChief.y, visible: this.addChief.visible, scale: this.addChiefZoom }),
      size: () => ({ w: this.app.screen.width, h: this.app.screen.height }),
      hidden: () => ({ ids: this.hiddenIds, rooms: this.hiddenRooms }),
      more: () => (this.more.root.visible ? { x: this.more.root.x, y: this.more.root.y, scale: this.more.zoom, count: this.more.count } : null),
      // 目前畫出的協作連線與端點(節點的畫面座標,被收進「另外 N 個」的端點改用標記的位置)
      links: () => this.resolveLinks(),
      total: () => this.nodes.size,
      // 節點都滑到定位了嗎
      settled: () => [...this.nodes.values(), ...this.rooms.values()].every(n => n.hidden || (n.placed && Math.abs(n.root.x - n.tx) < 0.5 && Math.abs(n.root.y - n.ty) < 0.5 && Math.abs(n.root.scale.x - n.scale) < 0.005)),
      openMore: () => this.toggleMore(),
      // 會議室虛擬節點(不含散會後淡出中的):位置、用了誰的頭像、輪次與發言者、與會節點
      rooms: () => [...this.rooms.values()].map(r => ({
        id: r.id, hostId: r.meeting.hostId, avatarOf: r.avatarOf, x: r.root.x, y: r.root.y, scale: r.root.scale.x, visible: r.root.visible && !r.hidden,
        round: r.meeting.round, rounds: r.meeting.rounds, speakerId: r.meeting.speakerId, members: r.members.map(m => m.id), selected: r.selected, ...r.label,
      })),
      // 開會中而淡化的節點
      inMeeting: () => [...this.nodes.values()].filter(n => n.inMeeting).map(n => ({ id: n.id, alpha: n.root.alpha, label: n.label, state: n.current, dimmed: dimInMeeting(n.current) })),
      // 開會中的節點在各狀態下要不要淡化(判斷規則本身)
      dimInMeeting: (state: AgentState) => dimInMeeting(state),
      // 和在面板上點會議室相同
      tapRoom: (id: string) => { if (!this.rooms.has(id)) return false; this.onRoom(id); return true; },
      // 目前的最上層節點順序、拖動中的節點
      order: () => topOrder(this.agents, this.order),
      dragging: () => (this.drag ? { id: this.drag.id, active: this.drag.active } : null),
      pins: () => this.pins,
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
    for (const id of this.linkBorn.keys()) if (!links.some(l => l.id === id)) this.linkBorn.delete(id);
    for (const l of links) if (!this.linkBorn.has(l.id)) this.linkBorn.set(l.id, this.time);
  }

  /** 節點在面板上的連線端點:看得到就是節點中心,被收進「另外 N 個」就是那個標記;都沒有時為 null。 */
  private endpointOf(id: string): { x: number; y: number; box: Rect; badge: boolean } | null {
    const at = (c: Container, r: Rect): Rect => ({ x: c.x + r.x * c.scale.x, y: c.y + r.y * c.scale.y, w: r.w * c.scale.x, h: r.h * c.scale.y });
    const v = this.nodes.get(id);
    if (v && !v.hidden && v.root.visible) return { x: v.root.x, y: v.root.y, box: at(v.root, CARD), badge: false };
    const m = this.more;
    if (m.root.visible && this.hiddenIds.includes(id)) return { x: m.root.x, y: m.root.y, box: at(m.root, CARD), badge: true };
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
      const grown = reducedMotion() ? 1 : Math.min(1, (this.time - (this.linkBorn.get(l.id) ?? 0)) / LINK_MS);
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
        t1 = t0 + (t1 - t0) * (1 - (1 - grown) ** 3);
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
    if (this.ready) delete (window as unknown as Record<string, unknown>).__nexusBoard;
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
    for (const a of agents) this.nodes.get(a.id)!.apply(a, a.id === selectedId, a.id === chiefId, this.reports[a.id] ?? null);
    this.place();
  }

  /** 各節點的回報(一行重點與看過了沒有)。 */
  setReports(reports: Record<string, BoardReport>): void {
    this.reports = reports;
    if (this.ready) for (const a of this.agents) this.nodes.get(a.id)?.apply(a, a.id === this.selectedId, a.id === this.chiefId, reports[a.id] ?? null);
  }

  /**
   * 設定節點的排列順序。主行程推送的順序如果是較早送出、已經被後來的取代的,略過(畫面維持最新的);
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

  /** 使用者拖過的節點位置(存在這個畫面,由外面保管)。 */
  setPins(pins: MapPins): void {
    this.pins = pins;
    if (this.ready) this.place();
  }

  // ---- 拖動節點 ----

  /** 按下最上層節點(左鍵或觸控):先記下來,移動超過門檻才算開始拖。 */
  private startDrag(id: string, e: FederatedPointerEvent): void {
    this.suppressTap = false;
    // 還沒開始拖的舊記錄(放開的事件遺失,例如 pointercancel)直接換掉,不讓它卡住
    if (this.drag && !this.drag.active) this.drag = null;
    if (this.drag || e.button !== 0) return;
    const a = this.agents.find(x => x.id === id);
    const view = this.nodes.get(id);
    if (!a || a.parentId || !view || view.hidden) return;
    this.drag = { id, sx: e.global.x, sy: e.global.y, dx: view.root.x - e.global.x, dy: view.root.y - e.global.y, active: false };
  }

  private dragMove(e: FederatedPointerEvent): void {
    const d = this.drag;
    if (!d) return;
    // 滑鼠按鍵已經放開(放開的事件沒收到):取消
    if (e.pointerType === 'mouse' && e.buttons === 0) { this.endDrag(false); return; }
    const view = this.nodes.get(d.id);
    if (!view) { this.endDrag(false); return; }
    if (!d.active) {
      if (Math.hypot(e.global.x - d.sx, e.global.y - d.sy) < DRAG_THRESHOLD) return;
      d.active = true;
      view.dragging = true;
      // 拖動中的節點畫在最上層
      this.nodeLayer.addChild(view.root);
      this.setHover(null);
      this.closeMore();
      // 游標一直在被拖的節點上:改它自己的游標樣式(Pixi 會依滑過的物件設定游標)
      view.root.cursor = 'grabbing';
      // 其他面板靠這個標記知道正在拖曳(Esc 只取消拖曳)
      this.app.canvas.classList.add('dragging');
    }
    const { width: w, height: h } = this.app.screen;
    view.tx = Math.max(0, Math.min(w, e.global.x + d.dx));
    view.ty = Math.max(0, Math.min(h, e.global.y + d.dy));
  }

  /** 放開(commit)或取消拖動。放開就把位置交給外面記住;擋到的節點由版面計算讓開。 */
  private endDrag(commit: boolean): void {
    const d = this.drag;
    if (!d) return;
    const view = this.nodes.get(d.id);
    const at = view ? { x: view.tx / this.app.screen.width, y: view.ty / this.app.screen.height } : null;
    this.clearDrag();
    if (!d.active) return;
    if (commit && at) this.onPin(d.id, at);
    if (this.ready) this.place();
    // 游標還停在節點上:資訊卡照常出現(移開時 checkHover 會收起來)
    if (this.ready && this.nodes.has(d.id)) this.setHover(d.id);
  }

  /** 結束拖動的狀態:節點回到版面算出的位置、游標還原;已經開始拖的,接著發生的點擊不算。 */
  private clearDrag(): void {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    this.app.canvas.classList.remove('dragging');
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

  /** 打開或關掉「另外 N 個」清單。 */
  private toggleMore(): void {
    this.moreOpen = !this.moreOpen && this.hiddenIds.length + this.hiddenRooms.length > 0;
    this.place();
  }

  /** 關掉「另外 N 個」清單(點了面板空白處、選了節點、按 Esc)。 */
  closeMore(): void {
    if (!this.moreOpen) return;
    this.moreOpen = false;
    if (this.ready) this.place();
  }

  /** 把「另外 N 個」清單的內容通知外面;內容沒變就不重複通知。 */
  private emitMore(): void {
    if (!this.hiddenIds.length && !this.hiddenRooms.length) this.moreOpen = false;
    const more: BoardMore | null = this.moreOpen ? { ids: this.hiddenIds, rooms: this.hiddenRooms, x: this.more.root.x, y: this.more.root.y, zoom: this.more.zoom } : null;
    const key = more ? JSON.stringify(more) : '';
    if (key === this.moreKey) return;
    this.moreKey = key;
    this.onMore(more);
  }

  /** 面板大小改變:節點直接到新位置(不做動畫)。 */
  private layout(): void {
    this.app.stage.hitArea = this.app.screen;
    this.snap = true;
    this.place();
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

  /** 排出每個節點、會議室與「指定總管」的位置;排不下的收進「另外 N 個」。 */
  private place(): void {
    const { width: w, height: h } = this.app.screen;
    if (w < 80 || h < 60) return;
    const chief = this.agents.find(a => a.id === this.chiefId && !a.parentId);
    // 依使用者排的順序(沒排過的依建立時間),子節點排在呼叫它的節點後面;會議室緊接在總管後面
    const rest = orderAgents(this.agents, this.order).filter(a => a !== chief);
    const pick = (a: AgentInfo): MapItem => ({ id: a.id, rank: a.id === this.selectedId || a.id === this.drag?.id ? 0 : a === chief ? 1 : rankOf(a), ...(this.pins[a.id] && !a.parentId ? { pin: this.pins[a.id] } : {}) });
    const items: MapItem[] = [
      // 有總管但不在地圖上(休眠中):不顯示「指定總管」,免得誤換掉
      ...(chief ? [{ ...pick(chief), top: true }] : this.chiefId ? [] : [{ id: ADD_CHIEF, rank: 1, top: true }]),
      ...[...this.rooms.keys()].map(id => ({ id, rank: 2 })),
      ...rest.map(pick),
    ];
    // 節點的文字或狀態更新時大多不影響版面:內容一樣就沿用上次算好的
    const key = JSON.stringify([w, h, items]);
    if (key !== this.planKey || !this.plan) { this.planKey = key; this.plan = planMap(w, h, items); }
    const plan = this.plan;
    const plus = plan.spots.get(ADD_CHIEF);
    this.addChief.visible = !!plus;
    this.addChiefZoom = plan.zoom;
    if (plus) { this.addChief.position.set(plus.x, plus.y); this.addChief.scale.set(plan.zoom * (this.addChiefHover ? 1.03 : 1)); }
    for (const view of [...this.nodes.values(), ...this.rooms.values()]) {
      const p = plan.spots.get(view.id);
      // 拖動中的節點跟著游標
      if (view instanceof NodeView && view.dragging) { view.hidden = false; continue; }
      view.hidden = !p;
      view.zoom = plan.zoom;
      if (p) { view.tx = p.x; view.ty = p.y; }
      if (this.snap) view.placed = false;
    }
    this.snap = false;
    this.hiddenIds = plan.hidden.filter(id => this.nodes.has(id));
    this.hiddenRooms = plan.hidden.filter(id => this.rooms.has(id));
    this.more.set(plan.more ? this.hiddenIds.length + this.hiddenRooms.length : 0, plan.more?.x ?? 0, plan.more?.y ?? 0, plan.zoom, this.moreOpen);
    this.emitMore();
  }
}
