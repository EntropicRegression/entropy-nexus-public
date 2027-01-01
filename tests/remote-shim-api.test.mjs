// 驗收:瀏覽器版完整介面(src/main/remote-shim.js)提供的 window.nexus 方法,要涵蓋桌面版(src/preload/index.ts)的每一個方法,
// 刻意只給桌面畫面的(協作流程)除外。少了方法時,畫面在 effect 裡直接呼叫會丟例外,瀏覽器版整個畫面可能變空白
// (2026-11-24 發現 getMemoryVault 與 moveWorkspace 漏了)。
// 用法:node --no-warnings tests/remote-shim-api.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pre = readFileSync(new URL('../src/preload/index.ts', import.meta.url), 'utf8');
const shim = readFileSync(new URL('../src/main/remote-shim.js', import.meta.url), 'utf8');
const preNames = [...pre.matchAll(/^\s{2}([a-zA-Z]+)\s*:/gm)].map(m => m[1]);
const mStart = shim.indexOf('const METHODS = {');
const mapped = [...shim.slice(mStart, shim.indexOf('};', mStart)).matchAll(/([a-zA-Z]+):\s*'/g)].map(m => m[1]);
const aStart = shim.indexOf('Object.assign(api, {');
const extra = [...shim.slice(aStart, shim.indexOf('window.nexus = api')).matchAll(/^\s{4}([a-zA-Z]+)[,:(]/gm)].map(m => m[1]);
const have = new Set([...mapped, ...extra]);

// 只在桌面畫面提供:協作流程(App.tsx 依 window.nexus.flowStart 是否存在決定顯示)、總任務白板(依 window.nexus.boardState 是否存在)、
// 打開主控台時的自動喚醒(startupWake)、排程喚醒(白板 #179,依 window.nexus.scheduleState 是否存在)、CLI 安裝精靈(白板 #245,要在主控台那台電腦上安裝)
const DESKTOP_ONLY = /^(flow|board|schedule|cli|git|backend)[A-Z]|^set(ScheduleNodes|DesktopAssistant|CompanionAllowed)$|^startupWake$/;
assert.ok(preNames.length > 50, `preload 的方法讀不到(${preNames.length})`);
const missing = preNames.filter(n => !have.has(n) && !DESKTOP_ONLY.test(n));
assert.deepEqual(missing, [], `瀏覽器版缺少這些方法:${missing.join(', ')}`);
assert.ok(!mapped.some(n => DESKTOP_ONLY.test(n)), '協作流程的方法不應出現在瀏覽器版');
// Nexus 通話(2/3 手機撥號畫面):手機版頁面呼叫的 /api/call/* 要和主控台端(1/3)對齊——access.ts 有登記規則、remote.ts 有處理,
// 桌面的強制掛斷(callHangup)瀏覽器版也有;另外檢查頁面用的回應欄位是主控台端真的會回的。
const page = readFileSync(new URL('../src/main/remote-page.html', import.meta.url), 'utf8');
const access = readFileSync(new URL('../src/main/access.ts', import.meta.url), 'utf8');
const remote = readFileSync(new URL('../src/main/remote.ts', import.meta.url), 'utf8');
const hold = readFileSync(new URL('../src/main/call-hold.ts', import.meta.url), 'utf8');
const callPaths = [...new Set([...page.matchAll(/'(\/api\/call\/[a-z]+)'/g)].map(m => m[1]))].sort();
assert.deepEqual(callPaths, ['/api/call/audio', '/api/call/dial', '/api/call/hangup', '/api/call/say', '/api/call/status'], `手機版呼叫的通話端點:${callPaths.join(', ')}`);
for (const p of callPaths) {
  assert.ok(access.includes(`'POST ${p}'`), `access.ts 沒有登記 POST ${p}(會被當成只有完整角色能用)`);
  assert.ok(remote.includes(`case '${p}'`), `remote.ts 沒有處理 ${p}`);
}
assert.ok(have.has('callHangup'), '瀏覽器版缺少 callHangup');
// 頁面讀的欄位:dial 回 ok/phase/reason,status 回 phase/reply/pendingApproval,hangup 回 stuck;/api/state 帶 chiefId 與 call
for (const f of ['ok: true; phase', 'reason: string', 'phase: CallPhase; reply', 'said: string | null', 'agentId: string; pendingApproval', 'stuck?: true']) assert.ok(hold.includes(f), `call-hold.ts 的回應沒有「${f}」`);
assert.ok(/chiefId,\s*call: seen\.call/.test(remote), '/api/state 沒有回 chiefId 與 call');
for (const f of ['r.phase', 'r.reply', 'r.pendingApproval', 'r.stuck', 'r.reason', 'r.said', 'r.agentId', 's.chiefId', 's.call', 'u.call', 'u.chiefId']) assert.ok(page.includes(f), `手機版頁面沒有讀「${f}」`);
console.log(`remote-shim-api:手機版的通話端點與主控台對齊;桌面版 ${preNames.length} 個方法,瀏覽器版都有(協作流程、白板與排程除外)。全部通過`);
