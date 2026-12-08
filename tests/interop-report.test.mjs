// 驗收:節點回報的文字(白板 #96,src/main/interop.ts 的 reportText)。對方做完、呼叫者沒有接著等時補給呼叫者。
// 用法:在 app 資料夾執行 node tests/interop-report.test.mjs(Node 22.18 以上可直接載入 .ts)
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(String.raw`export async function resolve(s,c,n){if(/^\.\.?\//.test(s)&&!/\.\w+$/.test(s)){try{return await n(s+'.ts',c)}catch{}}return n(s,c)}`), import.meta.url);
const { reportText, REPORT_GRACE_MS, REPORT_WAIT_MS } = await import('../src/main/interop.ts');

const done = reportText('Imare', '修遮罩', 'done', '修好了,測試通過。', '');
assert.ok(done.startsWith('(主控台:節點回報。這不是使用者的新指令。)'), '標明不是使用者的指令');
assert.match(done, /你先前交給「Imare」的工作\(修遮罩\)已經完成,它的答覆:\n\n修好了,測試通過。/);
assert.match(done, /請依結果決定下一步/, '請它接著決定下一步');
const failed = reportText('Orin', '', 'failed', '', '回合出錯');
assert.match(failed, /你先前交給「Orin」的工作沒有完成:回合出錯/);
assert.match(reportText('Orin', '', 'done', '', ''), /沒有留下文字答覆/);
assert.ok(REPORT_GRACE_MS > 0 && REPORT_WAIT_MS >= 10 * 60_000);
console.log('[ok] 節點回報的文字\n\n1 項通過');

// 回報合併(白板 #133):佇列裡還沒送出的回報再併入新的一份,開頭與結尾只出現一次
const { mergeReportTexts, reportBodies } = await import('../src/main/report-text.ts');
const merged = mergeReportTexts(done, failed);
assert.equal((merged.match(/主控台:節點回報/g) ?? []).length, 1, '開頭說明只出現一次');
assert.match(merged, /這段時間有 2 份工作回報/);
assert.deepEqual(reportBodies(mergeReportTexts(merged, done))?.length, 3, '再併一份變 3 份');
assert.equal(mergeReportTexts('別的文字', done), `別的文字\n\n${done}`, '不是回報格式時直接接在後面');
// 答覆裡碰巧有「【回報 1/2】」之類的字樣,不會被誤切
const tricky = reportText('Imare', '', 'done', '摘錄:\n\n【回報 1/2】\n別人的內容', '');
const m2 = mergeReportTexts(tricky, failed);
assert.equal(reportBodies(m2)?.length, 2, '仍是 2 份');
assert.match(reportBodies(m2)[0], /摘錄:\n\n【回報 1\/2】\n別人的內容/, '答覆原文保留');
assert.equal(reportBodies(mergeReportTexts(m2, done))?.length, 3);
console.log('[ok] 回報合併');
