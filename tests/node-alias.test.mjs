// 節點別名(2.0 白板 #243):別名表的規則與撤銷、合併現役側寫與還原
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/main/store.ts';
import { mergeProfiles, undoMerge, MERGE_BACKUP_DIR } from '../src/main/alias-merge.ts';
import { entryFromFile, parseFrontMatter } from '../src/main/memory-vault.ts';
import { readArchives } from '../src/main/vault-stats.ts';
import { heatOf, recordRecall, renameHeatKeys, resetHeat, splitHeatKey } from '../src/main/vault-sidecar.ts';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('[ok]', name); };
const tmp = () => mkdtempSync(join(tmpdir(), 'nexus-alias-'));
const clean = d => { try { rmSync(d, { recursive: true, force: true }); } catch { /* 資料庫還開著 */ } };

test('別名表:新增、鏈狀解析、撤銷;不能指向自己、重複或循環', () => {
  const d = tmp();
  try {
    const st = new Store(join(d, 'nexus.db'));
    st.addAlias('A', 'B', 1);
    assert.deepEqual(st.loadAliases(), { A: 'B' });
    st.addAlias('B', 'C', 2);
    assert.deepEqual(st.loadAliases(), { A: 'C', B: 'C' }, 'A→B→C 時 A 也指向 C');
    assert.throws(() => st.addAlias('X', 'X'), /不能相同/);
    assert.throws(() => st.addAlias('A', 'D'), /已經有別名/);
    assert.throws(() => st.addAlias('C', 'A'), /循環/);
    // 撤銷中間那條:A 回到指向 B
    assert.equal(st.removeAlias('B').newId, 'C');
    assert.deepEqual(st.loadAliases(), { A: 'B' });
    assert.equal(st.removeAlias('nope'), null);
    st.removeAlias('A');
    assert.deepEqual(st.loadAliases(), {});
    // 合併紀錄
    st.addAlias('A', 'B', 3);
    st.setAliasMerge('A', '{"x":1}');
    assert.equal(st.aliasRows()[0].merge, '{"x":1}');
    st.close();
    // 重開資料庫還在
    const again = new Store(join(d, 'nexus.db'));
    assert.deepEqual(again.loadAliases(), { A: 'B' });
    again.close();
  } finally { clean(d); }
});

const OLD = 'old11111-0000-4000-8000-000000000000';
const NEW = 'new22222-0000-4000-8000-000000000000';
function vault() {
  const v = tmp();
  mkdirSync(join(v, 'nodes'), { recursive: true });
  writeFileSync(join(v, 'nodes', '甲-old11111.md'), `---\n種類: node\n節點ID: ${OLD}\n節點: 甲\n---\n\n## 特長\n\n舊的特長\n`);
  writeFileSync(join(v, 'nodes', '甲-new22222.md'), `---\n種類: node\n節點ID: ${NEW}\n節點: 甲\n---\n\n## 特長\n\n新的特長\n`);
  const st = statSync(join(v, 'nodes', '甲-new22222.md'));
  writeFileSync(join(v, '.nexus-writes.json'), JSON.stringify({ 'nodes/甲-new22222.md': { mtime: Math.floor(st.mtimeMs), size: st.size }, 'nodes/甲-old11111.md': { mtime: 1, size: 1 } }));
  return v;
}
const NOW = new Date(2026, 11, 18, 9, 30, 0);
const args = { oldRel: 'nodes/甲-old11111.md', newRel: 'nodes/甲-new22222.md', oldId: OLD, newId: NEW, oldName: '甲', now: NOW };

test('合併側寫：先備份;新側寫附加舊內容;舊的移到封存標「合併入」「已合併」,不會被當成封存紀錄', () => {
  const v = vault();
  try {
    const before = { old: readFileSync(join(v, 'nodes', '甲-old11111.md'), 'utf8'), new: readFileSync(join(v, 'nodes', '甲-new22222.md'), 'utf8') };
    const r = mergeProfiles(v, args);
    assert.equal(r.backupDir, `${MERGE_BACKUP_DIR}/old11111-20261218-093000`);
    assert.equal(readFileSync(join(v, ...r.backupDir.split('/'), 'old.md'), 'utf8'), before.old);
    assert.equal(readFileSync(join(v, ...r.backupDir.split('/'), 'new.md'), 'utf8'), before.new);
    const merged = readFileSync(join(v, 'nodes', '甲-new22222.md'), 'utf8');
    assert.ok(merged.startsWith(before.new), '新側寫原本的內容一字不改');
    assert.match(merged, /## 合併自「甲」\(舊 ID old11111-0000-4000-8000-000000000000,2026-12-18\)\n\n### 特長\n\n舊的特長/, '舊側寫的標題降一級');
    assert.equal(existsSync(join(v, 'nodes', '甲-old11111.md')), false);
    assert.equal(r.archivedRel, 'nodes/封存/甲-old11111-合併入-new22222.md');
    const archived = readFileSync(join(v, ...r.archivedRel.split('/')), 'utf8');
    const { meta } = parseFrontMatter(archived);
    assert.equal(meta.get('合併入'), NEW);
    assert.equal(meta.get('狀態'), '已合併');
    assert.equal(meta.get('節點ID'), OLD);
    // 統計檔讀封存檔時不收(狀態不是「封存」)
    const e = entryFromFile(r.archivedRel, archived, 0, archived.length);
    assert.deepEqual(readArchives(v, [e]), []);
    // 登記:新側寫標成被改過(之後只附加、不整份覆蓋);舊側寫的登記拿掉
    const reg = JSON.parse(readFileSync(join(v, '.nexus-writes.json'), 'utf8'));
    const st = statSync(join(v, 'nodes', '甲-new22222.md'));
    assert.deepEqual(reg['nodes/甲-new22222.md'], { mtime: Math.floor(st.mtimeMs), size: st.size, edited: true });
    assert.equal('nodes/甲-old11111.md' in reg, false);
  } finally { clean(v); }
});

test('撤銷合併：新側寫沒被改過就把兩份還原、刪掉封存的那份', () => {
  const v = vault();
  try {
    const before = { old: readFileSync(join(v, 'nodes', '甲-old11111.md'), 'utf8'), new: readFileSync(join(v, 'nodes', '甲-new22222.md'), 'utf8') };
    const r = mergeProfiles(v, args);
    assert.deepEqual(undoMerge(v, r), { ok: true });
    assert.equal(readFileSync(join(v, 'nodes', '甲-old11111.md'), 'utf8'), before.old);
    assert.equal(readFileSync(join(v, 'nodes', '甲-new22222.md'), 'utf8'), before.new);
    assert.equal(existsSync(join(v, ...r.archivedRel.split('/'))), false);
  } finally { clean(v); }
});

test('撤銷合併：新側寫合併後又被改過就不還原(不蓋掉新內容),備份留著', () => {
  const v = vault();
  try {
    const r = mergeProfiles(v, args);
    const f = join(v, 'nodes', '甲-new22222.md');
    writeFileSync(f, readFileSync(f, 'utf8') + '\n使用者後來加的\n');
    const u = undoMerge(v, r);
    assert.equal(u.ok, false);
    assert.match(u.reason, /又被改過/);
    assert.match(readFileSync(f, 'utf8'), /使用者後來加的/);
    assert.ok(existsSync(join(v, ...r.backupDir.split('/'), 'old.md')));
    // 內容相同、只有修改時間變了(鏈狀別名先撤銷後面那條時會這樣)仍然可以還原
    const v2 = vault();
    try {
      const r2 = mergeProfiles(v2, args);
      const f2 = join(v2, 'nodes', '甲-new22222.md');
      const t = new Date(Date.now() + 60000);
      utimesSync(f2, t, t);
      assert.deepEqual(undoMerge(v2, r2), { ok: true });
    } finally { clean(v2); }
  } finally { clean(v); }
});

test('合併中途失敗(新側寫寫不進去)就回到合併前:封存的那份刪掉、舊檔留著,再合併一次也不會重複附加', () => {
  const v = vault();
  const oldF = join(v, 'nodes', '甲-old11111.md');
  const block = join(v, 'nodes', '甲-new22222.md.tmp');
  try {
    const before = readFileSync(join(v, 'nodes', '甲-new22222.md'), 'utf8');
    mkdirSync(block); // 暫存檔的位置被資料夾佔住:寫新側寫時失敗(封存的那份已經寫好)
    assert.throws(() => mergeProfiles(v, args), /已經回到合併前/);
    rmSync(block, { recursive: true });
    assert.equal(readFileSync(join(v, 'nodes', '甲-new22222.md'), 'utf8'), before);
    assert.ok(existsSync(oldF));
    assert.equal(existsSync(join(v, 'nodes', '封存', '甲-old11111-合併入-new22222.md')), false);
    const r = mergeProfiles(v, { ...args, now: new Date(2026, 11, 18, 9, 31, 0) });
    assert.equal((readFileSync(join(v, 'nodes', '甲-new22222.md'), 'utf8').match(/## 合併自/g) ?? []).length, 1);
    assert.equal(r.archivedRel, 'nodes/封存/甲-old11111-合併入-new22222.md');
  } finally { clean(v); }
});

test('撤銷合併:封存的那份被改過就留著;熱度拆回舊側寫', () => {
  const v = vault();
  try {
    const r = mergeProfiles(v, args);
    const arch = join(v, ...r.archivedRel.split('/'));
    writeFileSync(arch, readFileSync(arch, 'utf8') + '\n手寫的註記\n');
    assert.deepEqual(undoMerge(v, r), { ok: true });
    assert.ok(existsSync(arch), '改過的封存檔不刪');
  } finally { clean(v); }
  const h = tmp();
  try {
    resetHeat(h);
    for (const p of ['nodes/a.md', 'nodes/a.md', 'nodes/b.md']) recordRecall(h, p);
    const moved = heatOf(h)['nodes/a.md'];
    renameHeatKeys(h, { 'nodes/a.md': 'nodes/b.md' });
    assert.equal(heatOf(h)['nodes/b.md'].召回次數, 3);
    splitHeatKey(h, 'nodes/a.md', 'nodes/b.md', moved);
    assert.equal(heatOf(h)['nodes/a.md'].召回次數, 2);
    assert.equal(heatOf(h)['nodes/b.md'].召回次數, 1);
  } finally { resetHeat(h); clean(h); }
});

test('合併的前提：兩份都要在、不能是同一份', () => {
  const v = vault();
  try {
    assert.throws(() => mergeProfiles(v, { ...args, newRel: args.oldRel }), /同一個檔案/);
    assert.throws(() => mergeProfiles(v, { ...args, oldRel: 'nodes/不存在.md' }), /找不到/);
  } finally { clean(v); }
});

console.log(`\nnode-alias:${passed} 項通過`);
