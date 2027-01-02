// 驗收:L2D 立繪(白板 #252)的純邏輯:manifest 檢查與路徑防護、版本相容、模型檔頭、狀態對應與退回 neutral、
// 靜態圖的退回順序、裁切範圍換算、顯示設定的三段值與舊設定、動畫名額與幀率上限;
// 另外用打包的 p2l_runtime.wasm 檢查 ABI;本機有測試用的範例模型(tests/fixtures/l2d-sample/,不進版本庫)時再實際載入,確認範例 manifest 用到的名稱模型裡都有。
// 用法:在 app 資料夾執行 node tests/l2d.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  parseL2dManifest, runtimeCompatible, checkModelHeader, resolveState, focusView, staticFallback, safeFileName,
  portraitModeFrom, nextPortraitMode, LiveSlots, dueFrame, DEFAULT_STATES, L2D_MOODS, LIVE_SLOTS, MODEL_EXTS, POSTER_EXTS,
  abiCompatible, formatSupported, modelMajor, LIVE_FPS,
} from '../src/shared/l2d.ts';

import { CUE_COOLDOWN, CueCooldown, TaskCues } from '../src/shared/l2d-cues.ts';
import { GESTURES, isHead, L2D_REACTIONS, resolveGesture, TapCounter, trackAt } from '../src/shared/l2d-react.ts';

const ROOT = resolve(import.meta.dirname, '..');
const SAMPLE = join(ROOT, 'tests', 'fixtures', 'l2d-sample');
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('[ok]', name); };

const base = { format: 1, model: 'model.p2lrt' };

await test('最小的 manifest:只有 format 與 model,其他用預設', () => {
  const r = parseL2dManifest(base);
  assert.equal(r.ok, true);
  assert.equal(r.manifest.model, 'model.p2lrt');
  assert.equal(r.manifest.poster, null);
  assert.equal(r.manifest.runtime, null);
  assert.deepEqual(r.manifest.view, { dialog: null, meeting: null });
  for (const m of L2D_MOODS) assert.deepEqual(r.manifest.states[m], DEFAULT_STATES[m]);
  assert.deepEqual(r.warnings, []);
});

await test('reactions:格式對的收下,錯的欄位忽略並記下', () => {
  assert.deepEqual(parseL2dManifest(base).manifest.reactions, {});
  const r = parseL2dManifest({ ...base, headBottom: 800, reactions: { head: { expression: 'shy', clip: 'Nod', ms: 99999 }, body: { expression: null }, annoyed: 3, asleep: { ms: 'x', clip: 5 }, other: {} } });
  assert.equal(r.manifest.headBottom, 800);
  assert.deepEqual(r.manifest.reactions, { head: { expression: 'shy', clip: 'Nod', ms: 10000 }, body: { expression: null, clip: null, ms: null }, asleep: { clip: null, ms: null } });
  assert.equal(r.warnings.length, 3);
  assert.equal(parseL2dManifest({ ...base, reactions: [] }).warnings.length, 1);
});

await test('內建動作:時間依序、從頭到尾,結束時回到原位', () => {
  for (const k of L2D_REACTIONS) for (const [p, t] of Object.entries(GESTURES[k].tracks)) {
    assert.equal(t[0][0], 0, `${k} ${p}`);
    assert.equal(t.at(-1)[0], 1, `${k} ${p}`);
    for (let i = 1; i < t.length; i++) assert.ok(t[i][0] > t[i - 1][0], `${k} ${p}`);
    const rest = /^ParamEye[LR]Open$/.test(p) && k !== 'asleep' ? 1 : 0;
    assert.equal(t.at(-1)[1], rest, `${k} ${p}`);
  }
  const t = [[0, 0], [0.5, 10], [1, 0]];
  assert.deepEqual([-1, 0, 0.25, 0.5, 1, 2].map(x => trackAt(t, x)), [0, 0, 5, 10, 0, 0]);
});

await test('反應換成模型有的:沒有的參數與表情略過,片段優先,減少動態時只換表情', () => {
  const rig = { expressions: ['smile'], clips: ['Nod'], parameters: ['ParamAngleZ'] };
  const g = resolveGesture('head', undefined, rig);
  assert.equal(g.expression, 'smile');
  assert.deepEqual(g.tracks.map(([p]) => p), ['ParamAngleZ']);
  const c = resolveGesture('head', { clip: 'Nod', ms: 900, expression: null }, rig);
  assert.deepEqual([c.clip, c.ms, c.expression, c.tracks.length], ['Nod', 900, null, 0]);
  assert.equal(resolveGesture('head', { clip: 'None', ms: null }, rig).tracks.length, 1);
  const s = resolveGesture('head', { clip: 'Nod', ms: null }, rig, true);
  assert.deepEqual([s.clip, s.expression, s.tracks.length], [null, 'smile', 0]);
  assert.equal(resolveGesture('asleep', undefined, rig, true), null);
  assert.equal(resolveGesture('head', undefined, { expressions: [], clips: [], parameters: [] }), null);
});

await test('收到指令與任務完成:沒寫就不播,有寫才播', () => {
  const rig = { expressions: ['smile'], clips: ['Nod'], parameters: ['ParamAngleZ'] };
  for (const k of ['order', 'done']) {
    assert.equal(resolveGesture(k, undefined, rig), null);
    assert.equal(resolveGesture(k, { clip: 'Nod', ms: null }, rig).clip, 'Nod');
    assert.equal(resolveGesture(k, { clip: 'None', ms: null }, rig), null);
  }
});

await test('任務更新:剛開始與剛完成各算一次,已有的、失敗的、內部的與會議不算', () => {
  const t = (id, status = 'running', o = {}) => ({ id, status, endedAt: status === 'running' || status === 'awaiting' ? null : 1, source: 'desktop', ...o });
  const c = new TaskCues();
  assert.equal(c.next(t('early')), null);
  c.seed([t('old', 'done'), t('going')]);
  assert.equal(c.next(t('early')), null);
  assert.equal(c.next(t('old', 'done')), null);
  assert.equal(c.next(t('going')), null);
  assert.equal(c.next(t('going', 'done')), 'done');
  assert.equal(c.next(t('a')), 'order');
  assert.equal(c.next(t('a', 'awaiting')), null);
  assert.equal(c.next(t('a', 'done')), 'done');
  assert.equal(c.next(t('a', 'done')), null);
  assert.equal(c.next(t('b')), 'order');
  assert.equal(c.next(t('b', 'failed')), null);
  assert.equal(c.next(t('b')), null);
  assert.equal(c.next(t('b', 'done')), 'done');
  assert.equal(c.next(t('late', 'done')), null);
  for (const o of [{ source: 'case' }, { source: 'interop', from: { id: 'x', name: 'x', meeting: true } }]) {
    const d = new TaskCues(); d.seed([]);
    assert.deepEqual([d.next(t('x', 'running', o)), d.next(t('x', 'done', o))], [null, null]);
  }
});

await test('冷卻:每個節點、每種反應分開算', () => {
  const c = new CueCooldown();
  assert.equal(c.ready('a', 'order', 5), true);
  c.played('a', 'order', 5);
  assert.equal(c.ready('a', 'order', 4 + CUE_COOLDOWN.order), false);
  assert.equal(c.ready('a', 'order', 5 + CUE_COOLDOWN.order), true);
  assert.equal(c.ready('a', 'done', 6), true);
  assert.equal(c.ready('b', 'order', 6), true);
});

await test('連點計數與頭的判斷', () => {
  const c = new TapCounter(3, 1000);
  assert.deepEqual([0, 100, 200, 300, 2000, 2100, 2200].map(t => c.tap(t)), [false, false, true, false, false, false, true]);
  assert.equal(isHead(9999, 'HitAreaHead', null, 2000, null), true);
  assert.equal(isHead(700, 'HitArea1', [0, 100, 800, 1400], 2000, null), true);
  assert.equal(isHead(900, null, [0, 100, 800, 1400], 2000, null), false);
  assert.equal(isHead(600, null, null, 2000, null), false);
  assert.equal(isHead(600, null, null, 2000, 650), true);
});

await test('格式不對的 manifest 整份拒絕', () => {
  for (const raw of [null, [], 'x', 1, {}, { format: 2, model: 'a.p2lrt' }, { format: '1', model: 'a.p2lrt' }, { format: 1 }, { format: 1, model: 'a.png' }]) {
    assert.equal(parseL2dManifest(raw).ok, false, JSON.stringify(raw));
  }
});

await test('檔名有路徑或 .. 一律拒絕(model 與 poster)', () => {
  for (const model of ['../a.p2lrt', '..\\a.p2lrt', 'sub/a.p2lrt', 'sub\\a.p2lrt', 'C:\\a.p2lrt', 'C:a.p2lrt', '/a.p2lrt', 'a..p2lrt', '..', '.p2lrt.', 'con.p2lrt', 'a\u0000.p2lrt', `${'x'.repeat(120)}.p2lrt`]) {
    assert.equal(parseL2dManifest({ format: 1, model }).ok, false, model);
  }
  for (const poster of ['../poster.png', 'a/poster.png', 'poster.exe', 'poster', 7]) {
    assert.equal(parseL2dManifest({ ...base, poster }).ok, false, String(poster));
  }
  assert.equal(parseL2dManifest({ ...base, poster: 'poster.webp' }).manifest.poster, 'poster.webp');
  assert.equal(safeFileName(' model.P2LRT ', MODEL_EXTS), 'model.P2LRT');
  assert.equal(safeFileName('poster.jpeg', POSTER_EXTS), 'poster.jpeg');
  assert.equal(safeFileName('poster.p2lrt', POSTER_EXTS), null);
});

await test('view.focus:一組共用,或 dialog/meeting 各一組;格式不對的忽略並記下', () => {
  const one = parseL2dManifest({ ...base, view: { focus: [1, 2, 3, 4] } });
  assert.deepEqual(one.manifest.view, { dialog: [1, 2, 3, 4], meeting: [1, 2, 3, 4] });
  const two = parseL2dManifest({ ...base, view: { focus: { dialog: [1, 2, 3, 4], meeting: [5, 6, 7, 8] } } });
  assert.deepEqual(two.manifest.view, { dialog: [1, 2, 3, 4], meeting: [5, 6, 7, 8] });
  const onlyDialog = parseL2dManifest({ ...base, view: { focus: { dialog: [1, 2, 3, 4] } } });
  assert.deepEqual(onlyDialog.manifest.view.meeting, [1, 2, 3, 4]);
  const bad = parseL2dManifest({ ...base, view: { focus: { dialog: [1, 2, 0, 4] } } });
  assert.equal(bad.ok, true);
  assert.equal(bad.manifest.view.dialog, null);
  assert.ok(bad.warnings.some(w => w.includes('view.focus.dialog')));
});

await test('states:格式不對的欄位忽略、視線夾在 -1..1、參數上限', () => {
  const params = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`P${i}`, i]));
  const r = parseL2dManifest({ ...base, states: { asking: { expression: 5, look: [3, -9], params: { ParamA: 1, ParamB: 'x' } }, busy: 'no', thinking: { params } } });
  assert.equal(r.ok, true);
  assert.equal(r.manifest.states.asking.expression, null);
  assert.deepEqual(r.manifest.states.asking.look, [1, -1]);
  assert.deepEqual(r.manifest.states.asking.params, { ParamA: 1 });
  assert.deepEqual(r.manifest.states.busy, DEFAULT_STATES.busy);
  assert.equal(Object.keys(r.manifest.states.thinking.params).length, 64);
  assert.ok(r.warnings.length >= 3);
  // 沒寫的表情用預設
  assert.deepEqual(r.manifest.states.asleep, DEFAULT_STATES.asleep);
});

await test('runtime 版本:3.x 相容,其他主版號退回靜態圖,沒寫交給載入結果', () => {
  assert.equal(runtimeCompatible('3.9.1'), true);
  assert.equal(runtimeCompatible('3.0'), true);
  assert.equal(runtimeCompatible(null), true);
  for (const v of ['2.9.0', '4.0.0', 'abc', '', '3']) assert.equal(runtimeCompatible(v), false, v);
});

await test('runtime ABI:1.4 以上的 1.x 才能用', () => {
  assert.equal(abiCompatible((1 << 16) | 4), true);
  assert.equal(abiCompatible((1 << 16) | 7), true);
  assert.equal(abiCompatible((1 << 16) | 3), false);
  assert.equal(abiCompatible((2 << 16) | 4), false);
  assert.equal(abiCompatible(0), false);
});

await test('格式支援:模型的主版號要在 p2l_format_support() 的清單裡', () => {
  const head = v => { const b = new Uint8Array(64); b.set([...'P2LRT'].map(c => c.charCodeAt(0))); new DataView(b.buffer).setUint32(8, v, true); return b; };
  assert.equal(modelMajor(head(1)), 1);
  assert.equal(modelMajor(head(2)), 2);
  assert.equal(modelMajor(new Uint8Array(64)), 0);
  assert.equal(formatSupported('1,2 STRS/1 CANV/1', head(2)), true);
  assert.equal(formatSupported('1 STRS/1', head(2)), false);
  assert.equal(formatSupported('', head(1)), false);
  assert.equal(formatSupported('1,2', new Uint8Array(64)), false);
});

await test('fpsCap:預設 30,夾在 10 到 30', () => {
  assert.equal(parseL2dManifest(base).manifest.fps, LIVE_FPS);
  assert.equal(parseL2dManifest({ ...base, fpsCap: 24 }).manifest.fps, 24);
  assert.equal(parseL2dManifest({ ...base, fpsCap: 120 }).manifest.fps, 30);
  assert.equal(parseL2dManifest({ ...base, fpsCap: 1 }).manifest.fps, 10);
  const bad = parseL2dManifest({ ...base, fpsCap: 'fast' });
  assert.equal(bad.manifest.fps, 30);
  assert.ok(bad.warnings.some(w => w.includes('fpsCap')));
});

await test('模型檔頭:P2LRT v1 與 v2 可以,其他不行', () => {
  const head = (magic, version) => { const b = new Uint8Array(64); b.set([...magic].map(c => c.charCodeAt(0))); new DataView(b.buffer).setUint32(8, version, true); return b; };
  assert.equal(checkModelHeader(head('P2LRT\0\0\0', 1)), true);
  assert.equal(checkModelHeader(head('P2LRT\0\0\0', 2 | (3 << 16))), true);
  assert.equal(checkModelHeader(head('P2LRT\0\0\0', 3)), false);
  assert.equal(checkModelHeader(head('PNG\0\0\0\0\0', 1)), false);
  assert.equal(checkModelHeader(new Uint8Array(8)), false);
});

const rig = { expressions: ['smile', 'sad', 'sleepy'], clips: ['Idle'], parameters: ['ParamEyeLOpen', 'ParamEyeROpen', 'ParamAngleX'] };

await test('狀態對應:模型有的名稱照用,沒有的略過', () => {
  const m = parseL2dManifest({ ...base, states: { asleep: { expression: 'sleepy', params: { ParamEyeLOpen: 0, ParamEyeROpen: 0, ParamNope: 1 } } } }).manifest;
  const s = resolveState(m, 'asleep', rig);
  assert.equal(s.expression, 'sleepy');
  assert.deepEqual(s.params, [['ParamEyeLOpen', 0], ['ParamEyeROpen', 0]]);
  assert.deepEqual(s.skipped, ['param:ParamNope']);
  assert.equal(s.fellBack, false);
});

await test('狀態對應:一個名稱都找不到時整組退回 neutral', () => {
  const m = parseL2dManifest({ ...base, states: { neutral: { clip: 'Idle', expression: 'smile' }, troubled: { expression: 'gloom', clip: 'Shake' } } }).manifest;
  const s = resolveState(m, 'troubled', rig);
  assert.equal(s.fellBack, true);
  assert.equal(s.expression, 'smile');
  assert.equal(s.clip, 'Idle');
  // 預設的 asking 用 surprised,這個模型沒有 → 退回 neutral
  const d = resolveState(parseL2dManifest(base).manifest, 'asking', rig);
  assert.equal(d.fellBack, true);
  assert.equal(d.expression, null);
  // 有固定視線的表情不退回(視線一定可用)
  const t = resolveState(parseL2dManifest(base).manifest, 'thinking', rig);
  assert.equal(t.fellBack, false);
  assert.deepEqual(t.look, DEFAULT_STATES.thinking.look);
});

await test('靜態圖退回順序:這個表情 → neutral → poster', () => {
  const files = new Set(['busy', 'neutral']);
  const find = m => (files.has(m) ? `${m}.png` : null);
  assert.equal(staticFallback('busy', find, () => 'poster.png'), 'busy.png');
  assert.equal(staticFallback('asleep', find, () => 'poster.png'), 'neutral.png');
  files.delete('neutral');
  assert.equal(staticFallback('asleep', find, () => 'poster.png'), 'poster.png');
  assert.equal(staticFallback('asleep', find, () => null), null);
});

await test('裁切範圍:矩形置中並完整放進欄位', () => {
  // 整張畫布、比例相同:不放大不平移
  assert.deepEqual(focusView([0, 0, 200, 400], 200, 400, 100, 200), { zoom: 1, x: 0, y: 0 });
  assert.deepEqual(focusView(null, 200, 400, 100, 200), { zoom: 1, x: 0, y: 0 });
  // 範例角色的半身範圍放進 168 × 300 的欄位
  const v = focusView([434, 90, 796, 1421], 1664, 2496, 168, 300);
  const base = Math.min(168 / 1664, 300 / 2496);
  const s = v.zoom * base;
  // 換回元素座標:範圍的中心落在元素中心,範圍的寬或高剛好等於元素
  const cx = 168 / 2 + v.x - (1664 / 2) * s + (434 + 796 / 2) * s;
  const cy = 300 / 2 + v.y - (2496 / 2) * s + (90 + 1421 / 2) * s;
  assert.ok(Math.abs(cx - 84) < 1e-6 && Math.abs(cy - 150) < 1e-6, `${cx},${cy}`);
  assert.ok(Math.abs(Math.max(796 * s / 168, 1421 * s / 300) - 1) < 1e-9);
});

await test('顯示設定:舊的開關換成三段,依序切換', () => {
  assert.equal(portraitModeFrom(null), 'live');
  assert.equal(portraitModeFrom('1'), 'live');
  assert.equal(portraitModeFrom('0'), 'off');
  assert.equal(portraitModeFrom('static'), 'static');
  assert.equal(portraitModeFrom('off'), 'off');
  assert.equal(portraitModeFrom('garbage'), 'live');
  assert.equal(nextPortraitMode('live'), 'static');
  assert.equal(nextPortraitMode('static'), 'off');
  assert.equal(nextPortraitMode('off'), 'live');
});

await test('動畫名額:預設 1 個;換角色時先釋放舊的再要新的,新的馬上拿到', () => {
  assert.equal(LIVE_SLOTS, 1);
  const d = new LiveSlots();
  const late = [];
  // React 換 key 或從對話視窗切到會議室:同一次提交先跑舊元件的清理(release),再跑新元件的 effect(request)
  assert.equal(d.request('dialog-1', () => late.push('dialog-1')), true);
  d.release('dialog-1');
  assert.equal(d.request('meeting-2', () => late.push('meeting-2')), true, '交接時不必排隊');
  assert.deepEqual(d.holders(), ['meeting-2']);
  // 舊的還沒釋放就有人要:排隊,舊的釋放後補上(不會卡住)
  assert.equal(d.request('meeting-3', () => late.push('meeting-3')), false);
  d.release('meeting-2');
  assert.deepEqual(late, ['meeting-3']);
  assert.deepEqual(d.holders(), ['meeting-3']);
  d.release('meeting-3');
  assert.deepEqual(d.holders(), []);
});

await test('動畫名額:上限 2 時,其他排隊,釋放後依序補上', () => {
  const s = new LiveSlots(2);
  const granted = [];
  assert.equal(s.request('dialog-1', () => granted.push('dialog-1')), true);
  assert.equal(s.request('meeting-2', () => granted.push('meeting-2')), true);
  assert.equal(s.request('dialog-1', () => granted.push('again')), true, '同一個 id 不多佔');
  assert.equal(s.request('dialog-3', () => granted.push('dialog-3')), false);
  assert.equal(s.request('meeting-4', () => granted.push('meeting-4')), false);
  assert.deepEqual(s.holders(), ['dialog-1', 'meeting-2']);
  assert.deepEqual(s.queued(), ['dialog-3', 'meeting-4']);
  // 排隊中的卸載:取消排隊,不會拿到名額
  s.release('dialog-3');
  assert.deepEqual(s.queued(), ['meeting-4']);
  s.release('dialog-1');
  assert.deepEqual(granted, ['meeting-4']);
  assert.deepEqual(s.holders(), ['meeting-2', 'meeting-4']);
  s.release('nobody');
  s.release('meeting-2'); s.release('meeting-4');
  assert.deepEqual(s.holders(), []);
  // 名額交出去時 grant 丟出錯誤也不影響名額
  const t = new LiveSlots(1);
  t.request('a', () => {});
  t.request('b', () => { throw new Error('x'); });
  t.release('a');
  assert.deepEqual(t.holders(), ['b']);
});

await test('幀率上限 30fps:60Hz 的 rAF 每兩次畫一次', () => {
  let last = 0, drawn = 0;
  for (let i = 1; i <= 60; i++) { const now = i * (1000 / 60); if (dueFrame(now, last)) { drawn++; last = now; } }
  assert.equal(drawn, 30);
  assert.equal(dueFrame(100, 90), false);
  assert.equal(dueFrame(132, 100), true);
});

// 測試用的範例 manifest 在版本庫裡;模型與 poster 很大、不公開,只放在本機(tests/fixtures/l2d-sample/,見 .gitignore)
await test('測試用的範例 manifest 通過檢查', () => {
  const r = parseL2dManifest(JSON.parse(readFileSync(join(SAMPLE, 'manifest.json'), 'utf8')));
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.warnings, []);
  assert.equal(runtimeCompatible(r.manifest.runtime), true);
  assert.deepEqual(r.manifest.view.dialog, [434, 90, 796, 1421]);
  assert.deepEqual(r.manifest.view.meeting, [494, 90, 676, 1207]);
});

await test('打包的播放器 wasm:ABI 相容、支援 v1 與 v2 模型', async () => {
  const { instance } = await WebAssembly.instantiate(readFileSync(join(ROOT, 'src', 'renderer', 'src', 'vendor', 'p2l', 'p2l_runtime.wasm')), {});
  const rt = instance.exports;
  const str = p => { const b = new Uint8Array(rt.memory.buffer, p); let e = 0; while (b[e]) e++; return new TextDecoder().decode(b.subarray(0, e)); };
  assert.ok(abiCompatible(rt.p2l_abi_version()), `ABI ${rt.p2l_abi_version().toString(16)}`);
  const head = v => { const b = new Uint8Array(64); b.set([...'P2LRT'].map(c => c.charCodeAt(0))); new DataView(b.buffer).setUint32(8, v, true); return b; };
  assert.ok(formatSupported(str(rt.p2l_format_support()), head(1)) && formatSupported(str(rt.p2l_format_support()), head(2)), str(rt.p2l_format_support()));
});

const hasSample = existsSync(join(SAMPLE, 'model.p2lrt'));
if (!hasSample) console.log('[略過] 本機沒有測試用的範例模型(tests/fixtures/l2d-sample/model.p2lrt),略過實際載入模型的兩項');
if (hasSample) await test('本機的範例模型:檔頭正確', () => {
  assert.equal(checkModelHeader(new Uint8Array(readFileSync(join(SAMPLE, 'model.p2lrt')).subarray(0, 64))), true);
});

if (hasSample) await test('打包的播放器 wasm 載得了範例模型,manifest 用到的名稱模型裡都有', async () => {
  const wasm = readFileSync(join(ROOT, 'src', 'renderer', 'src', 'vendor', 'p2l', 'p2l_runtime.wasm'));
  const { instance } = await WebAssembly.instantiate(wasm, {});
  const rt = instance.exports;
  const str = p => { const b = new Uint8Array(rt.memory.buffer, p); let e = 0; while (b[e]) e++; return new TextDecoder().decode(b.subarray(0, e)); };
  const m = parseL2dManifest(JSON.parse(readFileSync(join(SAMPLE, 'manifest.json'), 'utf8'))).manifest;
  const bytes = readFileSync(join(SAMPLE, m.model));
  assert.ok(abiCompatible(rt.p2l_abi_version()), `ABI ${rt.p2l_abi_version().toString(16)}`);
  assert.ok(formatSupported(str(rt.p2l_format_support()), new Uint8Array(bytes.subarray(0, 64))), str(rt.p2l_format_support()));
  const at = rt.p2l_alloc(bytes.length);
  new Uint8Array(rt.memory.buffer, at, bytes.length).set(bytes);
  const err = rt.p2l_alloc(512);
  const handle = rt.p2l_rig_load(at, bytes.length, err, 512);
  rt.p2l_dealloc(at, bytes.length);
  assert.ok(handle, `模型載入失敗:${str(err)}`);
  rt.p2l_dealloc(err, 512);
  const list = (count, id) => Array.from({ length: count(handle) }, (_, i) => str(id(handle, i)));
  const names = { expressions: list(rt.p2l_expression_count, rt.p2l_expression_id), clips: list(rt.p2l_clip_count, rt.p2l_clip_id), parameters: list(rt.p2l_parameter_count, rt.p2l_parameter_id) };
  for (const mood of L2D_MOODS) {
    const s = resolveState(m, mood, names);
    assert.deepEqual(s.skipped, [], `${mood} 有模型裡沒有的名稱:${s.skipped.join(', ')}`);
    assert.equal(s.fellBack, false, mood);
  }
  // asleep 閉眼用的兩個參數(Imare 實測:每幀設成 0,自動眨眼蓋不掉)
  assert.deepEqual(resolveState(m, 'asleep', names).params.map(([k]) => k), ['ParamEyeLOpen', 'ParamEyeROpen']);
  rt.p2l_rig_free(handle);
});

console.log(`通過:${passed} 項`);
