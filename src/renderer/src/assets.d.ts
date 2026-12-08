// 畫面引用的圖片由 Vite 打包,匯入時取得網址
declare module '*.png' {
  const url: string;
  export default url;
}
