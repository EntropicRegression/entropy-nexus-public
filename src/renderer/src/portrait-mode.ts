import { useSyncExternalStore } from 'react';
import { portraitModeFrom, type PortraitMode } from '../../shared/l2d';

/**
 * 「立繪」顯示設定(關/靜態/動態(自動)),記在本機的 nexus.portrait。
 * 存的值:關 '0'、動態 '1'、靜態 'static'。舊版只認得 '0' 是關,退回舊版時關的設定不變、其他當成開。
 */
const KEY = 'nexus.portrait';
const STORE: Record<PortraitMode, string> = { off: '0', live: '1', static: 'static' };

let mode: PortraitMode = portraitModeFrom(localStorage.getItem(KEY));
const listeners = new Set<() => void>();

export const getPortraitMode = (): PortraitMode => mode;
export function setPortraitMode(m: PortraitMode): void {
  mode = m;
  try { localStorage.setItem(KEY, STORE[m]); } catch { /* 存不進去就只留在記憶體 */ }
  listeners.forEach(f => f());
}
export const subscribePortraitMode = (f: () => void): (() => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
export const usePortraitMode = (): PortraitMode => useSyncExternalStore(subscribePortraitMode, getPortraitMode);
