// 开发模式：打包 server/main/preload → 拉起 server 子进程 + vite → 等就绪 → 启动 Electron
import esbuild from 'esbuild';
import { spawn, fork } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appDir, '../..');
const buildDir = path.join(appDir, 'build');
fs.mkdirSync(buildDir, { recursive: true });

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitHttp(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

console.log('[dev] 1/4 esbuild 打包 server / main / preload…');
for (const [entry, outfile] of [
  ['electron/server-entry.ts', 'server.cjs'],
  ['electron/main.ts', 'main.cjs'],
  ['electron/preload.ts', 'preload.cjs'],
]) {
  await esbuild.build({
    entryPoints: [path.join(appDir, entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile: path.join(buildDir, outfile),
    // playwright-core 与其可选依赖 chromium-bidi 保持外部引用：chromium-bidi 未随包安装，
    // 仅 WebDriver BiDi 连接才会加载，打进 bundle 会让 esbuild 直接解析失败
    external: ['electron', 'playwright-core', 'chromium-bidi', 'chromium-bidi/*'],
    sourcemap: false,
    logLevel: 'error',
  });
}

// 两个端口先定下来：server 要知道 Vite 的源（跨端口调 /api/* 靠 CORS 放行它），所以 Vite 的端口得先选好
const [serverPort, vitePort] = [await freePort(), await freePort()];
const viteUrl = `http://127.0.0.1:${vitePort}/`;

console.log(`[dev] 2/4 启动 server 子进程（端口 ${serverPort}）…`);
const serverProc = fork(path.join(buildDir, 'server.cjs'), [], {
  cwd: repoRoot,
  env: {
    ...process.env,
    TRIBOT_ROOT: repoRoot,
    TRIBOT_PORT: String(serverPort),
    TRIBOT_AUTOSTART: '1',
    TRIBOT_DEV_URL: viteUrl,
    // 开发时把带令牌的浏览器入口打到控制台（不想直接开 Electron、只在浏览器里调界面时用）
    TRIBOT_PRINT_TOKEN_URL: process.env.TRIBOT_PRINT_TOKEN_URL ?? '1',
  },
  stdio: 'inherit',
});

console.log(`[dev] 3/4 启动 vite（渲染层，端口 ${vitePort}）…`);
const viteBin = path.join(appDir, 'node_modules', 'vite', 'bin', 'vite.js');
const viteProc = spawn(process.execPath, [
  viteBin, '-c', 'renderer/vite.config.mts', '--port', String(vitePort), '--strictPort',
], { cwd: appDir, stdio: 'inherit' });

if (!(await waitHttp(viteUrl))) {
  console.error('[dev] vite 启动超时，退出');
  process.exit(1);
}

console.log('[dev] 4/4 启动 Electron（cli.js 是 Electron 的启动器）…');
const electronCli = path.join(appDir, 'node_modules', 'electron', 'cli.js');
const electronProc = spawn(process.execPath, [electronCli, appDir], {
  cwd: repoRoot,
  env: {
    ...process.env,
    TRIBOT_DEV_URL: viteUrl,
    TRIBOT_PORT: String(serverPort),
    TRIBOT_ROOT: repoRoot,
    NODE_ENV: 'development',
  },
  stdio: 'inherit',
});

/** 让 server 自己收尾（停调度、删 daemon.json），3 秒没退再强杀。直接 kill 的话端口和数据库要等进程消失才释放 */
const stopServer = () => new Promise((resolve) => {
  if (serverProc.exitCode !== null || serverProc.signalCode !== null) {
    resolve();
    return;
  }
  serverProc.once('exit', () => resolve());
  try { serverProc.send({ tribot: 'shutdown' }); } catch { /* 通道已经断了 */ }
  setTimeout(() => { try { serverProc.kill(); } catch { /* ignore */ } resolve(); }, 3000).unref();
});

const cleanup = () => {
  for (const p of [electronProc, viteProc]) {
    try { p.kill(); } catch { /* ignore */ }
  }
  void stopServer();
};
electronProc.on('exit', (code) => {
  console.log(`[dev] Electron 退出（code=${code}），收尾`);
  cleanup();
  // 等 server 退了再结束：process.exit 会掐断 IPC，刚发出去的 shutdown 就丢了
  void stopServer().finally(() => process.exit(code ?? 0));
});
process.on('SIGINT', async () => { cleanup(); await stopServer(); process.exit(0); });
process.on('SIGTERM', async () => { cleanup(); await stopServer(); process.exit(0); });
