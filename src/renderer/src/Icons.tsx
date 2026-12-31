/** 指令軌的圖示:20×20 的單色線條,直角、方形端點,顏色跟著按鈕的文字色(樣式見 styles.css 的 .rail svg)。 */
const PATHS = {
  // 基地:指揮所
  base: 'M2.5 9.5L10 3l7.5 6.5M4.5 8.5v8.5h11V8.5M8 17v-5h4v5',
  // 編隊:並排的直式卡
  echelon: 'M2.5 3.5h4v13h-4zM8 3.5h4v13H8zM13.5 3.5h4v13h-4z',
  // 地圖:連線的據點
  map: 'M2.5 3.5h5v4h-5zM12.5 5.5h5v4h-5zM6.5 13h5v4h-5zM7.5 6l5 1.5M13.5 9.5L10.5 13M5.5 7.5L8 13',
  // 白板:三欄卡片
  board: 'M2.5 3.5h15v13h-15zM7.5 3.5v13M12.5 3.5v13M4.5 7h1M9.5 7h1M9.5 10h1M14.5 7h1',
  // 排程:方形鐘面
  schedule: 'M3.5 3.5h13v13h-13zM10 6.5V10h3.5M7 1.5v2M13 1.5v2',
  // 語音:喇叭與聲波
  voice: 'M2.5 7.5h3l4-4v13l-4-4h-3zM12.5 7.5v5M15 5.5v9M17.5 8.5v3',
  // 遠端:天線與訊號
  remote: 'M10 9v8.5M6.5 17.5h7M8 7h4v2H8zM5 4v8M15 4v8M2.5 2.5v11M17.5 2.5v11',
  // 設定:三條調節桿
  settings: 'M2.5 5h8M14.5 5h3M10.5 3h4v4h-4zM2.5 10h2M8.5 10h9M4.5 8h4v4h-4zM2.5 15h9M15.5 15h2M11.5 13h4v4h-4z',
  // 說明:問號框
  help: 'M3.5 3.5h13v13h-13zM8 8V6.5h4V9h-2v2M10 13.4v.2',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }) {
  return <svg viewBox="0 0 20 20" aria-hidden focusable="false"><path d={PATHS[name]} /></svg>;
}
