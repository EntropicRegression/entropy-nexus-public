import { summarizeForSpeech } from './speech-summary.ts';

/** 節點最近一次的回覆:地圖上快速看回報用。 */
export interface NodeReport { seq: number; ts: number; text: string }

/** 算不算一則回報:空白與各後台在中斷時補的「(已中斷)」不算,前一則真正的回覆才是。 */
export const isReport = (text: string): boolean => !/^\s*(?:\(已中斷\)|已中斷。)?\s*$/.test(text);
/** 保留的全文長度與一行重點的長度上限。 */
export const REPORT_MAX = 20000;
const LINE_MAX = 200;

/** 卡片上要不要用回報取代狀態說明:剛續接或分支的節點只是醒著,沒有別的事要說明。 */
export const idleDetail = (detail: string): boolean => !detail || detail === '已續接' || detail === '已分支';

/** 拿掉 Markdown 標記,留下看得懂的純文字(資訊卡用)。 */
export function plainReport(text: string): string {
  return text
    .replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g, '〔程式碼〕\n')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .split('\n')
    .filter(l => !/^\s*(?:\|?\s*:?-{3,}[-|:\s]*|[*_-]{3,})\s*$/.test(l))
    .map(l => l.replace(/^\s*(?:#{1,6}\s+|>\s?)/, '').replace(/^\s*[-*+]\s+/, '· ').replace(/\*\*|__|~~|`/g, '').replace(/^\s*\|(.*)\|\s*$/, '$1').trim())
    .filter(Boolean)
    .join('\n');
}

/** 一行重點:沿用語音播報的摘要規則(要你決定的事 > 沒解決的問題 > 成果);挑不出來就用第一行。 */
export function reportLine(text: string): string {
  const t = text.slice(0, REPORT_MAX);
  return (summarizeForSpeech([t]) ?? plainReport(t).split('\n')[0] ?? '').slice(0, LINE_MAX);
}
