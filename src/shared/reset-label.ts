/** 額度重置時間的顯示(白板 #218):今天只寫時刻,其他天加上日期。ms 是毫秒。 */
export function resetLabel(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const t = d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toDateString() === new Date(now).toDateString() ? t : `${d.getMonth() + 1}/${d.getDate()} ${t}`;
}
