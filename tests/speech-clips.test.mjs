// 驗收:語音播報的固定語音挑選(src/main/speech-clips.ts,只用 node:fs)。
// 用法:在 app 資料夾執行 node tests/speech-clips.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { clipKindsFor, clipLangsFor, clipMime, listClips, pickClip, renderInOrder, withClipsFallback } from '../src/main/speech-clips.ts';
import { register } from 'node:module';
// types.ts 用不帶副檔名的 import,補一個解析掛鉤
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { systemVoiceAllowed, usedSpeechEngines } = await import('../src/shared/types.ts');

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };
const base = { agentId: 'a', agentName: 'A', ts: 0 };
const N = {
  done: { ...base, kind: 'done', taskId: 't', summary: '好了' },
  approval: { ...base, kind: 'approval', requestId: 'r' },
  question: { ...base, kind: 'question', requestId: 'r' },
  error: { ...base, kind: 'failed', reason: 'error', queuePaused: false },
  lost: { ...base, kind: 'failed', reason: 'lost', queuePaused: false },
  quota: { ...base, kind: 'failed', reason: 'quota', queuePaused: true },
};

const dir = join(mkdtempSync(join(tmpdir(), 'nexus-clips-')), 'clips');
mkdirSync(dir);
const wav = Buffer.alloc(200, 1);
for (const f of ['done.wav', 'done-2.wav', 'DONE-cheer.WAV', 'approval.mp3', 'failed.wav', 'question.txt', 'other.wav', 'done-tiny.wav']) writeFileSync(join(dir, f), f === 'done-tiny.wav' ? Buffer.alloc(10) : wav);
mkdirSync(join(dir, 'question.wav')); // 資料夾,不是檔案

test('事件對應:失聯與額度沒有專屬錄音時改用出錯', () => {
  assert.deepEqual(clipKindsFor(N.done), ['done']);
  assert.deepEqual(clipKindsFor(N.error), ['failed']);
  assert.deepEqual(clipKindsFor(N.lost), ['lost', 'failed']);
  assert.deepEqual(clipKindsFor(N.quota), ['quota', 'failed']);
});

test('列出錄音:認得 <事件>.wav、<事件>-任意.wav、mp3、大小寫;略過其他檔名、資料夾和空檔', () => {
  const all = listClips(dir);
  assert.deepEqual(Object.keys(all).sort(), ['approval', 'done', 'failed']);
  assert.deepEqual(all.done.map(f => basename(f)).sort(), ['DONE-cheer.WAV', 'done-2.wav', 'done.wav'].sort());
  assert.equal(all.question, undefined);
});

test('挑選:同一事件多條時依亂數挑,邊界值不會超出', () => {
  const files = listClips(dir).done;
  assert.equal(pickClip(dir, N.done, () => 0), files[0]);
  assert.equal(pickClip(dir, N.done, () => 0.9999), files[files.length - 1]);
  assert.equal(pickClip(dir, N.done, () => 1), files[files.length - 1]);
});

test('挑選:失聯沒有 lost.wav 時用 failed.wav;沒有提問錄音時回傳 null', () => {
  assert.equal(basename(pickClip(dir, N.lost)), 'failed.wav');
  assert.equal(pickClip(dir, N.question), null);
  assert.equal(basename(pickClip(dir, N.approval)), 'approval.mp3');
});

test('資料夾不存在時回傳空的結果,不會丟錯', () => {
  assert.deepEqual(listClips(join(dir, 'nope')), {});
  assert.equal(pickClip(join(dir, 'nope'), N.done), null);
});

test('MIME:mp3 是 audio/mpeg,其他是 audio/wav', () => {
  assert.equal(clipMime('x/approval.mp3'), 'audio/mpeg');
  assert.equal(clipMime('x/done.WAV'), 'audio/wav');
});

test('英文固定語音放在 clips/en/:中文與英文各自分開,不會混在一起挑', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-clips-en-'));
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(60)]);
  writeFileSync(join(dir, 'done.wav'), wav);
  mkdirSync(join(dir, 'en'));
  writeFileSync(join(dir, 'en', 'done.wav'), wav);
  writeFileSync(join(dir, 'en', 'approval-1.wav'), wav);
  const zh = listClips(dir);
  assert.deepEqual(Object.keys(zh), ['done'], '中文那一層不會把 en 資料夾當成錄音');
  assert.equal(basename(zh.done[0]), 'done.wav');
  const en = listClips(join(dir, 'en'));
  assert.deepEqual(Object.keys(en).sort(), ['approval', 'done']);
  assert.ok(en.done[0].includes(join(dir, 'en')));
  // 英文資料夾沒有對應的錄音時回傳 null(播報那一層不會退回中文的 clips)
  assert.equal(pickClip(join(dir, 'en'), N.question), null);
});

test('白板 #32:只有英文參考錄音的角色,英文播報找不到 clips/en/ 時用 clips/;其他角色不變', () => {
  assert.deepEqual(clipLangsFor('en', { zh: false, en: true }), ['en', 'zh'], '只有 voice.en.wav(例如 claude):clips/ 當英文');
  assert.deepEqual(clipLangsFor('en', { zh: true, en: true }), ['en'], '中英都有:英文只找 clips/en/');
  assert.deepEqual(clipLangsFor('en', { zh: true, en: false }), ['en'], '只有中文:不拿中文 clips 念英文播報');
  assert.deepEqual(clipLangsFor('en', { zh: false, en: false }), ['en'], '沒有參考錄音:維持原狀');
  assert.deepEqual(clipLangsFor('zh', { zh: false, en: true }), ['zh'], '中文播報不變');
  // 實際挑檔:claude 的情況(英文錄音放在 clips/,沒有 clips/en/)
  const root = mkdtempSync(join(tmpdir(), 'clipfb-'));
  mkdirSync(join(root, 'clips'));
  writeFileSync(join(root, 'clips', 'approval.mp3'), wav);
  const dirOf = l => join(root, 'clips', ...(l === 'en' ? ['en'] : []));
  const pick = (lang, voices) => { for (const l of clipLangsFor(lang, voices)) { const f = pickClip(dirOf(l), N.approval); if (f) return f; } return null; };
  assert.equal(basename(pick('en', { zh: false, en: true })), 'approval.mp3');
  assert.equal(pick('en', { zh: true, en: false }), null, '有中文錄音的角色不會拿 clips/ 念英文');
});

test('白板 #32:引擎清單補上固定語音當備援,只做一次,加在最後面', () => {
  assert.deepEqual(withClipsFallback(['local'], false), ['local', 'clips'], '使用者只留本機語音合成:補在後面當備援');
  const both = ['clips', 'local'];
  assert.equal(withClipsFallback(both, false), both, '已經有就不動');
  assert.deepEqual(withClipsFallback([], false), ['clips']);
  const removed = ['local'];
  assert.equal(withClipsFallback(removed, true), removed, '補過之後使用者再拿掉就照使用者的');
});

// 白板 #266:來源順序(固定語音 / 本機合成 / 系統語音)可以自己排
const calls = [];
const fakeTry = have => async (id, ch) => { calls.push(`${ch}:${id}`); if (id === 'boom') throw new Error('壞了'); return have[`${ch}:${id}`] ?? null; };
const atest = async (name, fn) => { calls.length = 0; await fn(); passed++; console.log('[ok]', name); };
await atest('renderInOrder:照順序,第一個有聲音的就用它', async () => {
  const r = await renderInOrder(['clips', 'local'], ['me'], fakeTry({ 'me:clips': 'C', 'me:local': 'L' }), false);
  assert.deepEqual(r, { engine: 'clips', result: 'C' });
  const r2 = await renderInOrder(['local', 'clips'], ['me'], fakeTry({ 'me:clips': 'C', 'me:local': 'L' }), false);
  assert.deepEqual(r2, { engine: 'local', result: 'L' }, '順序反過來就先用本機合成');
});
await atest('renderInOrder:某個來源沒有聲音或失敗就往下一個;自己的角色都沒有再試總管的', async () => {
  const r = await renderInOrder(['boom', 'local', 'clips'], ['me', 'chief'], fakeTry({ 'me:clips': 'C' }), false);
  assert.deepEqual(r, { engine: 'clips', result: 'C' });
  assert.deepEqual(calls, ['me:boom', 'me:local', 'me:clips']);
  calls.length = 0;
  const r2 = await renderInOrder(['local', 'clips'], ['me', 'chief'], fakeTry({ 'chief:local': 'L' }), false);
  assert.deepEqual(r2, { engine: 'local', result: 'L' });
  assert.deepEqual(calls, ['me:local', 'me:clips', 'chief:local']);
});
await atest('renderInOrder:系統語音排在中間,前面都沒有就用系統語音,後面的不試', async () => {
  const r = await renderInOrder(['clips', 'system', 'local'], ['me', 'chief'], fakeTry({ 'me:local': 'L' }), false);
  assert.equal(r, 'system');
  assert.deepEqual(calls, ['me:clips', 'chief:clips'], '排在系統語音後面的本機合成不會試');
  const first = await renderInOrder(['system', 'clips'], ['me'], fakeTry({ 'me:clips': 'C' }), false);
  assert.equal(first, 'system', '系統語音排第一就直接用它');
  const before = await renderInOrder(['clips', 'system'], ['me'], fakeTry({ 'me:clips': 'C' }), false);
  assert.deepEqual(before, { engine: 'clips', result: 'C' });
});
await atest('renderInOrder:都沒有聲音時看「改用系統語音」;清單空的一律系統語音;沒有角色照後備', async () => {
  assert.equal(await renderInOrder(['clips', 'local'], ['me'], fakeTry({}), false), 'skip');
  assert.equal(await renderInOrder(['clips', 'local'], ['me'], fakeTry({}), true), 'system');
  assert.equal(await renderInOrder([], ['me'], fakeTry({ 'me:clips': 'C' }), false), 'system');
  assert.equal(await renderInOrder(['clips'], [], fakeTry({}), false), 'skip');
  assert.equal(await renderInOrder(['clips', 'system'], [], fakeTry({}), false), 'system');
});
test('systemVoiceAllowed:勾了後備或排了系統語音才能改念系統語音', () => {
  assert.equal(systemVoiceAllowed({ engines: ['clips', 'local'], systemFallback: false }), false);
  assert.equal(systemVoiceAllowed({ engines: ['clips', 'local'], systemFallback: true }), true);
  assert.equal(systemVoiceAllowed({ engines: ['clips', 'system'], systemFallback: false }), true);
  assert.equal(systemVoiceAllowed({ engines: [], systemFallback: false }), true, '全部不勾就是只用系統語音');
  assert.deepEqual(usedSpeechEngines(['clips', 'system', 'local']), ['clips']);
  assert.deepEqual(usedSpeechEngines(['local', 'clips']), ['local', 'clips']);
});

console.log(`通過 ${passed} 項`);
