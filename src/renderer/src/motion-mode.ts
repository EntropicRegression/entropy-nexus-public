import { useSyncExternalStore } from 'react';

/**
 * 「動態效果」設定(完整/簡潔/關),記在本機的 nexus.motion,預設完整。
 * 完整:開機畫面、切換頁面與進出對話的轉場都播;簡潔:只留卡片落定、狀態提示等小動作;關:都不播。
 * 系統設定「減少動態」時一律不播,不看這個設定。樣式由 <html data-motion> 決定(motion.css)。
 */
export type MotionMode = 'full' | 'lite' | 'off';
export const MOTION_LABEL: Record<MotionMode, string> = { full: '完整', lite: '簡潔', off: '關' };
const KEY = 'nexus.motion';
const saved = localStorage.getItem(KEY);
let mode: MotionMode = saved === 'lite' || saved === 'off' ? saved : 'full';
const listeners = new Set<() => void>();
const apply = () => { document.documentElement.dataset.motion = mode; };
apply();

const query = window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;
/** 不播動態:使用者關掉,或系統設定減少動態。 */
export const motionOff = (): boolean => mode === 'off' || (query?.matches ?? false);
/** motionOff 可能改變時通知(換設定,或系統設定改了)。 */
export function onMotionChange(f: () => void): () => void {
  listeners.add(f);
  query?.addEventListener('change', f);
  return () => { listeners.delete(f); query?.removeEventListener('change', f); };
}
/** 播轉場與開機畫面。 */
export const motionFull = (): boolean => mode === 'full' && !motionOff();
export function nextMotion(): void {
  mode = mode === 'full' ? 'lite' : mode === 'lite' ? 'off' : 'full';
  try { localStorage.setItem(KEY, mode); } catch { /* 存不進去就只留在記憶體 */ }
  apply();
  listeners.forEach(f => f());
}
export const useMotionMode = (): MotionMode => useSyncExternalStore(f => { listeners.add(f); return () => { listeners.delete(f); }; }, () => mode);
