// 省 token 的量測基準(白板 #78):唯讀讀主控台資料庫,輸出最近幾天的花費結構與總管的喚醒情形(Markdown)。
// 用法:node tools/token-baseline.mjs [天數,預設 14] [資料庫路徑,預設 %APPDATA%/entropy-nexus/nexus.db]
// 只輸出彙總數字(後台、模型、任務來源、日期),不輸出對話或任務內容。
// 口徑:token 含快取讀取;金額只有 Claude 有(CLI 回報的估值),Codex、Antigravity 是訂閱制記 0。
// 「總管的喚醒」= 總管的一個任務(回合);依任務來源分(board 是白板通知、desktop 是使用者交辦……)。
// 修正前的紀錄可能把整段 session 的累計值記成一個回合(白板 #138):疑似累計的任務(src/shared/spend-suspect.ts)排除在各表之外,另列被排除的數量與金額;原始紀錄不改。
// 精簡通知(1.8.0)生效的時間點 = 第一則帶「純進度回報不另外通知」附註的白板通知,前後各算每小時的白板喚醒數與每次的平均花費。
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { suspectCumulative } from '../src/shared/spend-suspect.ts';

const days = Math.max(1, Number(process.argv[2]) || 14);
const dbPath = process.argv[3] ?? join(process.env.APPDATA ?? '', 'entropy-nexus', 'nexus.db');
const LEAD = '(主控台:白板更新通知。這不是使用者的新指令。)';
const QUIET = '純進度回報不另外通知';

const db = new DatabaseSync(dbPath, { readOnly: true });
const now = Date.now();
const from = now - days * 86400_000;
const fromDate = new Date(from).toLocaleDateString('sv');
const chiefId = db.prepare("select value from settings where key = 'chief'").get()?.value ?? '';

const spendRaw = db.prepare('select date, backend, sum(tokens) t, sum(usd) u from spend_daily where date >= ? group by date, backend order by date').all(fromDate);
let tasks = db.prepare('select started_at, data from tasks where started_at >= ?').all(from).map(r => {
  try { const d = JSON.parse(r.data); return { at: r.started_at, agentId: d.agentId, backend: d.backend, model: d.model || '(未知)', source: d.source || 'desktop', tokens: d.cost?.tokens ?? 0, usd: d.cost?.usd ?? 0, suspect: suspectCumulative({ backend: d.backend, cost: d.cost }) }; } catch { return null; }
}).filter(Boolean);
const allTasks = tasks;
const suspects = allTasks.filter(t => t.suspect);
tasks = allTasks.filter(t => !t.suspect);
const notices = db.prepare("select ts, payload from events where type = 'message' and ts >= ? order by seq").all(from).flatMap(r => {
  try { const p = JSON.parse(r.payload); return p?.role === 'user' && typeof p.text === 'string' && p.text.startsWith(LEAD) ? [{ at: r.ts, quiet: p.text.includes(QUIET) }] : []; } catch { return []; }
});
db.close();
const spend = spendRaw.map(r => { const x = suspects.filter(t => t.backend === r.backend && new Date(t.at).toLocaleDateString('sv') === r.date); return { ...r, t: Math.max(0, r.t - x.reduce((a, t) => a + t.tokens, 0)), u: Math.max(0, r.u - x.reduce((a, t) => a + t.usd, 0)) }; });

const M = n => (n / 1e6).toFixed(1) + 'M';
const usd = n => '$' + n.toFixed(2);
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-');
const out = [];
const group = (rows, key) => { const m = new Map(); for (const r of rows) { const k = key(r); const g = m.get(k) ?? { n: 0, tokens: 0, usd: 0 }; g.n++; g.tokens += r.tokens; g.usd += r.usd; m.set(k, g); } return [...m.entries()].sort((a, b) => b[1].usd - a[1].usd || b[1].tokens - a[1].tokens); };

out.push(`# 省 token 量測基準(最近 ${days} 天,${fromDate} 起,產生於 ${new Date(now).toLocaleString('sv')})`, '');
const totT = spend.reduce((s, r) => s + r.t, 0), totU = spend.reduce((s, r) => s + r.u, 0);
const sus = b => { const x = suspects.filter(t => t.backend === b); return `${b} ${x.length} 個(${M(x.reduce((s, t) => s + t.tokens, 0))} token${b === 'claude' ? `、${usd(x.reduce((s, t) => s + t.usd, 0))}` : ''})`; };
out.push(`> 已排除 ${suspects.length} 個疑似把累計值記成單一回合的任務:${['claude', 'codex', 'antigravity'].map(sus).join('、')}。每日花費表已扣掉這些任務(依任務開始日對後台與日期);原始紀錄未改。`, '');
out.push('## 每日花費(spend_daily 扣除疑似累計,token 含快取讀取)', '', '| 日期 | 後台 | token | 金額 |', '|---|---|---|---|');
for (const r of spend) out.push(`| ${r.date} | ${r.backend} | ${M(r.t)} | ${usd(r.u)} |`);
out.push(`| 合計 | | ${M(totT)} | ${usd(totU)} |`, '');

const totTaskU = tasks.reduce((s, r) => s + r.usd, 0), totTaskT = tasks.reduce((s, r) => s + r.tokens, 0);
out.push('## 依任務來源(tasks.cost,系統歸因)', '', '| 來源 | 任務數 | token | 金額 | 金額占比 |', '|---|---|---|---|---|');
for (const [k, g] of group(tasks, r => r.source)) out.push(`| ${k} | ${g.n} | ${M(g.tokens)} | ${usd(g.usd)} | ${pct(g.usd, totTaskU)} |`);
out.push('');
out.push('## 依模型', '', '| 後台/模型 | 任務數 | token | 金額 | 每任務平均金額 |', '|---|---|---|---|---|');
for (const [k, g] of group(tasks, r => `${r.backend}/${r.model}`)) out.push(`| ${k} | ${g.n} | ${M(g.tokens)} | ${usd(g.usd)} | ${usd(g.n ? g.usd / g.n : 0)} |`);
out.push('');

const chief = tasks.filter(t => t.agentId === chiefId);
out.push('## 總管的喚醒(每個任務算一次)', '');
if (!chiefId) out.push('(沒有指定總管)', '');
else {
  out.push('| 來源 | 喚醒數 | token | 金額 | 每次平均金額 |', '|---|---|---|---|---|');
  for (const [k, g] of group(chief, r => r.source)) out.push(`| ${k} | ${g.n} | ${M(g.tokens)} | ${usd(g.usd)} | ${usd(g.n ? g.usd / g.n : 0)} |`);
  out.push('');
  out.push('| 日期 | 喚醒數 | 其中白板 | 金額 |', '|---|---|---|---|');
  const byDay = new Map();
  for (const t of chief) { const d = new Date(t.at).toLocaleDateString('sv'); const g = byDay.get(d) ?? { n: 0, b: 0, u: 0 }; g.n++; if (t.source === 'board') g.b++; g.u += t.usd; byDay.set(d, g); }
  for (const [d, g] of [...byDay.entries()].sort()) out.push(`| ${d} | ${g.n} | ${g.b} | ${usd(g.u)} |`);
  out.push('');
}

out.push('## 白板通知與精簡通知(1.8.0)的成效', '');
const first = notices.find(n => n.quiet)?.at;
const boardWakes = chief.filter(t => t.source === 'board');
const rate = (list, a, b) => { const h = Math.max(1 / 60, (b - a) / 3600_000); return { n: list.length, perHour: list.length / h, hours: h }; };
if (!first) out.push(`白板通知 ${notices.length} 則;這段期間還沒有精簡通知生效的紀錄。`, '');
else {
  const firstNotice = notices[0]?.at ?? first;
  const before = notices.filter(n => n.at < first), after = notices.filter(n => n.at >= first);
  const wb = boardWakes.filter(t => t.at < first), wa = boardWakes.filter(t => t.at >= first);
  const rb = rate(before, firstNotice, first), ra = rate(after, first, now);
  const avg = l => (l.length ? l.reduce((s, t) => s + t.usd, 0) / l.length : 0);
  out.push(`精簡通知從 ${new Date(first).toLocaleString('sv')} 起生效(第一則帶附註的通知)。`, '',
    '| 期間 | 時數 | 白板通知 | 每小時 | 總管白板喚醒 | 每次平均金額 |', '|---|---|---|---|---|---|',
    `| 生效前 | ${rb.hours.toFixed(1)} | ${rb.n} | ${rb.perHour.toFixed(2)} | ${wb.length} | ${usd(avg(wb))} |`,
    `| 生效後 | ${ra.hours.toFixed(1)} | ${ra.n} | ${ra.perHour.toFixed(2)} | ${wa.length} | ${usd(avg(wa))} |`, '',
    '每小時的通知數受當時白板忙不忙影響很大,生效後的時數太短時只能當參考。', '');
}
console.log(out.join('\n'));
