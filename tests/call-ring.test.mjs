// 驗收:來電(白板 #83、#88,src/main/call-ring.ts)。準備流程(預約總管、等待命、確認語音、就緒才響、逾時改通知)、
// 觸發條件、冷卻與合併、勿擾跨午夜、每小時上限、通話中不響、App 沒連線、角色過濾、設定驗證、結束時放掉預約。
// 用法:在 app 資料夾執行 node tests/call-ring.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
const { CallRing, DEFAULT_RING_SETTINGS, RING_TTL_MS, RING_COOLDOWN_MS, PREP_POLL_MS, inDnd, normalizeRingSettings, patchRingSettings, ringTargets } = await import('../src/main/call-ring.ts');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const flush = () => new Promise(r => setImmediate(r));

function rig() {
  const at = new Date(2026, 11, 7, 14, 0, 0);
  const st = {
    now: at.getTime(), settings: { ...DEFAULT_RING_SETTINGS, chiefAllowed: true, dnd: { ...DEFAULT_RING_SETTINGS.dnd } },
    devices: ['phone'], call: false, valid: new Set(['board:i1', 'board:i2', 'board:i3', 'approval:q1']),
    chief: null, voice: null, reserveErr: null,
  };
  const pushes = [], notes = [], audits = [], reserved = [], released = [];
  const timers = new Set();
  let n = 0;
  const ring = new CallRing({
    settings: () => st.settings,
    devices: () => st.devices,
    callActive: () => st.call,
    reasonError: r => (st.valid.has(r.kind === 'board' ? `board:${r.itemId}` : `approval:${r.requestId}`) ? null : '這件事已經不需要使用者處理'),
    reserve: id => { if (st.reserveErr) return st.reserveErr; reserved.push(id); return null; },
    release: id => released.push(id),
    chiefReady: () => st.chief,
    prepareVoice: async () => st.voice,
    push: (ids, msg) => pushes.push({ ids, msg }),
    notifyUser: (title, body) => notes.push({ title, body }),
    audit: (outcome, detail, ok) => audits.push({ outcome, detail, ok }),
    chiefName: () => 'Hestia',
    now: () => st.now,
    newId: () => `r${++n}`,
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.add(t); return t; },
    clearTimer: t => timers.delete(t),
  });
  /** 時間往前走 ms,觸發到期的計時器。 */
  const advance = async ms => {
    const end = st.now + ms;
    for (;;) {
      await flush();
      const due = [...timers].filter(t => (t.at ??= st.now + t.ms) <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      st.now = due.at; timers.delete(due); due.fn();
    }
    st.now = end;
    await flush();
  };
  const rings = () => pushes.filter(p => p.msg.ring?.phase === 'ready');
  const preps = () => pushes.filter(p => p.msg.ring?.phase === 'preparing');
  return { ring, st, pushes, notes, audits, reserved, released, advance, rings, preps };
}
const board = id => ({ kind: 'board', itemId: id });
const outcomes = r => r.audits.map(a => a.outcome);

test('設定:預設不允許總管來電、勿擾關、每小時 3 次、準備最多 90 秒;不合法的值回到預設', () => {
  assert.deepEqual(DEFAULT_RING_SETTINGS, { chiefAllowed: false, dnd: { enabled: false, start: '23:00', end: '08:00' }, perHour: 3, prepareSec: 90 });
  assert.equal(normalizeRingSettings({ prepareSec: 5 }).prepareSec, 90);
  assert.equal(normalizeRingSettings({ prepareSec: 120 }).prepareSec, 120);
  assert.equal(patchRingSettings(normalizeRingSettings({}), { prepareSec: 30 }).prepareSec, 30);
  assert.throws(() => patchRingSettings(normalizeRingSettings({}), { prepareSec: 999 }), /15 到 300/);
  assert.throws(() => patchRingSettings(normalizeRingSettings({}), { perHour: 50 }), /1 到 20/);
  assert.throws(() => patchRingSettings(normalizeRingSettings({}), { dnd: { start: '25:00' } }), /HH:MM/);
  assert.throws(() => patchRingSettings(normalizeRingSettings({}), { volume: 1 }), /不認得/);
  const r = rig();
  r.st.settings = normalizeRingSettings({});
  assert.throws(() => r.ring.ring('chief', board('i1')), /允許總管來電/, '總開關預設關');
  assert.equal(r.audits.at(-1).outcome, 'refused');
});

test('準備流程:先預約總管,總管待命、語音確認後才響;響鈴事件只有 ringId/發起者/短說明/到期時間', async () => {
  const r = rig();
  const out = r.ring.ring('chief', board('i1'));
  assert.equal(out.status, 'preparing');
  assert.deepEqual(r.reserved, ['r1'], '先預約總管');
  await r.advance(0);
  assert.equal(r.rings().length, 1, '總管待命、語音好了:響');
  const ev = r.rings()[0].msg.ring;
  assert.deepEqual(Object.keys(ev).sort(), ['by', 'byName', 'expiresAt', 'note', 'phase', 'ringId', 'text', 'ttlMs']);
  assert.deepEqual([ev.phase, ev.ttlMs], ['ready', RING_TTL_MS]);
  assert.ok(r.preps().length >= 1, '先送過準備中');
  assert.deepEqual([ev.ringId, ev.byName, ev.text], ['r1', 'Hestia', '有白板項目需要你處理']);
  assert.equal(ev.expiresAt, r.st.now + RING_TTL_MS);
  assert.deepEqual(outcomes(r), ['preparing', 'rang']);
});

test('總管忙碌:等回合結束才響;等太久就不響、放掉預約、改桌面通知並寫原因', async () => {
  const r = rig();
  r.st.chief = '總管正在執行回合';
  r.ring.ring('chief', board('i1'));
  await r.advance(30_000);
  assert.equal(r.rings().length, 0, '總管還在忙:不響');
  r.st.chief = null;
  await r.advance(PREP_POLL_MS);
  assert.equal(r.rings().length, 1, '回合結束後響');
  r.ring.decline('r1');
  const r2 = rig();
  r2.st.settings.prepareSec = 30;
  r2.st.chief = '總管正在執行回合';
  r2.ring.ring('chief', board('i1'));
  await r2.advance(31_000);
  assert.equal(r2.rings().length, 0);
  assert.deepEqual(r2.released, ['r1'], '逾時放掉預約');
  assert.equal(r2.audits.at(-1).outcome, 'prep-timeout');
  assert.match(r2.audits.at(-1).detail, /總管還沒待命\(總管正在執行回合\)/);
  assert.match(r2.notes.at(-1).body, /準備 30 秒仍沒就緒/);
  assert.equal(r2.ring.preparing(), null);
});

test('語音不能用:不響,逾時寫明語音的原因;語音晚一點好了就照常響', async () => {
  const r = rig();
  r.st.settings.prepareSec = 20;
  r.st.voice = '主控台的語音合成不能用:語音合成載入中';
  r.ring.ring('chief', board('i1'));
  await r.advance(21_000);
  assert.equal(r.rings().length, 0);
  assert.equal(r.audits.at(-1).outcome, 'prep-timeout');
  assert.match(r.audits.at(-1).detail, /角色語音不能用\(主控台的語音合成不能用:語音合成載入中\)/);
  const r2 = rig();
  r2.st.voice = '語音合成載入中';
  r2.ring.ring('chief', board('i1'));
  await r2.advance(4_000);
  assert.equal(r2.rings().length, 0);
  r2.st.voice = null;
  await r2.advance(6_000);
  assert.equal(r2.rings().length, 1, '語音重試成功後響');
});

test('觸發條件、冷卻與合併:準備中或響鈴中新的事併進同一通;同一件事 30 分鐘內不再響', async () => {
  const r = rig();
  assert.throws(() => r.ring.ring('chief', { kind: 'test' }), /待驗收、卡住、提議、總管建議|等授權/);
  assert.throws(() => r.ring.ring('chief', board('i9')), /不需要使用者處理/);
  r.st.chief = '總管正在執行回合';
  r.ring.ring('chief', board('i1'));
  assert.equal(r.ring.ring('chief', board('i2')).status, 'merged', '準備中併入');
  assert.throws(() => r.ring.ring('user', { kind: 'test' }), /正在準備/);
  r.st.chief = null;
  await r.advance(PREP_POLL_MS);
  assert.equal(r.ring.ring('chief', board('i3')).status, 'merged', '響鈴中併入');
  assert.equal(r.rings().length, 1);
  r.ring.decline('r1');
  assert.throws(() => r.ring.ring('chief', board('i1')), /分鐘內不再響/);
  assert.throws(() => r.ring.ring('chief', board('i2')), /分鐘內不再響/);
  r.st.now += RING_COOLDOWN_MS;
  assert.equal(r.ring.ring('chief', board('i1')).status, 'preparing');
});

test('勿擾跨午夜、每小時上限:總管的來電改成通知(不預約);使用者的測試不受限', async () => {
  const dnd = { enabled: true, start: '23:00', end: '08:00' };
  const t = (h, m) => new Date(2026, 11, 7, h, m);
  assert.equal(inDnd(dnd, t(2, 30)), true);
  assert.equal(inDnd(dnd, t(8, 0)), false);
  assert.equal(inDnd(dnd, t(23, 0)), true);
  assert.equal(inDnd({ enabled: true, start: '13:00', end: '15:00' }, t(14, 0)), true);
  const r = rig();
  r.st.settings.dnd = dnd;
  r.st.now = t(1, 0).getTime();
  assert.equal(r.ring.ring('chief', board('i1')).status, 'fallback');
  assert.equal(r.audits.at(-1).outcome, 'dnd');
  assert.equal(r.reserved.length, 0, '勿擾不預約總管');
  assert.equal(r.ring.ring('user', { kind: 'test' }).status, 'preparing', '測試不受勿擾限制');
  const r2 = rig();
  r2.st.settings.perHour = 1;
  r2.ring.ring('chief', board('i1')); await r2.advance(0); r2.ring.decline('r1');
  assert.equal(r2.ring.ring('chief', board('i2')).status, 'fallback');
  assert.equal(r2.audits.at(-1).outcome, 'limited');
});

test('通話中不響;沒有裝置(App 沒連線)不預約、改通知;準備好時裝置斷了也改通知並放掉預約;預約失敗回錯誤', async () => {
  const r = rig();
  r.st.call = true;
  assert.throws(() => r.ring.ring('chief', board('i1')), /通話/);
  r.st.call = false;
  r.st.devices = [];
  assert.equal(r.ring.ring('chief', board('i1')).status, 'fallback');
  assert.deepEqual([r.audits.at(-1).outcome, r.reserved.length], ['no-device', 0]);
  const r2 = rig();
  r2.st.chief = '總管正在執行回合';
  r2.ring.ring('chief', board('i1'));
  r2.st.devices = [];
  r2.st.chief = null;
  await r2.advance(PREP_POLL_MS);
  assert.deepEqual([r2.audits.at(-1).outcome, r2.released], ['no-device', ['r1']]);
  const r3 = rig();
  r3.st.reserveErr = '總管正在通話';
  assert.throws(() => r3.ring.ring('chief', board('i1')), /不能預約總管/);
});

test('結束:拒接與到期放掉預約(到期補通知);接聽由撥號接手預約,不放掉;別的裝置先撥通也收掉', async () => {
  const r = rig();
  r.st.settings.perHour = 10;
  r.ring.ring('chief', board('i1')); await r.advance(0);
  r.ring.decline('r1');
  assert.deepEqual([r.pushes.at(-1).msg, r.released], [{ ringEnd: { ringId: 'r1', reason: 'declined' } }, ['r1']]);
  assert.equal(r.notes.length, 0, '拒接不補通知');
  r.ring.ring('chief', board('i2')); await r.advance(0);
  await r.advance(RING_TTL_MS);
  assert.deepEqual([r.audits.at(-1).outcome, r.released.at(-1)], ['timeout', 'r2']);
  assert.equal(r.notes.length, 1, '到期補通知');
  r.ring.ring('chief', board('i3')); await r.advance(0);
  assert.equal(r.ring.ringingFor('phone')?.ringId, 'r3');
  assert.equal(r.ring.ringingFor('tablet'), null);
  r.ring.answered('phone');
  assert.deepEqual([r.audits.at(-1).outcome, r.released.includes('r3')], ['answered', false], '接聽不放掉(撥號已接手)');
  r.st.valid.add('approval:q1');
  r.ring.ring('chief', { kind: 'approval', requestId: 'q1' }); await r.advance(0);
  r.ring.answered('tablet');
  assert.equal(r.audits.at(-1).outcome, 'superseded');
});

test('裝置過濾:前景或背景的 App 連線、剛斷線的裝置可以響;唯讀、網頁連線、看不到總管的不響', () => {
  const devices = [{ id: 'fg', role: 'full', seesChief: true }, { id: 'bg', role: 'operator', seesChief: true }, { id: 'recent', role: 'full', seesChief: true },
    { id: 'view', role: 'viewer', seesChief: true }, { id: 'web', role: 'full', seesChief: true }, { id: 'scoped', role: 'operator', seesChief: false }];
  const conns = [{ deviceId: 'fg', app: true }, { deviceId: 'bg', app: false, bg: true }, { deviceId: 'recent', app: false, recent: true },
    { deviceId: 'view', app: true }, { deviceId: 'web', app: false }, { deviceId: 'scoped', app: true }, { deviceId: 'fg', app: false, bg: true }];
  assert.deepEqual(ringTargets(conns, devices), ['fg', 'bg', 'recent']);
});

test('保險:準備時出錯就放掉預約;沒響成的來電(含併入的事)清掉冷卻,之後還能再打', async () => {
  const r = rig();
  r.st.chief = '總管正在執行回合';
  r.ring.ring('chief', board('i1'));
  r.ring.ring('chief', board('i2'));
  r.st.settings = { ...r.st.settings, get prepareSec() { throw new Error('設定壞了'); } };
  await r.advance(PREP_POLL_MS);
  assert.deepEqual(r.released, ['r1'], '出錯時放掉預約');
  assert.equal(r.ring.preparing(), null);
  assert.match(r.audits.at(-1).detail, /準備時出錯/);
  r.st.settings = { ...DEFAULT_RING_SETTINGS, chiefAllowed: true, prepareSec: 20 };
  assert.equal(r.ring.ring('chief', board('i1')).status, 'preparing', '沒響成的事可以再打');
  r.ring.ring('chief', board('i2'));
  await r.advance(21_000);
  assert.equal(r.audits.at(-1).outcome, 'prep-timeout');
  assert.match(r.notes.at(-1).body, /另有 1 件事併在這通/);
  assert.equal(r.ring.ring('chief', board('i2')).status, 'preparing', '併入但沒響成的事也清掉冷卻');
});

test('兩個階段(白板 #89):先送準備中(寫等什麼)、等的東西變了就更新、就緒送 ready;準備失敗送原因;準備中可以拒接;連回來時補送準備中', async () => {
  const r = rig();
  r.st.chief = '總管正在執行回合';
  r.st.voice = '語音合成載入中';
  r.ring.ring('chief', board('i1'));
  const p0 = r.preps()[0].msg.ring;
  assert.deepEqual([p0.phase, p0.text, p0.ttlMs], ['preparing', '有白板項目需要你處理', 90_000]);
  await r.advance(PREP_POLL_MS);
  assert.equal(r.preps().at(-1).msg.ring.note, '總管正在執行回合', '告訴手機在等什麼');
  r.st.chief = null;
  await r.advance(PREP_POLL_MS);
  assert.equal(r.preps().at(-1).msg.ring.note, '正在確認總管的角色語音');
  const late = r.ring.ringingFor('phone');
  assert.equal(late?.phase, 'preparing', '準備中連回來也補送');
  assert.ok(late.ttlMs < 90_000);
  assert.equal(r.ring.ringingFor('tablet'), null);
  r.st.voice = null;
  await r.advance(6_000);
  assert.equal(r.rings().length, 1, '就緒送 ready');
  r.ring.decline('r1');
  const r2 = rig();
  r2.st.settings.prepareSec = 20;
  r2.st.chief = '總管正在執行回合';
  r2.ring.ring('chief', board('i1'));
  await r2.advance(21_000);
  const end = r2.pushes.at(-1).msg.ringEnd;
  assert.deepEqual([end.reason, /總管還沒待命/.test(end.detail)], ['failed', true], '準備失敗告訴手機原因');
  const r3 = rig();
  r3.st.chief = '總管正在執行回合';
  r3.ring.ring('chief', board('i1'));
  assert.equal(r3.ring.decline('r1'), true, '準備中可以拒接');
  assert.deepEqual([r3.pushes.at(-1).msg.ringEnd.reason, r3.released, r3.ring.preparing()], ['declined', ['r1'], null]);
  await r3.advance(5_000);
  assert.equal(r3.rings().length, 0, '拒接後不會再響');
});

for (const [name, fn] of tests) { await fn(); passed++; console.log('[ok]', name); }
console.log(`\n${passed} 項通過`);
