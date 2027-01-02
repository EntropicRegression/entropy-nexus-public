// 驗收:地圖上角色的動作(各狀態不同、不超出卡片、「簡潔」「關」的規則)與回報的一行重點(純函式)。
// 用法:在 app 資料夾執行 node tests/board-pose.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { actOf, CHEER_MS, MAX_HOP, poseOf } from '../src/renderer/src/board-pose.ts';
import { idleDetail, isReport, plainReport, reportLine } from '../src/shared/report-line.ts';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };
const ACTS = ['idle', 'planning', 'working', 'awaiting', 'error', 'lost', 'report', 'meeting'];
const track = (act, level, cheer) => Array.from({ length: 800 }, (_, i) => JSON.stringify(poseOf(act, i * 10, level, cheer)));
const rest = JSON.stringify(poseOf('sleeping', 0, 'full'));

test('每種狀態的動作都不同,而且真的會動', () => {
  const all = ACTS.map(a => track(a, 'full'));
  all.forEach((t, i) => assert.ok(new Set(t).size > 20, `${ACTS[i]} 沒有在動`));
  assert.equal(new Set(all.map(t => t.join())).size, ACTS.length);
});
test('跳躍與發抖不超出卡片', () => {
  for (const act of ACTS) for (let t = 0; t < 8000; t += 7) {
    const p = poseOf(act, t, 'full');
    assert.ok(p.y <= 0 && p.y >= -MAX_HOP && Math.abs(p.x) <= 2 && Math.abs(p.rot) <= 0.1 && p.alpha > 0.25, `${act} ${t} ${JSON.stringify(p)}`);
  }
  for (let c = CHEER_MS; c > 0; c -= 7) assert.ok(poseOf('report', 0, 'full', c).y >= -MAX_HOP);
});
test('關:完全不動;簡潔:只有要留意的狀態會動', () => {
  for (const act of ACTS) assert.deepEqual([...new Set(track(act, 'off', 300))], [rest]);
  const moving = ACTS.filter(a => new Set(track(a, 'lite')).size > 1);
  assert.deepEqual(moving, ['working', 'awaiting', 'error', 'lost']);
});
test('要處理的狀態優先於開會與回報;忙的時候不算有新回報', () => {
  const a = (state, x = {}) => actOf({ state, terminal: false, meeting: false, report: false, ...x });
  assert.equal(a('awaiting', { meeting: true, report: true }), 'awaiting');
  assert.equal(a('error', { meeting: true }), 'error');
  assert.equal(a('idle', { meeting: true, report: true }), 'meeting');
  assert.equal(a('idle', { report: true }), 'report');
  assert.equal(a('working', { report: true }), 'working');
  assert.equal(a('sleeping', { terminal: true }), 'terminal');
});
test('回報轉成純文字', () => {
  const md = '## 結果\n\n**改好了**,見 [說明](https://example.com)。\n\n| 項目 | 狀態 |\n| --- | --- |\n| 甲 | 好 |\n\n- 第一點\n```js\nconst a = 1;\n```\n---\n> 引文';
  assert.equal(plainReport(md), '結果\n改好了,見 說明。\n項目 | 狀態\n甲 | 好\n· 第一點\n〔程式碼〕\n引文');
  assert.equal(plainReport(''), '');
});
test('一行重點:有摘要用摘要,太短就用第一行,不會是空的', () => {
  assert.equal(reportLine('完成。'), '完成。');
  assert.ok(reportLine('登入頁的錯誤已經修好,測試全部通過。\n\n```\nlog\n```').includes('登入頁'));
  assert.equal(reportLine(''), '');
});
test('中斷時補的訊息不算回報;續接與分支的說明讓位給回報', () => {
  for (const t of ['', ' \n', '(已中斷)', '已中斷。']) assert.equal(isReport(t), false, t);
  for (const t of ['完成。', '(已中斷)之後改用第二種做法']) assert.equal(isReport(t), true, t);
  assert.deepEqual(['', '已續接', '已分支', '已中斷', '通話中(手機)'].map(idleDetail), [true, true, true, false, false]);
});
test('一行重點有長度上限', () => assert.ok(reportLine('甲'.repeat(30000)).length <= 200));
console.log(`通過 ${passed} 項`);
