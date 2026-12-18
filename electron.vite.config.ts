import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { readFileSync } from 'node:fs';

// 只在正式建置時加上內容安全政策;開發模式的熱更新需要行內腳本
// nexus-file: 是對話圖片的受限讀檔協定;https: 只給使用者按了「載入圖片」的遠端圖片用,畫面不會自動載入
// L2D 立繪(白板 #252):'wasm-unsafe-eval' 給播放器的 WebAssembly;connect-src nexus-portrait: 讓畫面用 fetch 讀模型與 manifest
// media-src blob::語音模式播放合成語音、角色聲音的原音與試聽(都是主行程交給畫面的音訊,在畫面裡轉成 blob 網址)
const csp = (): Plugin => ({
  name: 'nexus-csp',
  apply: 'build',
  transformIndexHtml: html => html.replace(
    '<head>',
    `<head>\n    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: nexus-portrait: nexus-file: https:; media-src 'self' blob:; connect-src 'self' nexus-file: nexus-portrait:; worker-src 'self' blob:" />`,
  ),
});

// L2D 立繪的播放器 wasm(白板 #252):`xxx.wasm?base64` 匯入成 base64 字串,打包進動態載入的那個檔案。
// 桌面畫面是 file:// 來源,不能用 fetch 讀打包的檔案,所以直接放進 JS 裡,不另外產生 .wasm。
const wasmBase64 = (): Plugin => ({
  name: 'nexus-wasm-base64',
  enforce: 'pre',
  load(id) {
    const [file, query] = id.split('?');
    if (query !== 'base64' || !file.endsWith('.wasm')) return null;
    return `export default ${JSON.stringify(readFileSync(file).toString('base64'))};`;
  },
});

export default defineConfig({
  main: {},
  preload: {},
  renderer: { plugins: [react(), csp(), wasmBase64()] },
});
