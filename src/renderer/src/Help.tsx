import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

/**
 * 小型浮動元件(白板 #251 介面重製):
 * - Help:「?」按鈕,點一下打開說明,再點、按 Esc 或點外面就關;同時只開一個說明。
 * - MenuButton:按鈕加下拉選單(對話視窗的「⋯ 更多」、白板設定、專案的「⋯」)。
 * 浮出的內容放到 body(portal),不會被對話視窗、白板專案區塊的裁切或捲動區切掉;
 * 位置跟著按鈕算,放不下時往上翻。Esc 在捕獲階段攔下,只關最上層這一個,不會連底下的對話視窗一起關。
 */

type Group = 'help' | 'menu';
/** 每一組同時只開一個:新開的關掉同組舊的;打開選單時也收起說明。 */
const current: Record<Group, (() => void) | null> = { help: null, menu: null };

interface Place { top: number; left: number; width: number }

function useFloat(open: boolean, close: () => void, anchor: RefObject<HTMLElement | null>, pop: RefObject<HTMLElement | null>, align: 'left' | 'right', width: number, group: Group): Place | null {
  const [place, setPlace] = useState<Place | null>(null);
  const live = useRef({ open, close });
  live.current = { open, close };
  useLayoutEffect(() => {
    if (!open) { setPlace(null); return; }
    const calc = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (!r) return;
      const W = window.innerWidth, H = window.innerHeight;
      const w = Math.min(width, W - 16);
      const left = Math.max(8, Math.min(align === 'right' ? r.right - w : r.left, W - w - 8));
      const h = pop.current?.offsetHeight ?? 0;
      let top = r.bottom + 6;
      if (h && top + h > H - 8 && r.top - 6 - h >= 8) top = r.top - 6 - h;
      setPlace(p => (p && p.top === top && p.left === left && p.width === w ? p : { top, left, width: w }));
    };
    calc();
    // 內容畫出來之後才知道高度:再算一次決定要不要往上翻
    const raf = requestAnimationFrame(calc);
    return () => cancelAnimationFrame(raf);
  }, [open]);
  // 同組只開一個
  useEffect(() => {
    if (!open) return;
    const mine = () => live.current.close();
    if (current[group] && current[group] !== mine) current[group]!();
    if (group === 'menu' && current.help) current.help();
    current[group] = mine;
    return () => { if (current[group] === mine) current[group] = null; };
  }, [open]);
  // Esc:元件一掛上就註冊(子元件的 effect 先於父元件),所以排程面板等自己攔 Esc 的面板裡的說明會先關
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !live.current.open) return;
      // 終端機模式的對話視窗:按鍵都交給原生 CLI,不攔
      if (e.target instanceof Element && e.target.closest('.xterm')) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      // 焦點在浮出的內容裡(例如用鍵盤操作選單)時,關掉後焦點回到打開它的按鈕
      const f = document.activeElement;
      const back = !!f && (!!pop.current?.contains(f) || f === anchor.current);
      live.current.close();
      if (back) anchor.current?.focus();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  // 點外面、捲動外面的區塊或視窗改變大小就關
  useEffect(() => {
    if (!open) return;
    const inside = (t: EventTarget | null) => t instanceof Node && (!!anchor.current?.contains(t) || !!pop.current?.contains(t));
    // 選單裡的「?」說明是另一個浮出的元件:點說明不算點到選單外面
    const onDown = (e: PointerEvent) => { if (inside(e.target) || (group === 'menu' && e.target instanceof Element && e.target.closest('.help-pop'))) return; live.current.close(); };
    // 只有捲動會帶走按鈕位置時才關:整頁捲動,或捲動的區塊包含按鈕(對話視窗串流時自己往下捲不算)
    const onScroll = (e: Event) => {
      const t = e.target;
      if (t === window || t === document || t === document.documentElement || (t instanceof Node && !!anchor.current && t.contains(anchor.current))) live.current.close();
    };
    const onResize = () => live.current.close();
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => { window.removeEventListener('pointerdown', onDown, true); window.removeEventListener('scroll', onScroll, true); window.removeEventListener('resize', onResize); };
  }, [open]);
  return place;
}

/** 「?」說明按鈕。title 是說明的標題(粗體),children 是內容。 */
export function Help({ title, children, align = 'left', label }: { title?: string; children: ReactNode; align?: 'left' | 'right'; label?: string }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const place = useFloat(open, () => setOpen(false), btn, pop, align, 320, 'help');
  return (
    <>
      <button type="button" ref={btn} className={`help-q ${open ? 'open' : ''}`} aria-expanded={open} aria-label={label ?? `說明${title ? `:${title}` : ''}`} title={label ?? '說明'}
        onClick={e => { e.preventDefault(); e.stopPropagation(); setOpen(v => !v); }}>?</button>
      {open && createPortal(
        <div ref={pop} className="help-pop" role="note" style={place ? { top: place.top, left: place.left, width: place.width } : { visibility: 'hidden' }}>
          {title && <b>{title}</b>}
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}

const visible = (el: HTMLElement) => el.getClientRects().length > 0;

/**
 * 按鈕加下拉選單。點選單裡的按鈕後自動收起(closeOnClick=false 時不收,例如放勾選框的設定小面板)。
 * menuClass 加在選單本體上,測試與樣式用。
 * kind='menu'(預設):選項要標 role="menuitem";打開時焦點到第一個可用的選項,上下鍵移動、Home/End 到頭尾,Esc 關掉並回到按鈕,Tab 關掉。
 * kind='panel':放勾選框的小面板(role="dialog"):打開時焦點到第一個欄位,Tab 照常在欄位間移動、移出面板就關掉,Esc 關掉並回到按鈕。
 */
export function MenuButton({ label, className = 'ghost', menuClass = '', title, ariaLabel, align = 'right', width = 220, closeOnClick = true, kind = 'menu', children }: {
  label: ReactNode; className?: string; menuClass?: string; title?: string; ariaLabel?: string; align?: 'left' | 'right'; width?: number; closeOnClick?: boolean; kind?: 'menu' | 'panel'; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const place = useFloat(open, () => setOpen(false), btn, pop, align, width, 'menu');
  const items = (): HTMLElement[] => {
    const root = pop.current;
    if (!root) return [];
    const sel = kind === 'menu' ? '[role="menuitem"]:not(:disabled)' : 'input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)';
    return Array.from(root.querySelectorAll<HTMLElement>(sel)).filter(visible);
  };
  // 打開(而且已經放好位置、看得見)時把焦點移進去;沒有可用的選項就給選單本身
  const placed = place !== null;
  useEffect(() => {
    if (!open || !placed) return;
    const first = items()[0];
    (first ?? pop.current)?.focus();
  }, [open, placed]);
  const closeToButton = () => { setOpen(false); btn.current?.focus(); };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    if (kind === 'panel') {
      if (e.key !== 'Tab' || !list.length) return;
      const leaving = e.shiftKey ? at <= 0 : at === list.length - 1;
      if (leaving) { e.preventDefault(); closeToButton(); }
      return;
    }
    if (e.key === 'Tab') { e.preventDefault(); closeToButton(); return; }
    if (!list.length) return;
    let next = -1;
    if (e.key === 'ArrowDown') next = at < 0 ? 0 : (at + 1) % list.length;
    else if (e.key === 'ArrowUp') next = at < 0 ? list.length - 1 : (at - 1 + list.length) % list.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = list.length - 1;
    if (next < 0) return;
    e.preventDefault();
    list[next].focus();
  };
  return (
    <>
      <button type="button" ref={btn} className={`${className} ${open ? 'on' : ''}`} title={title} aria-label={ariaLabel} aria-haspopup={kind === 'menu' ? 'menu' : 'dialog'} aria-expanded={open} onClick={() => setOpen(v => !v)}>{label}</button>
      {open && createPortal(
        <div ref={pop} className={`float-menu ${menuClass}`} role={kind === 'menu' ? 'menu' : 'dialog'} aria-label={ariaLabel ?? title} tabIndex={-1} onKeyDown={onKeyDown} style={place ? { top: place.top, left: place.left, width: place.width } : { visibility: 'hidden' }}
          onClick={e => { if (closeOnClick && e.target instanceof Element && e.target.closest('button:not(.help-q)')) setOpen(false); }}>
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}
