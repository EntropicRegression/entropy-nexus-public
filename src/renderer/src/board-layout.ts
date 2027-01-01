// 作戰地圖的版面計算(純函式,不碰 PixiJS;tests/board-layout.test.mjs 直接載入這個檔案驗證)。
//
// 地圖沒有區塊:節點自由分布在整個面板上。
// - 沒有拖過的節點自動排開:總管單獨在最上方,其他節點分成數列、各列置中錯開,間距隨空間放大。
// - 使用者拖過的節點留在放下的位置(記成面板寬高的比例,面板大小改變時跟著縮放);擋到別人時,較早放的與自動排的讓到最近的空位。
// - 排得下就不縮小;排不下時一起縮到 MIN_ZOOM,再排不下就依重要性收進「另外 N 個」。任何時候節點都不重疊、不超出面板。

export interface Rect { x: number; y: number; w: number; h: number }
export interface Point { x: number; y: number }

/** 一個節點在縮放 1 時佔的範圍(相對於節點的座標):左右各 76,上 34,下 64(卡片與選取角標都在裡面)。 */
export const NODE_HALF_W = 76;
export const NODE_TOP = 34;
export const NODE_BOTTOM = 64;
/** 一格的大小:節點的範圍再加上間距。 */
export const CELL_W = 160;
export const CELL_H = 104;
const CELL_TOP = NODE_TOP + 3;
/** 節點最小縮到 65%,再小名字就讀不出來了。 */
export const MIN_ZOOM = 0.65;
const ZOOM_STEPS = 20;
const MIN_STEP = Math.round(MIN_ZOOM * ZOOM_STEPS);
/** 節點到面板邊緣的距離。 */
const PAD = 6;
/** 空間很多時,格與格之間最多拉開到幾倍(再開就散了)。 */
const SPREAD_X = 1.7;
const SPREAD_Y = 1.75;

export interface MapItem {
  id: string;
  /** 排不下時先留誰:數字小的優先顯示,一樣就照清單的順序。 */
  rank: number;
  /** 總管(或「指定總管」的空位):單獨排在最上方。 */
  top?: boolean;
  /** 使用者放的位置(節點座標佔面板寬高的比例)與放下的先後(大的是後放的)。 */
  pin?: Point & { at: number };
}

export interface MapPlan {
  zoom: number;
  spots: Map<string, Point>;
  /** 收進「另外 N 個」的項目(照清單的順序)與標記的位置。 */
  hidden: string[];
  more: Point | null;
}

const fitAt = (w: number, h: number, zoom: number) => ({
  cols: Math.max(0, Math.floor((w - PAD * 2) / (CELL_W * zoom) + 1e-9)),
  rows: Math.max(0, Math.floor((h - PAD * 2) / (CELL_H * zoom) + 1e-9)),
});

/** 把 n 格分成數列時的最佳列數:讓左右與上下的間距比例最大。排不下回傳 null。 */
function pickRows(n: number, cols: number, rows: number, w: number, h: number, zoom: number): { rows: number; score: number } | null {
  let best: { rows: number; score: number } | null = null;
  for (let r = 1; r <= Math.min(rows, n); r++) {
    const c = Math.ceil(n / r);
    if (c > cols) continue;
    const score = Math.min(SPREAD_X, w / c / (CELL_W * zoom), h / r / (CELL_H * zoom));
    if (!best || score > best.score + 1e-9) best = { rows: r, score };
  }
  return best;
}

/** 自動排列的格位(節點座標)。top:第一格單獨放在最上方(空間不夠時和大家排在一起)。 */
function autoSpots(n: number, top: boolean, w: number, h: number, zoom: number): Point[] {
  const { cols, rows } = fitAt(w, h, zoom);
  const iw = w - PAD * 2, ih = h - PAD * 2;
  const lines: number[] = [];
  const split = (count: number, r: number) => { for (let i = 0; i < r; i++) lines.push(Math.floor(count / r) + (i < count % r ? 1 : 0)); };
  const rest = top && n > 1 && rows > 1 ? pickRows(n - 1, cols, rows - 1, iw, (ih * (rows - 1)) / rows, zoom) : null;
  if (rest) { lines.push(1); split(n - 1, rest.rows); } else split(n, pickRows(n, cols, rows, iw, ih, zoom)?.rows ?? 1);
  const pitchY = Math.min(ih / lines.length, CELL_H * zoom * SPREAD_Y);
  const pitchX = Math.min(iw / Math.max(...lines), CELL_W * zoom * SPREAD_X);
  const y0 = (h - pitchY * lines.length) / 2 + (pitchY - CELL_H * zoom) / 2 + CELL_TOP * zoom;
  return lines.flatMap((c, i) => Array.from({ length: c }, (_, k) => ({ x: w / 2 + (k - (c - 1) / 2) * pitchX, y: y0 + i * pitchY })));
}

/** 離 want 最近、不和已放好的重疊、在面板裡的位置;沒有空位回傳 null。 */
function nearestFree(want: Point, placed: readonly Point[], w: number, h: number, zoom: number): Point | null {
  const cw = CELL_W * zoom, ch = CELL_H * zoom;
  const x0 = PAD + cw / 2, x1 = w - PAD - cw / 2, y0 = PAD + CELL_TOP * zoom, y1 = h - PAD - ch + CELL_TOP * zoom;
  if (x1 < x0 - 1e-6 || y1 < y0 - 1e-6) return null;
  const t = { x: Math.max(x0, Math.min(x1, want.x)), y: Math.max(y0, Math.min(y1, want.y)) };
  const free = (x: number, y: number) => placed.every(p => Math.abs(p.x - x) >= cw - 1e-6 || Math.abs(p.y - y) >= ch - 1e-6);
  if (free(t.x, t.y)) return t;
  // 最近的空位一定貼著某個已放好的節點或面板邊緣,只要檢查這些線的交點
  const near = (vs: number[], a: number, b: number, c: number) => [...new Set(vs.filter(v => v >= a - 1e-6 && v <= b + 1e-6))].sort((p, q) => Math.abs(p - c) - Math.abs(q - c));
  const xs = near([t.x, x0, x1, ...placed.flatMap(p => [p.x - cw, p.x + cw])], x0, x1, t.x);
  const ys = near([t.y, y0, y1, ...placed.flatMap(p => [p.y - ch, p.y + ch])], y0, y1, t.y);
  let best: Point | null = null, dist = Infinity;
  for (const x of xs) {
    if (Math.abs(x - t.x) >= dist) break;
    for (const y of ys) {
      const d = Math.hypot(x - t.x, y - t.y);
      if (d >= dist) break;
      if (free(x, y)) { best = { x, y }; dist = d; break; }
    }
  }
  return best;
}

/** 依面板大小算出每個節點的位置與縮放,以及要收起來的節點。items 依顯示的先後排列。 */
export function planMap(w: number, h: number, items: readonly MapItem[]): MapPlan {
  let zoom = MIN_ZOOM;
  for (let k = ZOOM_STEPS; k >= MIN_STEP; k--) {
    const f = fitAt(w, h, k / ZOOM_STEPS);
    if (f.cols * f.rows >= items.length) { zoom = k / ZOOM_STEPS; break; }
  }
  let cap = fitAt(w, h, zoom).cols * fitAt(w, h, zoom).rows;
  // 連一格都放不下(面板小到不合理):再縮一點,至少放得下一格
  if (!cap) { zoom = Math.max(0.3, Math.min(MIN_ZOOM, (w - PAD * 2) / CELL_W, (h - PAD * 2) / CELL_H)); cap = 1; }
  const over = items.length > cap;
  const keep = new Set((over ? items.map((x, i) => ({ x, i })).sort((a, b) => a.x.rank - b.x.rank || a.i - b.i).slice(0, cap - 1).map(e => e.x) : items).map(x => x.id));
  const shown = items.filter(x => keep.has(x.id));
  const hidden = items.filter(x => !keep.has(x.id)).map(x => x.id);
  // 總管排第一格;「另外 N 個」佔最後一格
  const line = [...shown.filter(x => x.top), ...shown.filter(x => !x.top)];
  const n = line.length + (over ? 1 : 0);
  const auto = (z: number) => autoSpots(n, !!line[0]?.top, w, h, z);
  const pins = line.filter(x => x.pin).sort((a, b) => b.pin!.at - a.pin!.at);
  // 有拖過的節點時,剩下的空間可能太零碎:先照目前的縮放排,不行再縮小;最小縮放還是不行就暫時全部自動排
  for (let k = Math.round(zoom * ZOOM_STEPS); pins.length && k >= MIN_STEP; k--) {
    const z = k / ZOOM_STEPS;
    const slots = auto(z);
    const spots = new Map<string, Point>();
    const placed: Point[] = [];
    const put = (want: Point): Point | null => { const p = nearestFree(want, placed, w, h, z); if (p) placed.push(p); return p; };
    let ok = true;
    for (const x of pins) { const p = put({ x: x.pin!.x * w, y: x.pin!.y * h }); if (p) spots.set(x.id, p); else ok = false; }
    line.forEach((x, i) => { if (!ok || x.pin) return; const p = put(slots[i]); if (p) spots.set(x.id, p); else ok = false; });
    const more = ok && over ? put(slots[n - 1]) : null;
    if (ok && (!over || more)) return { zoom: z, spots, hidden, more };
  }
  const slots = auto(zoom);
  return { zoom, spots: new Map(line.map((x, i) => [x.id, slots[i]])), hidden, more: over ? slots[n - 1] : null };
}
