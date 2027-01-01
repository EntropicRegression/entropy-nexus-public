import { useRef } from 'react';
import { STATE_LABEL, type AgentInfo } from '../../shared/types';
import { STATE_CODE } from './theme';

/** 狀態標籤。狀態真的改變時外圍亮一下;剛打開頁面時不亮,免得看起來像全部節點同時有動靜。換節點時要用 key 分開。 */
export function StateTag({ state, terminal = false }: { state: AgentInfo['state']; terminal?: boolean }) {
  const first = useRef(state);
  const changed = useRef(false);
  if (state !== first.current) changed.current = true;
  // key:每次改變都換一個新的元素,動畫才會重播
  return <em key={state} className={`st s-${state} ${changed.current ? 'ping' : ''}`}>{terminal ? 'TERM 終端機' : `${STATE_CODE[state]} ${STATE_LABEL[state]}`}</em>;
}
