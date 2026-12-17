#!/usr/bin/env node
/**
 * 產生語音套件的鎖定檔 tools/voice-server/voice-pack.lock.json(#246)。
 *
 * 用法:
 *   1. 在一個實際能用的語音環境裡列出套件:<環境的 python.exe> -I tools/voice-pack/deps.py > graph.json
 *   2. node tools/voice-pack/make-lock.mjs graph.json
 *
 * 只向官方來源查詢:PyPI(pypi.org)、PyTorch 官方套件庫(download.pytorch.org)、Hugging Face(模型作者的儲存庫)、
 * GitHub(原始碼的封存檔)、NuGet 上由 Python Software Foundation 發布的 python 套件(python.org 文件介紹的安裝方式)。
 * 每個檔案都記下 SHA256(Python 是 NuGet 公布的 SHA512),安裝時逐一比對。
 * 小檔案(設定檔、原始碼封存檔)沒有官方公布的雜湊,這裡下載一次自己算。
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'tools', 'voice-server', 'voice-pack.lock.json');

const PYTHON = { version: '3.11.9', url: 'https://api.nuget.org/v3-flatcontainer/python/3.11.9/python.3.11.9.nupkg', catalog: 'https://api.nuget.org/v3/catalog0/data/2024.04.02.13.14.51/python.3.11.9.json' };
const PIP_VERSION = '26.3';
const SETUPTOOLS_VERSION = '65.5.0';
const WHEEL_VERSION = '0.48.0';
/** 語音辨識需要的套件(連同相依套件);其餘列在參考環境裡的都算語音合成。 */
const ASR_ROOTS = ['faster-whisper', 'opencc-python-reimplemented', 'numpy'];
/**
 * 不放進元件的套件:pip 與建置工具另外放在 tools(最先安裝)。
 * 其餘參考環境裡的套件全部照抄:看起來只有訓練用的(例如 pyworld)其實會在載入 cosyvoice2.yaml 時被匯入。
 */
const SKIP = new Set(['pip', 'setuptools', 'wheel']);
/** 參考環境的版本被 PyPI 撤回(yanked)時改用的修正版;撤回原因見 PyPI。 */
const OVERRIDE = { av: '18.1.1' /* 18.1.0 撤回:解碼特殊聲道配置的音訊時記憶體錯誤 */ };
/** 只有原始碼、沒有 wheel 也可以接受的純 Python 套件(安裝時用已鎖定的 setuptools 建置,不需要編譯器)。 */
const PURE_SDIST = new Set(['antlr4-python3-runtime', 'openai-whisper', 'wget']);
/** 這些套件從 PyTorch 官方套件庫下載(CUDA 12.1 版)。 */
const TORCH = { index: 'https://download.pytorch.org/whl/cu121', names: ['torch', 'torchaudio'] };
const WHISPER = { repo: 'dropbox-dash/faster-whisper-large-v3-turbo', revision: '0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf', dir: 'models/faster-whisper-large-v3-turbo', include: f => /^(config\.json|preprocessor_config\.json|model\.bin|tokenizer\.json|vocabulary\..+)$/.test(f) };
const COSY_MODEL = { repo: 'FunAudioLLM/CosyVoice2-0.5B', revision: 'eec1ae6c79877dbd9379285cf8789c9e0879293d', dir: 'tts/CosyVoice/pretrained_models/CosyVoice2-0.5B', include: f => !/^(\.gitattributes|README\.md|asset\/.*|speech_tokenizer_v2\.batch\.onnx)$/.test(f) };
const ARCHIVES = [
  { url: 'https://github.com/QwenAudio/CosyVoice/archive/074ca6dc9e80a2f424f1f74b48bdd7d3fea531cc.zip', dest: 'tts/CosyVoice', commit: '074ca6dc9e80a2f424f1f74b48bdd7d3fea531cc' },
  { url: 'https://github.com/shivammehta25/Matcha-TTS/archive/dd9105b34bf2be2230f4aa1e4769fb586a3c824e.zip', dest: 'tts/CosyVoice/third_party/Matcha-TTS', commit: 'dd9105b34bf2be2230f4aa1e4769fb586a3c824e' },
];
const UA = { 'User-Agent': 'entropy-nexus-voice-pack-lock' };

const graphFile = process.argv[2];
if (!graphFile) { console.error('用法:node tools/voice-pack/make-lock.mjs graph.json'); process.exit(2); }
const graph = JSON.parse(readFileSync(graphFile, 'utf8').replace(/^﻿/, ''));

async function get(url, as = 'json') {
  const r = await fetch(url, { headers: UA, redirect: 'follow' });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return as === 'json' ? r.json() : as === 'text' ? r.text() : Buffer.from(await r.arrayBuffer());
}

function closure(roots) {
  const seen = new Set();
  const stack = [...roots];
  while (stack.length) {
    const n = stack.pop();
    if (seen.has(n) || !graph[n]) continue;
    seen.add(n);
    stack.push(...graph[n].requires);
  }
  return seen;
}

/** 這個 wheel 能不能裝在 Windows 64 位元的 CPython 3.11。 */
function wheelFits(filename) {
  const m = /-([^-]+)-([^-]+)-([^-]+)\.whl$/.exec(filename);
  if (!m) return false;
  const [, py, abi, plat] = m;
  const stable = abi.split('.').includes('abi3');
  const pyOk = py.split('.').some(t => ['cp311', 'py3', 'cp3', 'py311'].includes(t) || (stable && /^cp3\d+$/.test(t) && Number(t.slice(3)) <= 11));
  const abiOk = abi.split('.').some(t => ['cp311', 'abi3', 'none'].includes(t));
  const platOk = plat.split('.').some(t => ['win_amd64', 'any'].includes(t));
  return pyOk && abiOk && platOk;
}

async function pypi(name, version) {
  const j = await get(`https://pypi.org/pypi/${name}/${version}/json`);
  const wheels = j.urls.filter(u => u.packagetype === 'bdist_wheel' && !u.yanked && wheelFits(u.filename));
  const files = wheels.length ? wheels : j.urls.filter(u => u.packagetype === 'sdist');
  if (!files.length) throw new Error(`${name}==${version}:PyPI 上沒有可用的檔案`);
  if (!wheels.length && !PURE_SDIST.has(name)) throw new Error(`${name}==${version}:沒有 Windows 可用的 wheel(或已被撤回)`);
  const hashes = files.map(f => `--hash=sha256:${f.digests.sha256}`).join(' ');
  return { name, version, req: `${name}==${version} ${hashes}`, size: Math.max(...files.map(f => f.size)), sdist: !wheels.length };
}

async function torchWheel(name, version) {
  const html = await get(`${TORCH.index}/${name}/`, 'text');
  const file = `${name}-${version.replace('+', '%2B')}-cp311-cp311-win_amd64.whl`;
  const m = new RegExp(`href="([^"]*${file.replace(/[.+]/g, '\\$&')})#sha256=([0-9a-f]{64})"`).exec(html);
  if (!m) throw new Error(`${TORCH.index} 找不到 ${file}`);
  const url = `${TORCH.index}/${file}`;
  const head = await fetch(url, { method: 'HEAD', headers: UA, redirect: 'follow' });
  const size = Number(head.headers.get('content-length')) || 0;
  return { name, version, req: `${name} @ ${url} --hash=sha256:${m[2]}`, size, sdist: false };
}

async function hfFiles(spec) {
  const tree = await get(`https://huggingface.co/api/models/${spec.repo}/tree/${spec.revision}?recursive=true`);
  const out = [];
  for (const f of tree) {
    if (f.type !== 'file' || !spec.include(f.path)) continue;
    const url = `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${f.path}`;
    let sha256 = f.lfs?.oid;
    if (!sha256) sha256 = createHash('sha256').update(await get(url, 'buf')).digest('hex');
    out.push({ url, path: `${spec.dir}/${f.path}`, size: f.lfs?.size ?? f.size, sha256 });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

async function archive(a) {
  const buf = await get(a.url, 'buf');
  return { ...a, size: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), strip: 1 };
}

async function python() {
  const buf = await get(PYTHON.url, 'buf');
  const sha512 = createHash('sha512').update(buf).digest('base64');
  const cat = await get(PYTHON.catalog);
  if (cat.packageHash !== sha512) throw new Error('NuGet 公布的 python 套件雜湊和下載到的不同');
  if (!/Python Software Foundation/.test(cat.authors ?? '')) throw new Error('NuGet python 套件的作者不是 Python Software Foundation');
  return { version: PYTHON.version, url: PYTHON.url, size: buf.length, sha512 };
}

/** 先裝的工具:新版 pip(下載中斷可以續傳),以及從原始碼安裝少數套件時要用的 setuptools、wheel(安裝時不另外連網抓建置工具)。 */
async function toolPins() {
  return [await pypi('pip', PIP_VERSION), await pypi('setuptools', SETUPTOOLS_VERSION), await pypi('wheel', WHEEL_VERSION)];
}

async function pins(names) {
  const out = [];
  for (const n of [...names].sort()) {
    if (SKIP.has(n)) continue;
    const v = OVERRIDE[n] ?? graph[n].version;
    const local = v.split('+')[0];
    out.push(TORCH.names.includes(n) ? await torchWheel(n, v) : await pypi(n, local));
  }
  return out;
}

const all = new Set(Object.keys(graph));
const asr = closure(ASR_ROOTS);
const tts = new Set([...all].filter(n => !asr.has(n)));

const lock = {
  format: 1,
  note: '由 tools/voice-pack/make-lock.mjs 產生,請勿手動修改。',
  python: await python(),
  tools: await toolPins(),
  components: [
    { id: 'asr', requires: [], pip: await pins(asr), files: await hfFiles(WHISPER), archives: [] },
    { id: 'tts', requires: ['asr'], pip: await pins(tts), files: await hfFiles(COSY_MODEL), archives: await Promise.all(ARCHIVES.map(archive)) },
  ],
};
for (const c of lock.components) {
  const sd = c.pip.filter(p => p.sdist).map(p => `${p.name}==${p.version}`);
  const bytes = [...c.pip, ...c.files, ...c.archives].reduce((s, x) => s + x.size, 0);
  console.log(`${c.id}: ${c.pip.length} 個套件、${c.files.length} 個模型檔、${c.archives.length} 個封存檔,共 ${(bytes / 2 ** 30).toFixed(2)} GiB${sd.length ? `;沒有 wheel、要從原始碼安裝:${sd.join(' ')}` : ''}`);
}
writeFileSync(OUT, JSON.stringify(lock, null, 1) + '\n');
console.log(`寫入 ${OUT}`);
