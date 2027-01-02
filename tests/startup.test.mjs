// 驗收:打開主控台時自動接回節點的純判斷(src/shared/startup.ts)。
// 用法:在 app 資料夾執行 node tests/startup.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
const { isOpen, lastOpen, startupPlan } = await import('../src/shared/startup.ts');

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('通過', name); };
const a = (id, o = {}) => ({ id, state: 'sleeping', parentId: null, terminal: false, ...o });
const ON = { team: true, adjutant: true };

t('醒著與終端機模式算開著,休眠與子代理不算', () => {
  assert.equal(isOpen(a('x', { state: 'idle' })), true);
  assert.equal(isOpen(a('x', { state: 'lost' })), true);
  assert.equal(isOpen(a('x', { terminal: true })), true);
  assert.equal(isOpen(a('x')), false);
  assert.equal(isOpen(a('x', { state: 'working', parentId: 'p' })), false);
});
t('讀回清單:略過不在的、重複的與壞掉的資料', () => {
  const list = [a('1'), a('2', { state: 'idle' }), a('3', { parentId: '1' })];
  assert.deepEqual(lastOpen('["1","1","gone","3",5]', list), ['1']);
  assert.deepEqual(lastOpen('[]', list), []);
  assert.deepEqual(lastOpen('{壞', list), []);
  assert.deepEqual(lastOpen('{"a":1}', list), []);
});
t('還沒有清單(剛升級)時用資料庫留下的狀態', () => {
  assert.deepEqual(lastOpen(null, [a('1'), a('2', { state: 'idle' }), a('3', { state: 'working' })]), ['2', '3']);
});
t('首頁秘書先醒,其餘照面板順序,不重複', () => {
  const list = [a('1'), a('2'), a('3'), a('4')];
  assert.deepEqual(startupPlan(list, new Set(['3', '1']), '3', ON), ['3', '1']);
  assert.deepEqual(startupPlan(list, new Set(['3', '1']), '4', ON), ['4', '1', '3']);
  assert.deepEqual(startupPlan(list, new Set(), null, ON), []);
});
t('兩個開關各自獨立', () => {
  const list = [a('1'), a('2')];
  assert.deepEqual(startupPlan(list, new Set(['1']), '2', { team: true, adjutant: false }), ['1']);
  assert.deepEqual(startupPlan(list, new Set(['1']), '2', { team: false, adjutant: true }), ['2']);
  assert.deepEqual(startupPlan(list, new Set(['2']), '2', { team: true, adjutant: false }), ['2']);
  assert.deepEqual(startupPlan(list, new Set(['1']), '2', { team: false, adjutant: false }), []);
});
t('鎖定休眠:只擋原本在休眠的首頁秘書,上次開著的照常接回', () => {
  const list = [a('1', { sleepLock: true }), a('2')];
  assert.deepEqual(startupPlan(list, new Set(), '1', ON), []);
  assert.deepEqual(startupPlan(list, new Set(['1']), '1', ON), ['1']);
  assert.deepEqual(startupPlan(list, new Set(['1']), '2', ON), ['2', '1']);
});
t('已經開著的不再喚醒', () => {
  assert.deepEqual(startupPlan([a('1', { state: 'idle' }), a('2', { terminal: true })], new Set(['1', '2']), '1', ON), []);
});
console.log(`全部通過(${n} 項)`);
