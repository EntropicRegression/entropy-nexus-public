import { summarizeForSpeech } from './speech-summary.ts';

/** 節點最近一次的回覆:地圖上快速看回報用。 */
export interface NodeReport { seq: number; ts: number; text: string }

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
  return summarizeForSpeech([text]) ?? plainReport(text).split('\n')[0] ?? '';
}
