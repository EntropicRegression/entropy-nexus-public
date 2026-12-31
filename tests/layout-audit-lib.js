// 版面檢查的共用函式(桌面版與瀏覽器版的版面驗收都會先載入這個檔案)。
// window.__layoutAudit() 找出畫面上「點不到」的操作元件,回傳問題清單(字串陣列):
// - 超出畫面而且沒有捲動區可以捲到它
// - 所在的捲動區本身超出畫面(捲動區的下半段點不到)
// - 被不能捲動的容器裁掉一部分
// - 在畫面內但被其他元素蓋住(中心點點下去會點到別的東西)
// 另外檢查整頁是否出現水平或垂直捲動(本程式的版面設計上不應該捲動整頁)。
// 浮動面板(頂部的語音、遠端快速面板、⚙ 設定抽屜、快捷鍵、說明、「?」說明與下拉選單)本來就會蓋住底下的東西,被它們蓋住不算問題
const FLOATING = '.remote, .topbar-pop, .keys, .limit-help, .dash-full, .dash-pick, .help-pop, .float-menu';
window.__layoutAudit = function layoutAudit() {
  const W = window.innerWidth, H = window.innerHeight;
  const issues = [];
  const desc = el => {
    if (!el) return '(無)';
    const text = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.getAttribute('placeholder') || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    const cls = typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    return `${el.tagName.toLowerCase()}${cls}${text ? `「${text}」` : ''}`;
  };
  const scrollable = p => {
    const cs = getComputedStyle(p);
    const y = /(auto|scroll)/.test(cs.overflowY) && p.scrollHeight > p.clientHeight + 1;
    const x = /(auto|scroll)/.test(cs.overflowX) && p.scrollWidth > p.clientWidth + 1;
    return y || x;
  };
  const visible = el => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    for (let p = el; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    }
    return true;
  };
  const els = [...document.querySelectorAll('button, input:not([type=hidden]), select, textarea, [role=tab], a[href]')]
    .filter(el => el.id !== 'test-files' && visible(el));
  for (const el of els) {
    const r = el.getBoundingClientRect();
    const name = desc(el);
    // 最近的可捲動祖先;捲動區內被捲走的元件不算問題,只要捲動區本身在畫面內
    let sc = null;
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) if (scrollable(p)) { sc = p; break; }
    const box = sc ? sc.getBoundingClientRect() : { top: 0, left: 0, bottom: H, right: W };
    if (sc && (box.bottom > H + 1 || box.right > W + 1 || box.top < -1 || box.left < -1)) {
      issues.push(`捲動區超出畫面:${name}(捲動區 ${desc(sc)} 底邊 ${Math.round(box.bottom)} / 畫面 ${H})`);
      continue;
    }
    const outOfScreen = r.bottom > H + 1 || r.right > W + 1 || r.top < -1 || r.left < -1;
    if (outOfScreen && !sc) { issues.push(`超出畫面、無法捲動:${name}(${Math.round(r.left)},${Math.round(r.top)}–${Math.round(r.right)},${Math.round(r.bottom)} / 畫面 ${W}×${H})`); continue; }
    // 在捲動區的可見範圍外:捲得到,略過
    if (sc && (r.bottom <= box.top || r.top >= box.bottom || r.right <= box.left || r.left >= box.right)) continue;
    // 只在捲動區邊緣露出一線(不到 4px):捲一下就點得到,而且這時取中心點會因為取整數點到隔壁
    if (sc && (Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top) < 4)) continue;
    // 被不能捲動、但會裁切內容的容器切掉
    let clipped = false;
    for (let p = el.parentElement; p && p !== sc && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const pr = p.getBoundingClientRect();
      if (r.bottom > pr.bottom + 2 || r.top < pr.top - 2 || r.right > pr.right + 2 || r.left < pr.left - 2) { issues.push(`被容器裁掉:${name}(容器 ${desc(p)})`); clipped = true; }
      break;
    }
    if (clipped) continue;
    // 被蓋住:取元件在可見範圍內的中心點
    const cx = (Math.max(r.left, box.left, 0) + Math.min(r.right, box.right, W)) / 2;
    const cy = (Math.max(r.top, box.top, 0) + Math.min(r.bottom, box.bottom, H)) / 2;
    const top = document.elementFromPoint(cx, cy);
    if (top && !el.contains(top) && !top.contains(el) && !(el.labels && [...el.labels].some(l => l.contains(top))) && !(top.closest(FLOATING) && !el.closest(FLOATING))) issues.push(`被蓋住:${name} ← ${desc(top)}`);
  }
  const de = document.documentElement;
  if (de.scrollWidth > W + 1) issues.push(`整頁出現水平捲動(${de.scrollWidth} > ${W})`);
  return [...new Set(issues)];
};

// 主面板的節點:整個節點(六角形加上名字和狀態文字)要在某個區塊裡,而且在畫面上沒被其他東西蓋住。
// 區塊本身要在面板裡、互不重疊;排不下時的「另外 N 個」標記也要在自己的區塊裡、點得到,
// 而且「畫出來的節點 + 收起來的節點」要等於全部節點(沒有節點憑空消失)。
window.__boardIssues = function boardIssues() {
  const b = window.__nexusBoard;
  const canvas = document.querySelector('.board canvas');
  if (!b || !canvas) return ['找不到主面板'];
  const c = canvas.getBoundingClientRect();
  const zones = ['planning', 'active', 'chief', 'standby', 'auth', 'fault'];
  const rects = zones.map(z => b.rect(z));
  const out = [];
  const size = b.size();
  if (Math.abs(size.w - c.width) > 1 || Math.abs(size.h - c.height) > 1) out.push(`面板回報的大小 ${size.w}×${size.h} 和畫布 ${Math.round(c.width)}×${Math.round(c.height)} 不一致`);
  rects.forEach((r, i) => {
    if (!r) { out.push(`沒有 ${zones[i]} 區塊`); return; }
    if (r.x < 0 || r.y < 0 || r.x + r.w > size.w + 1 || r.y + r.h > size.h + 1) out.push(`區塊 ${zones[i]} 超出面板(${r.x},${r.y} ${r.w}×${r.h} / ${size.w}×${size.h})`);
    if (r.w < 50 || r.h < 60) out.push(`區塊 ${zones[i]} 太小(${r.w}×${r.h})`);
    rects.slice(0, i).forEach((q, j) => { if (q && r.x < q.x + q.w && q.x < r.x + r.w && r.y < q.y + q.h && q.y < r.y + r.h) out.push(`區塊 ${zones[i]} 和 ${zones[j]} 重疊`); });
  });
  if (b.more) {
    for (const m of b.more()) {
      const r = b.rect(m.zone), s = m.scale;
      if (!(m.x - 56 * s >= r.x - 2 && m.x + 56 * s <= r.x + r.w + 2 && m.y - 34 * s >= r.y + 32 && m.y + 64 * s <= r.y + r.h + 2)) out.push(`「另外 ${m.count} 個」超出區塊 ${m.zone}(中心 ${Math.round(m.x)},${Math.round(m.y)},縮放 ${s.toFixed(2)})`);
      const hit = document.elementFromPoint(c.left + m.x, c.top + m.y);
      if (hit && hit !== canvas && !hit.closest('.board-more')) out.push(`「另外 ${m.count} 個」被蓋住 ← ${hit.tagName.toLowerCase()}.${String(hit.className).split(' ')[0]}`);
    }
    const hidden = b.hidden();
    const gone = hidden.reduce((n, h) => n + h.count, 0);
    if (b.positions().length + gone !== b.total()) out.push(`節點數對不上:畫出來 ${b.positions().length} + 收起來 ${gone} ≠ 全部 ${b.total()}`);
    for (const h of hidden) if (!b.more().some(m => m.zone === h.zone && m.count === h.count)) out.push(`區塊 ${h.zone} 收起 ${h.count} 個節點,卻沒有「另外 N 個」標記`);
  }
  for (const p of b.positions()) {
    const s = p.scale;
    const box = { l: p.x - 56 * s, r: p.x + 56 * s, t: p.y - 34 * s, b: p.y + 64 * s };
    const inZone = rects.some(r => r && box.l >= r.x - 2 && box.r <= r.x + r.w + 2 && box.t >= r.y + 32 && box.b <= r.y + r.h + 2);
    if (!inZone) out.push(`節點超出區塊(中心 ${Math.round(p.x)},${Math.round(p.y)},縮放 ${s.toFixed(2)})`);
    const hit = document.elementFromPoint(c.left + p.x, c.top + p.y);
    if (hit && hit !== canvas && !hit.closest('.board-more')) out.push(`節點被蓋住(中心 ${Math.round(p.x)},${Math.round(p.y)})← ${hit.tagName.toLowerCase()}.${String(hit.className).split(' ')[0]}`);
  }
  // 節點之間不能互相重疊(六角形與文字的範圍)
  const ps = b.positions();
  let overlaps = 0;
  ps.forEach((p, i) => ps.slice(0, i).forEach(q => { const s = Math.min(p.scale, q.scale); if (Math.abs(p.x - q.x) < 100 * s && Math.abs(p.y - q.y) < 90 * s) overlaps++; }));
  if (overlaps) out.push(`有 ${overlaps} 組節點互相重疊`);
  const tiny = b.positions().filter(p => p.scale < 0.6).length;
  if (tiny) out.push(`有 ${tiny} 個節點縮到 60% 以下(字太小)`);
  return out;
};

// 情境:打開某個畫面並檢查,回傳問題清單;畫面保持打開(截圖後呼叫 __layoutClose)
window.__layoutScene = async function layoutScene(name) {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const btn = (text, root = document) => root && [...root.querySelectorAll('button')].find(b => b.textContent.trim() === text);
  // 面板在「地圖」頁
  if ((name === 'board' || name === 'dialog') && !document.querySelector('.board')) { window.__nexusPage('map'); await wait(900); }
  // 基地、編隊與全畫面對話:檢查完回到地圖頁
  if (name === 'page-base' || name === 'page-echelon') { window.__nexusPage(name.slice(5)); await wait(900); return window.__layoutAudit(); }
  if (name === 'dialog-full') {
    window.__nexusSelect('節點01');
    await wait(700);
    if (!document.querySelector('.dialog.full')) { document.querySelector('.dlg-full').click(); await wait(500); }
    const issues = window.__layoutAudit();
    if (!document.querySelector('.topbar .need-you')?.getBoundingClientRect().width) issues.push('全畫面對話時看不到頂部的待處理警示');
    return issues;
  }
  if (name === 'board') { await wait(1200); return [...window.__layoutAudit(), ...window.__boardIssues()]; }
  if (name === 'dialog') {
    window.__nexusSelect('節點01');
    await wait(1500);
    return [...window.__layoutAudit(), ...window.__boardIssues()];
  }
  if (name === 'addnode') {
    document.querySelector('button.add:not(.old)')?.click();
    await wait(600);
    const sel = document.querySelector('.addform select');
    if (sel && [...sel.options].some(o => o.value === 'Layout')) {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'Layout');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(900);
    }
    return window.__layoutAudit();
  }
  if (name === 'help') { document.querySelector('.topbar button.help')?.click(); await wait(600); return window.__layoutAudit(); }
  // 快捷鍵表:從「⚙ 設定 → 顯示與提示」的「快捷鍵」打開(也可以按 F1)
  if (name === 'keys') {
    const gear = document.querySelector('.topbar button.settings-btn');
    if (!gear || gear.offsetParent === null) return ['頂部找不到「⚙ 設定」按鈕(可能被擠出畫面或被隱藏)'];
    if (!document.querySelector('.settings-drawer')) { gear.click(); await wait(300); }
    document.querySelector('.settings-drawer [data-tab="display"]')?.click();
    await wait(300);
    const k = document.querySelector('.settings-drawer button.keys-open');
    if (!k) return ['設定抽屜的「顯示與提示」沒有「快捷鍵」按鈕'];
    k.click();
    await wait(900);
    const out = [];
    if (!document.querySelector('.keys')) out.push('按了「快捷鍵」沒有打開快捷鍵表');
    if (document.querySelector('.settings-drawer')) out.push('打開快捷鍵表後設定抽屜沒有收起來');
    return [...out, ...window.__layoutAudit()];
  }
  // 對話視窗的「⋯ 更多」選單:選項都在、可以用鍵盤操作,Esc 只關選單不關對話視窗
  if (name === 'dialog-more') {
    window.__nexusSelect('節點01');
    await wait(1500);
    const more = document.querySelector('.dialog .dlg-more-btn');
    if (!more) return ['對話視窗沒有「⋯ 更多」按鈕'];
    more.click();
    await wait(500);
    const menu = document.querySelector('.dlg-more-menu');
    if (!menu) return ['按了「⋯ 更多」沒有打開選單'];
    const out = [];
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    const texts = items.map(b => b.textContent.trim());
    for (const want of ['原始輸出', '分支對話', '終止…']) if (!texts.some(t => t.startsWith(want))) out.push(`「⋯ 更多」選單少了「${want}」(有:${texts.join('、')})`);
    if (!menu.querySelector('.dlg-terminate')) out.push('「⋯ 更多」選單沒有終止按鈕');
    const enabled = items.filter(b => !b.disabled);
    if (document.activeElement !== enabled[0]) out.push(`打開選單後焦點不在第一個可用的選項(在 ${document.activeElement?.textContent?.trim()})`);
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await wait(100);
    if (document.activeElement !== enabled[enabled.length - 1]) out.push('按 End 焦點沒有到最後一個選項');
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await wait(100);
    if (document.activeElement !== enabled[0]) out.push('在最後一個選項按下鍵沒有回到第一個');
    out.push(...window.__layoutAudit());
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(300);
    if (document.querySelector('.dlg-more-menu')) out.push('Esc 沒有關掉「⋯ 更多」選單');
    if (!document.querySelector('.dialog')) out.push('Esc 關選單時連對話視窗也關了');
    if (document.activeElement !== document.querySelector('.dialog .dlg-more-btn')) out.push('Esc 關選單後焦點沒有回到「⋯ 更多」按鈕');
    return out;
  }
  // 「⚙ 設定」抽屜的各分頁(白板 #251):視窗窄的時候齒輪按鈕只剩圖示,用 class 找
  if (name.startsWith('settings-')) {
    const gear = document.querySelector('.topbar button.settings-btn');
    if (!gear || gear.offsetParent === null) return ['頂部找不到「⚙ 設定」按鈕(可能被擠出畫面或被隱藏)'];
    if (!document.querySelector('.settings-drawer')) { gear.click(); await wait(300); }
    const tab = document.querySelector(`.settings-drawer [data-tab="${name.slice(9)}"]`);
    if (!tab) return [`設定抽屜沒有「${name.slice(9)}」分頁`];
    tab.click();
    await wait(900);
    return window.__layoutAudit();
  }
  // 總覽與任務是右側抽屜,一次開一種;總覽的完整內容是浮動面板,要整個在畫面內
  if (name === 'dash' || name === 'dash-full') {
    const out = [];
    window.__nexusDrawer('tasks'); await wait(300);
    const tasks = document.querySelector('.sidebar .tasks')?.getBoundingClientRect();
    window.__nexusDrawer('overview'); await wait(300);
    const dash = document.querySelector('.sidebar .dash');
    if (!dash) return ['右側抽屜沒有總覽儀表'];
    if (name === 'dash-full') { dash.querySelector('.dash-expand')?.click(); await wait(700); }
    const H = window.innerHeight, W = window.innerWidth;
    const d = dash.getBoundingClientRect();
    const add = document.querySelector('.commbar button.add:not(.old)')?.getBoundingClientRect();
    if (dash.scrollWidth > dash.clientWidth + 1) out.push(`儀表的內容比右側欄寬(${dash.scrollWidth} > ${dash.clientWidth})`);
    for (const el of dash.querySelectorAll('.dq-head, .dq-win, .ds')) { const r = el.getBoundingClientRect(); if (r.right > d.right + 1 || r.left < d.left - 1) out.push(`儀表的內容超出右側欄:${el.className}`); }
    if (dash.querySelectorAll('.dq').length < 1 || dash.querySelectorAll('.ds').length !== 4) out.push('儀表缺少額度列或狀態數字');
    if (!tasks || tasks.height < 120) out.push(`任務抽屜只有 ${Math.round(tasks?.height ?? 0)} 高`);
    if (!add || add.bottom > H + 1 || add.height < 10) out.push(`「新增節點」按鈕被擠出畫面(底邊 ${Math.round(add?.bottom ?? 0)} / ${H})`);
    if (name === 'dash-full') {
      const full = document.querySelector('.dash-full');
      if (!full) return [...out, '點「展開」後沒有出現完整內容'];
      const f = full.getBoundingClientRect();
      if (f.left < -1 || f.top < -1 || f.right > W + 1 || f.bottom > H + 1) out.push(`完整內容超出畫面(${Math.round(f.left)},${Math.round(f.top)}–${Math.round(f.right)},${Math.round(f.bottom)} / ${W}×${H})`);
      if (f.width < 300) out.push(`完整內容太窄(${Math.round(f.width)})`);
      if (full.scrollWidth > full.clientWidth + 1) out.push(`完整內容出現水平捲動(${full.scrollWidth} > ${full.clientWidth})`);
      if (f.right > d.left + 1) out.push('完整內容蓋到右側欄的精簡版');
    }
    return [...out, ...window.__layoutAudit()];
  }
  const b = btn(name, document.querySelector('.topbar'));
  if (!b) return [`頂部找不到「${name}」按鈕(可能被擠出畫面或被隱藏)`];
  if (b.offsetParent === null) return [`頂部的「${name}」按鈕被隱藏`];
  b.click();
  await wait(900);
  return window.__layoutAudit();
};

window.__layoutClose = async function layoutClose() {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  window.__nexusDrawer(window.__layoutDrawer ?? null);
  if (document.querySelector('[data-page="base"], [data-page="echelon"]')) { window.__nexusPage('map'); await wait(900); }
  localStorage.setItem('nexus.dlgHalf', '1');
  for (let i = 0; i < 4; i++) {
    const x = document.querySelector('.dialog button[aria-label="關閉"], .remote button[aria-label="關閉"], .topbar-pop button[aria-label="關閉"], .dash-full button[aria-label="關閉"]');
    if (!x) break;
    x.click();
    await wait(250);
  }
  const cancel = [...(document.querySelector('.addform')?.querySelectorAll('button') ?? [])].find(b => b.textContent.trim() === '取消');
  if (cancel) { cancel.click(); await wait(250); }
  // 快捷鍵表沒有關閉按鈕:用 Esc(或 F1)關
  if (document.querySelector('.keys')) { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); await wait(200); }
  const help = document.querySelector('.topbar button.help.on');
  if (help) { help.click(); await wait(200); }
};

window.__LAYOUT_SCENES = [['board', '主畫面(14 個節點,13 個在待命區)'], ['dash', '總覽儀表(精簡版)'], ['dash-full', '總覽儀表(展開)'], ['dialog', '對話視窗'], ['addnode', '新增節點(選了角色)'], ['語音', '頂部「語音」快速面板'], ['遠端', '頂部「遠端」快速面板'],
  ['settings-display', '「⚙ 設定」顯示與提示'], ['settings-exec', '「⚙ 設定」執行與額度'], ['settings-voice', '「⚙ 設定」語音服務與播報'], ['settings-remote', '「⚙ 設定」遠端與觀察'], ['settings-integ', '「⚙ 設定」整合與後台'], ['keys', '快捷鍵表(從設定打開)'], ['dialog-more', '對話視窗的「⋯ 更多」選單'], ['help', '頂部「?」說明'], ['page-base', '基地首頁'], ['page-echelon', '節點編隊與編組庫'], ['dialog-full', '全畫面對話']];
