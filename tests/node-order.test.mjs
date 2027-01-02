// 驗收:主面板節點的排列順序(白板 #180,純函式):依使用者順序、新節點接在後面、子代理跟著上層、調換位置與移到最前面。
// 用法:在 app 資料夾執行 node tests/node-order.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { moveRelative, moveToFront, normalizeOrder, orderAgents, sameOrder, topOrder, NODE_ORDER_MAX } from '../src/shared/node-order.ts';
import { filterSnapshot, filterUpdate, rpcRule } from '../src/main/access.ts';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };
const ag = (id, createdAt, parentId = null) => ({ id, createdAt, parentId });
const ids = list => list.map(a => a.id);

const A = ag('a', 1), B = ag('b', 2), C = ag('c', 3), D = ag('d', 4);
const subB = ag('b1', 10, 'b'), subB2 = ag('b2', 5, 'b');

test('沒有排過:依建立時間', () => {
  assert.deepEqual(ids(orderAgents([C, A, B], [])), ['a', 'b', 'c']);
});

test('依使用者順序;不在順序裡的新節點依建立時間接在後面', () => {
  assert.deepEqual(ids(orderAgents([A, B, C, D], ['c', 'a'])), ['c', 'a', 'b', 'd']);
});

test('順序裡已刪除的 id 略過', () => {
  assert.deepEqual(ids(orderAgents([A, B], ['x', 'b', 'y', 'a'])), ['b', 'a']);
});

test('子代理緊跟在上層後面,子代理之間依建立時間', () => {
  assert.deepEqual(ids(orderAgents([subB, A, B, subB2, C], ['c', 'b', 'a'])), ['c', 'b', 'b2', 'b1', 'a']);
});

test('找不到上層的子代理當成最上層', () => {
  const orphan = ag('o', 0, 'gone');
  assert.deepEqual(ids(orderAgents([A, orphan], [])), ['o', 'a']);
  assert.deepEqual(topOrder([A, orphan, subB, B], ['b']), ['b', 'o', 'a']);
});

test('normalizeOrder:只留字串、去重、只留已知節點、有上限', () => {
  assert.deepEqual(normalizeOrder(['a', 'a', 3, '', null, 'b']), ['a', 'b']);
  assert.deepEqual(normalizeOrder(['a', 'x', 'b'], new Set(['a', 'b'])), ['a', 'b']);
  assert.deepEqual(normalizeOrder('a'), []);
  assert.equal(normalizeOrder(Array.from({ length: NODE_ORDER_MAX + 20 }, (_, i) => `n${i}`)).length, NODE_ORDER_MAX);
});

test('moveRelative 與 moveToFront', () => {
  assert.deepEqual(moveRelative(['a', 'b', 'c', 'd'], 'd', 'b', 'before'), ['a', 'd', 'b', 'c']);
  assert.deepEqual(moveRelative(['a', 'b', 'c', 'd'], 'a', 'c', 'after'), ['b', 'c', 'a', 'd']);
  assert.deepEqual(moveRelative(['a', 'b'], 'a', 'x', 'before'), ['a', 'b']);
  assert.deepEqual(moveRelative(['a', 'b'], 'a', 'a', 'before'), ['a', 'b']);
  assert.deepEqual(moveToFront(['a', 'b', 'c'], 'c'), ['c', 'a', 'b']);
  assert.deepEqual(moveToFront(['a', 'b'], 'x'), ['a', 'b']);
});

test('sameOrder', () => {
  assert.ok(sameOrder(['a', 'b'], ['a', 'b']));
  assert.ok(!sameOrder(['a', 'b'], ['b', 'a']));
  assert.ok(!sameOrder(['a'], ['a', 'b']));
});

test('遠端:只有完整權限能改順序;非完整角色只拿到看得到的節點 id', () => {
  assert.equal(rpcRule('nodeOrder').level, 'admin');
  const rootOf = id => id;
  const limited = { role: 'viewer', agents: ['a', 'c'] };
  assert.deepEqual(filterSnapshot({ agents: [], tasks: [], nodeOrder: ['c', 'b', 'a'] }, limited, rootOf).nodeOrder, ['c', 'a']);
  assert.deepEqual(filterUpdate({ nodeOrder: ['b', 'a'] }, limited, rootOf).nodeOrder, ['a']);
  assert.deepEqual(filterUpdate({ nodeOrder: ['b', 'a'] }, { role: 'full', agents: null }, rootOf).nodeOrder, ['b', 'a']);
});

console.log(`\n${passed} 項通過`);
