// 驗收:總任務白板第二階段(總管接手):管理模式、提議與總管建議、上限與自動暫停、承辦回報、通知總管、MCP 工具的權限與喚醒/休眠。
// 用法:在 app 資料夾執行 node tests/board-chief.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { BoardService } = await import('../src/main/board.ts');
const { ChiefNotifier, MAX_PER_HOUR, NOTIFY_LEAD, QUIET_NOTE, URGENT_DELAY_MS } = await import('../src/main/board-chief.ts');
const { boardTool } = await import('../src/main/board-tools.ts');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function rig() {
  const db = new Map(), settings = new Map(), queued = [], cancelled = [], changes = [], notes = [], notified = [], slept = [], woke = [];
  let t = 1000;
  const agents = [
    { id: 'chief', name: 'Hestia', cwd: 'C:/lobby', parentId: null, backend: 'claude', state: 'idle', character: '', queued: [] },
    { id: 'a1', name: 'Imare', cwd: 'C:/p/anima', parentId: null, backend: 'claude', state: 'idle', character: '', queued: [] },
    { id: 'a2', name: 'Orin', cwd: 'C:/p/anima', parentId: null, backend: 'codex', state: 'sleeping', character: '', queued: [] },
    { id: 'x9', name: 'Outsider', cwd: 'C:/other', parentId: null, backend: 'codex', state: 'idle', character: '', queued: [] },
  ];
  const svc = new BoardService({
    load: () => [...db.values()], save: i => db.set(i.id, structuredClone(i)),
    getSetting: k => settings.get(k) ?? null, setSetting: (k, v) => settings.set(k, v),
    agents: () => agents,
    knownProjects: async () => [{ id: 'c:/p/anima', name: 'anima' }, { id: 'c:/lobby', name: 'agent lobby' }, { id: 'c:/other', name: 'other' }],
    projectOf: async cwd => ({ id: cwd.toLowerCase() }),
    enqueue: (agentId, text, from) => { const id = `q${queued.length + 1}`; queued.push({ id, agentId, text, from }); return id; },
    cancelQueued: (a, q) => { cancelled.push(q); svc.queueCancelled(q); },
    task: () => undefined, queuedIds: () => [],
    broadcast: () => {},
    changed: (prev, next) => changes.push({ prev, next }),
    now: () => (t += 10),
  });
  const deps = {
    board: svc, isChief: id => id === 'chief', agents: () => agents,
    wake: async id => { woke.push(id); agents.find(a => a.id === id).state = 'idle'; },
    sleep: async id => { slept.push(id); agents.find(a => a.id === id).state = 'sleeping'; },
    sleepBlocker: id => (agents.find(a => a.id === id).state !== 'idle' ? '正在執行' : null),
    note: (id, text) => notes.push({ id, text }),
    notifyUser: (title, body) => notified.push({ title, body }),
    chiefPower: () => settings.get('board:chiefPower') !== '0',
  };
  const tool = (caller, name, args) => boardTool(deps, caller, name, args);
  return { svc, db, settings, queued, cancelled, changes, notes, notified, slept, woke, agents, tool };
}
const CHIEF = { kind: 'chief', id: 'chief', name: 'Hestia' };
const shared = r => r.svc.setProject('c:/p/anima', { mode: 'shared' });

test('使用者管理:總管新增變成提議,使用者上白板或婉拒;提議不能派', async () => {
  const r = rig();
  const p = await r.svc.chiefCreate({ projectId: 'c:/p/anima', title: '總管覺得要做的事' }, CHIEF);
  assert.ok(p.proposal && p.proposal.by.kind === 'chief');
  assert.throws(() => r.svc.assign(p.id, 'a1'), /提議/);
  await assert.rejects(r.svc.chiefAssign(p.id, 'a1', '', CHIEF), /提議/);
  assert.equal(r.svc.acceptProposal(p.id).proposal, undefined);
  const q = await r.svc.chiefCreate({ projectId: 'c:/p/anima', title: '另一個' }, CHIEF);
  r.svc.declineProposal(q.id);
  assert.equal(r.svc.get(q.id), undefined);
});

test('使用者管理:總管分派變成建議,使用者派出(可換人)或略過', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: '補遮罩' });
  const s = await r.svc.chiefAssign(a.id, 'a1', 'Imare 剛完成上一輪', CHIEF);
  assert.equal(s.status, 'todo');
  assert.deepEqual([s.suggestion.agentName, s.suggestion.reason], ['Imare', 'Imare 剛完成上一輪']);
  assert.equal(r.queued.length, 0, '只是建議,還沒排進佇列');
  const d = r.svc.dispatchSuggestion(a.id, 'a2');
  assert.equal(d.assigneeName, 'Orin'); assert.equal(d.suggestion, undefined); assert.equal(r.queued.length, 1);
  const b = await r.svc.create({ projectId: 'c:/p/anima', title: '第二件' });
  await r.svc.chiefAssign(b.id, 'a1', '', CHIEF);
  assert.equal(r.svc.skipSuggestion(b.id).suggestion, undefined);
});

test('共同管理:總管直接新增與派出;守同時進行上限;同一筆派超過 3 次自動暫停專案', async () => {
  const r = rig();
  await shared(r);
  await r.svc.setProject('c:/p/anima', { limit: 1 });
  const a = await r.svc.chiefCreate({ projectId: 'c:/p/anima', title: '直接上白板' }, CHIEF);
  assert.equal(a.proposal, undefined);
  const x = await r.svc.chiefAssign(a.id, 'a1', '', CHIEF);
  assert.equal(x.status, 'assigned');
  const b = await r.svc.chiefCreate({ projectId: 'c:/p/anima', title: '第二件' }, CHIEF);
  await assert.rejects(r.svc.chiefAssign(b.id, 'a2', '', CHIEF), /上限 1/);
  // 改派同一筆(已經在進行名額裡,不受上限擋);派到第 4 次就暫停
  await r.svc.chiefAssign(a.id, 'a2', '', CHIEF);
  await r.svc.chiefAssign(a.id, 'a1', '', CHIEF);
  await assert.rejects(r.svc.chiefAssign(a.id, 'a2', '', CHIEF), /派出或退回 3 次/);
  const p = (await r.svc.projects()).find(x => x.id === 'c:/p/anima');
  assert.ok(p.paused && p.pauseReason.includes('#1'));
  await assert.rejects(r.svc.chiefCreate({ projectId: 'c:/p/anima', title: '暫停中' }, CHIEF), /暫停/);
});

test('驗收、退回、修改:共同管理時總管可以,使用者管理時不行', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  r.svc.assign(a.id, 'a1');
  r.svc.taskStarted({ id: 't1', agentId: 'a1', agentName: 'Imare', from: { board: { itemId: a.id } } });
  r.svc.taskEnded({ id: 't1', agentId: 'a1', agentName: 'Imare', status: 'done', from: { board: { itemId: a.id } } }, '好了');
  r.svc.report(a.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'done', '好了');
  assert.throws(() => r.svc.chiefAccept(a.id, CHIEF), /使用者管理/);
  await assert.rejects(r.svc.chiefUpdate(a.id, { priority: 'high' }, CHIEF), /使用者管理/);
  await shared(r);
  assert.equal(r.svc.chiefAccept(a.id, CHIEF).status, 'done');
  assert.equal(r.svc.get(a.id).log.at(-1).actor.kind, 'chief');
  await assert.rejects(r.svc.chiefReject(a.id, '再修一下', CHIEF), /待驗收/, '已經完成的不能由總管翻回來');
});

test('承辦節點回報:只有承辦節點可以;progress 補充、stuck 卡住、done 待驗收', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  r.svc.assign(a.id, 'a1');
  r.svc.taskStarted({ id: 't1', agentId: 'a1', agentName: 'Imare', from: { board: { itemId: a.id } } });
  assert.throws(() => r.svc.report(a.id, { kind: 'node', id: 'a2' }, 'progress', '我來'), /承辦節點/);
  assert.equal(r.svc.report(a.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'progress', '做到一半').lastReport, '做到一半');
  assert.equal(r.svc.report(a.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'done', '完成並附測試').status, 'review');
  // 之後任務結束的通知不覆蓋節點自己的回報
  r.svc.taskEnded({ id: 't1', agentId: 'a1', agentName: 'Imare', status: 'done', from: { board: { itemId: a.id } } }, '別的摘要');
  assert.equal(r.svc.get(a.id).lastReport, '完成並附測試');
});

test('節點發布:兩種模式都直接上白板,只能發布到自己所屬的專案,不能同時指派;專案暫停時不行', async () => {
  const r = rig();
  const IM = { kind: 'node', id: 'a1', name: 'Imare' };
  const p = await r.svc.nodeCreate({ projectId: 'c:/p/anima', title: '我發現要補文件', assigneeId: 'a2' }, IM);
  assert.equal(p.proposal, undefined); assert.equal(p.status, 'todo'); assert.equal(p.assigneeId, null, '不能同時指派');
  assert.equal(p.createdBy.id, 'a1');
  await shared(r);
  assert.equal((await r.svc.nodeCreate({ projectId: 'c:/p/anima', title: '共同管理也一樣' }, IM)).proposal, undefined);
  await assert.rejects(r.svc.nodeCreate({ projectId: 'c:/p/anima', title: 'x' }, { kind: 'node', id: 'x9', name: 'Outsider' }), /自己所屬/);
  await r.svc.setProject('c:/p/anima', { paused: true });
  await assert.rejects(r.svc.nodeCreate({ projectId: 'c:/p/anima', title: '暫停中' }, IM), /暫停/);
});

test('節點修改:自己發布或自己承辦的可以改內容;擱置/恢復只限自己發布、還沒開工的;別人的不能動', async () => {
  const r = rig();
  const IM = { kind: 'node', id: 'a1', name: 'Imare' }, OR = { kind: 'node', id: 'a2', name: 'Orin' };
  const mine = await r.svc.nodeCreate({ projectId: 'c:/p/anima', title: '我的' }, IM);
  assert.equal((await r.svc.nodeUpdate(mine.id, { title: '我的(改)', priority: 'high' }, IM)).title, '我的(改)');
  await assert.rejects(r.svc.nodeUpdate(mine.id, { title: '亂改' }, OR), /自己發布或自己承辦/);
  assert.equal((await r.svc.nodeUpdate(mine.id, { status: 'shelved' }, IM)).status, 'shelved');
  assert.equal((await r.svc.nodeUpdate(mine.id, { status: 'todo' }, IM)).status, 'todo');
  await assert.rejects(r.svc.nodeUpdate(mine.id, { status: 'done' }, IM), /shelved/);
  // 使用者發布、派給 Orin:Orin 可以改內容,但不能擱置
  const theirs = await r.svc.create({ projectId: 'c:/p/anima', title: '使用者的' });
  r.svc.assign(theirs.id, 'a2');
  assert.equal((await r.svc.nodeUpdate(theirs.id, { body: '補上細節' }, OR)).body, '補上細節');
  await assert.rejects(r.svc.nodeUpdate(theirs.id, { status: 'shelved' }, OR), /只有發布/);
  await assert.rejects(r.svc.nodeUpdate(theirs.id, { body: 'x' }, IM), /自己發布或自己承辦/);
  // 自己發布但已經開工的不能擱置
  r.svc.assign(mine.id, 'a1');
  r.svc.taskStarted({ id: 'tm', agentId: 'a1', agentName: 'Imare', from: { board: { itemId: mine.id } } });
  await assert.rejects(r.svc.nodeUpdate(mine.id, { status: 'shelved' }, IM), /還沒開工/);
  // 專案暫停時白板凍結;移出成員後不能再改舊項目
  await r.svc.setProject('c:/p/anima', { paused: true });
  await assert.rejects(r.svc.nodeUpdate(theirs.id, { body: '暫停中' }, OR), /暫停/);
  await r.svc.setProject('c:/p/anima', { paused: false, removeMembers: ['a2'] });
  await assert.rejects(r.svc.nodeUpdate(theirs.id, { body: '移出後' }, OR), /不是這個專案的成員/);
});

test('通知總管:合併、略過總管自己的動作與提議、總管待命才送、每小時上限', () => {
  const r = rig();
  let timer = null;
  const sent = [];
  const n = new ChiefNotifier({
    chief: () => r.agents[0], settingsOf: id => r.svc.settingsOf(id),
    enqueue: (agentId, text) => { sent.push({ agentId, text }); return 'q'; },
    notifyUser: (title, body) => r.notified.push({ title, body }),
    setTimer: fn => { timer = fn; return 1; },
  });
  const item = (over = {}) => ({ id: 'i1', seq: 1, projectId: 'c:/p/anima', projectName: 'anima', title: '補遮罩', status: 'doing', assigneeName: 'Imare', lastReport: '', log: [{ actor: { kind: 'node' }, kind: 'review', text: '好了' }], ...over });
  n.onChange(item(), item({ status: 'review', lastReport: '已修好' }));
  n.onChange(item(), item({ id: 'i2', seq: 2, title: '總管自己派的', status: 'assigned', log: [{ actor: { kind: 'chief' }, kind: 'assigned', text: '' }] }));
  n.onChange(undefined, item({ id: 'i3', seq: 3, proposal: { by: { kind: 'node' } } }));
  assert.ok(timer, '排了合併的計時器');
  r.agents[0].state = 'working';
  timer(); timer = null;
  assert.equal(sent.length, 0, '總管忙時不送');
  r.agents[0].state = 'idle';
  n.tick();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.startsWith(NOTIFY_LEAD) && sent[0].text.includes('#1 補遮罩') && sent[0].text.includes('待驗收') && sent[0].text.includes('已修好'));
  assert.ok(!sent[0].text.includes('#2') && !sent[0].text.includes('#3'));
  for (let i = 0; i < MAX_PER_HOUR + 2; i++) { n.onChange(item(), item({ status: 'stuck', id: `k${i}` })); n.flush(); }
  assert.equal(sent.length, MAX_PER_HOUR);
  assert.ok(!n.silenced, '超過上限不會停掉通知(只延後)');
  assert.ok(n.deferredUntil > 0 && r.notified.some(x => x.title.includes('延後')));
  n.resume();
  assert.equal(n.deferredUntil, 0);
  assert.equal(sent.length, MAX_PER_HOUR + 1, '恢復後累積的變化馬上合併送出');
});

test('通知總管(白板 #26):超過每小時上限時延後合併,不丟掉;窗口空出來就送;手動暫停才會停', async () => {
  const r = rig();
  let now = 1_000_000, timer = null, timerMs = 0;
  const sent = [];
  const n = new ChiefNotifier({
    chief: () => r.agents[0], settingsOf: id => r.svc.settingsOf(id),
    enqueue: (agentId, text) => { sent.push(text); return 'q'; },
    notifyUser: (title, body) => r.notified.push({ title, body }),
    now: () => now, setTimer: (fn, ms) => { timer = fn; timerMs = ms; return 1; }, clearTimer: () => { timer = null; },
  });
  const item = (id, seq, over = {}) => ({ id, seq, projectId: 'c:/p/anima', projectName: 'anima', title: `項目${seq}`, status: 'review', assigneeName: 'Imare', lastReport: '好了', log: [{ actor: { kind: 'node' }, kind: 'review', text: '好了' }], ...over });
  // 照實際的流程:合併或延後的計時器到時間才送(計時器的回呼會先清掉自己再 flush)
  const fire = () => { const f = timer; timer = null; assert.ok(f, '應該排了計時器'); f(); };
  // 凌晨的情況:半小時內 8 則都送到了
  for (let i = 1; i <= MAX_PER_HOUR; i++) { now += 4 * 60_000; n.onChange(item(`a${i}`, i, { status: 'doing' }), item(`a${i}`, i)); fire(); }
  assert.equal(sent.length, MAX_PER_HOUR);
  // 第 9、10 則(#16、#20 交件):不丟掉,排到最早那則滿一小時
  now += 5 * 60_000;
  n.onChange(item('b16', 16, { status: 'doing' }), item('b16', 16));
  fire();
  assert.equal(sent.length, MAX_PER_HOUR, '第 9 則先不送');
  assert.ok(n.deferredUntil > now && timer, '排了延後送出的計時器');
  assert.ok(timerMs > 20 * 60_000, '排到最早那則滿一小時');
  assert.equal(r.notified.filter(x => x.title.includes('延後')).length, 1, '系統通知只跳一次');
  n.onChange(item('b20', 20, { status: 'doing' }), item('b20', 20));
  n.tick();
  assert.equal(sent.length, MAX_PER_HOUR, '時間還沒到,總管待命也先不送');
  assert.equal(r.notified.filter(x => x.title.includes('延後')).length, 1);
  // 時間到:合併成一則送出,兩筆都在
  now = n.deferredUntil + 1;
  fire();
  assert.equal(sent.length, MAX_PER_HOUR + 1);
  assert.ok(sent.at(-1).includes('#16 項目16') && sent.at(-1).includes('#20 項目20') && sent.at(-1).includes('待驗收'));
  assert.equal(n.deferredUntil, 0);
  // 時間到時總管在忙:等它回到待命(tick)再送
  now += 60_000;
  for (let i = 0; i < 3; i++) n.onChange(item(`c${i}`, 30 + i, { status: 'doing' }), item(`c${i}`, 30 + i));
  fire();
  assert.ok(n.deferredUntil > 0, '窗口還是滿的,再延後');
  now = n.deferredUntil + 1; r.agents[0].state = 'working';
  fire();
  assert.equal(sent.length, MAX_PER_HOUR + 1, '總管忙時先不送');
  r.agents[0].state = 'idle';
  n.tick();
  assert.ok(sent.at(-1).includes('#30') && sent.at(-1).includes('#32'), '回到待命就送出');
  // 延後期間專案被暫停:那些變化拿掉,沒有要送的就不延後、也不再跳「幾點會送」
  now += 60_000;
  n.onChange(item('p1', 50, { status: 'doing' }), item('p1', 50));
  fire();
  assert.ok(n.deferredUntil > 0, '窗口滿了先延後');
  const notices = r.notified.length;
  await r.svc.setProject('c:/p/anima', { paused: true });
  now = n.deferredUntil + 1;
  fire();
  assert.equal(n.deferredUntil, 0, '全被暫停時清掉延後');
  assert.ok(!sent.at(-1).includes('#50'), '暫停專案的變化不送');
  assert.equal(r.notified.length, notices, '不再跳延後通知');
  await r.svc.setProject('c:/p/anima', { paused: false });
  // 使用者手動暫停才真的停
  n.silenced = true;
  n.onChange(item('d1', 40, { status: 'doing' }), item('d1', 40));
  const before = sent.length;
  fire();
  assert.equal(sent.length, before, '手動暫停時不送');
  n.resume();
  assert.ok(sent.at(-1).includes('#40'), '恢復後送出');
});

test('防呆:重派次數只算恢復運作之後總管派出/退回的;使用者自己派的不算', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  r.svc.assign(a.id, 'a1'); r.svc.assign(a.id, 'a2'); r.svc.assign(a.id, 'a1'); // 使用者派 3 次
  await shared(r);
  assert.equal((await r.svc.chiefAssign(a.id, 'a2', '', CHIEF)).assigneeName, 'Orin', '使用者派的不算進總管的次數');
  await r.svc.chiefAssign(a.id, 'a1', '', CHIEF);
  await r.svc.chiefAssign(a.id, 'a2', '', CHIEF);
  await assert.rejects(r.svc.chiefAssign(a.id, 'a1', '', CHIEF), /3 次/);
  await r.svc.setProject('c:/p/anima', { paused: false });
  assert.equal((await r.svc.chiefAssign(a.id, 'a1', '', CHIEF)).status, 'assigned', '恢復運作後重新計算,不會一碰就又暫停');
});

test('總管退回:只限共同管理的待驗收項目,也算重派次數;使用者驗收完成的不能由總管翻回', async () => {
  const r = rig();
  await shared(r);
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  const finish = (tid) => {
    r.svc.taskStarted({ id: tid, agentId: 'a1', agentName: 'Imare', from: { board: { itemId: a.id } } });
    r.svc.taskEnded({ id: tid, agentId: 'a1', agentName: 'Imare', status: 'done', from: { board: { itemId: a.id } } }, '好了');
    r.svc.report(a.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'done', '好了');
  };
  await r.svc.chiefAssign(a.id, 'a1', '', CHIEF); finish('t1');
  await r.svc.chiefReject(a.id, '再修', CHIEF); finish('t2');
  await r.svc.chiefReject(a.id, '再修', CHIEF); finish('t3');
  await assert.rejects(r.svc.chiefReject(a.id, '再修', CHIEF), /3 次/);
  await r.svc.setProject('c:/p/anima', { paused: false });
  r.svc.accept(a.id);
  await assert.rejects(r.svc.chiefReject(a.id, '翻回來', CHIEF), /待驗收/);
});

test('總管分派:只能派給專案成員;只能派待辦或卡住的(待驗收不行);狀態變了就清掉建議', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  await assert.rejects(r.svc.chiefAssign(a.id, 'x9', '', CHIEF), /不是這個專案的成員/);
  await assert.rejects(r.svc.chiefAssign(a.id, 'chief', '', CHIEF), /不是這個專案的成員/);
  await r.svc.chiefAssign(a.id, 'a1', '', CHIEF);
  assert.ok(r.svc.get(a.id).suggestion);
  const done = r.svc.setStatus(a.id, 'done');
  assert.equal(done.suggestion, undefined, '標成完成時清掉建議');
  const b = await r.svc.create({ projectId: 'c:/p/anima', title: 'y' });
  r.svc.assign(b.id, 'a1');
  r.svc.taskStarted({ id: 'tb', agentId: 'a1', agentName: 'Imare', from: { board: { itemId: b.id } } });
  r.svc.taskEnded({ id: 'tb', agentId: 'a1', agentName: 'Imare', status: 'done', from: { board: { itemId: b.id } } }, '好了');
  r.svc.report(b.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'done', '好了');
  await assert.rejects(r.svc.chiefAssign(b.id, 'a2', '', CHIEF), /待驗收/);
});

test('承辦節點在已指派(還在佇列)時回報卡住:取消佇列那一筆,不佔名額也不會再開工', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  r.svc.assign(a.id, 'a1');
  const s = r.svc.report(a.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'stuck', '缺資料');
  assert.equal(s.status, 'stuck'); assert.equal(s.queued, undefined);
  assert.deepEqual(r.cancelled, ['q1']);
});

test('通知總管:總管通話中先累積,掛斷後(tick)合併補送', () => {
  const r = rig();
  const sent = [];
  let onCall = true, timer = null;
  const n = new ChiefNotifier({
    chief: () => r.agents[0], settingsOf: id => r.svc.settingsOf(id),
    enqueue: (agentId, text) => { sent.push(text); return 'q'; },
    held: id => onCall && id === 'chief',
    notifyUser: () => {}, setTimer: fn => { timer = fn; return 1; },
  });
  const item = (over = {}) => ({ id: 'i1', seq: 1, projectId: 'c:/p/anima', projectName: 'anima', title: 't', status: 'doing', assigneeName: 'Imare', lastReport: '', log: [{ actor: { kind: 'node' }, kind: 'review', text: '' }], ...over });
  n.onChange(item(), item({ status: 'review' }));
  n.onChange(item({ id: 'i2', seq: 2 }), item({ id: 'i2', seq: 2, status: 'stuck' }));
  timer(); timer = null;
  assert.equal(n.flush(), false, '通話中不送(合併時間到了也一樣)');
  onCall = false;
  n.tick();
  assert.equal(sent.length, 1, '掛斷後合併成一則');
  assert.ok(sent[0].includes('#1') && sent[0].includes('#2'));
});

test('通知總管:派出、開工不通知;排進佇列失敗時保留變化;總管佇列暫停時不送', () => {
  const r = rig();
  const sent = [];
  let fail = true;
  const n = new ChiefNotifier({
    chief: () => r.agents[0], settingsOf: id => r.svc.settingsOf(id),
    enqueue: (agentId, text) => { if (fail) throw new Error('佇列已滿'); sent.push(text); return 'q'; },
    notifyUser: () => {}, setTimer: () => 1,
  });
  const item = (over = {}) => ({ id: 'i1', seq: 1, projectId: 'c:/p/anima', projectName: 'anima', title: 't', status: 'assigned', assigneeName: '', lastReport: '', log: [{ actor: { kind: 'node' }, kind: 'started', text: '' }], ...over });
  n.onChange(item({ status: 'assigned' }), item({ status: 'doing' }));
  n.onChange(item({ status: 'todo' }), item({ status: 'assigned', log: [{ actor: { kind: 'user' }, kind: 'assigned', text: '' }] }));
  assert.equal(n.flush(), false, '派出與開工沒有東西要送');
  n.onChange(item({ status: 'doing' }), item({ status: 'review' }));
  assert.equal(n.flush(), false);
  fail = false;
  r.agents[0].queuePaused = '額度上限';
  assert.equal(n.flush(), false, '總管佇列暫停時不送');
  r.agents[0].queuePaused = null;
  assert.equal(n.flush(), true, '失敗那次的變化保留下來,這次送出');
  assert.ok(sent[0].includes('待驗收'));
});

test('board_view 的 item:看單一項目的完整說明、回報與紀錄;非成員看不到;通知裡的長回報截到 400 字(白板 #219)', async () => {
  const r = rig();
  const long = '回報'.repeat(300);
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'anima 的事', body: '說明內文' });
  await r.svc.create({ projectId: 'c:/other', title: '別的專案的事' });
  r.svc.assign(a.id, 'a1');
  r.svc.report(a.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'progress', long);
  const v = await r.tool('chief', 'board_view', { item: '#1' });
  assert.ok(v.includes('#1') && v.includes('說明內文') && v.includes(long) && v.includes('最近紀錄'), v);
  const list = await r.tool('chief', 'board_view', {});
  assert.ok(list.includes('已截斷') && list.includes('item: "#1"') && !list.includes(long));
  assert.ok((await r.tool('a1', 'board_view', { item: a.id })).includes('說明內文'), '也可以用 id');
  await assert.rejects(r.tool('a1', 'board_view', { item: '#2' }), /不屬於/);
  r.svc.assign(r.svc.list().find(x => x.seq === 2).id, 'a1');
  assert.ok((await r.tool('a1', 'board_view', { item: '#2' })).includes('別的專案的事'), '承辦節點看得到自己承辦的項目');
  await assert.rejects(r.tool('chief', 'board_view', { item: '#99' }));
  const sent = [];
  let timer = null;
  const n = new ChiefNotifier({ chief: () => r.agents[0], settingsOf: id => r.svc.settingsOf(id), enqueue: (_, text) => { sent.push(text); return 'q'; }, notifyUser: () => {}, setTimer: fn => { timer = fn; return 1; } });
  const item = (over = {}) => ({ id: 'i1', seq: 1, projectId: 'c:/p/anima', projectName: 'anima', title: 't', status: 'doing', assigneeName: 'Imare', lastReport: '', log: [{ actor: { kind: 'node' }, kind: 'review', text: '' }], ...over });
  n.onChange(item(), item({ status: 'review', lastReport: long }));
  timer?.(); n.tick();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes('回報'.repeat(200)) && !sent[0].includes(long) && sent[0].includes('共 600 字'), sent[0]);
});

test('工具:關閉的專案不列在 board_view、不算可以發布的專案,也不能用 board_act create(白板 #265)', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'anima 的事' });
  r.svc.setStatus(a.id, 'done');
  await r.svc.setProject('c:/other', { closed: true });
  let v = await r.tool('chief', 'board_view', {});
  assert.ok(/可以發布的專案:[^\n]*agent lobby/.test(v));
  assert.ok(!/可以發布的專案:[^\n]*other/.test(v), '關閉的專案不算可以發布');
  assert.ok(/已關閉的專案[^\n]*other/.test(v), '總管看得到關閉的名稱');
  await r.svc.setProject('c:/p/anima', { closed: true });
  v = await r.tool('chief', 'board_view', {});
  assert.ok(!v.includes('anima 的事'), '關閉專案的項目不列出');
  assert.ok(/已關閉的專案[^\n]*anima/.test(v));
  assert.ok(!(await r.tool('a1', 'board_view', {})).includes('已關閉的專案'), '只有總管看得到關閉清單');
  await assert.rejects(r.tool('chief', 'board_act', { action: 'create', project: 'anima', title: '新的' }), /已經關閉/);
  await r.svc.setProject('c:/p/anima', { closed: false });
  v = await r.tool('chief', 'board_view', {});
  assert.ok(v.includes('anima') && !/已關閉的專案[^\n]*anima/.test(v), '叫回後恢復');
  assert.ok((await r.tool('chief', 'board_act', { action: 'create', project: 'anima', title: '叫回後的新項目' })).length > 0);
});

test('工具:board_view 總管看全部、其他節點只看自己的專案;board_act 的權限', async () => {
  const r = rig();
  await r.svc.create({ projectId: 'c:/p/anima', title: 'anima 的事' });
  await r.svc.create({ projectId: 'c:/other', title: '別的專案的事' });
  const all = await r.tool('chief', 'board_view', {});
  assert.ok(all.includes('anima 的事') && all.includes('別的專案的事'));
  const mine = await r.tool('a1', 'board_view', {});
  assert.ok(mine.includes('anima 的事') && !mine.includes('別的專案的事'));
  await assert.rejects(r.tool('a1', 'board_act', { action: 'assign', item: '#1', node: 'Imare' }), /只有總管/);
  const s = await r.tool('chief', 'board_act', { action: 'assign', item: '#1', node: 'Imare', reason: '最熟' });
  assert.ok(s.includes('建議') && s.includes('等使用者按'));
  const c = await r.tool('a1', 'board_act', { action: 'create', project: 'anima', title: '我提議' });
  assert.ok(c.includes('已上白板'), '其他節點發布直接上白板');
  const v = await r.tool('a1', 'board_view', {});
  assert.ok(v.includes('可以發布待辦'), v);
  const u = await r.tool('a1', 'board_act', { action: 'update', item: c.match(/#(\d+)/)[1], priority: 'high' });
  assert.ok(u.includes('已更新'));
  const nu = await r.tool('chief', 'board_act', { action: 'notify_user', text: '今天的進度都完成了' });
  assert.ok(nu.includes('系統通知') && r.notified.at(-1).body === '今天的進度都完成了');
  await assert.rejects(r.tool('chief', 'board_act', { action: 'fly' }), /action 只能是/);
});

test('node_power:只有總管、設定可以關、不能對自己、休眠有防呆、留下說明', async () => {
  const r = rig();
  await assert.rejects(r.tool('a1', 'node_power', { action: 'wake', node: 'Orin' }), /只有總管/);
  await assert.rejects(r.tool('chief', 'node_power', { action: 'sleep', node: 'Hestia' }), /自己/);
  assert.ok((await r.tool('chief', 'node_power', { action: 'wake', node: 'Orin' })).includes('已喚醒'));
  assert.deepEqual(r.woke, ['a2']);
  r.agents[1].state = 'working';
  await assert.rejects(r.tool('chief', 'node_power', { action: 'sleep', node: 'Imare' }), /正在執行/);
  r.agents[1].state = 'idle';
  assert.ok((await r.tool('chief', 'node_power', { action: 'sleep', node: 'Imare' })).includes('已讓'));
  assert.ok(r.notes.some(x => x.id === 'a1' && x.text.includes('總管 Hestia 讓這個節點休眠')));
  r.settings.set('board:chiefPower', '0');
  await assert.rejects(r.tool('chief', 'node_power', { action: 'wake', node: 'Imare' }), /關掉/);
});

// 白板 #42:精簡通知(純進度不叫醒總管、重複不列、待驗收/卡住快路徑),開關關掉回到原行為
function quietRig(quiet = true) {
  const r = rig();
  let now = 5_000_000;
  const timers = [];
  const sent = [];
  const opt = { quiet };
  const n = new ChiefNotifier({
    chief: () => r.agents[0], settingsOf: id => r.svc.settingsOf(id),
    enqueue: (agentId, text) => { sent.push(text); return 'q'; },
    notifyUser: (title, body) => r.notified.push({ title, body }),
    quiet: () => opt.quiet,
    now: () => now,
    setTimer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    clearTimer: t => { t.live = false; },
  });
  const live = () => timers.filter(t => t.live);
  const fire = () => { const t = live().at(-1); assert.ok(t, '應該排了計時器'); t.live = false; t.fn(); };
  const item = (id, seq, over = {}) => ({ id, seq, projectId: 'c:/p/anima', projectName: 'anima', title: `項目${seq}`, status: 'doing', assigneeName: 'Imare', lastReport: '', log: [{ actor: { kind: 'node' }, kind: 'started', text: '' }], ...over });
  const progress = (id, seq, text) => n.onChange(item(id, seq), item(id, seq, { lastReport: text, log: [{ actor: { kind: 'node' }, kind: 'started', text: '' }, { actor: { kind: 'node' }, kind: 'reported', text }] }));
  const toReview = (id, seq, text) => n.onChange(item(id, seq), item(id, seq, { status: 'review', lastReport: text, log: [{ actor: { kind: 'node' }, kind: 'review', text }] }));
  return { r, n, sent, opt, live, fire, item, progress, toReview, advance: ms => { now += ms; } };
}

test('精簡通知(白板 #42):純進度回報不叫醒總管;狀態變化照送,通知附上 board_view 的說明', () => {
  const q = quietRig();
  q.progress('i1', 1, '做到一半');
  assert.equal(q.live().length, 0, '純進度沒有排通知');
  assert.equal(q.n.flush(), false);
  q.toReview('i2', 2, '好了');
  q.n.onChange(undefined, q.item('i3', 3, { status: 'todo', createdBy: { kind: 'user' }, log: [{ actor: { kind: 'user' }, kind: 'created', text: '' }] }));
  q.fire();
  assert.equal(q.sent.length, 1);
  assert.ok(q.sent[0].includes('#2 項目2') && q.sent[0].includes('待驗收') && q.sent[0].includes('#3 項目3') && q.sent[0].includes('使用者發布了新項目'));
  assert.ok(!q.sent[0].includes('#1') && !q.sent[0].includes('承辦節點回報'));
  assert.ok(q.sent[0].includes(QUIET_NOTE), '告訴總管進度要看 board_view');
});

test('精簡通知:待驗收與卡住走快路徑(合併計時器提前),一般變化仍是 30 秒', () => {
  const q = quietRig();
  q.n.onChange(undefined, q.item('i1', 1, { status: 'todo', createdBy: { kind: 'node', name: 'Orin' }, log: [{ actor: { kind: 'node' }, kind: 'created', text: '' }] }));
  assert.equal(q.live().length, 1); assert.equal(q.live()[0].ms, 30000, '一般變化 30 秒');
  q.toReview('i2', 2, '好了');
  assert.equal(q.live().length, 1, '舊的合併計時器被換掉');
  assert.equal(q.live()[0].ms, URGENT_DELAY_MS, '待驗收提前');
  q.fire();
  assert.equal(q.sent.length, 1);
  assert.ok(q.sent[0].includes('#1') && q.sent[0].includes('#2'), '提前送出時把累積的一般變化一起帶上');
  q.n.onChange(q.item('i4', 4), q.item('i4', 4, { status: 'stuck', lastReport: '缺權限', log: [{ actor: { kind: 'node' }, kind: 'stuck', text: '缺權限' }] }));
  assert.equal(q.live()[0].ms, URGENT_DELAY_MS, '卡住也走快路徑');
  q.fire();
  assert.ok(q.sent.at(-1).includes('卡住') && q.sent.at(-1).includes('缺權限'));
});

test('回合結束後太久沒回報(白板 #178):精簡通知下照樣通知總管、走快路徑;回合結束本身(純進度)不通知', () => {
  const q = quietRig();
  const ended = q.item('i1', 1, { awaitingReport: 1, lastReport: '摘要', log: [{ actor: { kind: 'node' }, kind: 'started', text: '' }, { actor: { kind: 'node' }, kind: 'reported', text: '回合結束,等承辦節點用 board_act 回報完成' }] });
  q.n.onChange(q.item('i1', 1), ended);
  assert.equal(q.live().length, 0, '回合結束不叫醒總管');
  const overdue = { ...ended, reportOverdue: 2, log: [...ended.log, { actor: { kind: 'system', name: '白板' }, kind: 'status', text: 'Imare的回合結束已經 30 分鐘,還沒回報' }] };
  q.n.onChange(ended, overdue);
  assert.equal(q.live()[0].ms, URGENT_DELAY_MS);
  q.fire();
  assert.ok(q.sent[0].includes('#1') && q.sent[0].includes('太久沒回報') && q.sent[0].includes('status=review'));
  // 補充進度清掉記號,之後再逾時要照常通知(不被「已送過」略過)
  const progressed = { ...overdue, reportOverdue: undefined, log: [...overdue.log, { actor: { kind: 'node' }, kind: 'reported', text: '還在跑' }] };
  q.n.onChange(overdue, progressed);
  q.n.onChange(progressed, { ...progressed, reportOverdue: 3, log: [...progressed.log, { actor: { kind: 'system', name: '白板' }, kind: 'status', text: '又太久沒回報' }] });
  q.fire();
  assert.equal(q.sent.length, 2, '第二次逾時照常通知');
});

test('精簡通知:同一項目、同一狀態、同一段說明已送過就不再列;內容變了照送', () => {
  const q = quietRig();
  q.toReview('i1', 1, '好了');
  q.fire();
  assert.equal(q.sent.length, 1);
  q.toReview('i1', 1, '好了');
  assert.equal(q.live().length, 0, '一模一樣的變化不再排通知');
  assert.equal(q.n.flush(), false);
  q.toReview('i1', 1, '補上測試了');
  q.fire();
  assert.equal(q.sent.length, 2);
  assert.ok(q.sent[1].includes('補上測試了'));
});

test('精簡通知關掉:回到原行為(純進度照通知、重複照列、待驗收等 30 秒、沒有附註)', () => {
  const q = quietRig(false);
  q.progress('i1', 1, '做到一半');
  assert.equal(q.live().length, 1); assert.equal(q.live()[0].ms, 30000);
  q.toReview('i2', 2, '好了');
  assert.equal(q.live().length, 1); assert.equal(q.live()[0].ms, 30000, '沒有快路徑');
  q.fire();
  assert.ok(q.sent[0].includes('承辦節點回報:做到一半') && q.sent[0].includes('#2'));
  assert.ok(!q.sent[0].includes(QUIET_NOTE));
  q.toReview('i2', 2, '好了');
  q.fire();
  assert.equal(q.sent.length, 2, '重複的照送');
  // 中途打開:立刻套用
  q.opt.quiet = true;
  q.progress('i1', 1, '又一段進度');
  assert.equal(q.live().length, 0);
});

test('精簡通知:不影響每小時上限的延後合併(快路徑不提前延後,窗口空出來一起送)', () => {
  const q = quietRig();
  for (let i = 1; i <= MAX_PER_HOUR; i++) { q.advance(60_000); q.toReview(`a${i}`, i, `好了${i}`); q.fire(); }
  assert.equal(q.sent.length, MAX_PER_HOUR);
  q.advance(60_000);
  q.n.onChange(q.item('b1', 20), q.item('b1', 20, { status: 'stuck', lastReport: '卡住了', log: [{ actor: { kind: 'node' }, kind: 'stuck', text: '卡住了' }] }));
  q.fire();
  assert.equal(q.sent.length, MAX_PER_HOUR, '上限滿了先延後');
  assert.ok(q.n.deferredUntil > 0);
  const deferTimer = q.live().at(-1);
  assert.ok(deferTimer.ms > 30 * 60_000, '排到窗口空出來');
  q.toReview('b2', 21, '交件');
  assert.equal(q.live().length, 1, '延後期間待驗收不另排計時器');
  assert.equal(q.live()[0], deferTimer, '延後的計時器沒被提前');
  assert.equal(q.r.notified.filter(x => x.title.includes('延後')).length, 1);
  q.advance(deferTimer.ms + 1);
  q.fire();
  assert.equal(q.sent.length, MAX_PER_HOUR + 1);
  assert.ok(q.sent.at(-1).includes('#20') && q.sent.at(-1).includes('#21'), '延後期間的變化合併成一則送出');
  assert.equal(q.n.deferredUntil, 0);
});

test('精簡通知:略過的進度不會遺失,總管用 board_view 看得到最新回報(接真的 BoardService)', async () => {
  const r = rig();
  const sent = [];
  const n = new ChiefNotifier({
    chief: () => r.agents[0], settingsOf: id => r.svc.settingsOf(id),
    enqueue: (agentId, text) => { sent.push(text); return 'q'; },
    notifyUser: () => {}, quiet: () => true, setTimer: () => ({}), clearTimer: () => {},
  });
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: '補遮罩' });
  r.svc.assign(a.id, 'a1');
  r.svc.taskStarted({ id: 't1', agentId: 'a1', agentName: 'Imare', from: { board: { itemId: a.id } } });
  r.changes.length = 0;
  r.svc.report(a.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'progress', '遮罩做到一半');
  for (const c of r.changes) n.onChange(c.prev, c.next);
  assert.equal(n.flush(), false, '純進度沒有要送的');
  assert.equal(sent.length, 0);
  const view = await r.tool('chief', 'board_view', {});
  assert.ok(String(view).includes('遮罩做到一半'), 'board_view 看得到最新回報');
  r.changes.length = 0;
  r.svc.report(a.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'done', '完成並附測試');
  for (const c of r.changes) n.onChange(c.prev, c.next);
  assert.equal(n.flush(), true);
  assert.ok(sent[0].includes('待驗收') && sent[0].includes('完成並附測試'));
});

test('精簡通知:總管退回後再交件,說明一樣也照通知(不被當成重複);卡住後改派再卡住也一樣', () => {
  const q = quietRig();
  q.toReview('i1', 1, '完成');
  q.fire();
  assert.equal(q.sent.length, 1);
  // 總管退回(總管的動作不通知)→ 開工 → 再交件,說明一樣
  q.n.onChange(q.item('i1', 1, { status: 'review', lastReport: '完成' }), q.item('i1', 1, { status: 'assigned', lastReport: '退回意見:補測試', log: [{ actor: { kind: 'chief' }, kind: 'rejected', text: '補測試' }] }));
  q.n.onChange(q.item('i1', 1, { status: 'assigned' }), q.item('i1', 1, { status: 'doing' }));
  q.toReview('i1', 1, '完成');
  assert.equal(q.live().length, 1, '再交件有排通知');
  q.fire();
  assert.equal(q.sent.length, 2);
  q.n.onChange(q.item('i2', 2), q.item('i2', 2, { status: 'stuck', lastReport: '缺權限', log: [{ actor: { kind: 'node' }, kind: 'stuck', text: '缺權限' }] }));
  q.fire();
  q.n.onChange(q.item('i2', 2, { status: 'stuck' }), q.item('i2', 2, { status: 'assigned', log: [{ actor: { kind: 'user' }, kind: 'assigned', text: '' }] }));
  q.n.onChange(q.item('i2', 2), q.item('i2', 2, { status: 'stuck', lastReport: '缺權限', log: [{ actor: { kind: 'node' }, kind: 'stuck', text: '缺權限' }] }));
  assert.equal(q.live().length, 1);
  q.fire();
  assert.equal(q.sent.length, 4);
});

test('白板 #6:改成共同管理時總管的提議自動上白板,總管就能分派;使用者或節點的項目不受影響', async () => {
  const r = rig();
  const p = await r.svc.chiefCreate({ projectId: 'c:/p/anima', title: '總管的提議' }, CHIEF);
  const other = await r.svc.create({ projectId: 'c:/p/anima', title: '使用者的待辦' });
  assert.ok(p.proposal);
  await assert.rejects(r.svc.chiefAssign(p.id, 'a1', '', CHIEF), /提議/);
  await shared(r);
  const now = r.svc.get(p.id);
  assert.equal(now.proposal, undefined, '自動上白板');
  assert.match(now.log.at(-1).text, /共同管理/);
  assert.equal(r.svc.get(other.id).log.length, other.log.length, '其他項目沒有多一筆紀錄');
  assert.equal((await r.svc.chiefAssign(p.id, 'a1', '', CHIEF)).status, 'assigned', '上白板後總管可以直接派');
  // 再切回使用者管理、再切成共同管理:沒有提議就不動
  await r.svc.setProject('c:/p/anima', { mode: 'user' });
  await shared(r);
  assert.equal(r.svc.get(p.id).status, 'assigned');
});

test('白板 #6:對還是提議的項目 update status=todo 會真的上白板,不再誤報;不能擱置提議', async () => {
  const r = rig();
  await shared(r);
  const p = await r.svc.create({ projectId: 'c:/p/anima', title: '舊提議' }, CHIEF, { proposal: true });
  assert.ok(p.proposal);
  await assert.rejects(r.svc.chiefAssign(p.id, 'a1', '', CHIEF), /status=todo/, '共同管理時提示怎麼轉正');
  await assert.rejects(r.svc.chiefUpdate(p.id, { status: 'shelved' }, CHIEF), /提議/);
  assert.ok(r.svc.get(p.id).proposal, '擱置失敗時還是提議');
  const out = await r.tool('chief', 'board_act', { action: 'update', item: `#${p.seq}`, status: 'todo' });
  assert.match(String(out), /待辦/);
  assert.equal(r.svc.get(p.id).proposal, undefined, '真的上白板了');
  // 只改內容、不改狀態:回報裡標明還是提議
  const q = await r.svc.create({ projectId: 'c:/p/anima', title: '另一個提議' }, CHIEF, { proposal: true });
  const out2 = await r.tool('chief', 'board_act', { action: 'update', item: `#${q.seq}`, priority: 'high' });
  assert.match(String(out2), /提議/);
  assert.ok(r.svc.get(q.id).proposal);
});

test('白板 #6:驗收失敗時說明目前狀態,已完成的寫出是誰、什麼時候結案', async () => {
  const r = rig();
  await shared(r);
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  r.svc.assign(a.id, 'a1');
  r.svc.taskStarted({ id: 't1', agentId: 'a1', agentName: 'Imare', from: { board: { itemId: a.id } } });
  r.svc.taskEnded({ id: 't1', agentId: 'a1', agentName: 'Imare', status: 'done', from: { board: { itemId: a.id } } }, '好了');
  r.svc.report(a.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'done', '好了');
  r.svc.accept(a.id);
  assert.throws(() => r.svc.chiefAccept(a.id, CHIEF), /已由使用者在 .+ 驗收/);
  const b = await r.svc.create({ projectId: 'c:/p/anima', title: 'y' });
  assert.throws(() => r.svc.chiefAccept(b.id, CHIEF), /目前是「待辦」\)/);
  r.svc.setStatus(b.id, 'done');
  assert.throws(() => r.svc.chiefAccept(b.id, CHIEF), /已由使用者在 .+ 標成完成/);
});

for (const [name, fn] of tests) { await fn(); passed++; console.log('[ok]', name); }
console.log(`\n${passed} 項通過`);
