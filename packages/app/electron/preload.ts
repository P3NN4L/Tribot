import { contextBridge, ipcRenderer } from 'electron';

// 渲染层通过 HTTP/SSE 访问本地 server（端口与令牌经 URL 片段传入），preload 只做环境标记 + 窗口控制 + 外链转交
export type ServerState = { state: 'restarting' | 'ready' | 'failed'; attempt?: number };

contextBridge.exposeInMainWorld('tribot', {
  isElectron: true,
  platform: process.platform,
  windowControls: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMaximize: () => ipcRenderer.send('win:toggle-max'),
    close: () => ipcRenderer.send('win:close'),
    getState: () => ipcRenderer.invoke('win:state') as Promise<{ maximized: boolean }>,
    onStateChange: (cb: (s: { maximized: boolean }) => void) => {
      const handler = (_e: unknown, s: { maximized: boolean }) => cb(s);
      ipcRenderer.on('win:state-changed', handler);
      return () => ipcRenderer.removeListener('win:state-changed', handler);
    },
  },
  chooseFolder: () => ipcRenderer.invoke('dialog:pick-folder') as Promise<string | null>,
  readLocalFile: () => ipcRenderer.invoke('file:read-text') as Promise<
    { name: string; path: string; content: string } | { error: string } | null
  >,
  // 外部链接交给系统浏览器（主进程只放行 http / https）
  openExternal: (url: string) => ipcRenderer.send('shell:open-external', url),
  // 本地服务自愈状态。重启完成后主进程带着新的令牌重新加载页面
  onServerState: (cb: (s: ServerState) => void) => {
    const handler = (_e: unknown, s: ServerState) => cb(s);
    ipcRenderer.on('tribot:server-state', handler);
    return () => ipcRenderer.removeListener('tribot:server-state', handler);
  },
});
