// 驗收:總任務白板(src/shared/board.ts 的狀態變化、src/main/board.ts 的服務;用假的資料庫與核心)。
// 用法:在 app 資料夾執行 node tests/board.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const B = await import('../src/shared/board.ts');
const { BoardService, STILL_WORKING_MAX } = await import('../src/main/board.ts');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---- 假的核心 ----
function rig(extra = {}) {
  const db = new Map(), settings = new Map(), queued = [], cancelled = [], updates = [], tasks = new Map();
  let full = false;
  let t = 1000;
  const agents = [
    { id: 'a1', name: 'Imare', cwd: 'C:/p/anima', parentId: null, backend: 'claude', state: 'idle', character: '' },
    { id: 'a2', name: 'Hagemi', cwd: 'C:/lobby', parentId: null, backend: 'antigravity', state: 'sleeping', character: '' },
  ];
  const svc = new BoardService({
    load: () => [...db.values()],
    save: i => db.set(i.id, structuredClone(i)),
    getSetting: k => settings.get(k) ?? null,
    setSetting: (k, v) => settings.set(k, v),
    agents: () => agents,
    knownProjects: async () => [{ id: 'c:/p/anima', name: 'anima' }, { id: 'c:/lobby', name: 'agent lobby' }],
    projectOf: async cwd => ({ id: cwd.toLowerCase() }),
    enqueue: (agentId, text, from) => { if (full) throw new Error('佇列已滿(最多 50 筆)'); const id = `q${queued.length + 1}`; queued.push({ id, agentId, text, from }); return id; },
    task: id => tasks.get(id),
    queuedIds: agentId => queued.filter(q => q.agentId === agentId && !cancelled.includes(q.id)).map(q => q.id),
    cancelQueued: (agentId, queuedId) => { cancelled.push(queuedId); svc.queueCancelled(queuedId); },
    broadcast: u => updates.push(u),
    now: () => (t += 10),
    ...extra,
  });
  return { svc, db, settings, queued, cancelled, updates, agents, tasks, setFull: v => { full = v; } };
}
const task = (over = {}) => ({ id: 't1', agentId: 'a1', agentName: 'Imare', status: 'running', note: '', from: { id: 'board', name: '白板', board: { itemId: '' } }, ...over });

test('新增:標題必填、要是白板上的專案;編號遞增、預設待辦與中優先度', async () => {
  const { svc } = rig();
  await assert.rejects(svc.create({ projectId: 'c:/p/anima', title: '   ' }), /標題/);
  await assert.rejects(svc.create({ projectId: 'nope', title: 'x' }), /專案/);
  const a = await svc.create({ projectId: 'c:/p/anima', title: '補立繪遮罩', body: '邊緣羽化' });
  const b = await svc.create({ projectId: 'c:/p/anima', title: '第二件', priority: 'high' });
  assert.equal(a.seq, 1); assert.equal(b.seq, 2);
  assert.equal(a.status, 'todo'); assert.equal(a.priority, 'mid'); assert.equal(b.priority, 'high');
  assert.equal(a.projectName, 'anima');
  assert.equal(a.log[0].kind, 'created');
});

test('專案成員:自動算工作目錄所屬的專案,可以手動加入與移出;預設使用者管理、上限 4', async () => {
  const { svc } = rig();
  let ps = await svc.projects();
  const anima = ps.find(p => p.id === 'c:/p/anima');
  assert.deepEqual(anima.members.map(m => m.name), ['Imare']);
  assert.equal(anima.mode, 'user'); assert.equal(anima.limit, 4); assert.equal(anima.paused, false);
  ps = await svc.setProject('c:/p/anima', { addMembers: ['a2'], removeMembers: ['a1'], mode: 'shared' });
  const after = ps.find(p => p.id === 'c:/p/anima');
  assert.deepEqual(after.members.map(m => `${m.name}:${m.source}`), ['Hagemi:manual']);
  assert.equal(after.mode, 'shared');
});

test('分派:排進節點的佇列(from.board、帶專案)、狀態已指派;指令裡有項目內容與回報方式', async () => {
  const { svc, queued } = rig();
  const a = await svc.create({ projectId: 'c:/p/anima', title: '補立繪遮罩', body: '邊緣羽化要自然' });
  const x = svc.assign(a.id, 'a1');
  assert.equal(x.status, 'assigned'); assert.equal(x.assigneeName, 'Imare');
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0].from.board, { itemId: a.id });
  assert.equal(queued[0].from.project.id, 'c:/p/anima');
  assert.ok(queued[0].text.includes('#1') && queued[0].text.includes('補立繪遮罩') && queued[0].text.includes('邊緣羽化要自然') && queued[0].text.includes('status: done'));
  assert.deepEqual(x.queued, { agentId: 'a1', queuedId: 'q1' });
  assert.throws(() => svc.assign(a.id, 'nobody'), /節點/);
});

test('前置項目沒完成時不能分派', async () => {
  const { svc } = rig();
  const a = await svc.create({ projectId: 'c:/p/anima', title: '先做這個' });
  const b = await svc.create({ projectId: 'c:/p/anima', title: '再做這個', dependsOn: [a.id] });
  assert.throws(() => svc.assign(b.id, 'a1'), /前置項目.*#1/);
  svc.setStatus(a.id, 'done');
  assert.equal(svc.assign(b.id, 'a1').status, 'assigned');
});

test('任務開工 → 進行中;正常結束 → 維持進行中、等承辦節點回報(白板 #178);回報完成 → 待驗收;驗收 → 完成', async () => {
  const { svc } = rig();
  const a = await svc.create({ projectId: 'c:/p/anima', title: '補立繪遮罩' });
  svc.assign(a.id, 'a1');
  const t = task({ from: { id: 'board', name: '白板', board: { itemId: a.id } } });
  svc.taskStarted(t);
  let x = svc.get(a.id);
  assert.equal(x.status, 'doing'); assert.deepEqual(x.taskIds, ['t1']); assert.equal(x.queued, undefined);
  svc.taskEnded({ ...t, status: 'done' }, '已修正羽化並附截圖');
  x = svc.get(a.id);
  assert.equal(x.status, 'doing', '回合結束不等於做完'); assert.equal(x.lastReport, '已修正羽化並附截圖');
  assert.equal(typeof x.awaitingReport, 'number'); assert.equal(x.log.at(-1).kind, 'reported');
  assert.throws(() => svc.accept(a.id), /待驗收/);
  x = svc.report(a.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'done', '羽化修好了,附截圖');
  assert.equal(x.status, 'review'); assert.equal(x.lastReport, '羽化修好了,附截圖');
  assert.equal(x.awaitingReport, undefined, '轉成待驗收就清掉等回報的記號');
  assert.equal(svc.accept(a.id).status, 'done');
  assert.throws(() => svc.accept(a.id), /待驗收/);
});

test('任務出錯或被中斷 → 卡住;卡住的項目可以改派', async () => {
  const { svc } = rig();
  const a = await svc.create({ projectId: 'c:/p/anima', title: '模型載入' });
  svc.assign(a.id, 'a1');
  const t = task({ from: { id: 'board', name: '白板', board: { itemId: a.id } } });
  svc.taskStarted(t);
  svc.taskEnded({ ...t, status: 'failed', note: '缺權重檔' }, null);
  let x = svc.get(a.id);
  assert.equal(x.status, 'stuck'); assert.ok(x.lastReport.includes('缺權重檔'));
  // 額度恢復後的自動接續(白板 #218):只接仍被同一個任務卡住的項目
  assert.ok(svc.canResume(a.id, t.id));
  assert.ok(!svc.canResume(a.id, 'other'));
  assert.equal(svc.assign(a.id, 'a2').assigneeName, 'Hagemi');
  assert.ok(!svc.canResume(a.id, t.id), '改派之後不接續');
  const t2 = task({ id: 't2', agentId: 'a2', agentName: 'Hagemi', from: { id: 'board', name: '白板', board: { itemId: a.id } } });
  svc.taskStarted(t2);
  svc.taskEnded({ ...t2, status: 'interrupted' }, null);
  x = svc.get(a.id);
  assert.equal(x.status, 'stuck'); assert.ok(x.lastReport.includes('中斷'));
  // 舊任務的結束通知不會蓋掉新的狀態
  svc.taskEnded({ ...t, status: 'done' }, '舊的');
  assert.equal(svc.get(a.id).status, 'stuck');
});

test('退回:意見必填,重新排進承辦節點的佇列並附上意見', async () => {
  const { svc, queued } = rig();
  const a = await svc.create({ projectId: 'c:/p/anima', title: '修 PSD 圖層' });
  svc.assign(a.id, 'a1');
  const t = task({ from: { id: 'board', name: '白板', board: { itemId: a.id } } });
  svc.taskStarted(t); svc.taskEnded({ ...t, status: 'done' }, '好了');
  svc.report(a.id, { kind: 'node', id: 'a1', name: 'Imare' }, 'done', '好了');
  assert.throws(() => svc.reject(a.id, '  '), /意見/);
  const x = svc.reject(a.id, '圖層順序還是反的');
  assert.equal(x.status, 'assigned');
  assert.ok(queued[1].text.includes('退回的意見') && queued[1].text.includes('圖層順序還是反的'));
  assert.ok(x.lastReport.includes('圖層順序還是反的'));
  assert.equal(x.log.at(-1).kind, 'rejected');
});

test('改派、擱置、刪除會取消還在佇列裡的那一筆;進行中的不能擱置或刪除', async () => {
  const { svc, cancelled } = rig();
  const a = await svc.create({ projectId: 'c:/p/anima', title: 'x' });
  svc.assign(a.id, 'a1');
  svc.assign(a.id, 'a2');
  assert.deepEqual(cancelled, ['q1']);
  assert.equal(svc.get(a.id).assigneeName, 'Hagemi', '改派後狀態正確(取消通知不會把它退回待辦)');
  const s = svc.setStatus(a.id, 'shelved');
  assert.equal(s.status, 'shelved'); assert.deepEqual(cancelled, ['q1', 'q2']);
  assert.equal(svc.setStatus(a.id, 'todo').assigneeId, null);
  const b = await svc.create({ projectId: 'c:/p/anima', title: 'y' });
  svc.assign(b.id, 'a1');
  svc.taskStarted(task({ id: 't9', from: { id: 'board', name: '白板', board: { itemId: b.id } } }));
  assert.throws(() => svc.setStatus(b.id, 'shelved'), /進行中/);
  assert.throws(() => svc.remove(b.id), /進行中/);
  svc.remove(a.id);
  assert.equal(svc.get(a.id), undefined);
  assert.ok(!svc.list().some(i => i.id === a.id));
});

test('使用者在佇列手動取消、承辦節點被刪除 → 項目退回待辦', async () => {
  const { svc } = rig();
  const a = await svc.create({ projectId: 'c:/p/anima', title: 'x' });
  svc.assign(a.id, 'a1');
  svc.queueCancelled('q1');
  assert.equal(svc.get(a.id).status, 'todo');
  svc.assign(a.id, 'a1');
  svc.agentRemoved('a1');
  const x = svc.get(a.id);
  assert.equal(x.status, 'todo'); assert.equal(x.assigneeId, null);
});

test('重開主控台:項目從資料庫讀回', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: '留著' });
  const svc2 = new BoardService({ ...Object.fromEntries(Object.entries(r.svc.d)), load: () => [...r.db.values()] });
  assert.equal(svc2.get(a.id).title, '留著');
});

test('重開主控台的核對:進行中但任務已結束 → 卡住;已指派但佇列裡沒有那一筆 → 退回待辦', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: '跑到一半' });
  const b = await r.svc.create({ projectId: 'c:/p/anima', title: '還在排隊' });
  const c = await r.svc.create({ projectId: 'c:/p/anima', title: '佇列還在' });
  r.svc.assign(a.id, 'a1'); r.svc.assign(b.id, 'a1'); r.svc.assign(c.id, 'a2');
  r.svc.taskStarted(task({ id: 'tA', from: { id: 'board', name: '白板', board: { itemId: a.id } } }));
  r.tasks.set('tA', { id: 'tA', status: 'interrupted', note: '主控台關閉時仍在執行', endedAt: 5 });
  r.cancelled.push(r.svc.get(b.id).queued.queuedId); // 佇列裡的那筆不見了
  r.svc.reconcile();
  assert.equal(r.svc.get(a.id).status, 'stuck');
  assert.ok(r.svc.get(a.id).lastReport.includes('中斷'));
  assert.equal(r.svc.get(b.id).status, 'todo');
  assert.equal(r.svc.get(c.id).status, 'assigned', '佇列還在的維持已指派');
});

test('失聯被標成卡住、同一個任務之後正常結束 → 回到進行中等回報;卡住時又出錯不覆蓋', async () => {
  const { svc } = rig();
  const a = await svc.create({ projectId: 'c:/p/anima', title: '很久的工作' });
  svc.assign(a.id, 'a1');
  const t = task({ from: { id: 'board', name: '白板', board: { itemId: a.id } } });
  svc.taskStarted(t);
  svc.taskEnded({ ...t, status: 'failed', note: '失聯' }, null);
  assert.equal(svc.get(a.id).status, 'stuck');
  svc.taskEnded({ ...t, status: 'failed', note: '又錯' }, null);
  assert.ok(svc.get(a.id).lastReport.includes('失聯'), '卡住時再出錯不覆蓋');
  svc.taskEnded({ ...t, status: 'done' }, '其實做完了');
  assert.equal(svc.get(a.id).status, 'doing');
  assert.equal(svc.get(a.id).lastReport, '其實做完了');
  assert.ok(svc.get(a.id).awaitingReport !== undefined);
});

test('已指派時直接標成完成:取消佇列,之後那筆就算開工也不會把項目翻回進行中', async () => {
  const { svc, cancelled } = rig();
  const a = await svc.create({ projectId: 'c:/p/anima', title: 'x' });
  svc.assign(a.id, 'a1');
  svc.setStatus(a.id, 'done');
  assert.deepEqual(cancelled, ['q1']);
  svc.taskStarted(task({ id: 'late', from: { id: 'board', name: '白板', board: { itemId: a.id } } }));
  assert.equal(svc.get(a.id).status, 'done');
});

test('建立時同時指派:先檢查,不會建好才失敗;佇列已滿時項目留在待辦並說明', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: '前置' });
  await assert.rejects(r.svc.create({ projectId: 'c:/p/anima', title: '後續', dependsOn: [a.id], assigneeId: 'a1' }), /前置項目/);
  await assert.rejects(r.svc.create({ projectId: 'c:/p/anima', title: '給誰', assigneeId: 'nobody' }), /節點/);
  assert.equal(r.svc.list().length, 1, '失敗時沒有建出項目');
  r.setFull(true);
  const x = await r.svc.create({ projectId: 'c:/p/anima', title: '佇列滿了', assigneeId: 'a1' });
  assert.equal(x.status, 'todo');
  assert.ok(x.log.at(-1).text.includes('佇列已滿'));
});

test('改派失敗(新節點的佇列已滿):項目維持原本的指派與佇列,不會指向已取消的那一筆', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  r.svc.assign(a.id, 'a1');
  r.setFull(true);
  assert.throws(() => r.svc.assign(a.id, 'a2'), /佇列已滿/);
  const x = r.svc.get(a.id);
  assert.equal(x.assigneeId, 'a1'); assert.deepEqual(x.queued, { agentId: 'a1', queuedId: 'q1' });
  assert.deepEqual(r.cancelled, []);
});

test('修改時值沒變不記紀錄', async () => {
  const { svc } = rig();
  const a = await svc.create({ projectId: 'c:/p/anima', title: '標題', priority: 'mid' });
  const n = a.log.length;
  svc.update(a.id, { priority: 'mid', title: '標題' });
  assert.equal(svc.get(a.id).log.length, n);
  svc.update(a.id, { priority: 'high' });
  assert.equal(svc.get(a.id).log.length, n + 1);
});

test('派給休眠節點:呼叫自動喚醒並寫進紀錄;沒喚醒時寫進最新回報;退回時保留退回意見(白板 #128)', async () => {
  const calls = [];
  let answer = { woke: true, text: '承辦節點「Hagemi」在休眠,已自動喚醒,醒來後開工。' };
  const { svc } = rig({ autoWake: (id, actor) => { calls.push([id, actor.kind]); const a = id === 'a2' ? answer : null; if (a === 'throw') throw new Error('x'); return a; } });
  const a = await svc.create({ projectId: 'c:/lobby', title: '喚醒測試' });
  const woke = svc.assign(a.id, 'a2');
  assert.deepEqual(calls.at(-1), ['a2', 'user']);
  assert.equal(woke.status, 'assigned');
  assert.match(woke.log.at(-1).text, /已自動喚醒/);
  assert.equal(woke.lastReport, '', '喚醒成功不改最新回報');
  // 待命的節點:不喚醒、不多寫紀錄
  const b = await svc.create({ projectId: 'c:/p/anima', title: '待命節點' });
  const n = svc.assign(b.id, 'a1');
  assert.equal(n.log.at(-1).kind, 'assigned');
  // 沒喚醒:原因寫進紀錄與最新回報
  answer = { woke: false, text: '承辦節點「Hagemi」在休眠,沒有自動喚醒:使用者鎖定了這個節點的休眠。' };
  const c = await svc.create({ projectId: 'c:/lobby', title: '鎖定' });
  const locked = svc.assign(c.id, 'a2', { kind: 'chief', id: 'h', name: 'Hestia' });
  assert.deepEqual(calls.at(-1), ['a2', 'chief']);
  assert.equal(locked.status, 'assigned');
  assert.match(locked.lastReport, /沒有自動喚醒:使用者鎖定/);
  // 退回:最新回報保留退回意見
  const r = svc.assign(c.id, 'a2', undefined, { reject: '補測試' });
  assert.match(r.lastReport, /退回意見:補測試/);
  assert.match(r.log.at(-1).text, /沒有自動喚醒/);
  // 喚醒丟錯不影響派出
  answer = 'throw';
  const d = await svc.create({ projectId: 'c:/lobby', title: '丟錯' });
  assert.equal(svc.assign(d.id, 'a2').status, 'assigned');
});

// ---- 白板 #178:完成由承辦節點明確回報;回合結束後太久沒回報只通知;手動標成待驗收 ----
/** 派給 a1、開工、回合正常結束(沒回報完成)。 */
function endTurn(svc, id, tid = 't1') {
  svc.assign(id, 'a1');
  const t = task({ id: tid, from: { id: 'board', name: '白板', board: { itemId: id } } });
  svc.taskStarted(t);
  svc.taskEnded({ ...t, status: 'done' }, '先做到這裡');
  return t;
}

test('回合結束後太久沒回報:承辦節點沒在跑回合才標記一次;使用者管理的專案發系統通知(白板 #178)', async () => {
  let clock = 1000;
  const notes = [];
  const r = rig({ now: () => clock, reportWaitMs: 60_000, notifyUser: (t, b) => notes.push({ t, b }) });
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: '背景工作' });
  endTurn(r.svc, a.id);
  r.svc.checkOverdue();
  assert.equal(r.svc.get(a.id).reportOverdue, undefined, '還沒到時間');
  clock += 60_000;
  r.agents[0].state = 'working';
  r.svc.checkOverdue();
  assert.equal(r.svc.get(a.id).reportOverdue, undefined, '承辦節點正在跑回合時先不算');
  r.agents[0].state = 'idle';
  r.svc.checkOverdue();
  const x = r.svc.get(a.id);
  assert.equal(x.status, 'doing'); assert.equal(x.reportOverdue, clock);
  assert.ok(x.log.at(-1).text.includes('還沒回報'));
  assert.ok(B.needsUser(x), '算在等你處理');
  assert.equal(notes.length, 1); assert.ok(notes[0].t.includes(`#${x.seq}`));
  r.svc.checkOverdue();
  assert.equal(notes.length, 1, '只通知一次');
  assert.equal(r.queued.length, 1, '不會自動追問節點(佇列裡只有原本的交辦)');
});

test('回合結束後補充進度:重新開始等回報的計時;回報完成或卡住就清掉記號', async () => {
  let clock = 1000;
  const r = rig({ now: () => clock, reportWaitMs: 60_000 });
  const IM = { kind: 'node', id: 'a1', name: 'Imare' };
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: '背景工作' });
  endTurn(r.svc, a.id);
  clock += 50_000;
  assert.equal(r.svc.report(a.id, IM, 'progress', '背景子代理還在跑').awaitingReport, clock);
  clock += 50_000;
  r.svc.checkOverdue();
  assert.equal(r.svc.get(a.id).reportOverdue, undefined, '從補充進度起算');
  clock += 20_000;
  r.svc.checkOverdue();
  assert.ok(r.svc.get(a.id).reportOverdue);
  const y = r.svc.report(a.id, IM, 'done', '全部做完');
  assert.equal(y.status, 'review'); assert.equal(y.awaitingReport, undefined); assert.equal(y.reportOverdue, undefined);
  // 沒回合結束過的進度回報不會開始計時
  const b = await r.svc.create({ projectId: 'c:/p/anima', title: 'y' });
  r.svc.assign(b.id, 'a1');
  r.svc.taskStarted(task({ id: 't9', from: { id: 'board', name: '白板', board: { itemId: b.id } } }));
  assert.equal(r.svc.report(b.id, IM, 'progress', '開始做').awaitingReport, undefined);
});

test('還有工作在進行(子節點在跑、掛著待觸發的排程)時不算太久沒回報(白板 #219)', async () => {
  let clock = 1000;
  let busy = true;
  const seen = [];
  const r = rig({ now: () => clock, reportWaitMs: 60_000, stillWorking: i => { seen.push(i.id); return busy; } });
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: '背景工作' });
  endTurn(r.svc, a.id);
  clock += 120_000;
  r.svc.checkOverdue();
  assert.equal(r.svc.get(a.id).reportOverdue, undefined, '還有工作在進行就先不算');
  assert.deepEqual(seen, [a.id]);
  busy = false;
  r.svc.checkOverdue();
  assert.equal(r.svc.get(a.id).reportOverdue, clock, '工作結束後照常標記');
  // 一直有工作在進行也最多延後到門檻的 STILL_WORKING_MAX 倍(子節點卡住時不會永遠不通知)
  busy = true;
  const c = await r.svc.create({ projectId: 'c:/p/anima', title: '卡住的子節點' });
  endTurn(r.svc, c.id, 't2');
  clock += 60_000 * STILL_WORKING_MAX - 1;
  r.svc.checkOverdue();
  assert.equal(r.svc.get(c.id).reportOverdue, undefined);
  clock += 1;
  r.svc.checkOverdue();
  assert.equal(r.svc.get(c.id).reportOverdue, clock, '超過上限就照常標記');
  // 檢查本身出錯就照常標記,不會卡住
  const r2 = rig({ now: () => clock, reportWaitMs: 1000, stillWorking: () => { throw new Error('壞了'); } });
  const b = await r2.svc.create({ projectId: 'c:/p/anima', title: 'y' });
  endTurn(r2.svc, b.id);
  clock += 5000;
  r2.svc.checkOverdue();
  assert.ok(r2.svc.get(b.id).reportOverdue);
});

test('clipReport:超過上限才截斷,並標出總字數與查看全文的方法(白板 #219)', () => {
  assert.equal(B.clipReport('  短的  ', 10, 3), '短的');
  const long = 'x'.repeat(450);
  const c = B.clipReport(long, 400, 7);
  assert.ok(c.startsWith('x'.repeat(400)) && !c.startsWith('x'.repeat(401)));
  assert.ok(c.includes('共 450 字') && c.includes('item: "#7"'));
  assert.ok(!B.clipReport(long, 400).includes('board_view'), '沒給編號就不提 board_view');
});

test('共同管理時太久沒回報只通知總管(不發系統通知)', async () => {
  let clock = 1000;
  const notes = [];
  const r = rig({ now: () => clock, reportWaitMs: 1000, notifyUser: (t, b) => notes.push(t) });
  await r.svc.setProject('c:/p/anima', { mode: 'shared' });
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  endTurn(r.svc, a.id);
  clock += 5000;
  r.svc.checkOverdue();
  assert.ok(r.svc.get(a.id).reportOverdue);
  assert.equal(notes.length, 0);
});

test('手動標成待驗收:使用者可以標進行中或卡住的項目;回合還在跑、其他狀態不行(白板 #178)', async () => {
  const r = rig();
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  assert.throws(() => r.svc.setStatus(a.id, 'review'), /進行中或卡住/);
  r.svc.assign(a.id, 'a1');
  const t = task({ from: { id: 'board', name: '白板', board: { itemId: a.id } } });
  r.tasks.set('t1', { ...t, endedAt: null });
  r.svc.taskStarted(t);
  assert.throws(() => r.svc.setStatus(a.id, 'review'), /還在執行/);
  r.tasks.set('t1', { ...t, status: 'done', endedAt: 5 });
  r.svc.taskEnded({ ...t, status: 'done' }, '摘要');
  const x = r.svc.setStatus(a.id, 'review');
  assert.equal(x.status, 'review'); assert.equal(x.log.at(-1).kind, 'review'); assert.ok(x.log.at(-1).text.includes('使用者手動'));
  assert.equal(x.awaitingReport, undefined);
  assert.equal(r.svc.accept(a.id).status, 'done');
  // 卡住的也可以
  const b = await r.svc.create({ projectId: 'c:/p/anima', title: 'y' });
  r.svc.assign(b.id, 'a1');
  const t2 = task({ id: 't2', from: { id: 'board', name: '白板', board: { itemId: b.id } } });
  r.svc.taskStarted(t2);
  r.svc.taskEnded({ ...t2, status: 'failed', note: '失聯' }, null);
  assert.equal(r.svc.setStatus(b.id, 'review').status, 'review');
});

test('總管用 update status=review 手動標成待驗收:只限共同管理;一般節點不行', async () => {
  const r = rig();
  const CHIEF = { kind: 'chief', id: 'c0', name: 'Hestia' };
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  endTurn(r.svc, a.id);
  await assert.rejects(r.svc.chiefUpdate(a.id, { status: 'review' }, CHIEF), /使用者管理/);
  await r.svc.setProject('c:/p/anima', { mode: 'shared' });
  const x = await r.svc.chiefUpdate(a.id, { status: 'review' }, CHIEF);
  assert.equal(x.status, 'review'); assert.equal(x.log.at(-1).actor.kind, 'chief');
  const b = await r.svc.create({ projectId: 'c:/p/anima', title: 'y' }, { kind: 'node', id: 'a1', name: 'Imare' });
  await assert.rejects(r.svc.nodeUpdate(b.id, { status: 'review' }, { kind: 'node', id: 'a1', name: 'Imare' }), /shelved/);
});

test('等回報的項目:重開主控台不再處理;沒有回合在跑時可以擱置、改派、刪除;承辦節點在跑時不能標待驗收', async () => {
  let clock = 1000;
  const r = rig({ now: () => clock, reportWaitMs: 1000 });
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  endTurn(r.svc, a.id);
  clock += 5000;
  r.svc.checkOverdue();
  const before = r.svc.get(a.id);
  assert.ok(before.reportOverdue);
  // 任務紀錄已經不在(只載入最近的任務):重開時不能被當成中斷的回合
  r.svc.reconcile();
  assert.deepEqual(r.svc.get(a.id), before, '重開主控台不動等回報的項目');
  // 承辦節點正在跑別的回合:不能標待驗收、不能擱置
  r.agents[0].state = 'working';
  assert.throws(() => r.svc.setStatus(a.id, 'review'), /還在執行/);
  assert.throws(() => r.svc.setStatus(a.id, 'shelved'), /進行中/);
  r.agents[0].state = 'idle';
  assert.equal(r.svc.setStatus(a.id, 'shelved').status, 'shelved');
  // 改派
  const b = await r.svc.create({ projectId: 'c:/p/anima', title: 'y' });
  endTurn(r.svc, b.id, 't2');
  assert.equal(r.svc.assign(b.id, 'a2').assigneeName, 'Hagemi');
  // 刪除
  const c = await r.svc.create({ projectId: 'c:/p/anima', title: 'z' });
  endTurn(r.svc, c.id, 't3');
  r.svc.remove(c.id);
  assert.equal(r.svc.get(c.id), undefined);
});

test('承辦節點自己回報卡住後回合正常結束:卡住不被蓋掉;暫停的專案不標逾時', async () => {
  let clock = 1000;
  const r = rig({ now: () => clock, reportWaitMs: 1000 });
  const IM = { kind: 'node', id: 'a1', name: 'Imare' };
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: 'x' });
  r.svc.assign(a.id, 'a1');
  const t = task({ from: { id: 'board', name: '白板', board: { itemId: a.id } } });
  r.svc.taskStarted(t);
  r.svc.report(a.id, IM, 'stuck', '缺權限');
  r.svc.taskEnded({ ...t, status: 'done' }, '回合摘要');
  assert.equal(r.svc.get(a.id).status, 'stuck'); assert.equal(r.svc.get(a.id).lastReport, '缺權限');
  const b = await r.svc.create({ projectId: 'c:/p/anima', title: 'y' });
  endTurn(r.svc, b.id, 't2');
  await r.svc.setProject('c:/p/anima', { paused: true });
  clock += 5000;
  r.svc.checkOverdue();
  assert.equal(r.svc.get(b.id).reportOverdue, undefined);
  await r.svc.setProject('c:/p/anima', { paused: false });
  r.svc.checkOverdue();
  assert.ok(r.svc.get(b.id).reportOverdue);
});

test('總管 update status=review 不能標時,同時傳的內容修改也不套用', async () => {
  const r = rig();
  const CHIEF = { kind: 'chief', id: 'c0', name: 'Hestia' };
  await r.svc.setProject('c:/p/anima', { mode: 'shared' });
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: '原標題' });
  await assert.rejects(r.svc.chiefUpdate(a.id, { status: 'review', title: '新標題' }, CHIEF), /進行中或卡住/);
  assert.equal(r.svc.get(a.id).title, '原標題');
});

// ---- 白板 #135:前置項目完成 → 自動派出下游 ----
/** 把項目做到待驗收(派給 a1、開工、正常結束附回報)。 */
function toReview(svc, id, report, tid) {
  svc.assign(id, 'a1');
  const t = task({ id: tid, from: { id: 'board', name: '白板', board: { itemId: id } } });
  svc.taskStarted(t);
  svc.taskEnded({ ...t, status: 'done' }, report);
  svc.report(id, { kind: 'node', id: 'a1', name: 'Imare' }, 'done', report);
}

test('解鎖後自動派出:共同管理時最後一個前置項目驗收完成就派給預定承辦節點,指令附前置項目的回報(白板 #135)', async () => {
  const wakes = [];
  const { svc, queued } = rig({ autoWake: id => { wakes.push(id); return id === 'a2' ? { woke: true, text: '承辦節點「Hagemi」在休眠,已自動喚醒,醒來後開工。' } : null; } });
  await svc.setProject('c:/p/anima', { mode: 'shared', addMembers: ['a2'] });
  const a = await svc.create({ projectId: 'c:/p/anima', title: '前置 A' });
  const c = await svc.create({ projectId: 'c:/p/anima', title: '前置 C' });
  const b = await svc.create({ projectId: 'c:/p/anima', title: '下游 B', dependsOn: [a.id, c.id], plannedAssigneeId: 'a2', autoDispatch: true });
  assert.equal(b.plannedAssigneeName, 'Hagemi'); assert.equal(b.autoDispatch, true);
  toReview(svc, a.id, 'A 的結果:介面定好了', 'ta');
  toReview(svc, c.id, 'C 的結果:資料表建好了', 'tc');
  svc.accept(a.id); await svc.whenIdle();
  assert.equal(svc.get(b.id).status, 'todo', '還有前置項目沒完成時不派');
  const n = queued.length;
  svc.accept(c.id, { kind: 'chief', id: 'h', name: 'Hestia' }); await svc.whenIdle();
  const after = svc.get(b.id);
  assert.equal(after.status, 'assigned'); assert.equal(after.assigneeId, 'a2');
  assert.equal(queued.length, n + 1);
  const q = queued.at(-1);
  assert.equal(q.agentId, 'a2');
  assert.ok(q.text.includes('前置項目的回報') && q.text.includes('A 的結果:介面定好了') && q.text.includes('C 的結果:資料表建好了') && q.text.includes('#1') && q.text.includes('#2'));
  const log = after.log.find(l => l.kind === 'assigned');
  assert.match(log.text, /自動派出給 Hagemi/); assert.match(log.text, /解鎖後自動派出/);
  assert.equal(log.actor.kind, 'system', '紀錄的身分是白板自動派出,不記成總管(不算進總管的重派次數)');
  assert.deepEqual(wakes.at(-1), 'a2', '走一般的 assign,休眠的承辦節點會自動喚醒');
  assert.match(after.log.at(-1).text, /已自動喚醒/);
});

test('解鎖後自動派出:沒開啟、使用者管理、暫停、達上限、預定承辦節點不在時不派,原因寫進紀錄與最新回報(白板 #135)', async () => {
  const { svc, queued, agents } = rig();
  // 明確關掉:不派(白板 #151 之後預設開啟,所以這裡明確傳 false)
  await svc.setProject('c:/p/anima', { mode: 'shared' });
  const a0 = await svc.create({ projectId: 'c:/p/anima', title: 'A0' });
  const plain = await svc.create({ projectId: 'c:/p/anima', title: '只設預定承辦', dependsOn: [a0.id], plannedAssigneeId: 'a1', autoDispatch: false });
  assert.equal(plain.autoDispatch, false, '明確關掉存成 false');
  toReview(svc, a0.id, 'ok', 't0'); svc.accept(a0.id); await svc.whenIdle();
  assert.equal(svc.get(plain.id).status, 'todo'); assert.equal(svc.get(plain.id).lastReport, '');
  // 使用者管理
  const a1 = await svc.create({ projectId: 'c:/lobby', title: 'A1' });
  const b1 = await svc.create({ projectId: 'c:/lobby', title: 'B1', dependsOn: [a1.id], plannedAssigneeId: 'a1', autoDispatch: true });
  const n = queued.length;
  svc.setStatus(a1.id, 'done'); await svc.whenIdle();
  assert.equal(svc.get(b1.id).status, 'todo'); assert.equal(queued.length, n);
  assert.match(svc.get(b1.id).lastReport, /沒有自動派出:專案是使用者管理/);
  assert.match(svc.get(b1.id).log.at(-1).text, /沒有自動派出/);
  // 暫停
  await svc.setProject('c:/lobby', { mode: 'shared', paused: true, pauseReason: '手動' });
  const a2 = await svc.create({ projectId: 'c:/lobby', title: 'A2' });
  const b2 = await svc.create({ projectId: 'c:/lobby', title: 'B2', dependsOn: [a2.id], plannedAssigneeId: 'a1', autoDispatch: true });
  svc.setStatus(a2.id, 'done'); await svc.whenIdle();
  assert.match(svc.get(b2.id).lastReport, /已暫停.手動./);
  // 達上限
  await svc.setProject('c:/lobby', { paused: false, limit: 1 });
  const busy = await svc.create({ projectId: 'c:/lobby', title: '佔名額' });
  svc.assign(busy.id, 'a1');
  const a3 = await svc.create({ projectId: 'c:/lobby', title: 'A3' });
  const b3 = await svc.create({ projectId: 'c:/lobby', title: 'B3', dependsOn: [a3.id], plannedAssigneeId: 'a1', autoDispatch: true });
  svc.setStatus(a3.id, 'done'); await svc.whenIdle();
  assert.match(svc.get(b3.id).lastReport, /已達上限 1/); assert.equal(svc.get(b3.id).status, 'todo');
  // 預定承辦節點不在了
  await svc.setProject('c:/lobby', { limit: 4 });
  const a4 = await svc.create({ projectId: 'c:/lobby', title: 'A4' });
  const b4 = await svc.create({ projectId: 'c:/lobby', title: 'B4', dependsOn: [a4.id], plannedAssigneeId: 'a2', autoDispatch: true });
  agents.splice(1, 1);
  svc.setStatus(a4.id, 'done'); await svc.whenIdle();
  assert.match(svc.get(b4.id).lastReport, /預定承辦節點「Hagemi」已不在面板上/);
  // 沒設定預定承辦節點
  const a5 = await svc.create({ projectId: 'c:/lobby', title: 'A5' });
  const b5 = await svc.create({ projectId: 'c:/lobby', title: 'B5', dependsOn: [a5.id], autoDispatch: true });
  svc.setStatus(a5.id, 'done'); await svc.whenIdle();
  assert.match(svc.get(b5.id).lastReport, /沒有設定預定承辦節點/);
  // 下游已經不是待辦(例如擱置)就不動
  const a6 = await svc.create({ projectId: 'c:/lobby', title: 'A6' });
  const b6 = await svc.create({ projectId: 'c:/lobby', title: 'B6', dependsOn: [a6.id], plannedAssigneeId: 'a1', autoDispatch: true });
  svc.setStatus(b6.id, 'shelved');
  const logs = svc.get(b6.id).log.length;
  svc.setStatus(a6.id, 'done'); await svc.whenIdle();
  assert.equal(svc.get(b6.id).status, 'shelved'); assert.equal(svc.get(b6.id).log.length, logs);
});

test('解鎖後自動派出:預定承辦節點不是專案成員時不派;總管驗收觸發的不算總管重派(白板 #135 審查)', async () => {
  const { svc, queued } = rig();
  await svc.setProject('c:/p/anima', { mode: 'shared' });
  const a = await svc.create({ projectId: 'c:/p/anima', title: 'A' });
  const b = await svc.create({ projectId: 'c:/p/anima', title: 'B', dependsOn: [a.id], plannedAssigneeId: 'a2', autoDispatch: true });
  const n = queued.length;
  svc.setStatus(a.id, 'done'); await svc.whenIdle();
  assert.equal(svc.get(b.id).status, 'todo'); assert.equal(queued.length, n);
  assert.match(svc.get(b.id).lastReport, /預定承辦節點「Hagemi」不是這個專案的成員/);
  assert.equal(svc.get(b.id).log.at(-1).actor.kind, 'system');
  // 總管驗收觸發自動派出:派出紀錄不是總管的,所以總管重派次數不增加
  const c = await svc.create({ projectId: 'c:/p/anima', title: 'C' });
  const d = await svc.create({ projectId: 'c:/p/anima', title: 'D', dependsOn: [c.id], plannedAssigneeId: 'a1', autoDispatch: true });
  toReview(svc, c.id, 'ok', 'tc2');
  svc.chiefAccept(c.id, { kind: 'chief', id: 'h', name: 'Hestia' }); await svc.whenIdle();
  const after = svc.get(d.id);
  assert.equal(after.status, 'assigned');
  assert.ok(!after.log.some(l => l.actor.kind === 'chief'), '下游的紀錄沒有總管的派出');
});

test('解鎖後自動派出的權限:一般節點不能設定(明確錯誤);總管只能設成員(白板 #135 審查)', async () => {
  const { svc } = rig();
  const node = { kind: 'node', id: 'a1', name: 'Imare' };
  const chief = { kind: 'chief', id: 'h', name: 'Hestia' };
  await assert.rejects(svc.nodeCreate({ projectId: 'c:/p/anima', title: 'x', plannedAssigneeId: 'a1' }, node), /一般節點不能設定預定承辦節點/);
  await assert.rejects(svc.nodeCreate({ projectId: 'c:/p/anima', title: 'x', autoDispatch: true }, node), /一般節點不能設定/);
  const mine = await svc.nodeCreate({ projectId: 'c:/p/anima', title: '節點發布的' }, node);
  await assert.rejects(svc.nodeUpdate(mine.id, { autoDispatch: true }, node), /一般節點不能設定/);
  await assert.rejects(svc.nodeUpdate(mine.id, { plannedAssigneeId: 'a1' }, node), /一般節點不能設定/);
  assert.equal(svc.get(mine.id).autoDispatch, undefined);
  // 總管:共同管理時可以設,但預定承辦節點要是成員
  await svc.setProject('c:/p/anima', { mode: 'shared' });
  await assert.rejects(svc.chiefCreate({ projectId: 'c:/p/anima', title: 'y', plannedAssigneeId: 'a2', autoDispatch: true }, chief), /不是這個專案的成員/);
  await assert.rejects(svc.chiefUpdate(mine.id, { plannedAssigneeId: 'a2' }, chief), /不是這個專案的成員/);
  const ok = await svc.chiefUpdate(mine.id, { plannedAssigneeId: 'a1', autoDispatch: true }, chief);
  assert.equal(ok.plannedAssigneeId, 'a1'); assert.equal(ok.autoDispatch, true);
  const created = await svc.chiefCreate({ projectId: 'c:/p/anima', title: 'z', plannedAssigneeId: 'a1', autoDispatch: true }, chief);
  assert.equal(created.autoDispatch, true);
});

test('預定承辦節點與自動派出:新增與修改都要明確設定,找不到節點時拒絕,可以清掉(白板 #135)', async () => {
  const { svc } = rig();
  await assert.rejects(svc.create({ projectId: 'c:/p/anima', title: 'x', plannedAssigneeId: 'nobody' }), /預定承辦節點/);
  const a = await svc.create({ projectId: 'c:/p/anima', title: 'x', autoDispatch: 'yes' });
  assert.equal(a.autoDispatch, undefined, '只有 true 才算開啟');
  const u = svc.update(a.id, { plannedAssigneeId: 'a2', autoDispatch: true });
  assert.equal(u.plannedAssigneeName, 'Hagemi'); assert.equal(u.autoDispatch, true);
  assert.match(u.log.at(-1).text, /預定承辦節點改成 Hagemi.*開啟解鎖後自動派出/);
  assert.throws(() => svc.update(a.id, { plannedAssigneeId: 'nobody' }), /預定承辦節點/);
  const same = svc.update(a.id, { plannedAssigneeId: 'a2', autoDispatch: true });
  assert.equal(same, u, '值沒變不算修改');
  const cleared = svc.update(a.id, { plannedAssigneeId: null, autoDispatch: false });
  assert.equal(cleared.plannedAssigneeId, undefined); assert.equal(cleared.autoDispatch, false, '明確關掉存成 false(白板 #151)');
  assert.match(cleared.log.at(-1).text, /清掉預定承辦節點.*關閉解鎖後自動派出/);
  // 純函式:沒有前置項目回報時指令不多加段落
  assert.ok(!B.dispatchPrompt(cleared).includes('前置項目的回報'));
  assert.ok(B.dispatchPrompt(cleared, { prereqs: [{ seq: 9, title: 'P', assigneeName: '', lastReport: '' }] }).includes('#9 P:(沒有回報)'));
});

test('純函式:等你處理、同時進行、排序、輸入整理', () => {
  const base = { deleted: false, priority: 'mid', updatedAt: 0 };
  assert.ok(B.needsUser({ ...base, status: 'review' }) && B.needsUser({ ...base, status: 'stuck' }) && !B.needsUser({ ...base, status: 'todo' }));
  assert.ok(B.isActive({ ...base, status: 'assigned' }) && B.isActive({ ...base, status: 'doing' }) && !B.isActive({ ...base, status: 'review' }));
  const sorted = B.sortItems([{ ...base, id: 'low', priority: 'low', status: 'todo' }, { ...base, id: 'stuck', status: 'stuck' }, { ...base, id: 'high', priority: 'high', status: 'todo' }]);
  assert.deepEqual(sorted.map(i => i.id), ['stuck', 'high', 'low']);
  assert.deepEqual(B.normalizeProject({ mode: 'x', limit: 99 }), B.DEFAULT_PROJECT);
  assert.equal(B.normalizeCreate({ title: ' a\n b ' }).title, 'a b');
});

// ---- 白板 #151:自動派下游預設開啟 ----
test('自動派下游預設開啟:沒有明確設定、有預定承辦節點的項目在共同管理專案自動派出;白板選項關掉就不派(白板 #151)', async () => {
  const { svc, queued, settings } = rig();
  assert.equal(svc.autoDispatchDefault(), true, '沒有設定時預設開啟');
  await svc.setProject('c:/p/anima', { mode: 'shared' });
  const a = await svc.create({ projectId: 'c:/p/anima', title: 'A' });
  const b = await svc.create({ projectId: 'c:/p/anima', title: 'B', dependsOn: [a.id], plannedAssigneeId: 'a1' });
  assert.equal(b.autoDispatch, undefined, '沒有明確設定');
  assert.equal(svc.autoDispatchOf(b), true, '依白板預設開啟');
  toReview(svc, a.id, 'A 好了', 'ta151'); svc.accept(a.id); await svc.whenIdle();
  assert.equal(svc.get(b.id).status, 'assigned', '依預設自動派出');
  assert.match(queued.at(-1).text, /A 好了/);
  // 白板選項關掉:沒有明確設定的不派、也不寫「不派」紀錄
  settings.set('board:autoDispatchDefault', '0');
  const c = await svc.create({ projectId: 'c:/p/anima', title: 'C' });
  const d = await svc.create({ projectId: 'c:/p/anima', title: 'D', dependsOn: [c.id], plannedAssigneeId: 'a1' });
  assert.equal(svc.autoDispatchOf(d), false);
  toReview(svc, c.id, 'ok', 'tc151'); svc.accept(c.id); await svc.whenIdle();
  assert.equal(svc.get(d.id).status, 'todo'); assert.equal(svc.get(d.id).lastReport, '');
  // 預設關掉時,明確勾選的照樣派
  const e = await svc.create({ projectId: 'c:/p/anima', title: 'E' });
  const f = await svc.create({ projectId: 'c:/p/anima', title: 'F', dependsOn: [e.id], plannedAssigneeId: 'a1', autoDispatch: true });
  toReview(svc, e.id, 'ok', 'te151'); svc.accept(e.id); await svc.whenIdle();
  assert.equal(svc.get(f.id).status, 'assigned', '明確勾選的不受預設影響');
});

test('自動派下游預設開啟:沒有預定承辦節點、使用者管理專案只是依預設時安靜略過,不寫紀錄(白板 #151)', async () => {
  const { svc } = rig();
  // 共同管理但沒有預定承辦節點:沒有對象可派,不算開啟
  await svc.setProject('c:/p/anima', { mode: 'shared' });
  const a = await svc.create({ projectId: 'c:/p/anima', title: 'A' });
  const b = await svc.create({ projectId: 'c:/p/anima', title: 'B', dependsOn: [a.id] });
  assert.equal(svc.autoDispatchOf(b), false);
  toReview(svc, a.id, 'ok', 'ta151b'); svc.accept(a.id); await svc.whenIdle();
  assert.equal(svc.get(b.id).status, 'todo'); assert.equal(svc.get(b.id).lastReport, '', '不寫「不派」');
  // 使用者管理:依預設的項目安靜略過;明確勾選的照舊寫原因
  const c = await svc.create({ projectId: 'c:/lobby', title: 'C' });
  const d = await svc.create({ projectId: 'c:/lobby', title: 'D', dependsOn: [c.id], plannedAssigneeId: 'a1' });
  const e = await svc.create({ projectId: 'c:/lobby', title: 'E', dependsOn: [c.id], plannedAssigneeId: 'a1', autoDispatch: true });
  svc.setStatus(c.id, 'done'); await svc.whenIdle();
  assert.equal(svc.get(d.id).status, 'todo'); assert.equal(svc.get(d.id).lastReport, '', '依預設的不寫紀錄');
  assert.match(svc.get(e.id).lastReport, /使用者管理/, '明確勾選的照舊說明原因');
});

test('升級遷移:既有項目設了預定承辦卻沒開自動派出,定為明確關閉,只做一次,不動其他項目(白板 #151)', () => {
  const base = { projectId: 'c:/p/anima', projectName: 'anima', body: '', priority: 'mid', status: 'todo', assigneeId: null, assigneeName: '', createdBy: { kind: 'user' }, createdAt: 1, updatedAt: 1, dependsOn: [], taskIds: [], lastReport: '', log: [] };
  const old = [
    { ...base, id: 'x1', seq: 1, title: '設了預定承辦、沒勾', plannedAssigneeId: 'a1', plannedAssigneeName: 'Imare' },
    { ...base, id: 'x2', seq: 2, title: '有勾', plannedAssigneeId: 'a1', plannedAssigneeName: 'Imare', autoDispatch: true },
    { ...base, id: 'x3', seq: 3, title: '沒設預定承辦' },
  ];
  const { svc, settings, db } = rig({ load: () => structuredClone(old) });
  assert.equal(svc.get('x1').autoDispatch, false, '升級前的「沒勾」保持不派');
  assert.equal(db.get('x1').autoDispatch, false, '存回資料庫');
  assert.equal(svc.get('x2').autoDispatch, true, '明確勾選的不動');
  assert.equal(svc.get('x3').autoDispatch, undefined, '沒有預定承辦的不動(之後設了預定承辦就依預設)');
  assert.equal(settings.get('board:autoDispatchMigrated'), '1');
  // 第二次啟動不再遷移:使用者之後新增、依預設的項目不會被改成 false
  const later = [{ ...base, id: 'y1', seq: 4, title: '升級後新增', plannedAssigneeId: 'a1', plannedAssigneeName: 'Imare' }];
  const r2 = rig({ load: () => structuredClone(later), getSetting: k => (k === 'board:autoDispatchMigrated' ? '1' : null) });
  assert.equal(r2.svc.get('y1').autoDispatch, undefined);
});

test('關閉專案:有未完成項目就拒絕;空專案、全部完成或擱置可以關;資料保留、可以叫回(白板 #265)', async () => {
  const r = rig();
  // 空專案可以關,closedAt 由服務填、畫面傳來的值不收
  let ps = await r.svc.setProject('c:/lobby', { closed: true, closedAt: 5 });
  const lobby = ps.find(p => p.id === 'c:/lobby');
  assert.equal(lobby.closed, true); assert.ok(lobby.closedAt > 5);
  await assert.rejects(r.svc.create({ projectId: 'c:/lobby', title: 'x' }), /已經關閉/);
  ps = await r.svc.setProject('c:/lobby', { closed: false });
  assert.equal(ps.find(p => p.id === 'c:/lobby').closedAt, 0, '叫回後清掉關閉時間');
  await r.svc.create({ projectId: 'c:/lobby', title: '叫回後可以新增' });
  // 有待辦、提議就拒絕,錯誤列出項目
  const a = await r.svc.create({ projectId: 'c:/p/anima', title: '還沒做' });
  const p = await r.svc.create({ projectId: 'c:/p/anima', title: '總管提議' }, { kind: 'chief', id: 'c0', name: 'Hestia' }, { proposal: true });
  await assert.rejects(r.svc.setProject('c:/p/anima', { closed: true }), /還有 2 項沒完成.*#\d+ 還沒做.*提議/);
  assert.equal(r.svc.settingsOf('c:/p/anima').closed, false);
  r.svc.setStatus(a.id, 'done');
  await assert.rejects(r.svc.setProject('c:/p/anima', { closed: true }), /還有 1 項/);
  r.svc.declineProposal(p.id);
  const b = await r.svc.create({ projectId: 'c:/p/anima', title: '擱置的' });
  r.svc.setStatus(b.id, 'shelved');
  ps = await r.svc.setProject('c:/p/anima', { closed: true });
  assert.equal(ps.find(x => x.id === 'c:/p/anima').closed, true);
  assert.equal(r.svc.get(a.id).status, 'done', '項目資料保留');
  assert.equal(r.svc.get(b.id).status, 'shelved');
  // 關閉期間其他設定照改、關閉時間不變
  const at = r.svc.settingsOf('c:/p/anima').closedAt;
  await r.svc.setProject('c:/p/anima', { limit: 2 });
  assert.equal(r.svc.settingsOf('c:/p/anima').closedAt, at);
  await assert.rejects(r.svc.create({ projectId: 'c:/p/anima', title: 'y' }), /已經關閉/);
  await r.svc.setProject('c:/p/anima', { closed: false });
  assert.equal(r.svc.list().filter(i => i.projectId === 'c:/p/anima' && !i.deleted).length, 2, '叫回後項目都在');
});

test('closeBlockers 與 normalizeProject 的關閉欄位(白板 #265)', () => {
  const it = (status, over = {}) => ({ projectId: 'p', status, deleted: false, ...over });
  const list = [it('todo'), it('done'), it('shelved'), it('review'), it('todo', { deleted: true }), it('todo', { projectId: 'q' })];
  assert.deepEqual(B.closeBlockers('p', list).map(i => i.status), ['todo', 'review']);
  assert.deepEqual([B.normalizeProject({}).closed, B.normalizeProject({}).closedAt], [false, 0]);
  assert.equal(B.normalizeProject({ closed: 'yes', closedAt: 9 }).closed, false, '只收 true');
  assert.equal(B.normalizeProject({ closed: false, closedAt: 9 }).closedAt, 0);
  assert.equal(B.normalizeProject({ closed: true, closedAt: 9 }).closedAt, 9);
});

for (const [name, fn] of tests) { await fn(); passed++; console.log('[ok]', name); }
console.log(`\n${passed} 項通過`);
