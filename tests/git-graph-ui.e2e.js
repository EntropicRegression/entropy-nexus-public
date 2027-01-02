// 驗收:git 歷史視窗的分支樹(白板 #247)。假資料模式,由 tests/git-graph-ui.sh 啟動;測試版本庫在 window.__TEST_CWD__。
(async () => {
  const log = (...a) => console.log('[test]', ...a);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const shot = async name => { document.title = `SHOT:${name}`; await wait(900); };
  let bad = 0;
  const expect = (label, ok, detail = '') => { if (!ok) bad++; log(`${ok ? '通過' : '不符'}:${label}${detail ? ` → ${detail}` : ''}`); };
  const until = async (what, fn, timeout = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await wait(150); }
    throw new Error(`等不到:${what}`);
  };
  const setSelect = (el, v) => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('change', { bubbles: true })); };
  const rows = () => [...document.querySelectorAll('.history .gh-commit')];
  const subjectOf = row => row.querySelector(':scope > span').textContent;
  /** 一列的點落在哪條線道(用點的 x 座標) */
  const laneXs = () => new Set(rows().map(r => r.querySelector('.gh-graph .gh-dot')?.getAttribute('cx')));
  /** 一列的線段端點:[x1, y1, x2, y2](從 path 的 d 取第一組與最後一組座標) */
  const ends = row => [...row.querySelectorAll('.gh-graph path')].map(p => { const n = p.getAttribute('d').match(/-?[\d.]+/g).map(Number); return [n[0], n[1], n.at(-2), n.at(-1)]; });
  const key = xs => JSON.stringify([...new Set(xs)].sort((a, b) => a - b));
  /** 相鄰兩列接得起來:上一列往下緣的線(y=1)落點,正好是下一列從上緣(y=0)出發的線。回傳接不上的列號。 */
  const breaks = () => {
    const rs = rows(), out = [];
    for (let i = 0; i + 1 < rs.length; i++) {
      const down = key(ends(rs[i]).filter(e => e[3] === 1).map(e => e[2]));
      const up = key(ends(rs[i + 1]).filter(e => e[1] === 0).map(e => e[0]));
      if (down !== up) out.push(`${i}:${down}/${up}`);
    }
    if (rs.length && ends(rs[0]).some(e => e[1] === 0)) out.push('第一列有從上面接進來的線');
    return out;
  };
  try {
    await window.nexus.setAutopilot(false);
    const cwd = window.__TEST_CWD__;
    const a = await window.nexus.createAgent({ name: 'Graph-A', character: '', model: 'opus', backend: 'claude', cwd, permissionMode: 'ask' });
    await until('節點待命', async () => (await window.nexus.getSnapshot()).agents.find(x => x.id === a.id)?.state === 'idle');
    await wait(500);
    window.__nexusSelect(a.name);
    await until('對話視窗', () => document.querySelector('.dialog'));
    document.querySelector('.dlg-more-btn').click();
    const item = await until('更多選單的「歷史」', () => [...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent.startsWith('歷史')));
    item.click();
    await until('提交清單', () => rows().length > 0);
    await wait(300);

    const sel = document.querySelector('.history .rv-head select');
    expect('預設是全部分支', sel?.value === '' && sel.options[0].textContent === '全部分支', sel?.value);
    expect('第一頁 100 筆,有「載入更早的提交」', rows().length === 100 && !!document.querySelector('.gh-more'), String(rows().length));
    expect('每一列都有分支樹', document.querySelectorAll('.history .gh-commit .gh-graph').length === rows().length);
    const subjects = rows().map(subjectOf);
    log('前幾列', JSON.stringify(subjects.slice(0, 8)));
    expect('沒合併的 wip 與 long 也看得到', subjects.some(s => s.endsWith('w1')) && subjects.some(s => s.endsWith('long 110')));
    expect('分支樹至少兩條線道', laneXs().size >= 2, [...laneXs()].join(','));
    const fork = rows().find(r => subjectOf(r).endsWith('c2'));
    expect('分岔點 c2:feat 的線從第 1 條線道彎進第 0 條', ends(fork).some(([x1, y1, x2, y2]) => x1 === 18 && y1 === 0 && x2 === 6 && y2 === 0.5) && fork.querySelector('path[d*="C"]'), JSON.stringify(ends(fork)));
    const mrow = rows().find(r => subjectOf(r).endsWith('合併 feat'));
    expect('合併提交往第 1 條線道分出一條曲線', ends(mrow).some(([x1, y1, x2, y2]) => x1 === 6 && y1 === 0.5 && x2 === 18 && y2 === 1), JSON.stringify(ends(mrow)));
    expect('第一頁每一列的線都和下一列接上', breaks().length === 0, breaks().slice(0, 3).join(' '));
    const merge = rows().find(r => subjectOf(r).endsWith('合併 feat'));
    const pills = r => [...r.querySelectorAll('.gh-ref')].map(b => `${b.className.replace('gh-ref ', '')}:${b.textContent}`);
    expect('HEAD 與目前分支標在合併提交上', JSON.stringify(pills(merge)) === JSON.stringify(['head:HEAD', 'cur:main']), JSON.stringify(pills(merge)));
    expect('其他分支的標籤', pills(rows().find(r => subjectOf(r).endsWith('w1'))).includes('local:wip') && pills(rows().find(r => subjectOf(r).endsWith('f2'))).includes('local:feat'));
    const lastDown = ends(rows().at(-1)).filter(e => e[3] === 1).map(e => e[2]);
    expect('分頁的最後一列:main 與 long 兩條線延伸到下面(父提交還沒載入)', key(lastDown) === key([6, 18]), key(lastDown));
    const width0 = document.querySelector('.history .gh-graph').getAttribute('width');

    // 點提交:右邊顯示訊息
    merge.click();
    await until('提交內容', () => document.querySelector('.history .gh-subject')?.textContent === '合併 feat');
    expect('點提交顯示內容', merge.classList.contains('on') && document.querySelector('.history .remote-note').textContent.includes('合併提交'));
    await shot('git-graph-1-all');

    // 載入更早的提交
    document.querySelector('.gh-more').click();
    await until('第二頁', () => rows().length > 100);
    expect('全部 133 個提交,沒有下一頁', rows().length === 133 && !document.querySelector('.gh-more'), String(rows().length));
    expect('最後是根提交 c1,下面沒有線', subjectOf(rows().at(-1)).endsWith('c1') && !ends(rows().at(-1)).some(e => e[3] === 1));
    expect('兩頁接起來後每一列的線都接上', breaks().length === 0, breaks().slice(0, 3).join(' '));
    // 線道超過 14 條:畫在最右邊一格的空心點,不會消失
    const width = Number(document.querySelector('.history .gh-graph').getAttribute('width'));
    const overflow = rows().filter(r => r.querySelector('.gh-overflow'));
    log('分支樹寬度', width0, '→', width, ',超出的列', overflow.map(subjectOf).join('、'));
    expect('寬度最多 14 條線道', width === 14 * 12 && Number(width0) <= width, `${width0} → ${width}`);
    expect('超過 14 條的線道:4 列畫成空心點,都在畫面內,有標線道編號', overflow.length === 4 && overflow.every(r => { const c = r.querySelector('.gh-overflow'); return Number(c.getAttribute('cx')) < width && /第 1[5-8] 條線道/.test(c.textContent); }), String(overflow.length));
    expect('每一列都有點', rows().every(r => r.querySelector('.gh-dot')));
    // 上下鍵:選取的那列捲進畫面
    rows()[0].click();
    for (let i = 0; i < 40; i++) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await wait(400);
    const on = document.querySelector('.history .gh-commit.on').getBoundingClientRect(), box = document.querySelector('.history .gh-list').getBoundingClientRect();
    expect('上下鍵換到的列捲進畫面', subjectOf(document.querySelector('.history .gh-commit.on')).endsWith('long 76') && on.top >= box.top - 1 && on.bottom <= box.bottom + 1, `${Math.round(on.top)}-${Math.round(on.bottom)} / ${Math.round(box.top)}-${Math.round(box.bottom)}`);
    overflow[0].scrollIntoView({ block: 'center' });
    await shot('git-graph-2-bottom');

    // 只看一條分支
    setSelect(sel, 'wip');
    await until('只看 wip', () => rows().length && rows().length < 20);
    const wip = rows().map(subjectOf);
    expect('只看 wip:w1、合併、c3、f2、f1、c2、c1', wip.length === 7 && wip[0].endsWith('w1') && wip.at(-1).endsWith('c1'), JSON.stringify(wip));
    setSelect(sel, '');
    await until('回到全部分支', () => rows().length === 100);
    expect('回到全部分支', true);
    log(bad ? `有 ${bad} 項不符` : '全部通過');
  } catch (err) {
    log('失敗', err.message);
  }
  document.title = 'QUIT';
})();
