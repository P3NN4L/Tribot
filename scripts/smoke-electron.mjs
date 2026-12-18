#!/usr/bin/env node
// Electron 启动链路冒烟（Windows）。用临时数据目录，不碰 data/，窗口不显示。
//
//   主进程拉起 server → 从 server 加载页面、经 URL 片段拿到令牌 → 界面连上
//   → 本脚本杀掉 server → 主进程退避重启、换令牌、重新加载 → 界面再次连上
//   → 主进程自己退出，server 经 IPC 自己收尾（daemon.json 被删掉、端口释放）
//
// 用法：node scripts/smoke-electron.mjs        （即 pnpm smoke）
// 退出码：0 全部通过；1 有检查项没过（会把主进程的输出尾部打出来，里面不含令牌）
import esbuild from 'esbuild';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(root, 'packages/app');
const buildDir = path.join(appDir, 'build');
const TOTAL_TIMEOUT_MS = 120_000;

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => {
    const p = srv.address().port;
    srv.close(() => resolve(p));
  });
  srv.on('error', reject);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 1. 构建：和 pnpm dev 一样的三份 bundle + 渲染层 ----------
fs.mkdirSync(buildDir, { recursive: true });
console.log('[smoke] 1/4 构建主进程 / preload / server…');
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
    external: ['electron', 'playwright-core', 'chromium-bidi', 'chromium-bidi/*'],
    logLevel: 'error',
  });
}
console.log('[smoke] 2/4 构建渲染层…');
const esbuildTmp = path.join(root, '.cache', 'esbuild-tmp');
fs.mkdirSync(esbuildTmp, { recursive: true });
execFileSync(process.execPath, [
  path.join(appDir, 'node_modules/vite/bin/vite.js'), 'build', '-c', 'renderer/vite.config.mts',
], { cwd: appDir, stdio: 'inherit', env: { ...process.env, TEMP: esbuildTmp, TMP: esbuildTmp } });

// ---------- 2. 起主进程（冒烟模式） ----------
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tribot-smoke-'));
const port = await freePort();
const daemonFile = path.join(dataDir, 'daemon.json');
const readDaemon = () => {
  try { return JSON.parse(fs.readFileSync(daemonFile, 'utf8')); } catch { return null; }
};

console.log('[smoke] 3/4 启动主进程（窗口不显示，数据目录在临时目录）…');
const env = { ...process.env };
// 令牌必须是随机生成的、页面必须从 server 取：这两个变量会改变被验证的行为
delete env.TRIBOT_TOKEN;
delete env.TRIBOT_DEV_URL;
delete env.TRIBOT_MASTER_KEY;
Object.assign(env, {
  TRIBOT_DATA_DIR: dataDir,
  TRIBOT_PORT: String(port),
  TRIBOT_ROOT: root,
  TRIBOT_PACKAGED: '0',
  TRIBOT_SMOKE_TEST: '1',
  NODE_ENV: 'development',
});
const electronCli = path.join(appDir, 'node_modules', 'electron', 'cli.js');
const proc = spawn(process.execPath, [electronCli, appDir], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: !!ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

const seen = [];
let first = null;
let second = null;
let stopped = null;
let serverRestarted = false;
let firstDaemon = null;
let secondDaemon = null;
let otherOutput = '';
const finished = new Promise((resolve) => proc.on('exit', (code, signal) => resolve({ code, signal })));

const onLine = (line) => {
  if (!line.startsWith('[smoke] ')) {
    if (line.trim() && !/^\[server\] /.test(line)) otherOutput += `${line}\n`;
    return;
  }
  let ev;
  try { ev = JSON.parse(line.slice(8)); } catch { return; }
  seen.push(ev.event);
  if (ev.event === 'page') {
    if (ev.readyCount === 1 && !first) {
      first = ev;
      firstDaemon = readDaemon();
      // 界面第一次连上之后杀掉 server，验证自愈
      if (firstDaemon?.pid) {
        console.log('[smoke] 4/4 界面已连上；杀掉 server（pid ' + firstDaemon.pid + '），看它会不会自己恢复…');
        try { execFileSync('taskkill', ['/PID', String(firstDaemon.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已经退了 */ }
      }
    } else if (ev.readyCount >= 2 && !second) {
      second = ev;
      secondDaemon = readDaemon();
    }
  } else if (ev.event === 'server-stopped') {
    stopped = ev;
  } else if (ev.event === 'restarting') {
    serverRestarted = true;
  }
};
let buf = '';
proc.stdout.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, nl).trimEnd()); buf = buf.slice(nl + 1); }
});
proc.stderr.on('data', (d) => { otherOutput += String(d); });

const timer = setTimeout(() => {
  console.error('[smoke] 超时：主进程没有在限定时间内跑完，结束它');
  try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
}, TOTAL_TIMEOUT_MS);
timer.unref();
const exit = await Promise.race([finished, sleep(TOTAL_TIMEOUT_MS + 5000).then(() => null)]);
clearTimeout(timer);
if (!exit) {
  try { execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
}
await sleep(300);

// ---------- 3. 判定 ----------
console.log('[smoke] 检查项：');
check('主进程拉起了 server，并且页面连上了（令牌经片段送达并被接受）', !!first?.hasLayout, first ? `启动页标题：「${first.bootTitle}」` : '没有收到 page 事件');
check('页面拿到令牌后把地址栏抹干净了', !!first && first.hash === '' && first.hasToken === true, first ? `hash 长度 ${first.hash.length}，sessionStorage 里有令牌：${first.hasToken}` : '');
check('server 被杀后主进程走了重启流程', serverRestarted, `事件序列：${seen.join(' → ')}`);
check('重启后页面带着新令牌重新加载并再次连上', !!second?.hasLayout && second.hash === '', second ? '' : '没有第二次连上');
check('重启后的令牌是新生成的（不是沿用旧的）', !!firstDaemon?.token && !!secondDaemon?.token && firstDaemon.token !== secondDaemon.token,
  firstDaemon && secondDaemon ? `server pid ${firstDaemon.pid} → ${secondDaemon.pid}` : '没有读到 daemon.json');
check('退出时 server 自己收尾了（没有走到强杀）', !!stopped && stopped.forced === false && stopped.exitCode === 0, stopped ? `exitCode=${stopped.exitCode} forced=${stopped.forced}` : '没有收到 server-stopped');
check('退出后 daemon.json 已删除', !fs.existsSync(daemonFile));
let portClosed = false;
try {
  await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
} catch { portClosed = true; }
check('退出后端口已释放', portClosed, `端口 ${port}`);

try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* 临时目录，留给系统清理 */ }

const failed = checks.filter((c) => !c.ok);
if (failed.length) {
  console.error(`\n[smoke] ${failed.length} 项没有通过。主进程的其它输出（末尾 40 行）：`);
  console.error(otherOutput.trim().split('\n').slice(-40).join('\n') || '(没有)');
  process.exit(1);
}
console.log(`\n[smoke] 全部通过（${checks.length} 项）。`);
