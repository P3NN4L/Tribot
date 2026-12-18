// 只启动 server（浏览器访问渲染层 / CLI 联调用）
import esbuild from 'esbuild';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appDir, '../..');
const buildDir = path.join(appDir, 'build');
fs.mkdirSync(buildDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(appDir, 'electron/server-entry.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: path.join(buildDir, 'server.cjs'),
  external: ['electron', 'playwright-core'],
  logLevel: 'error',
});

// 渲染层由 Vite 提供（pnpm dev:web，默认 5180）。把它的源告诉 server：
//   · CORS 只放行 server 自己的源和这个开发地址——页面在 Vite 的端口上，跨端口调 /api/* 全靠它；
//   · 下面打印的「浏览器入口」才会指向 Vite，而不是 server 自己那个没有前端的地址。
const vitePort = (process.env.TRIBOT_DEV_URL || '').match(/:(\d+)\/?$/)?.[1] || '5180';
const devUrl = (process.env.TRIBOT_DEV_URL || 'http://127.0.0.1:5180').replace(/\/+$/, '');

console.log(`[dev:server] server 运行中（Ctrl+C 退出）。界面：另开一个终端跑 pnpm dev:web，再打开下面打印的入口地址`);
console.log(`[dev:server] （Vite 端口不是 ${vitePort} 的话，用 TRIBOT_DEV_URL=http://127.0.0.1:<端口> 指定）`);
const child = fork(path.join(buildDir, 'server.cjs'), [], {
  cwd: repoRoot,
  env: {
    ...process.env,
    TRIBOT_ROOT: repoRoot,
    TRIBOT_AUTOSTART: '1',
    TRIBOT_DEV_URL: devUrl,
    // /api/* 要带本地令牌，入口地址里才有；开发脚本把它打到控制台（设成 0 可以不打印）
    TRIBOT_PRINT_TOKEN_URL: process.env.TRIBOT_PRINT_TOKEN_URL ?? '1',
  },
  stdio: 'inherit',
});
child.on('exit', (code) => process.exit(code ?? 0));
