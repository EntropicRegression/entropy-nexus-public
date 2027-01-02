// psd2live 網頁播放器(p2l.js,MIT)用到的部分的型別。p2l.js 與 p2l_runtime.wasm 原樣取自 psd2live 的 targets/web,不要修改。
export type P2LRuntime = WebAssembly.Exports & { memory: WebAssembly.Memory } & Record<string, (...args: number[]) => number>;

export class P2LPlayer {
  static fromBytes(canvas: HTMLCanvasElement, runtime: P2LRuntime, bytes: Uint8Array): Promise<P2LPlayer>;
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGLRenderingContext;
  readonly rig: number;
  readonly width: number;
  readonly height: number;
  readonly clips: string[];
  readonly parameters: string[];
  readonly expressions: string[];
  view: { zoom: number; x: number; y: number };
  play(id: string | null): void;
  expression(id: string | null): void;
  lookAt(x: number, y: number): void;
  lipSync(level: number): void;
  setParameter(id: string, value: number): void;
  parameterRanges(): { id: string; min: number; max: number; default: number }[];
  behaviors(flags: number): void;
  toRig(clientX: number, clientY: number): [number, number];
  hitTest(clientX: number, clientY: number): string | null;
  start(): void;
  stop(): void;
  update(dt: number): void;
  draw(): void;
  dispose(): void;
}
