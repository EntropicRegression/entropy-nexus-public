// 驗收:閒置自動休眠的純判斷(src/shared/idle-sleep.ts)。
// 用法:在 app 資料夾執行 node tests/idle-sleep.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
const { clampIdleMinutes, shouldAutoSleep, linkBlocker, IDLE_SLEEP_MIN, IDLE_SLEEP_DEFAULT } = await import('../src/shared/idle-sleep.ts');

const MIN = 60000;
const base = { state: 'idle', stateSince: 0 };
const ctx = (o = {}) => ({ now: 61 * MIN, thresholdMs: 60 * MIN, isChief: false, blocker: null, ...o });
let n = 0;
const t = (name, fn) => { fn(); n++; console.log('通過', name); };

t('門檻夾進範圍:低於 60 變 60,非數字用預設', () => {
  assert.equal(clampIdleMinutes(5), IDLE_SLEEP_MIN);
  assert.equal(clampIdleMinutes(90), 90);
  assert.equal(clampIdleMinutes('abc'), IDLE_SLEEP_DEFAULT);
  assert.equal(clampIdleMinutes(99999999), 7 * 24 * 60);
});
t('待命超過門檻才休眠', () => {
  assert.equal(shouldAutoSleep(base, ctx()), true);
  assert.equal(shouldAutoSleep(base, ctx({ now: 59 * MIN })), false);
  assert.equal(shouldAutoSleep(base, ctx({ now: 60 * MIN })), false);
});
t('不是待命、子代理、沒有 stateSince 都不動', () => {
  assert.equal(shouldAutoSleep({ ...base, state: 'working' }, ctx()), false);
  assert.equal(shouldAutoSleep({ ...base, state: 'sleeping' }, ctx()), false);
  assert.equal(shouldAutoSleep({ ...base, parentId: 'x' }, ctx()), false);
  assert.equal(shouldAutoSleep({ state: 'idle' }, ctx()), false);
});
t('總管、鎖定休眠、有阻擋原因都不休眠', () => {
  assert.equal(shouldAutoSleep(base, ctx({ isChief: true })), false);
  assert.equal(shouldAutoSleep({ ...base, sleepLock: true }, ctx()), false);
  assert.equal(shouldAutoSleep(base, ctx({ blocker: '正在通話' })), false);
});
t('有進行中的互相呼叫(呼叫方或對象)就擋下', () => {
  const links = [{ from: 'A', to: ['B'], active: true }, { from: 'M', to: ['X', 'Y'], active: true }];
  assert.ok(linkBlocker(links, 'A'));
  assert.ok(linkBlocker(links, 'B'));
  assert.ok(linkBlocker(links, 'Y'));
  assert.equal(linkBlocker(links, 'C'), null);
  assert.equal(linkBlocker([{ from: 'A', to: ['B'], active: false }], 'A'), null);
});
console.log(`${n} 組全部通過`);
