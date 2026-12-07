// 驗收:來電(白板 #83,src/main/call-ring.ts)。觸發條件、冷卻與合併、勿擾跨午夜、每小時上限、通話中不響、App 沒連線、開關預設關、到期與拒接。
// 用法:在 app 資料夾執行 node tests/call-ring.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
const { CallRing, DEFAULT_RING_SETTINGS, RING_TTL_MS, RING_COOLDOWN_MS, inDnd, normalizeRingSettings, patchRingSettings } = await import('../src/main/call-ring.ts');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function rig(over = {}) {
  const at = new Date(2026, 11, 7, 14, 0, 0);
  const st = { now: at.getTime(), settings: { ...DEFAULT_RING_SETTINGS, chiefAllowed: true, dnd: { ...DEFAULT_RING_SETTINGS.dnd } }, devices: ['phone'], call: false, valid: new Set(['board:i1', 'board:i2', 'approval:q1']) };
  const pushes = [], notes = [], audits = [];
  let timer = null, n = 0;
  const ring = new CallRing({
    settings: () => st.settings,
    devices: () => st.devices,
    callActive: () => st.call,
    reasonError: r => (st.valid.has(r.kind === 'board' ? `board:${r.itemId}` : `approval:${r.requestId}`) ? null : '這件事已經不需要使用者處理'),
    push: (ids, msg) => pushes.push({ ids, msg }),
    notifyUser: (title, body) => notes.push({ title, body }),
    audit: (outcome, detail, ok) => audits.push({ outcome, detail, ok }),
    chiefName: () => 'Hestia',
    now: () => st.now,
    newId: () => `r${++n}`,
    setTimer: fn => { timer = fn; return fn; },
    clearTimer: t => { if (timer === t) timer = null; },
    ...over,
  });
  const fire = () => { const f = timer; timer = null; f?.(); };
  return { ring, st, pushes, notes, audits, fire, endRing: () => ring.decline(ring.current()?.ringId ?? '') };
}
const board = id => ({ kind: 'board', itemId: id });

test('設定:預設不允許總管來電、勿擾關閉(23:00~08:00)、每小時 3 次;不合法的值回到預設', () => {
  assert.deepEqual(DEFAULT_RING_SETTINGS, { chiefAllowed: false, dnd: { enabled: false, start: '23:00', end: '08:00' }, perHour: 3 });
  assert.deepEqual(normalizeRingSettings({ chiefAllowed: 'yes', dnd: { enabled: true, start: '25:00', end: '7:00' }, perHour: 99 }), { chiefAllowed: false, dnd: { enabled: true, start: '23:00', end: '08:00' }, perHour: 3 });
  assert.deepEqual(normalizeRingSettings({ chiefAllowed: true, dnd: { enabled: true, start: '22:30', end: '06:15' }, perHour: 5 }), { chiefAllowed: true, dnd: { enabled: true, start: '22:30', end: '06:15' }, perHour: 5 });
  const r = rig();
  r.st.settings = normalizeRingSettings({});
  assert.throws(() => r.ring.ring('chief', board('i1')), /允許總管來電/, '開關預設關:總管不能打');
  assert.equal(r.pushes.length, 0);
});

test('觸發條件:總管只能為了需要使用者處理的白板項目或待授權來電;理由不成立就回錯誤', () => {
  const r = rig();
  assert.throws(() => r.ring.ring('chief', { kind: 'test' }), /待驗收、卡住、提議、總管建議|等授權/);
  assert.throws(() => r.ring.ring('chief', board('i9')), /不需要使用者處理/);
  const out = r.ring.ring('chief', { kind: 'approval', requestId: 'q1' });
  assert.equal(out.status, 'rang');
  const ev = r.pushes[0].msg.ring;
  assert.deepEqual(Object.keys(ev).sort(), ['by', 'byName', 'expiresAt', 'ringId', 'text']);
  assert.equal(ev.text, '有節點在等你授權', '只有一句不含任務內容的說明');
  assert.equal(ev.byName, 'Hestia');
  assert.equal(ev.expiresAt, r.st.now + RING_TTL_MS);
  assert.deepEqual(r.pushes[0].ids, ['phone']);
  assert.equal(r.audits.at(-1).outcome, 'rang');
});

test('冷卻與合併:同一件事 30 分鐘內不再響;正在響時新的事件併進同一通', () => {
  const r = rig();
  r.ring.ring('chief', board('i1'));
  const merged = r.ring.ring('chief', board('i2'));
  assert.equal(merged.status, 'merged');
  assert.equal(r.pushes.length, 1, '沒有另外響');
  r.endRing();
  r.st.now += 60_000;
  assert.throws(() => r.ring.ring('chief', board('i1')), /分鐘內不再響同一件事/);
  assert.throws(() => r.ring.ring('chief', board('i2')), /分鐘內不再響/, '併進去的事件也算響過');
  r.st.now += RING_COOLDOWN_MS;
  assert.equal(r.ring.ring('chief', board('i1')).status, 'rang', '冷卻過後可以再響');
});

test('勿擾:跨午夜的時段判斷正確;勿擾中總管的來電改成通知,使用者的測試照響', () => {
  const dnd = { enabled: true, start: '23:00', end: '08:00' };
  const t = (h, m) => new Date(2026, 11, 7, h, m);
  assert.equal(inDnd(dnd, t(23, 0)), true);
  assert.equal(inDnd(dnd, t(2, 30)), true);
  assert.equal(inDnd(dnd, t(7, 59)), true);
  assert.equal(inDnd(dnd, t(8, 0)), false);
  assert.equal(inDnd(dnd, t(22, 59)), false);
  assert.equal(inDnd({ enabled: true, start: '13:00', end: '15:00' }, t(14, 0)), true, '同一天的時段');
  assert.equal(inDnd({ ...dnd, enabled: false }, t(2, 0)), false, '關閉時不算');
  const r = rig();
  r.st.settings.dnd = dnd;
  r.st.now = t(1, 0).getTime();
  const out = r.ring.ring('chief', board('i1'));
  assert.equal(out.status, 'fallback');
  assert.match(out.message, /勿擾/);
  assert.equal(r.pushes.length, 0);
  assert.equal(r.notes.length, 1, '改用桌面通知');
  assert.equal(r.audits.at(-1).outcome, 'dnd');
  assert.equal(r.ring.ring('user', { kind: 'test' }).status, 'rang', '使用者自己按的測試不受勿擾限制');
});

test('每小時上限:總管響滿上限後改成通知;一小時後恢復;使用者的測試不算', () => {
  const r = rig();
  r.st.settings.perHour = 2;
  r.st.valid = new Set(['board:a', 'board:b', 'board:c', 'board:d']);
  for (const id of ['a', 'b']) { assert.equal(r.ring.ring('chief', board(id)).status, 'rang'); r.endRing(); r.st.now += 60_000; }
  r.ring.ring('user', { kind: 'test' }); r.endRing();
  const out = r.ring.ring('chief', board('c'));
  assert.equal(out.status, 'fallback');
  assert.match(out.message, /上限/);
  assert.equal(r.audits.at(-1).outcome, 'limited');
  r.st.now += 3600_000;
  assert.equal(r.ring.ring('chief', board('d')).status, 'rang');
});

test('通話中不響;同時只有一通(使用者的測試在響鈴中會被擋下)', () => {
  const r = rig();
  r.st.call = true;
  assert.throws(() => r.ring.ring('chief', board('i1')), /通話/);
  assert.throws(() => r.ring.ring('user', { kind: 'test' }), /通話/);
  r.st.call = false;
  r.ring.ring('chief', board('i1'));
  assert.throws(() => r.ring.ring('user', { kind: 'test' }), /正在響/);
});

test('App 沒連線(或沒有完整/操作角色的裝置):不響,改用桌面通知並記紀錄', () => {
  const r = rig();
  r.st.devices = [];
  const out = r.ring.ring('chief', board('i1'));
  assert.equal(out.status, 'fallback');
  assert.match(out.message, /沒有開著 App/);
  assert.equal(r.pushes.length, 0);
  assert.equal(r.notes.length, 1);
  assert.deepEqual([r.audits.at(-1).outcome, r.audits.at(-1).ok], ['no-device', false]);
  assert.equal(r.ring.current(), null);
});

test('結束:60 秒到期、拒接、接聽都通知手機收掉並記紀錄;到期補一則桌面通知,拒接不再打擾', () => {
  const r = rig();
  r.ring.ring('chief', board('i1'));
  r.fire();
  assert.deepEqual(r.pushes.at(-1).msg, { ringEnd: { ringId: 'r1', reason: 'timeout' } });
  assert.equal(r.audits.at(-1).outcome, 'timeout');
  assert.equal(r.notes.length, 1, '到期補通知');
  r.st.valid.add('board:i3');
  r.ring.ring('chief', board('i2'));
  assert.equal(r.ring.decline('wrong'), false);
  assert.equal(r.ring.decline('r2'), true);
  assert.equal(r.audits.at(-1).outcome, 'declined');
  assert.equal(r.notes.length, 1, '拒接不補通知');
  r.ring.ring('chief', board('i3'));
  r.ring.answered('phone');
  assert.equal(r.ring.current(), null);
  assert.deepEqual([r.audits.at(-1).outcome, r.audits.at(-1).ok], ['answered', true]);
  r.fire();
  assert.equal(r.audits.at(-1).outcome, 'answered', '接聽後計時器已取消,不會再記到期');
});

test('權限與連線過濾:只響給前景 App 連線、角色完整或操作的裝置;唯讀、網頁或背景連線不響', async () => {
  const { ringTargets } = await import('../src/main/call-ring.ts');
  const devices = [{ id: 'full', role: 'full', seesChief: true }, { id: 'op', role: 'operator', seesChief: true }, { id: 'view', role: 'viewer', seesChief: true }, { id: 'web', role: 'full', seesChief: true }, { id: 'scoped', role: 'operator', seesChief: false }];
  const conns = [{ deviceId: 'full', app: true }, { deviceId: 'full', app: true }, { deviceId: 'op', app: true }, { deviceId: 'view', app: true }, { deviceId: 'web', app: false }, { deviceId: 'gone', app: true }, { deviceId: 'scoped', app: true }];
  assert.deepEqual(ringTargets(conns, devices), ['full', 'op'], '節點範圍不含總管的操作裝置也不響(接了打不通)');
  assert.deepEqual(ringTargets([], devices), []);
});

test('審查補強:被擋下的來電也記紀錄;別的裝置先撥通就收掉響鈴;只補送給響給它的裝置', () => {
  const r = rig();
  r.st.settings.chiefAllowed = false;
  assert.throws(() => r.ring.ring('chief', board('i1')));
  assert.deepEqual([r.audits.at(-1).outcome, r.audits.at(-1).ok], ['refused', false]);
  assert.match(r.audits.at(-1).detail, /允許總管來電/);
  r.st.settings.chiefAllowed = true;
  r.ring.ring('chief', board('i1'));
  assert.equal(r.ring.ringingFor('phone')?.ringId, 'r1');
  assert.equal(r.ring.ringingFor('tablet'), null, '不是響給它的裝置不補送');
  r.ring.answered('tablet');
  assert.equal(r.ring.current(), null, '別的裝置撥通了:響鈴收掉');
  assert.deepEqual(r.pushes.at(-1).msg, { ringEnd: { ringId: 'r1', reason: 'superseded' } });
  assert.equal(r.audits.at(-1).outcome, 'superseded');
});

test('修改設定:只接受認得的欄位與合法的值,不合法就回錯誤(不悄悄改回預設)', () => {
  const cur = normalizeRingSettings({});
  assert.deepEqual(patchRingSettings(cur, { dnd: { enabled: true, start: '22:00' }, perHour: 15 }), { chiefAllowed: false, dnd: { enabled: true, start: '22:00', end: '08:00' }, perHour: 15 });
  assert.throws(() => patchRingSettings(cur, { perHour: 50 }), /1 到 20/);
  assert.throws(() => patchRingSettings(cur, { perHour: 2.5 }), /整數/);
  assert.throws(() => patchRingSettings(cur, { dnd: { start: '25:00' } }), /HH:MM/);
  assert.throws(() => patchRingSettings(cur, { chiefAllowed: 'yes' }), /true 或 false/);
  assert.throws(() => patchRingSettings(cur, { volume: 3 }), /不認得/);
  assert.throws(() => patchRingSettings(cur, null), /格式/);
});

for (const [name, fn] of tests) { await fn(); passed++; console.log('[ok]', name); }
console.log(`\n${passed} 項通過`);
