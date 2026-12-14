// 驗收:桌面助手(src/main/companion.ts,規格見 docs/桌面助手規格.md):狀態檔解析、職位狀態、表情標籤、
// 啟用與 30 秒防閃爍停用、權杖輪替、回合狀態、中斷與取消、HTTP 通道(權杖、404、長輪詢)。
// 用法:在 app 資料夾執行 node tests/companion.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const C = await import('../src/main/companion.ts');
const DS = await import('../src/main/desktop-status.ts');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const START = Date.parse('2026-12-14T03:00:00.000Z');
const presence = (o = {}) => JSON.stringify({ version: 1, agentPid: 4242, agentStartedAt: new Date(START).toISOString(), companionEnabled: true, actorEnabled: true, actorName: 'Hoshimi', expressions: ['smile', 'sad'], ...o });

/** 假的主控台:一個節點、可控的時鐘、紀錄寫檔與送出。 */
function harness(over = {}) {
  const h = {
    t: START + 60_000,
    raw: presence(),
    alive: true,
    info: { name: 'hoshimi-agent', startedAt: START + 1200 },
    infoCalls: 0,
    port: 47617,
    writes: [],
    removes: 0,
    changes: [],
    node: { id: 'n1', name: 'Atlas', backend: 'claude', state: 'idle', parentId: null, sleepLock: false, queued: [], queuePaused: null, pendingApproval: null, pendingQuestion: null },
    current: null,
    sendingNow: false,
    tasks: new Map(),
    replies: new Map(),
    cancelled: [],
    interrupted: 0,
    woke: 0,
    seq: 0,
    eventWrites: [],
    eventRemoves: 0,
    dnd: false,
    ...over,
  };
  h.svc = new C.CompanionService({
    now: () => h.t,
    readPresence: () => h.raw,
    processAlive: () => h.alive,
    processInfo: async () => { h.infoCalls++; return h.info; },
    writeHandshake: async d => { if (h.writeFails) return false; h.writes.push(d); return true; },
    removeHandshake: () => { h.removes++; },
    port: () => h.port,
    consolePid: 999,
    node: id => (id === h.node.id ? h.node : undefined),
    enqueue: (_id, text, from) => { const id = `q${++h.seq}`; h.node.queued.push({ id, text, from }); return id; },
    cancelQueued: (_id, q) => { h.cancelled.push(q); h.node.queued = h.node.queued.filter(x => x.id !== q); },
    interrupt: () => { h.interrupted++; },
    currentTask: () => h.current,
    sending: () => h.sendingNow,
    task: id => h.tasks.get(id),
    replyOf: (_n, taskId) => h.replies.get(taskId) ?? '',
    wake: () => { h.woke++; return true; },
    isQuotaPause: r => r.startsWith('額度上限'),
    onChange: (view, active) => { h.changes.push({ view, active }); },
    writeEvents: async d => { h.eventWrites.push(d); return true; },
    removeEvents: () => { h.eventRemoves++; },
    inDnd: () => h.dnd,
  });
  /** 把佇列開頭的項目變成執行中的任務。 */
  h.start = () => {
    const q = h.node.queued.shift();
    const id = `t${++h.seq}`;
    h.tasks.set(id, { id, status: 'running', endedAt: null, from: q.from });
    h.current = id;
    h.node.state = 'working';
    h.svc.taskStarted({ id, from: q.from });
    return id;
  };
  h.end = (id, status, reply = '') => {
    const t = h.tasks.get(id);
    t.status = status; t.endedAt = h.t;
    h.replies.set(id, reply);
    h.current = null;
    h.node.state = 'idle';
    h.svc.taskEnded(t);
  };
  h.on = async () => { await h.svc.configure({ allowed: true, nodeId: 'n1' }); await h.svc.settled(); };
  return h;
}

// ---------- 狀態檔

test('parsePresence:正常的狀態檔', () => {
  const p = C.parsePresence(presence());
  assert.equal(p.agentPid, 4242);
  assert.equal(p.agentStartedAt, START);
  assert.equal(p.actorName, 'Hoshimi');
  assert.deepEqual(p.expressions, ['smile', 'sad']);
  assert.ok(C.parsePresence('﻿' + presence()), '開頭有 BOM 也要讀得懂');
  assert.ok(C.parsePresence(Buffer.from(presence())), 'Buffer 也行');
});

test('parsePresence:格式不對一律當成沒偵測到', () => {
  assert.equal(C.parsePresence(null), null);
  assert.equal(C.parsePresence('{壞掉'), null);
  assert.equal(C.parsePresence('[]'), null);
  assert.equal(C.parsePresence(presence({ version: 2 })), null);
  assert.equal(C.parsePresence(presence({ agentPid: '4242' })), null);
  assert.equal(C.parsePresence(presence({ agentPid: -1 })), null);
  assert.equal(C.parsePresence(presence({ agentPid: 1.5 })), null);
  assert.equal(C.parsePresence(presence({ agentStartedAt: 'not a date' })), null);
  assert.equal(C.parsePresence(presence({ agentStartedAt: 12345 })), null);
  assert.equal(C.parsePresence(presence({ companionEnabled: 'true' })), null);
  assert.equal(C.parsePresence(presence({ actorEnabled: undefined })), null);
  assert.equal(C.parsePresence(presence({ actorName: 5 })), null);
  assert.equal(C.parsePresence(presence({ expressions: 'smile' })), null);
  assert.equal(C.parsePresence(presence({ actorName: 'x'.repeat(5000) })), null, '超過 4KB');
});

test('parsePresence:名稱去控制字元並截到 64 字、表情只留合格式的前 16 個', () => {
  const p = C.parsePresence(presence({ actorName: '星\u0007見' + 'a'.repeat(100), expressions: ['ok', '<b>', 3, 'a'.repeat(33), ...Array.from({ length: 20 }, (_, i) => `e${i}`)] }));
  assert.equal(p.actorName.startsWith('星見'), true);
  assert.equal(p.actorName.length, 64);
  assert.equal(p.expressions.length, 16);
  assert.equal(p.expressions[0], 'ok');
  assert.ok(!p.expressions.includes('<b>'));
});

test('slotState:每一種狀態', () => {
  const p = C.parsePresence(presence());
  assert.equal(C.slotState({ allowed: false, nodeId: 'n1', presence: p, alive: true }), 'off');
  assert.equal(C.slotState({ allowed: true, nodeId: null, presence: p, alive: true }), 'unassigned');
  assert.equal(C.slotState({ allowed: true, nodeId: 'n1', presence: null, alive: false }), 'absent');
  assert.equal(C.slotState({ allowed: true, nodeId: 'n1', presence: p, alive: false }), 'absent');
  assert.equal(C.slotState({ allowed: true, nodeId: 'n1', presence: { ...p, companionEnabled: false }, alive: true }), 'companion_off');
  assert.equal(C.slotState({ allowed: true, nodeId: 'n1', presence: { ...p, actorEnabled: false }, alive: true }), 'actor_off');
  assert.equal(C.slotState({ allowed: true, nodeId: 'n1', presence: p, alive: true }), 'connected');
});

// ---------- 表情標籤

test('splitExpr:拆出開頭的表情標籤;格式不對當成一般文字', () => {
  assert.deepEqual(C.splitExpr('[expr:smile] 好呀'), { expr: 'smile', body: '好呀' });
  assert.deepEqual(C.splitExpr('  [expr:my_pose.2-b]好'), { expr: 'my_pose.2-b', body: '好' });
  assert.deepEqual(C.splitExpr('好呀'), { expr: null, body: '好呀' });
  assert.equal(C.splitExpr('[expr:<b>] 嗨').expr, null);
  assert.equal(C.splitExpr(`[expr:${'a'.repeat(33)}] 嗨`).expr, null);
  assert.equal(C.splitExpr('嗨 [expr:smile]').expr, null, '只認開頭');
});

test('spokenOf:沒有殘留的表情標籤,不超過 400 字', () => {
  const s = C.spokenOf('今天的工作做完了。[expr:sad] 測試都通過。');
  assert.ok(!s.includes('[expr:'));
  assert.ok(s.length > 0);
  assert.ok(C.spokenOf('很長'.repeat(1000)).length <= 400);
});

// ---------- 啟用與停用

test('全部符合就啟用:寫出 companion.json(欄位、64 字元權杖)', async () => {
  const h = harness();
  await h.on();
  assert.equal(h.svc.view().state, 'connected');
  assert.equal(h.svc.activeNodeId(), 'n1');
  assert.equal(h.writes.length, 1);
  const d = h.writes[0];
  assert.deepEqual(Object.keys(d).sort(), ['backend', 'baseUrl', 'consolePid', 'host', 'nodeId', 'nodeName', 'pid', 'port', 'startedAt', 'token', 'version'].sort());
  assert.equal(d.version, 1);
  assert.equal(d.host, '127.0.0.1');
  assert.equal(d.baseUrl, 'http://127.0.0.1:47617');
  assert.match(d.token, /^[0-9a-f]{64}$/);
  assert.equal(d.nodeName, 'Atlas');
  const last = h.changes.at(-1);
  assert.deepEqual(last.active, { from: null, to: 'n1' });
});

test('身分核對:程式名稱或建立時間對不上就不啟用;同一個行程只查一次', async () => {
  const a = harness({ info: { name: 'notepad', startedAt: START } });
  await a.on();
  assert.equal(a.svc.view().state, 'absent');
  assert.equal(a.writes.length, 0);
  const b = harness({ info: { name: 'hoshimi-agent', startedAt: START + 6000 } });
  await b.on();
  assert.equal(b.svc.view().state, 'absent', '誤差超過 5 秒');
  const c = harness({ info: { name: 'hoshimi-agent.exe', startedAt: START - 4000 } });
  await c.on();
  assert.equal(c.svc.view().state, 'connected');
  await c.svc.refresh(); await c.svc.refresh();
  assert.equal(c.infoCalls, 1, '已核對過的行程不再呼叫 PowerShell');
  const d = harness({ info: null });
  await d.on();
  assert.equal(d.svc.view().state, 'absent');
});

test('子代理、節點不存在、服務沒在聆聽都不啟用', async () => {
  const a = harness(); a.node.parentId = 'p';
  await a.on();
  assert.equal(a.svc.activeNodeId(), null);
  const b = harness({ port: null });
  await b.on();
  assert.equal(b.svc.activeNodeId(), null);
  assert.equal(b.svc.view().serviceReady, false);
  const c = harness();
  await c.svc.configure({ allowed: true, nodeId: 'ghost' });
  assert.equal(c.svc.activeNodeId(), null);
});

test('偵測不到要連續 30 秒才停用;中途回來就不停用', async () => {
  const h = harness();
  await h.on();
  h.raw = null;
  h.t += 10_000; await h.svc.refresh();
  assert.equal(h.svc.view().state, 'absent');
  assert.equal(h.svc.activeNodeId(), 'n1', '還在防閃爍時間內');
  h.raw = presence(); h.t += 10_000; await h.svc.refresh();
  assert.equal(h.svc.view().state, 'connected');
  h.raw = null;
  h.t += 29_000; await h.svc.refresh();
  assert.equal(h.svc.activeNodeId(), 'n1');
  h.t += 1_500; await h.svc.refresh();
  assert.equal(h.svc.activeNodeId(), null);
  await h.svc.settled();
  assert.equal(h.removes, 1, '停用時刪除 companion.json');
  assert.deepEqual(h.changes.at(-1).active, { from: 'n1', to: null });
});

test('行程不在、Hoshimi 關掉 AI 對話也走 30 秒防閃爍;取消允許立刻停用', async () => {
  const h = harness();
  await h.on();
  h.alive = false; h.t += 5_000; await h.svc.refresh();
  assert.equal(h.svc.activeNodeId(), 'n1');
  h.alive = true; h.raw = presence({ companionEnabled: false }); h.t += 31_000; await h.svc.refresh();
  assert.equal(h.svc.view().state, 'companion_off');
  assert.equal(h.svc.activeNodeId(), null);
  const g = harness();
  await g.on();
  await g.svc.configure({ allowed: false, nodeId: 'n1' });
  assert.equal(g.svc.activeNodeId(), null);
  assert.equal(g.svc.view().state, 'off');
});

test('每次啟用與換節點都換新的權杖;改名只重寫(權杖不變)', async () => {
  const h = harness();
  await h.on();
  const t1 = h.writes[0].token;
  await h.svc.configure({ allowed: false, nodeId: 'n1' });
  await h.on();
  const t2 = h.writes.at(-1).token;
  assert.notEqual(t1, t2);
  h.node.name = 'Atlas 2';
  h.svc.nodeRenamed('n1');
  await h.svc.settled();
  assert.equal(h.writes.at(-1).nodeName, 'Atlas 2');
  assert.equal(h.writes.at(-1).token, t2);
  // 換節點
  const other = { ...h.node, id: 'n2', name: 'Vega', queued: [] };
  const prevNode = h.svc;
  h.node = other;
  await h.svc.configure({ allowed: true, nodeId: 'n2' });
  await h.svc.settled();
  assert.equal(prevNode.activeNodeId(), 'n2');
  assert.notEqual(h.writes.at(-1).token, t2);
  assert.ok(h.changes.some(c => c.active && c.active.from === 'n1' && c.active.to === 'n2'));
});

test('行程不在就不叫 PowerShell;核對過的行程 60 秒後再核對一次(行程編號重複使用)', async () => {
  const h = harness({ alive: false });
  await h.on();
  await h.svc.refresh(); await h.svc.refresh();
  assert.equal(h.infoCalls, 0);
  assert.equal(h.svc.view().state, 'absent');
  h.alive = true;
  await h.svc.refresh();
  assert.equal(h.infoCalls, 1);
  assert.equal(h.svc.view().state, 'connected');
  h.t += 30_000; await h.svc.refresh();
  assert.equal(h.infoCalls, 1);
  h.info = { name: 'chrome', startedAt: START };
  h.t += 31_000; await h.svc.refresh();
  assert.equal(h.infoCalls, 2);
  assert.equal(h.svc.view().state, 'absent', '同一個編號換成別的程式');
});

test('寫檔失敗時通道照開,下次檢查重寫', async () => {
  const h = harness({ writeFails: true });
  await h.on();
  assert.equal(h.svc.activeNodeId(), 'n1');
  assert.equal(h.writes.length, 0);
  h.writeFails = false;
  await h.svc.refresh(); await h.svc.settled();
  assert.equal(h.writes.length, 1);
  await h.svc.refresh(); await h.svc.settled();
  assert.equal(h.writes.length, 1, '寫成功後不再重寫');
});

test('停用時等刪檔的重試做完才寫新檔', async () => {
  const order = [];
  const h = harness();
  let release;
  h.svc.d.removeHandshake = () => { order.push('remove-start'); return new Promise(r => { release = () => { order.push('remove-end'); r(); }; }); };
  const w = h.svc.d.writeHandshake;
  h.svc.d.writeHandshake = async d => { order.push('write'); return w(d); };
  await h.on();
  await h.svc.configure({ allowed: false, nodeId: 'n1' });
  const again = h.on();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(order, ['write', 'remove-start']);
  release();
  await again; await h.svc.settled();
  assert.deepEqual(order, ['write', 'remove-start', 'remove-end', 'write']);
});

test('stop():刪掉檔案、權杖失效', async () => {
  const h = harness();
  await h.on();
  const tok = h.writes[0].token;
  h.svc.stop();
  assert.ok(h.removes >= 1);
  assert.equal(h.svc.authorized(`Bearer ${tok}`), false);
});

// ---------- 回合

test('一句話的完整流程:排隊 → 執行 → 授權等待 → 完成(表情與朗讀)', async () => {
  const h = harness();
  await h.on();
  const v = h.svc.say('  今天天氣如何?  ');
  assert.equal(v.status, 'queued');
  assert.equal(v.position, 1);
  assert.equal(h.node.queued[0].text, '今天天氣如何?');
  assert.deepEqual(h.node.queued[0].from, { id: 'companion', name: '桌面角色', companion: { turnId: v.turnId } });
  const tid = h.start();
  assert.equal(h.svc.turn(v.turnId).status, 'working');
  h.node.pendingApproval = { summary: '要執行 npm test' };
  assert.equal(h.svc.turn(v.turnId).status, 'awaiting_approval');
  h.node.pendingApproval = null;
  h.end(tid, 'done', '[expr:smile] 今天是晴天。適合出門走走。');
  const done = h.svc.turn(v.turnId);
  assert.equal(done.status, 'done');
  assert.equal(done.expr, 'smile');
  assert.equal(done.text, '今天是晴天。適合出門走走。');
  assert.ok(!done.spoken.includes('[expr:'));
  assert.ok(done.spoken.length > 0);
});

test('不合格式的表情標籤:expr 為 null,文字照原樣', async () => {
  const h = harness();
  await h.on();
  const v = h.svc.say('嗨');
  const tid = h.start();
  h.end(tid, 'done', '[expr:<script>] 嗨');
  const r = h.svc.turn(v.turnId);
  assert.equal(r.expr, null);
  assert.equal(r.text, '[expr:<script>] 嗨');
});

test('出錯、中斷的任務', async () => {
  const h = harness();
  await h.on();
  const a = h.svc.say('一'); const ta = h.start(); h.tasks.get(ta).note = '出錯了'; h.end(ta, 'failed');
  assert.equal(h.svc.turn(a.turnId).status, 'failed');
  assert.equal(h.svc.turn(a.turnId).detail, '出錯了');
  const b = h.svc.say('二'); const tb = h.start(); h.end(tb, 'interrupted');
  assert.equal(h.svc.turn(b.turnId).status, 'interrupted');
});

test('喚醒中(續接中、還沒有任務)回報 waking,不是 busy_console;接著 working、done', async () => {
  const h = harness();
  await h.on();
  h.node.state = 'sleeping';
  h.svc.d.wake = () => { h.woke++; h.node.state = 'planning'; return true; };
  const v = h.svc.say('起床囉');
  assert.equal(h.woke, 1);
  assert.equal(v.status, 'waking');
  assert.equal(h.svc.turn(v.turnId).status, 'waking');
  h.node.state = 'idle';
  assert.equal(h.svc.turn(v.turnId).status, 'queued');
  const tid = h.start();
  assert.equal(h.svc.turn(v.turnId).status, 'working');
  h.end(tid, 'done', '[expr:sleepy] 早安');
  assert.equal(h.svc.turn(v.turnId).status, 'done');
  // 有任務在跑(不是桌面的)仍是 busy_console
  const w = h.svc.say('再一句');
  h.node.state = 'working'; h.current = 'console-task';
  assert.equal(h.svc.turn(w.turnId).status, 'busy_console');
});

test('排隊時的狀態:主控台的事在忙、休眠喚醒、鎖定休眠、額度與暫停', async () => {
  const h = harness();
  await h.on();
  h.node.state = 'working'; h.current = 'other-task';
  const v = h.svc.say('嗨');
  assert.equal(h.svc.turn(v.turnId).status, 'busy_console');
  h.node.state = 'sleeping'; h.current = null;
  assert.equal(h.svc.turn(v.turnId).status, 'waking');
  h.node.sleepLock = true;
  assert.equal(h.svc.turn(v.turnId).status, 'sleeping_locked');
  h.node.state = 'idle'; h.node.sleepLock = false;
  h.node.queuePaused = '額度上限 90%';
  assert.equal(h.svc.turn(v.turnId).status, 'quota');
  h.node.queuePaused = '上一句被中斷';
  assert.equal(h.svc.turn(v.turnId).status, 'paused');
});

test('說話時休眠的節點自動喚醒;鎖定休眠不喚醒(仍排進佇列)', async () => {
  const h = harness();
  await h.on();
  h.node.state = 'sleeping';
  h.svc.say('起床');
  assert.equal(h.woke, 1);
  h.node.sleepLock = true;
  const v = h.svc.say('再起床');
  assert.equal(h.woke, 1);
  assert.equal(v.status, 'sleeping_locked');
});

test('最多 3 句沒回覆完;空白或太長拒絕;沒啟用拒絕', async () => {
  const h = harness();
  assert.throws(() => h.svc.say('嗨'), /沒有啟用/);
  await h.on();
  assert.throws(() => h.svc.say('   '), /沒有內容/);
  assert.throws(() => h.svc.say('x'.repeat(C.SAY_MAX + 1)), /太長/);
  h.svc.say('1'); h.svc.say('2'); h.svc.say('3');
  assert.throws(() => h.svc.say('4'), /還有 3 句/);
});

test('中斷:排隊中的取消(移出佇列)、執行中的中斷節點、結束的不動作', async () => {
  const h = harness();
  await h.on();
  const a = h.svc.say('一');
  const b = h.svc.say('二');
  const r = h.svc.interrupt(b.turnId);
  assert.equal(r.status, 'cancelled');
  assert.deepEqual(h.cancelled, [h.cancelled[0]]);
  assert.equal(h.node.queued.length, 1);
  h.start();
  h.svc.interrupt(a.turnId);
  assert.equal(h.interrupted, 1);
  assert.equal(h.svc.interrupt('nope'), null);
  h.svc.interrupt(b.turnId);
  assert.equal(h.cancelled.length, 1, '已結束的不再取消');
});

test('佇列項目被移除:送出中不算;不見超過 3 秒才算取消', async () => {
  const h = harness();
  await h.on();
  const v = h.svc.say('嗨');
  h.node.queued = [];
  h.sendingNow = true;
  assert.equal(h.svc.turn(v.turnId).status, 'working');
  h.sendingNow = false;
  assert.equal(h.svc.turn(v.turnId).status, 'working', '剛不見,先等等');
  h.t += 3_100;
  assert.equal(h.svc.turn(v.turnId).status, 'cancelled');
});

test('送出中被中斷:任務一開始就中斷', async () => {
  const h = harness();
  await h.on();
  const v = h.svc.say('嗨');
  const q = h.node.queued[0];
  h.node.queued = []; h.sendingNow = true;
  h.svc.interrupt(v.turnId);
  assert.equal(h.interrupted, 0);
  h.node.queued = [q]; h.sendingNow = false;
  h.start();
  assert.equal(h.interrupted, 1);
});

test('卡住超過 30 分鐘的回合不佔同時句數的名額', async () => {
  const h = harness();
  await h.on();
  h.svc.say('1'); h.svc.say('2'); h.svc.say('3');
  assert.throws(() => h.svc.say('4'));
  h.t += C.OPEN_TURN_COUNT_MS + 1;
  assert.equal(h.svc.say('5').status, 'queued');
});

test('結束的回合保留 30 分鐘後查不到', async () => {
  const h = harness();
  await h.on();
  const v = h.svc.say('嗨'); const t = h.start(); h.end(t, 'done', '好');
  h.t += C.TURN_KEEP_MS - 1000;
  assert.equal(h.svc.turn(v.turnId).status, 'done');
  h.t += 2000;
  assert.equal(h.svc.turn(v.turnId), null);
});

test('companionRules:列出六個表情、口語簡短、不能核准授權', () => {
  const r = C.companionRules('Hoshimi');
  for (const e of ['smile', 'sad', 'angry', 'surprised', 'shy', 'sleepy']) assert.ok(r.includes(e), e);
  assert.ok(r.includes('ask_node'));
  assert.ok(r.includes('不能核准'));
  assert.ok(r.includes('Hoshimi'));
});

// ---------- HTTP

async function serve(h) {
  const srv = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    void h.svc.handle(req, res, path, new URLSearchParams((req.url ?? '').split('?')[1] ?? ''));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const call = (method, path, { token, body } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, method, path, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}) } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => { const raw = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
  return { srv, call };
}

test('HTTP:沒有或錯誤的權杖、沒啟用、未知路徑一律 404', async () => {
  const h = harness();
  const { srv, call } = await serve(h);
  try {
    assert.equal((await call('POST', '/companion/say', { body: { text: '嗨' } })).status, 404, '沒啟用');
    await h.on();
    const tok = h.writes[0].token;
    assert.equal((await call('POST', '/companion/say', { body: { text: '嗨' } })).status, 404, '沒權杖');
    assert.equal((await call('POST', '/companion/say', { token: 'f'.repeat(64), body: { text: '嗨' } })).status, 404, '錯的權杖');
    assert.equal((await call('POST', '/companion/say', { token: tok.slice(0, 63), body: { text: '嗨' } })).status, 404, '長度不對');
    assert.equal((await call('GET', '/companion/nope', { token: tok })).status, 404);
    assert.equal((await call('GET', '/companion/say', { token: tok })).status, 404, '方法不對');
    assert.equal((await call('GET', '/companion/turn?id=unknown', { token: tok })).status, 404);
    assert.equal(h.node.queued.length, 0);
  } finally { srv.close(); }
});

test('HTTP:say → turn(長輪詢等到狀態改變) → interrupt', async () => {
  const h = harness();
  const { srv, call } = await serve(h);
  try {
    await h.on();
    const tok = h.writes[0].token;
    const said = await call('POST', '/companion/say', { token: tok, body: { text: '嗨' } });
    assert.equal(said.status, 200);
    assert.equal(said.body.status, 'queued');
    const id = said.body.turnId;
    const plain = await call('GET', `/companion/turn?id=${id}`, { token: tok });
    assert.equal(plain.body.status, 'queued');
    // 長輪詢:狀態變了才回
    const waiting = call('GET', `/companion/turn?id=${id}&since=queued`, { token: tok });
    await new Promise(r => setTimeout(r, 200));
    const tid = h.start();
    h.end(tid, 'done', '[expr:shy] 你好');
    const got = await waiting;
    assert.equal(got.status, 200);
    assert.equal(got.body.status, 'done');
    assert.equal(got.body.expr, 'shy');
    assert.equal(got.body.text, '你好');
    assert.deepEqual(Object.keys(got.body).sort(), ['detail', 'expr', 'position', 'spoken', 'status', 'text', 'turnId'], '不洩漏內部欄位');
    const s2 = await call('POST', '/companion/say', { token: tok, body: { text: '再一句' } });
    const ir = await call('POST', '/companion/interrupt', { token: tok, body: { turnId: s2.body.turnId } });
    assert.equal(ir.body.status, 'cancelled');
    assert.equal((await call('POST', '/companion/interrupt', { token: tok, body: { turnId: 'nope' } })).status, 404);
  } finally { srv.close(); }
});

test('HTTP:不是 JSON 400、太大 413、太多句 409', async () => {
  const h = harness();
  const { srv, call } = await serve(h);
  try {
    await h.on();
    const tok = h.writes[0].token;
    assert.equal((await call('POST', '/companion/say', { token: tok, body: '{壞' })).status, 400);
    assert.equal((await call('POST', '/companion/say', { token: tok, body: 'null' })).status, 400);
    assert.equal((await call('POST', '/companion/say', { token: tok, body: '[1]' })).status, 400);
    assert.equal((await call('POST', '/companion/say', { token: tok, body: { text: 'x'.repeat(20_000) } })).status, 413);
    for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/companion/say', { token: tok, body: { text: `第 ${i} 句` } })).status, 200);
    assert.equal((await call('POST', '/companion/say', { token: tok, body: { text: '第 4 句' } })).status, 409);
  } finally { srv.close(); }
});

test('HTTP:停用後舊權杖立刻失效', async () => {
  const h = harness();
  const { srv, call } = await serve(h);
  try {
    await h.on();
    const tok = h.writes[0].token;
    await h.svc.configure({ allowed: false, nodeId: 'n1' });
    assert.equal((await call('POST', '/companion/say', { token: tok, body: { text: '嗨' } })).status, 404);
  } finally { srv.close(); }
});

// ---------- Phase 2:主動說話、事件檔、桌面狀態

test('desktop_say:只有桌面助手本人能用;指定了但沒連線回「桌面角色沒有連線」', async () => {
  const h = harness();
  await assert.rejects(h.svc.desktopSay('n1', { text: '嗨' }), /只有桌面助手/, '還沒指定桌面助手');
  await h.svc.configure({ allowed: true, nodeId: 'n1' }); await h.svc.settled();
  await assert.rejects(h.svc.desktopSay('other', { text: '嗨' }), /只有桌面助手/);
  await assert.rejects(h.svc.desktopSay('', { text: '嗨' }), /只有桌面助手/);
  h.raw = null; h.t += 31_000; await h.svc.refresh(); await h.svc.settled();
  assert.equal(h.svc.activeNodeId(), null);
  await assert.rejects(h.svc.desktopSay('n1', { text: '嗨' }), /桌面角色沒有連線/);
  assert.equal(h.eventWrites.length, 0);
});

test('desktop_say:寫出事件檔(bootId、seq、5 分鐘過期、表情)', async () => {
  const h = harness();
  await h.on();
  const r = await h.svc.desktopSay('n1', { text: '  工作做完了  ', expr: 'smile' });
  assert.match(r, /第 1 則/);
  const f = h.eventWrites.at(-1);
  assert.deepEqual(Object.keys(f).sort(), ['bootId', 'events', 'version']);
  assert.equal(f.version, 1);
  assert.match(f.bootId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(f.events, [{ seq: 1, at: h.t, expiresAt: h.t + 5 * 60_000, text: '工作做完了', expr: 'smile' }]);
  h.t += 61_000;
  await h.svc.desktopSay('n1', { text: '[expr:shy] 我又來了' });
  const g = h.eventWrites.at(-1);
  assert.equal(g.bootId, f.bootId);
  assert.deepEqual(g.events.map(e => [e.seq, e.text, e.expr]), [[1, '工作做完了', 'smile'], [2, '我又來了', 'shy']]);
  h.t += 61_000;
  await h.svc.desktopSay('n1', { text: '沒有表情' });
  assert.equal(h.eventWrites.at(-1).events.at(-1).expr, null);
});

test('desktop_say:冷卻 60 秒(回覆剩餘秒數);/companion/say 不受影響', async () => {
  const h = harness();
  await h.on();
  await h.svc.desktopSay('n1', { text: '一' });
  h.t += 30_000;
  await assert.rejects(h.svc.desktopSay('n1', { text: '二' }), /還要 30 秒/);
  assert.equal(h.svc.say('使用者自己說的').status, 'queued');
  h.t += 29_500;
  await assert.rejects(h.svc.desktopSay('n1', { text: '二' }), /還要 1 秒/);
  h.t += 500;
  await h.svc.desktopSay('n1', { text: '二' });
  assert.equal(h.eventWrites.length, 2);
});

test('desktop_say:勿擾時段、太長、表情格式不對都拒絕,且不佔冷卻', async () => {
  const h = harness();
  await h.on();
  h.dnd = true;
  await assert.rejects(h.svc.desktopSay('n1', { text: '嗨' }), /勿擾/);
  h.dnd = false;
  await assert.rejects(h.svc.desktopSay('n1', { text: 'x'.repeat(201) }), /最多 200 字/);
  await assert.rejects(h.svc.desktopSay('n1', { text: '嗨', expr: '<b>' }), /expr/);
  await assert.rejects(h.svc.desktopSay('n1', { text: '   ' }), /需要 text/);
  await h.svc.desktopSay('n1', { text: 'x'.repeat(200) });
  assert.equal(h.eventWrites.length, 1, '前面被拒絕的不算冷卻');
});

test('事件檔:最多 10 筆、過期的移除、seq 一直遞增', async () => {
  const h = harness();
  await h.on();
  for (let i = 1; i <= 12; i++) { await h.svc.desktopSay('n1', { text: `第 ${i} 句` }); h.t += 20_000 + 60_000; }
  let ev = h.eventWrites.at(-1).events;
  assert.ok(ev.length <= 10);
  assert.equal(ev.at(-1).seq, 12);
  for (let i = 1; i < ev.length; i++) assert.equal(ev[i].seq, ev[i - 1].seq + 1);
  assert.ok(ev.every(e => e.expiresAt > h.t - 80_000), '寫出時過期的已經移除');
  // 只看上限:時間不前進的情況下(冷卻用替身關掉)
  const k = harness();
  await k.on();
  for (let i = 1; i <= 12; i++) { await k.svc.desktopSay('n1', { text: `第 ${i} 句` }); k.t += 60_000; }
  ev = k.eventWrites.at(-1).events;
  assert.equal(ev.length, 5, '5 分鐘內最多 5 句(每 60 秒一句)');
  // 上限 10:把冷卻時間推過但不讓事件過期不可能(冷卻 60 秒 × 10 = 10 分鐘 > 5 分鐘),直接檢查常數
  assert.equal(C.EVENTS_MAX, 10);
  assert.equal(C.EVENT_TTL_MS, 5 * 60_000);
});

test('停用時事件檔和 companion.json 一起刪除;重新啟用不重播舊事件、seq 不歸零', async () => {
  const h = harness();
  await h.on();
  await h.svc.desktopSay('n1', { text: '嗨' });
  await h.svc.configure({ allowed: false, nodeId: 'n1' }); await h.svc.settled();
  assert.equal(h.eventRemoves, 1);
  assert.equal(h.removes, 1);
  await h.on();
  h.t += 61_000;
  await h.svc.desktopSay('n1', { text: '又見面了' });
  assert.deepEqual(h.eventWrites.at(-1).events.map(e => e.seq), [2]);
  h.svc.stop();
  assert.equal(h.eventRemoves, 2);
});

test('desktop-status 的 companion 區塊:沒啟用時沒有;狀態與回合對應', async () => {
  const h = harness();
  assert.equal(h.svc.status(), null);
  await h.on();
  assert.deepEqual(h.svc.status(), { state: 'idle', turn: 'none' });
  const v = h.svc.say('嗨');
  assert.deepEqual(h.svc.status(), { state: 'idle', turn: 'queued' });
  const tid = h.start();
  assert.deepEqual(h.svc.status(), { state: 'working', turn: 'working' });
  h.node.pendingApproval = { summary: 'x' };
  assert.deepEqual(h.svc.status(), { state: 'awaiting', turn: 'awaiting_approval' });
  h.node.pendingApproval = null;
  h.end(tid, 'done', '好');
  assert.equal(h.svc.turn(v.turnId).status, 'done');
  assert.deepEqual(h.svc.status(), { state: 'idle', turn: 'none' });
  h.node.state = 'sleeping';
  assert.equal(h.svc.status().state, 'sleeping');
  h.node.state = 'lost';
  assert.equal(h.svc.status().state, 'error');
});

test('desktop-status:schema 仍是 nexus.desktop.status/1,companion 只是選用區塊而且算進有沒有變', async () => {
  const plain = DS.desktopStatus([], [], 1);
  assert.equal(plain.schema, 'nexus.desktop.status/1');
  assert.deepEqual(Object.keys(plain).sort(), ['attention', 'board', 'nodes', 'schema', 'ts']);
  const withC = DS.desktopStatus([], [], 1, { state: 'working', turn: 'queued' });
  assert.equal(withC.schema, 'nexus.desktop.status/1');
  assert.deepEqual(Object.keys(withC).sort(), ['attention', 'board', 'companion', 'nodes', 'schema', 'ts']);
  assert.deepEqual(withC.companion, { state: 'working', turn: 'queued' });
  const bad = DS.desktopStatus([], [], 1, { state: '自由文字', turn: 'queued' });
  assert.equal(bad.companion, undefined, '不認得的代碼不放');
  // 寫檔:只有 companion 變了也要重寫
  let comp = null, t = 0;
  const writes = [];
  const w = new DS.DesktopStatusWriter('x.json', { agents: () => [], items: () => [], companion: () => comp, now: () => t, write: async (_f, d) => { writes.push(d); return true; }, remove: () => {}, minMs: 0, heartbeatMs: 1e9 });
  await w.flush();
  await w.flush();
  assert.equal(writes.length, 1, '沒變不重寫');
  comp = { state: 'idle', turn: 'none' }; t = 5;
  await w.flush();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].companion, comp);
  comp = { state: 'working', turn: 'working' }; t = 10;
  await w.flush();
  assert.equal(writes.length, 3);
  comp = null; t = 15;
  await w.flush();
  assert.equal(writes.length, 4);
  assert.equal('companion' in writes[3], false, '停用後沒有這個區塊');
  w.close();
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { console.log(`  ✗ ${name}\n    ${e?.stack ?? e}`); }
}
console.log(passed === tests.length ? `通過:${passed}/${tests.length}` : `有 ${tests.length - passed} 項不符(${passed}/${tests.length})`);
process.exit(passed === tests.length ? 0 : 1);
