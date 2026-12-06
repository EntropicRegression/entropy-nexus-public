// 驗收:通話回覆的角色語音(白板 #15):念的文字過濾、長回覆分段、背景合成的狀態、失敗與上限、清理,以及通話回合結束時觸發合成。
// 用法:在 app 資料夾執行 node tests/call-voice.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { speakable, splitSegments, SEGMENT_MAX, SEGMENT_MAX_EN, SPEAK_LIMIT } = await import('../src/shared/speakable.ts');
const { CallVoice, KEEP_MS, MAX_BYTES, callSegments, FIRST_SEGMENT_MAX, FIRST_SEGMENT_MAX_EN } = await import('../src/main/call-voice.ts');
const { CallHolds } = await import('../src/main/call-hold.ts');

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const tick = () => new Promise(r => setImmediate(r));
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await tick(); };

test('念的文字:程式碼、網址、圖片、Markdown 記號', () => {
  assert.equal(speakable('先看:\n```js\nx()\n```\n請看 [文件](https://a.b/c) 與 https://x.y/z ![圖](p.png)'), '先看:\n(程式碼略)\n請看 文件 與 (網址)');
  assert.equal(speakable('## 標題\n\n- 一\n**粗** `碼`'), '標題\n一\n粗 碼');
});

test('分段:句尾切、短句合併、長句在逗號或硬切、總長上限', () => {
  assert.deepEqual(splitSegments('第一句。第二句!第三句?'), ['第一句。第二句!第三句?']);
  const many = Array.from({ length: 30 }, (_, i) => `這是第${i}句話。`).join('');
  const segs = splitSegments(many);
  assert.ok(segs.length > 1 && segs.every(s => s.length <= SEGMENT_MAX), '每段都不超過上限');
  assert.equal(segs.join(''), many, '合起來就是原文');
  const long = '甲'.repeat(80) + ',' + '乙'.repeat(80) + '。';
  const ls = splitSegments(long);
  assert.equal(ls[0], '甲'.repeat(80) + ',', '長句優先在逗號後切');
  assert.ok(splitSegments('字'.repeat(300)).every(s => s.length <= SEGMENT_MAX), '沒有逗號就硬切');
  assert.ok(splitSegments('字。'.repeat(2000)).join('').length <= SPEAK_LIMIT);
  assert.deepEqual(splitSegments('Hello there. How are you?'), ['Hello there. How are you?']);
  // 全形標點(用跳脫寫,避免被編輯工具換成半形):驚嘆號、問號、分號會切句,全形逗號會當長句的切點
  const A = '！', Q = '？', C = '，';
  const fw = '甲'.repeat(70) + A + '乙'.repeat(70) + Q;
  assert.deepEqual(splitSegments(fw), ['甲'.repeat(70) + A, '乙'.repeat(70) + Q], '全形驚嘆號、問號會切句');
  const fc = '丙'.repeat(80) + C + '丁'.repeat(80) + '。';
  assert.equal(splitSegments(fc)[0], '丙'.repeat(80) + C, '長句在全形逗號後切');
  assert.deepEqual(splitSegments('  \n '), []);
});

function rig(over = {}) {
  let t = 1000;
  const calls = [];
  const r = { calls, blocked: null, fail: new Set(), slow: null, tick: ms => { t += ms; } };
  r.v = new CallVoice({
    blocker: () => r.blocked,
    tts: async (id, text) => {
      calls.push(text);
      if (r.slow) await r.slow;
      if (r.fail.has(calls.length)) throw new Error('合成逾時');
      return new Uint8Array(1000).buffer;
    },
    now: () => t,
    ...over,
  });
  return r;
}

test('英文(白板 #29):句點後接空白才切、數字的小數點不切、英文段落上限較長', () => {
  assert.deepEqual(splitSegments('Done. The build passed.', 10), ['Done.', 'The build', 'passed.']);
  assert.deepEqual(splitSegments('Version 3.5 is out.', 220), ['Version 3.5 is out.']);
  const en = Array.from({ length: 12 }, (_, i) => `This is sentence number ${i} of the reply.`).join(' ');
  const segs = splitSegments(en, SEGMENT_MAX_EN);
  assert.ok(segs.length > 1 && segs.every(x => x.length <= SEGMENT_MAX_EN));
  assert.equal(segs.join(' '), en, '合起來就是原文(句子之間補空白)');
  assert.ok(SEGMENT_MAX_EN > SEGMENT_MAX);
  const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ') + '.';
  const ls = splitSegments(long, SEGMENT_MAX_EN);
  assert.ok(ls.length > 1 && ls.every(x => x.length <= SEGMENT_MAX_EN));
  assert.ok(ls.every(x => /^word\d+/.test(x)), '長句沒有逗號時在空白切,不把單字切成兩半');
  assert.equal(ls.join(' '), long);
});

test('英文的角色語音:info 帶 lang=en(手機退回 en-US 系統語音),用英文的段落長度', async () => {
  const calls = [];
  const v = new CallVoice({ lang: 'en', blocker: () => null, tts: async (_id, text) => { calls.push(text); return new Uint8Array(100).buffer; } });
  v.start('c1', 'chief', 'All set. I asked Vesper to deploy the theme, and the build passed.');
  assert.equal(v.info('c1').lang, 'en');
  await settle();
  assert.deepEqual(calls, ['All set. I asked Vesper to deploy the theme, and the build passed.'], '短回覆合成一段');
  const off = new CallVoice({ lang: 'en', blocker: () => '角色「claude」沒有英文的參考錄音(voice.en.wav)', tts: async () => null });
  off.start('c1', 'chief', 'Hi.');
  assert.deepEqual([off.info('c1').state, off.info('c1').lang], ['off', 'en']);
  assert.equal(new CallVoice({ blocker: () => null, tts: async () => null }).lang, 'zh', '沒指定時是中文');
});

test('不能用角色語音時是 off 並說明原因(手機改用系統語音)', async () => {
  const r = rig();
  r.blocked = '主控台的語音合成不能用:語音模式沒有啟用';
  r.v.start('c1', 'chief', '好的,已經安排。');
  const i = r.v.info('c1');
  assert.equal(i.state, 'off'); assert.match(i.reason, /語音模式沒有啟用/);
  assert.equal(r.calls.length, 0, '不會去合成');
  assert.equal(r.v.audio('c1', 0), null);
  const e = rig(); e.v.start('c1', 'chief', '```\nonly code\n```'.replace('only code', ''));
  assert.equal(rig().v.info('c1'), null, '還沒有回覆時是 null');
});

test('背景依序合成:先 generating,一段段變 ready,音檔拿得到;同一段回覆不重做', async () => {
  const r = rig();
  let release; r.slow = new Promise(res => { release = res; });
  const reply = Array.from({ length: 20 }, (_, i) => `第${i}句。`).join('');
  r.v.start('c1', 'chief', reply);
  let i = r.v.info('c1');
  assert.equal(i.state, 'generating');
  assert.ok(i.segments.length >= 1 && i.segments.every(s => !s.ready));
  release(); r.slow = null;
  await settle();
  i = r.v.info('c1');
  assert.equal(i.state, 'ready');
  assert.ok(i.segments.every(s => s.ready));
  assert.equal(r.v.audio('c1', 0).length, 1000);
  assert.equal(r.v.audio('c1', 99), null);
  assert.equal(r.v.audio('c2', 0), null, '別通拿不到');
  const n = r.calls.length;
  r.v.start('c1', 'chief', reply);
  assert.equal(r.calls.length, n, '同一段回覆不重做');
});

test('某段失敗只標那一段(手機那段改用系統語音);全部失敗是 failed', async () => {
  const r = rig();
  r.fail.add(1);
  r.v.start('c1', 'chief', '第一段。' + '字'.repeat(130) + '。');
  await settle();
  const i = r.v.info('c1');
  assert.equal(i.state, 'ready');
  assert.deepEqual(i.segments.map(s => [s.ready, s.failed]).slice(0, 2), [[false, true], [true, false]]);
  assert.match(i.reason, /合成逾時/);
  const all = rig({ tts: async () => null });
  all.v.start('c1', 'chief', '好。');
  await settle();
  assert.equal(all.v.info('c1').state, 'failed');
});

test('總量上限、下一通與過期時清掉;清掉後進行中的合成停下', async () => {
  const big = rig({ tts: async () => new Uint8Array(MAX_BYTES).buffer });
  big.v.start('c1', 'chief', '一。' + '字'.repeat(130) + '。');
  await settle();
  const bi = big.v.info('c1');
  assert.equal(bi.segments[0].ready, true);
  assert.ok(bi.segments.length > 1 && bi.segments.slice(1).every(s => !s.ready && s.failed), '超過上限的段落不再合成');

  const r = rig();
  let release; r.slow = new Promise(res => { release = res; });
  r.v.start('c1', 'chief', Array.from({ length: 20 }, (_, i) => `第${i}句。`).join(''));
  r.v.clear();
  release(); r.slow = null;
  await settle();
  assert.equal(r.v.info('c1'), null);
  assert.equal(r.calls.length, 1, '清掉後不再合成下一段');

  const k = rig();
  k.v.start('c1', 'chief', '好。');
  await settle();
  k.tick(KEEP_MS + 1); k.v.sweep();
  assert.equal(k.v.info('c1'), null, '過期清掉');
});

test('通話回合結束、記下回覆時觸發合成;deviceOf 查得到撥號裝置', async () => {
  const replied = [];
  let t = 0;
  const chief = { id: 'chief', name: 'H', state: 'idle', parentId: null, pendingApproval: null };
  const ended = new Set();
  const h = new CallHolds({
    agent: () => chief, chiefId: () => 'chief', blocker: () => null, deviceName: () => '手機', wake: async () => {},
    send: async () => 'task1', interrupt: () => {}, taskEnded: id => ended.has(id), replyOf: () => '好的,已經安排。',
    note: () => {}, changed: () => {}, replied: (callId, agentId, reply) => replied.push({ callId, agentId, reply }), now: () => t, sleep: async ms => { t += ms; },
  });
  h.dial('call-0001-aaaa', 'dev1');
  assert.equal(h.deviceOf('call-0001-aaaa'), 'dev1');
  await h.say('call-0001-aaaa', 'dev1', '你好');
  h.taskEnded('task1');
  assert.deepEqual(replied, [{ callId: 'call-0001-aaaa', agentId: 'chief', reply: '好的,已經安排。' }]);
  ended.add('task1');
  await h.hangup('call-0001-aaaa', 'dev1');
  assert.equal(h.deviceOf('call-0001-aaaa'), 'dev1', '結束後仍查得到(重送、取音檔)');
  assert.equal(h.deviceOf('nope-0000-xxxx'), null);
});

test('第一段切短(白板 #55):手機只等第一段幾秒,第一段要很快合成好;其餘照一般上限合併', async () => {
  const en = 'All set. I asked Vesper to deploy the theme to the staging server, and the build passed on the first try. ' +
    'Imare is still reviewing the mask fix, so I will report back once she is done. Nothing needs your approval right now.';
  const segs = callSegments(en, 'en');
  assert.ok(segs.length >= 2);
  assert.ok(segs[0].length <= FIRST_SEGMENT_MAX_EN, `第一段不超過 ${FIRST_SEGMENT_MAX_EN} 字元:${segs[0]}`);
  assert.ok(segs.slice(1).every(s => s.length <= SEGMENT_MAX_EN), '其餘段落不超過一般上限');
  assert.ok(segs.slice(1).some(s => s.length > FIRST_SEGMENT_MAX_EN), '其餘段落照一般上限合併(不是每段都切短)');
  assert.equal(segs.join(' ').replace(/\s+/g, ' '), en.replace(/\s+/g, ' '), '內容沒有遺漏');
  const zh = '好了。'.repeat(5) + '我請 Vesper 把主題部署到測試機,建置一次就過了。Imare 還在看遮罩的修正,看完我再回報。現在沒有需要你授權的事。';
  const zs = callSegments(zh, 'zh');
  assert.ok(zs[0].length <= FIRST_SEGMENT_MAX && zs.every(s => s.length <= SEGMENT_MAX));
  assert.equal(zs.join(''), zh);
  assert.deepEqual(callSegments('Hi.', 'en'), ['Hi.'], '短回覆一段');
  const calls = [];
  const v = new CallVoice({ lang: 'en', blocker: () => null, tts: async (_id, text) => { calls.push(text); return new Uint8Array(100).buffer; } });
  v.start('c9', 'chief', en);
  await settle();
  assert.deepEqual(calls, segs, '合成照 callSegments 的切法');
});

for (const [name, fn] of tests) { await fn(); passed++; console.log('[ok]', name); }
console.log(`\n${passed} 項通過`);
