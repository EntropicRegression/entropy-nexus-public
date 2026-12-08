// 驗收:通話中 ask_node 送出就返回、wait_reply 回錯誤說明,結果由補送送進通話;非通話行為不變(白板 #127,src/main/interop.ts)。
// 用法:在 app 資料夾執行 node tests/interop-call-ask.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { Interop, CALL_NO_WAIT, REPORT_GRACE_MS } = await import('../src/main/interop.ts');

const dir = mkdtempSync(join(tmpdir(), 'nexus-call-ask-'));
const agent = (id, name, state = 'idle') => ({ id, name, backend: 'claude', model: '', cwd: dir, state, permissionMode: 'auto', terminal: false });

function setup(inCall) {
  const chief = agent('chief', '總管', 'working');
  const worker = agent('w1', 'Imare');
  const reports = [];
  const sent = [];
  const core = {
    snapshot: () => ({ agents: [chief, worker] }),
    knownProjects: async () => [],
    send: async (id, text) => { sent.push({ id, text }); worker.state = 'working'; },
    currentTaskId: () => null,
    recordDispatch: () => {},
    isChief: id => id === 'chief',
    calls: { heldBy: () => null, followUpOpen: id => inCall && id === 'chief' },
    requestApproval: async () => 'allow',
    setMeetings: () => {},
    setLinks: () => {},
    deliverReport: (id, text) => reports.push({ id, text }),
  };
  const i = new Interop(join(dir, 'data'));
  i.core = core;
  const pendingOf = () => [...i.pending.values()].at(-1);
  return { i, core, reports, sent, pendingOf };
}

// 1) 通話中:送出就返回,回覆說明回報會自動送進通話
{
  const { i, reports, sent, pendingOf } = setup(true);
  const t0 = Date.now();
  const out = await i['askNode']('chief', 'Imare', '修遮罩');
  assert.ok(Date.now() - t0 < 1000, '通話中 ask_node 1 秒內返回');
  assert.equal(sent.length, 1, '指令照常送出');
  const p = pendingOf();
  assert.equal(p.status, 'running', '對方還在做');
  assert.match(out, /已把指令交給節點「Imare」/);
  assert.ok(out.includes(p.id), '回覆附上 request_id');
  assert.match(out, /自動送進這通電話/);
  // 通話中 wait_reply 回錯誤說明
  await assert.rejects(i['waitReply']('chief', p.id), err => err.message === CALL_NO_WAIT);
  // 對方做完:補送把結果送進通話
  p.parts.push('修好了。');
  i['finish'](p, 'done', '');
  await new Promise(r => setTimeout(r, REPORT_GRACE_MS + 300));
  assert.equal(reports.length, 1, '結果補送一次');
  assert.equal(reports[0].id, 'chief');
  assert.match(reports[0].text, /你先前交給「Imare」的工作\(修遮罩\)已經完成,它的答覆:\n\n修好了。/);
  console.log('[ok] 通話中 ask_node 送出就返回,結果補送進通話');
}

// 2) 不在通話:照舊等到結果,不另外補送;做完後 wait_reply 也照常回結果
{
  const { i, reports, pendingOf } = setup(false);
  const ask = i['askNode']('chief', 'Imare', '修遮罩');
  await new Promise(r => setTimeout(r, 50));
  const p = pendingOf();
  assert.equal(p.status, 'running');
  p.parts.push('修好了。');
  i['finish'](p, 'done', '');
  const out = await ask;
  assert.match(out, /修好了。/, '等到對方的答覆');
  assert.doesNotMatch(out, /自動送進這通電話/);
  assert.match(await i['waitReply']('chief', p.id), /修好了。/, '非通話 wait_reply 照常');
  await new Promise(r => setTimeout(r, REPORT_GRACE_MS + 300));
  assert.equal(reports.length, 0, '已經等到結果就不補送');
  console.log('[ok] 非通話行為不變');
}

rmSync(dir, { recursive: true, force: true });
console.log('\n2 項通過');
