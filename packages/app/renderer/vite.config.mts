import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rendererDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ command }) => ({
  root: rendererDir,
  // 构建产物由本地 server 托管在 http://127.0.0.1:<port>/（开发时由 Vite 托管在另一个端口）。
  // 资源用相对路径：这份构建挂在哪个端口都能加载，不依赖固定端口。
  base: command === 'build' ? './' : '/',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5180,
    strictPort: false,
    // 编辑器/代理落下的临时目录会让 watcher 抛 EBUSY，直接忽略
    watch: { ignored: ['**/*.tmpdir/**', '**/*.tmp', '**/.git/**'] },
  },
  preview: {
    host: '127.0.0.1',
  },
  build: {
    outDir: path.join(rendererDir, '../build/renderer'),
    emptyOutDir: true,
  },
}));
