export {};

/** Electron preload 暴露给页面的桥（完整实现见 electron/preload.ts；浏览器里直接打开页面时没有这个对象） */
export interface TriBotShellBridge {
  isElectron: boolean;
  platform: string;
  windowControls?: {
    minimize: () => void;
    toggleMaximize: () => void;
    close: () => void;
    getState: () => Promise<{ maximized: boolean }>;
    onStateChange: (cb: (s: { maximized: boolean }) => void) => () => void;
  };
  chooseFolder?: () => Promise<string | null>;
  readLocalFile?: () => Promise<
    { name: string; path: string; content: string } | { error: string } | null
  >;
  /** 用系统浏览器打开外部链接。主进程只放行 http / https，别的协议一律丢掉 */
  openExternal?: (url: string) => void;
  /** 本地服务的自愈状态。重启完成后主进程会带着新的令牌重新加载页面，这里只负责把过程显示出来 */
  onServerState?: (cb: (s: { state: 'restarting' | 'ready' | 'failed'; attempt?: number }) => void) => () => void;
}

declare global {
  interface Window {
    tribot?: TriBotShellBridge;
  }
}
