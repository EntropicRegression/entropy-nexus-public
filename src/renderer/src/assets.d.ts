// 畫面引用的圖片由 Vite 打包,匯入時取得網址
declare module '*.png' {
  const url: string;
  export default url;
}
// wasm 用 ?base64 匯入成 base64 字串(electron.vite.config.ts 的 nexus-wasm-base64,L2D 立繪的播放器用)
declare module '*.wasm?base64' {
  const data: string;
  export default data;
}
