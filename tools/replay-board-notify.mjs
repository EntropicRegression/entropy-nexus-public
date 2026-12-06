// 重播白板通知(白板 #42 的量測):讀主控台資料庫裡「已經送給總管」的白板通知,估算開啟「精簡通知總管」後會少幾則。
// 用法:node tools/replay-board-notify.mjs [YYYY-MM-DD(本地日期,預設今天)] [資料庫路徑(預設 %APPDATA%/entropy-nexus/nexus.db)]
// 唯讀開啟資料庫,只輸出計數,不輸出通知內文。
// 口徑(同 docs/研究/省token評估-審查意見.md):用訊息角色 user 與通知固定開頭篩選、依時間掃描;
// 一則通知裡「每一行項目都是承辦節點的純進度回報」就整則略過;已送過的同一行(同項目、同狀態、同說明)也略過。
// 限制:只重播已送出的時間點,不模擬快路徑造成的分批、忙碌延後與每小時上限。
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const LEAD = '(主控台:白板更新通知。這不是使用者的新指令。)';
const day = process.argv[2] ?? new Date().toLocaleDateString('sv');
const dbPath = process.argv[3] ?? join(process.env.APPDATA ?? '', 'entropy-nexus', 'nexus.db');
const from = new Date(`${day}T00:00:00`).getTime();
const to = from + 86400_000;

const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db.prepare("select ts, payload from events where type = 'message' and ts >= ? and ts < ? order by seq").all(from, to);
db.close();

const notices = [];
for (const r of rows) {
  let p;
  try { p = JSON.parse(r.payload); } catch { continue; }
  if (p?.role !== 'user' || typeof p.text !== 'string' || !p.text.startsWith(LEAD)) continue;
  notices.push(p.text.split('\n').filter(l => /^- 〔.+?〕#\d+ /.test(l)));
}

const delivered = new Set();
let kept = 0, lines = 0, progress = 0, dup = 0, pureProgress = 0;
for (const items of notices) {
  lines += items.length;
  const isProgress = l => l.includes('承辦節點回報:');
  if (items.length && items.every(isProgress)) pureProgress++;
  const left = items.filter(l => {
    if (isProgress(l)) { progress++; return false; }
    if (delivered.has(l)) { dup++; return false; }
    return true;
  });
  for (const l of left) delivered.add(l);
  if (left.length) kept++;
}

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-');
console.log(`日期 ${day}:已送出白板通知 ${notices.length} 則、項目行 ${lines} 條`);
console.log(`- 純進度通知(整則略過):${pureProgress} 則`);
console.log(`- 進度回報行 ${progress} 條、重複行 ${dup} 條`);
console.log(`- 開啟精簡通知後:${kept} 則(減少 ${notices.length - kept} 則,${pct(notices.length - kept, notices.length)})`);
