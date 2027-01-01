// 驗收:作戰地圖的版面計算(純函式):節點不重疊、不超出面板、數量對得上;拖過的節點留在原位;排不下時依重要性收進「另外 N 個」。
// 用法:在 app 資料夾執行 node tests/board-layout.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { planMap, MIN_ZOOM, NODE_HALF_W, NODE_TOP, NODE_BOTTOM } from '../src/renderer/src/board-layout.ts';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };
const nodes = (n, extra = () => ({})) => Array.from({ length: n }, (_, i) => ({ id: `n${i}`, rank: 5, ...extra(i) }));
const chief = { id: 'chief', rank: 1, top: true };

/** 檢查一份版面,回傳它。 */
function check(w, h, items, label) {
  const p = planMap(w, h, items);
  assert.equal(p.spots.size + p.hidden.length, items.length, `${label}:顯示加收起來的數量不等於全部`);
  assert.equal(p.hidden.length > 0, p.more !== null, `${label}:有收起來的才有「另外 N 個」`);
  assert.ok(p.zoom >= MIN_ZOOM - 1e-9 && p.zoom <= 1, `${label}:縮放 ${p.zoom} 超出範圍`);
  const cells = [...p.spots.values(), ...(p.more ? [p.more] : [])];
  const s = p.zoom;
  cells.forEach((c, i) => {
    assert.ok(c.x - NODE_HALF_W * s >= 0 && c.x + NODE_HALF_W * s <= w && c.y - NODE_TOP * s >= 0 && c.y + NODE_BOTTOM * s <= h, `${label}:第 ${i} 格超出面板 ${JSON.stringify({ c, s, w, h })}`);
    cells.slice(0, i).forEach(o => assert.ok(Math.abs(o.x - c.x) >= NODE_HALF_W * 2 * s || Math.abs(o.y - c.y) >= (NODE_TOP + NODE_BOTTOM) * s, `${label}:第 ${i} 格和別格重疊`));
  });
  return p;
}
const SIZES = [[1100, 760], [780, 560], [840, 500], [584, 400], [460, 400], [1360, 300], [840, 200], [584, 144]];
let seed = 12345;
const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };

test('沒有節點、只有一個節點', () => {
  assert.equal(check(1100, 760, [], '空').spots.size, 0);
  const p = check(1100, 760, nodes(1), '一個');
  assert.equal(p.zoom, 1);
  assert.equal(p.spots.get('n0').x, 550);
});

test('總管單獨在最上方、水平置中', () => {
  const p = check(1100, 760, [chief, ...nodes(6)], '總管');
  const c = p.spots.get('chief');
  assert.equal(c.x, 550);
  for (let i = 0; i < 6; i++) assert.ok(p.spots.get(`n${i}`).y > c.y + 90);
});

test('18 個節點在一般視窗:全部顯示、不縮小', () => {
  const p = check(1100, 760, [chief, ...nodes(17)], '18 個');
  assert.equal(p.hidden.length, 0);
  assert.equal(p.zoom, 1);
});

test('各種面板大小與數量都合法', () => {
  for (const [w, h] of SIZES) for (let n = 0; n <= 45; n++) check(w, h, [chief, ...nodes(n)], `${w}×${h} ${n} 個`);
});

test('排不下時依重要性留下:選取、總管、會議室與要處理的先留', () => {
  const items = [chief, ...nodes(20, i => (i === 19 ? { rank: 0 } : i === 12 ? { rank: 3 } : {}))];
  const p = check(584, 144, items, '很矮');
  assert.ok(p.hidden.length > 0);
  for (const id of ['n19', 'chief', 'n12']) assert.ok(p.spots.has(id), `${id} 被收起來`);
  assert.ok(check(460, 144, items, '更窄').spots.has('n19'));
});

test('拖過的節點留在放下的位置,面板大小改變時照比例;其他節點的位置不變', () => {
  const items = nodes(6);
  const before = check(1100, 760, items, '拖之前');
  const pinned = items.map(x => (x.id === 'n5' ? { ...x, pin: { x: 0.9, y: 0.9, at: 1 } } : x));
  const p = check(1100, 760, pinned, '拖到右下');
  assert.ok(Math.abs(p.spots.get('n5').x - 990) < 1 && Math.abs(p.spots.get('n5').y - 684) < 1, JSON.stringify(p.spots.get('n5')));
  for (let i = 0; i < 5; i++) assert.deepEqual(p.spots.get(`n${i}`), before.spots.get(`n${i}`));
  const q = check(1360, 820, pinned, '放大');
  assert.ok(Math.abs(q.spots.get('n5').x - 1224) < 1);
});

test('放在別的節點上:後放的留在原位,先放的讓開', () => {
  const at = { x: 0.5, y: 0.5 };
  const p = check(1100, 760, nodes(4, i => (i < 2 ? { pin: { ...at, at: i } } : {})), '疊在一起');
  assert.deepEqual(p.spots.get('n1'), { x: 550, y: 380 });
  assert.notDeepEqual(p.spots.get('n0'), p.spots.get('n1'));
});

test('隨機的數量、大小與拖過的位置:版面永遠合法', () => {
  for (let i = 0; i < 1500; i++) {
    const w = 330 + rnd(1400), h = 130 + rnd(900), share = rnd(5);
    const items = nodes(rnd(40), k => ({ rank: rnd(6), ...(rnd(5) < share ? { pin: { x: rnd(1200) / 1000 - 0.1, y: rnd(1200) / 1000 - 0.1, at: k } } : {}) }));
    check(w, h, rnd(2) ? [chief, ...items] : items, `隨機 ${w}×${h} ${items.length}`);
  }
});

console.log(`通過:${passed} 項`);
