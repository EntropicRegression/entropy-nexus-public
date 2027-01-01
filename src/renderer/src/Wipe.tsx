import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { motionFull } from './motion-mode';
import type { Page } from './pages';
import { uiSound } from './sound';

const CODE: Record<Page, string> = { base: 'HQ // COMMAND', echelon: 'ECHELON // ROSTER', map: 'SECTOR // MAP', board: 'OPS // BOARD' };

/**
 * 切換頁面與離開對話的轉場:畫在頁面上層的遮片,不擋點擊,新頁面在底下已經可以操作。
 * 各頁方向不同(樣式在 motion.css):基地上下開闔、編隊由左往右掃、地圖準星由中央撐開、白板由上往下刮過。
 * 用計時器移除,不靠 animationend:視窗在背景時動畫可能不會跑完。
 */
export function Wipe({ page, covered }: { page: Page; covered: boolean }) {
  const [fx, setFx] = useState<{ n: number; kind: Page | 'back' } | null>(null);
  const was = useRef({ page, covered });
  useLayoutEffect(() => {
    const kind = was.current.page !== page ? page : was.current.covered && !covered ? 'back' : null;
    if (covered && !was.current.covered) uiSound('open');
    else if (kind) uiSound(kind === 'back' ? 'back' : 'nav');
    was.current = { page, covered };
    if (covered) setFx(null);
    else if (kind && motionFull()) setFx(f => ({ n: (f?.n ?? 0) + 1, kind }));
  }, [page, covered]);
  useEffect(() => {
    if (!fx) return;
    const t = setTimeout(() => setFx(null), 600);
    return () => clearTimeout(t);
  }, [fx]);
  if (!fx) return null;
  return <div key={fx.n} className={`wipe w-${fx.kind}`} aria-hidden><i /><i />{fx.kind !== 'back' && <em>{CODE[fx.kind]}</em>}</div>;
}

/** 開機畫面:打開主控台時播一次。不擋點擊,按任何鍵或點一下就收掉。 */
export function Boot() {
  const [on, setOn] = useState(motionFull);
  useEffect(() => {
    if (!on) return;
    const off = () => setOn(false);
    const t = setTimeout(off, 1100);
    window.addEventListener('pointerdown', off, true);
    window.addEventListener('keydown', off, true);
    return () => { clearTimeout(t); window.removeEventListener('pointerdown', off, true); window.removeEventListener('keydown', off, true); };
  }, [on]);
  return on ? <div className="boot" aria-hidden><i /><b>ENTROPY NEXUS</b><em>COMMAND LINK // ONLINE</em></div> : null;
}
