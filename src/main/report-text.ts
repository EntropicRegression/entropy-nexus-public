/**
 * 「節點回報」的文字(白板 #96;合併見白板 #133)。交辦的工作做完、呼叫者沒有接著等時,主控台把結果補送給呼叫者。
 * 同一段時間內完成的幾份回報合併成一則:開頭說明與結尾的請求只出現一次,中間依序列出每份回報。
 */
export const REPORT_HEAD = '(主控台:節點回報。這不是使用者的新指令。)';
export const REPORT_FOOT = '請依結果決定下一步:需要的話接著派工或處理,做完用一兩句回報使用者;沒有要做的事就簡短回覆即可。';
const MULTI_FOOT = '請依這些結果決定下一步:需要的話接著派工或處理,做完用一兩句回報使用者;沒有要做的事就簡短回覆即可。';

/** 一份回報的內容(不含開頭說明與結尾請求)。 */
export function reportBody(targetName: string, title: string, status: 'done' | 'failed', reply: string, error: string): string {
  const what = title ? `你先前交給「${targetName}」的工作(${title})` : `你先前交給「${targetName}」的工作`;
  return status === 'failed'
    ? `${what}沒有完成:${error || '沒有說明'}${reply ? `\n它停下來之前的回覆:\n${reply}` : ''}`
    : `${what}已經完成${reply ? `,它的答覆:\n\n${reply}` : ',沒有留下文字答覆。'}`;
}

/** 幾份回報合併成一則;只有一份時和單份的格式相同。 */
export function reportsText(bodies: string[]): string {
  if (bodies.length === 1) return `${REPORT_HEAD}\n${bodies[0]}\n\n${REPORT_FOOT}`;
  const list = bodies.map((b, i) => `【回報 ${i + 1}/${bodies.length}】\n${b}`).join('\n\n');
  return `${REPORT_HEAD}\n這段時間有 ${bodies.length} 份工作回報:\n\n${list}\n\n${MULTI_FOOT}`;
}

/** 補給呼叫者的「節點回報」:對方做完了,呼叫者的回合已經結束、沒有接著等(白板 #96)。 */
export function reportText(targetName: string, title: string, status: 'done' | 'failed', reply: string, error: string): string {
  return reportsText([reportBody(targetName, title, status, reply, error)]);
}

/** 從一則回報(單份或合併的)取出各份的內容;不是回報格式時回傳 null。 */
export function reportBodies(text: string): string[] | null {
  if (!text.startsWith(`${REPORT_HEAD}\n`)) return null;
  let rest = text.slice(REPORT_HEAD.length + 1);
  const foot = [`\n\n${REPORT_FOOT}`, `\n\n${MULTI_FOOT}`].find(f => rest.endsWith(f));
  if (!foot) return null;
  rest = rest.slice(0, -foot.length);
  if (foot === `\n\n${REPORT_FOOT}`) return [rest];
  const m = /^這段時間有 (\d+) 份工作回報:\n\n/.exec(rest);
  if (!m) return null;
  // 依序找「【回報 1/N】」…「【回報 N/N】」:答覆裡碰巧出現別的編號不會被誤切;找不齊就當成不是回報格式
  const n = Number(m[1]);
  rest = rest.slice(m[0].length);
  const first = `【回報 1/${n}】\n`;
  if (n < 2 || !rest.startsWith(first)) return null;
  const bodies: string[] = [];
  let start = first.length;
  for (let i = 2; i <= n; i++) {
    const mark = `\n\n【回報 ${i}/${n}】\n`;
    const at = rest.indexOf(mark, start);
    if (at < 0) return null;
    bodies.push(rest.slice(start, at));
    start = at + mark.length;
  }
  bodies.push(rest.slice(start));
  return bodies;
}

/** 把新的回報併進還沒送出的那一則(都是回報格式時重新編號合併;否則直接接在後面)。 */
export function mergeReportTexts(prev: string, next: string): string {
  const a = reportBodies(prev), b = reportBodies(next);
  return a && b ? reportsText([...a, ...b]) : `${prev}\n\n${next}`;
}
