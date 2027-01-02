/**
 * git 歷史視窗(#247)的分支樹:把排好順序(子提交一定在父提交前面,例如 git log --date-order)的提交排進一條條線道。
 * 純函式,不讀 git。每一列分成上下兩半:上半是從上一列接進來的線,下半是接往下一列(父提交)的線。
 * 線道不重新壓縮(穿過的線一律直直往下),空出來的線道給之後新出現的分支重用。
 * 父提交還沒載入(分頁的最後一頁)時,線會一路延伸到最底下,載入下一頁後再接上;前面已排好的列不會變。
 */

/** 一條線段:從 (from 線道, fromY) 到 (to 線道, toY);Y 是列高的比例,0 是上緣、0.5 是提交的點、1 是下緣。 */
export interface GraphLine { from: number; fromY: 0 | 0.5 | 1; to: number; toY: 0 | 0.5 | 1; color: number }
/** 一列:提交在第幾條線道、點的顏色編號,以及這一列要畫的線段。 */
export interface GraphRow { lane: number; color: number; lines: GraphLine[] }
export interface GraphLayout { rows: GraphRow[]; /** 最多同時用到幾條線道(畫面寬度)。 */ lanes: number }

type Lane = { hash: string; color: number } | null;

/** 第一個空的線道(skip 那一條除外);沒有就接在最後面。 */
function freeLane(lanes: Lane[], skip: number): number {
  for (let i = 0; i < lanes.length; i++) if (!lanes[i] && i !== skip) return i;
  return lanes.length === skip ? skip + 1 : lanes.length;
}

export function layoutGraph(commits: ReadonlyArray<{ hash: string; parents: readonly string[] }>): GraphLayout {
  /** 每條線道正在等的下一個提交(它的雜湊)與線的顏色。 */
  const lanes: Lane[] = [];
  const rows: GraphRow[] = [];
  let nextColor = 0;
  let width = 0;
  for (const c of commits) {
    const lines: GraphLine[] = [];
    const incoming: number[] = [];
    lanes.forEach((l, i) => { if (l?.hash === c.hash) incoming.push(i); });
    // 有線在等這個提交:放在最左邊那條;沒有(分支的最新提交):放進空的線道
    const lane = incoming.length ? incoming[0] : freeLane(lanes, -1);
    const color = incoming.length ? lanes[lane]!.color : nextColor++;
    // 上半:等這個提交的線都收進來(不只一條時就是分岔點)
    for (const j of incoming) lines.push({ from: j, fromY: 0, to: lane, toY: 0.5, color: lanes[j]!.color });
    // 穿過這一列的其他線
    lanes.forEach((l, k) => { if (l && l.hash !== c.hash) lines.push({ from: k, fromY: 0, to: k, toY: 1, color: l.color }); });
    for (const j of incoming) lanes[j] = null;
    // 下半:接往父提交。第一個父提交沿用這條線道;合併的其他父提交接到已經在等它的線道,或開一條新的
    const seen = new Set<string>();
    c.parents.forEach((p, n) => {
      if (seen.has(p)) return;
      seen.add(p);
      if (n === 0) {
        lanes[lane] = { hash: p, color };
        lines.push({ from: lane, fromY: 0.5, to: lane, toY: 1, color });
        return;
      }
      const k = lanes.findIndex(l => l?.hash === p);
      if (k >= 0) { lines.push({ from: lane, fromY: 0.5, to: k, toY: 1, color: lanes[k]!.color }); return; }
      const m = freeLane(lanes, lane);
      const col = nextColor++;
      lanes[m] = { hash: p, color: col };
      lines.push({ from: lane, fromY: 0.5, to: m, toY: 1, color: col });
    });
    // 中間沒用到的位置補成 null(lanes[m] 可能跳過幾格)
    for (let i = 0; i < lanes.length; i++) if (lanes[i] === undefined) lanes[i] = null;
    width = Math.max(width, lane + 1, lanes.length);
    while (lanes.length && !lanes[lanes.length - 1]) lanes.pop();
    rows.push({ lane, color, lines });
  }
  return { rows, lanes: width };
}
