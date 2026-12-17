// git 歷史視窗的分支樹(2.0 白板 #247):把提交排進線道(src/shared/git-graph.ts)
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { layoutGraph } = await import('../src/shared/git-graph.ts');

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };
/** 'A:B C' → { hash: 'A', parents: ['B', 'C'] } */
const log = (...specs) => specs.map(s => { const [hash, ps = ''] = s.split(':'); return { hash, parents: ps.split(' ').filter(Boolean) }; });
/** 線段寫成「從線道@Y>到線道@Y」方便比對(不看顏色) */
const seg = l => `${l.from}@${l.fromY}>${l.to}@${l.toY}`;
const segs = row => row.lines.map(seg).sort();

test('一直線:都在第 0 條線道,根提交下面沒有線', () => {
  const g = layoutGraph(log('C:B', 'B:A', 'A'));
  assert.deepEqual(g.rows.map(r => r.lane), [0, 0, 0]);
  assert.equal(g.lanes, 1);
  assert.deepEqual(segs(g.rows[0]), ['0@0.5>0@1']);
  assert.deepEqual(segs(g.rows[1]), ['0@0.5>0@1', '0@0>0@0.5']);
  assert.deepEqual(segs(g.rows[2]), ['0@0>0@0.5']);
  assert.equal(new Set(g.rows.map(r => r.color)).size, 1, '同一條線同一個顏色');
});

test('分岔:兩個分支從同一個提交分出來,在父提交收成一條', () => {
  const g = layoutGraph(log('X:P', 'Y:P', 'P:R', 'R'));
  assert.deepEqual(g.rows.map(r => r.lane), [0, 1, 0, 0]);
  assert.equal(g.lanes, 2);
  assert.deepEqual(segs(g.rows[1]), ['0@0>0@1', '1@0.5>1@1'], 'Y 開新線道,X 的線穿過');
  assert.deepEqual(segs(g.rows[2]), ['0@0.5>0@1', '0@0>0@0.5', '1@0>0@0.5'], 'P 收進兩條線(右邊那條斜著收進來)');
  assert.notEqual(g.rows[0].color, g.rows[1].color, '兩個分支不同顏色');
  assert.deepEqual(segs(g.rows[3]), ['0@0>0@0.5']);
});

test('合併:合併提交往兩個父提交各拉一條線', () => {
  const g = layoutGraph(log('M:A B', 'A:O', 'B:O', 'O'));
  assert.deepEqual(g.rows.map(r => r.lane), [0, 0, 1, 0]);
  assert.deepEqual(segs(g.rows[0]), ['0@0.5>0@1', '0@0.5>1@1'], '合併點分出一條斜線到第 1 條線道');
  assert.deepEqual(segs(g.rows[1]), ['0@0.5>0@1', '0@0>0@0.5', '1@0>1@1']);
  assert.deepEqual(segs(g.rows[2]), ['0@0>0@1', '1@0.5>1@1', '1@0>1@0.5']);
  assert.deepEqual(segs(g.rows[3]), ['0@0>0@0.5', '1@0>0@0.5'], '共同祖先收回一條');
  assert.equal(g.lanes, 2);
});

test('合併的父提交已經有線在等:接到那條線,不另開線道', () => {
  // 兩個分支頭 T(在 B 上)與合併 M(A、B):M 的第二個父提交 B 已經由 T 那條線在等
  const g = layoutGraph(log('T:B', 'M:A B', 'A:O', 'B:O', 'O'));
  assert.deepEqual(g.rows.map(r => r.lane), [0, 1, 1, 0, 0]);
  assert.deepEqual(segs(g.rows[1]), ['0@0>0@1', '1@0.5>0@1', '1@0.5>1@1']);
  assert.equal(g.lanes, 2);
});

test('章魚合併與多個分支:每個父提交一條線道', () => {
  const g = layoutGraph(log('M:A B C', 'A:O', 'B:O', 'C:O', 'O:Z', 'S:Z', 'Z'));
  assert.deepEqual(g.rows[0].lines.map(seg), ['0@0.5>0@1', '0@0.5>1@1', '0@0.5>2@1']);
  assert.deepEqual(g.rows.slice(0, 4).map(r => r.lane), [0, 0, 1, 2]);
  assert.deepEqual(segs(g.rows[4]), ['0@0.5>0@1', '0@0>0@0.5', '1@0>0@0.5', '2@0>0@0.5'], 'O 收進三條線');
  assert.equal(new Set(g.rows.slice(0, 4).map(r => r.color)).size, 3, '三個父提交三種顏色(A 沿用 M 的)');
  assert.equal(g.rows[5].lane, 1, 'S 是新的分支頭,放在第 1 條線道');
  assert.deepEqual(segs(g.rows[5]), ['0@0>0@1', '1@0.5>1@1']);
  assert.equal(g.lanes, 3);
});

test('中間的分支結束後,空出來的線道給新的分支頭重用', () => {
  const g = layoutGraph(log('X:P', 'Y:Q', 'W:V', 'Q', 'S:P', 'V:P', 'P'));
  assert.deepEqual(g.rows.map(r => r.lane), [0, 1, 2, 1, 1, 2, 0]);
  assert.deepEqual(segs(g.rows[3]), ['0@0>0@1', '1@0>1@0.5', '2@0>2@1'], 'Q 是根提交,第 1 條線道到這裡結束');
  assert.deepEqual(segs(g.rows[4]), ['0@0>0@1', '1@0.5>1@1', '2@0>2@1'], 'S 從第 1 條線道開始');
  assert.deepEqual(segs(g.rows[6]), ['0@0>0@0.5', '1@0>0@0.5', '2@0>0@0.5']);
  assert.equal(g.lanes, 3);
});

test('分頁:父提交還沒載入時線延伸到最底下;載入下一頁後前面的列不變', () => {
  const page1 = log('M:A B', 'A:O', 'B:O');
  const g1 = layoutGraph(page1);
  const last = g1.rows.at(-1);
  assert.ok(last.lines.some(l => l.fromY === 0.5 && l.toY === 1 && l.to === 1), 'B 的父提交 O 還沒載入:線往下延伸');
  assert.ok(last.lines.some(l => l.from === 0 && l.to === 0 && l.toY === 1), 'A 那條也往下延伸');
  const g2 = layoutGraph([...page1, ...log('O:Z', 'Z')]);
  assert.deepEqual(g2.rows.slice(0, page1.length), g1.rows);
  assert.deepEqual(segs(g2.rows[3]), ['0@0.5>0@1', '0@0>0@0.5', '1@0>0@0.5']);
});

test('空清單與只有根提交', () => {
  assert.deepEqual(layoutGraph([]), { rows: [], lanes: 0 });
  assert.deepEqual(layoutGraph(log('A')), { rows: [{ lane: 0, color: 0, lines: [] }], lanes: 1 });
});

console.log(`\ngit-graph:${passed} 項通過`);
