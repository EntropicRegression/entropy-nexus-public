/**
 * 通話回覆念出來之前怎麼整理文字,以及長回覆怎麼切成一段一段合成(白板 #15)。
 * 規則和手機版頁面(remote-page.html 的 speakable)、Android App(Speakable.kt)一致:
 * 程式碼區塊念成「程式碼略」、圖片不念、連結只念文字、網址念成「網址」、拿掉 Markdown 記號。
 */
export function speakable(text: string): string {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, '(程式碼略)')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '(網址)')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_~|]/g, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/** 一段最多幾個字(本機語音合成一次最多 500 字;短一點第一句比較快出來,邊念邊合成下一段)。 */
export const SEGMENT_MAX = 120;
/** 英文一段最多幾個字元(約 35 個字;英文字母多,同樣的句子比中文長)。 */
export const SEGMENT_MAX_EN = 220;
/** 整段回覆最多念幾個字(太長的回覆後面不念,手機上看文字)。 */
export const SPEAK_LIMIT = 1500;

/**
 * 把要念的文字切成一段一段:先照句尾標點與換行切句,短句合併到 max 字以內;
 * 單句太長時優先在逗號、頓號、分號之後切,沒有就硬切。空白段會丟掉。
 */
export function splitSegments(text: string, max = SEGMENT_MAX): string[] {
  const src = String(text ?? '').slice(0, SPEAK_LIMIT);
  // 句尾的全形標點(句號、驚嘆號、問號、分號)要是真的全形字元,改檔時小心不要被換成半形(白板 #15 的審查抓到過)
  // 英文句點後面接空白才切(3.5、e.g. 這類沒有空白的地方不切)
  const sentences = src.split(/(?<=[。！？；!?;\n])|(?<=\.)(?=\s)/).map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const pieces: string[] = [];
  for (const s of sentences) {
    let rest = s;
    while (rest.length > max) {
      const head = rest.slice(0, max);
      // ， 全形逗號、、 頓號、； 全形分號,再加半形的逗號與分號
      const at = Math.max(head.lastIndexOf('，'), head.lastIndexOf(','), head.lastIndexOf('、'), head.lastIndexOf('；'), head.lastIndexOf(';'));
      // 沒有逗號可切時,英文在最後一個空白切(不要把單字切成兩半),中文才硬切
      const space = head.lastIndexOf(' ');
      const cut = at >= max / 3 ? at + 1 : space >= max / 3 ? space + 1 : max;
      pieces.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) pieces.push(rest);
  }
  const out: string[] = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    // 英文句子之間補一個空白,中文直接接
    if (last !== undefined && last.length + p.length + 1 <= max) out[out.length - 1] = last + (/[A-Za-z0-9.,!?;:]$/.test(last) && /^[A-Za-z0-9]/.test(p) ? ' ' : '') + p;
    else out.push(p);
  }
  return out.filter(x => x.trim());
}
