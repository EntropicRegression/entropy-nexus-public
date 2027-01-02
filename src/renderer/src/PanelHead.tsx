import type { ReactNode } from 'react';

/** 排程、語音、遠端、設定、說明共用的標題列:代號、標題、右側的動作與關閉鈕。 */
export function PanelHead({ code, title, children, onClose }: { code: string; title: ReactNode; children?: ReactNode; onClose: () => void }) {
  return <header className="remote-head panel-head"><small aria-hidden>{code}</small><b>{title}</b><span className="spacer" />{children}<button className="ghost" onClick={onClose} aria-label="關閉">✕</button></header>;
}
