import { app, BrowserWindow, Menu, Notification, Tray, ipcMain, nativeImage, safeStorage, screen, session, shell } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// ===== TriBot 桌面主进程：拉起本地 server 子进程 → 打开工作台窗口 → 托盘常驻 =====

// 启动期崩溃排查：写一份堆栈到临时目录（打包后看不到控制台）
try {
  const dump = (tag: string, e: unknown) => {
    try {
      const file = path.join(process.env.TEMP ?? '.', 'tribot-boot-error.txt');
      fs.writeFileSync(file, `${tag} ${new Date().toISOString()}\n${(e as any)?.stack ?? String(e)}\n`, { flag: 'a' });
    } catch { /* ignore */ }
  };
  process.on('uncaughtException', (e) => dump('uncaughtException', e));
  process.on('unhandledRejection', (e) => dump('unhandledRejection', e));
} catch { /* ignore */ }

// 必须在拿单实例锁之前定义：下面的 userData、dataDir() 都要用到它
const PACKAGED = process.env.TRIBOT_PACKAGED === '1' || app.isPackaged;

// 开发模式下渲染层由 Vite 提供（另一个回环端口）。只在非打包版认这个变量：
// 打包版要是被注入了它，窗口就会被指到别的地址，而那个地址拿得到经片段传入的令牌。
function normalizeDevUrl(raw: string | undefined): string | null {
  try {
    const u = new URL((raw ?? '').trim());
    return u.protocol === 'http:' && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(u.host) ? u.origin : null;
  } catch {
    return null;
  }
}
const DEV_URL = PACKAGED ? null : normalizeDevUrl(process.env.TRIBOT_DEV_URL);

// 冒烟模式（scripts/smoke-electron.mjs 用）：窗口不显示，把启动过程的关键节点打成 [smoke] 开头的 JSON 行，
// 页面两次连上（首次 + server 被杀后自愈）之后自己退出。只在非打包版生效——
// 打包版不能被一个环境变量变成看不见的窗口。
const SMOKE = !PACKAGED && process.env.TRIBOT_SMOKE_TEST === '1';
const smoke = (event: string, data: Record<string, unknown> = {}): void => {
  if (SMOKE) console.log(`[smoke] ${JSON.stringify({ event, ...data })}`);
};

// 必须在拿单实例锁之前：把 userData 收到 data/electron，避免 %APPDATA% 权限问题
// （锁文件、缓存、GPU 缓存都建在这个目录里；顺带让 App 状态跟着项目数据走）
try {
  const ud = path.join(dataDir(), 'electron');
  fs.mkdirSync(ud, { recursive: true });
  app.setPath('userData', ud);
} catch { /* 不可写就退回默认 */ }
app.setAppUserModelId('com.tribot.workbench');

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

function findProjectRoot(start: string): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

function dataDir(): string {
  if (process.env.TRIBOT_DATA_DIR) return process.env.TRIBOT_DATA_DIR;
  if (PACKAGED) {
    return path.join(app.getPath('appData'), 'TriBot');
  }
  const root = findProjectRoot(__dirname) ?? path.join(app.getPath('appData'), 'TriBot');
  return path.join(root, 'data');
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 读 daemon.json：端口 + 本地令牌（/api/* 需要令牌） */
function readDaemon(): { port: number | null; token: string } {
  try {
    const raw = fs.readFileSync(path.join(dataDir(), 'daemon.json'), 'utf8');
    const j = JSON.parse(raw);
    return { port: typeof j?.port === 'number' ? j.port : null, token: typeof j?.token === 'string' ? j.token : '' };
  } catch {
    return { port: null, token: '' };
  }
}

/** 确认「这个端口上跑的是我们自己的 server」：带着 daemon.json 里的令牌调 /api/status。
 *  /api/health 免令牌，任何本机程序都能在那儿应答；只有拿着令牌能调通，才算对上号。 */
async function verifyDaemon(d: { port: number | null; token: string }, timeoutMs = 1500): Promise<number | null> {
  if (!d.port || !d.token) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${d.port}/api/status`, {
      headers: { Authorization: `Bearer ${d.token}` },
      signal: controller.signal,
    });
    return res.ok ? d.port : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 页面地址：从本地 server 取（打包版），或者从 Vite 取（开发）。
 *  令牌经 URL 片段交给页面（#port=…&token=…）：片段不进 Referer 和访问日志，也不受页面 CSP 影响。 */
function pageUrl(port: number, token: string): string {
  const hash = `#port=${port}&token=${encodeURIComponent(token)}`;
  return DEV_URL ? `${DEV_URL}/${hash}` : `http://127.0.0.1:${port}/${hash}`;
}

let serverProc: ChildProcess | null = null;
/** 当前窗口加载的页面地址，以及它对应的 server 端口（导航白名单以这个端口为准） */
let currentPage = '';
let pagePort = 0;

/**
 * 凭证主密钥：32 字节随机数，用系统 DPAPI（safeStorage）加密后存 data/.masterkey。
 * 启动时解密后通过 TRIBOT_MASTER_KEY 传给 server 子进程，凭证文件里的 Key 都是 AES-256-GCM 密文。
 */
function ensureMasterKey(): string | null {
  const file = path.join(dataDir(), '.masterkey');
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    if (safeStorage.isEncryptionAvailable()) {
      if (fs.existsSync(file)) return safeStorage.decryptString(fs.readFileSync(file));
      const key = crypto.randomBytes(32).toString('base64');
      fs.writeFileSync(file, safeStorage.encryptString(key), { mode: 0o600 });
      return key;
    }
    // 系统加密不可用时退化为「明文密钥文件」：只靠文件权限保护（POSIX 上是 0600，
    // Windows 上 0600 不起作用，实际靠用户目录的 ACL）。能用，但比 DPAPI 弱一档。
    if (fs.existsSync(file)) {
      const key = fs.readFileSync(file, 'utf8').trim();
      return key || null;
    }
    const key = crypto.randomBytes(32).toString('base64');
    fs.writeFileSync(file, key, { mode: 0o600 });
    return key;
  } catch {
    return null;
  }
}

/** 结束 server 及其子进程（MCP server、正在跑的命令）。
 *  Windows 上 kill() 只结束这一个进程，子进程会留下来，所以走 taskkill /T。 */
function killTree(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    const pid = proc.pid;
    if (!pid || proc.exitCode !== null || proc.signalCode !== null) {
      resolve();
      return;
    }
    let done = false;
    const fin = (): void => {
      if (done) return;
      done = true;
      resolve();
    };
    proc.once('exit', fin);
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => {
        try { proc.kill(); } catch { /* ignore */ }
      });
      // taskkill 自己退了但进程还在（极少见）：别一直挂着
      killer.on('exit', () => setTimeout(fin, 1500));
    } else {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      setTimeout(fin, 1500);
    }
  });
}

let serverRestarts = 0;
const MAX_SERVER_RESTARTS = 5;
/** 跑满这一段时间才算「稳定过」：之后再崩，重启次数从头数 */
const STABLE_MS = 60_000;
let serverReadyAt = 0;

/** 拉起 server 子进程，等它就绪（daemon.json 里出现端口与令牌，并且拿令牌能调通 /api/status） */
function spawnServer(): Promise<{ port: number; token: string }> {
  return new Promise((resolve, reject) => {
    const root = PACKAGED ? dataDir() : findProjectRoot(__dirname);
    const serverJs = path.join(__dirname, 'server.cjs');
    const masterKey = ensureMasterKey();
    // 用 Electron 自带的 Node 跑 server 子进程（dev/打包 一致）
    const proc = spawn(process.execPath, [serverJs], {
      env: {
        ...process.env,
        TRIBOT_ROOT: root,
        TRIBOT_DATA_DIR: dataDir(),
        TRIBOT_PACKAGED: PACKAGED ? '1' : '0',
        ...(masterKey ? { TRIBOT_MASTER_KEY: masterKey } : {}),
        TRIBOT_AUTOSTART: '1',
        // 让 server 知道父进程是谁：主进程没了它自己退出，不留孤儿
        TRIBOT_PARENT_PID: String(process.pid),
        ELECTRON_RUN_AS_NODE: '1',
      },
      // 末位的 ipc：退出时让 server 自己收尾（见 server-entry.ts）
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    serverProc = proc;
    let settled = false;
    // 就绪之前出的事都直接报给调用方，顺带把进程收掉——不留一个没人管的半成品
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      void killTree(proc);
      reject(err);
    };
    proc.on('error', fail);
    proc.stdout?.on('data', (d) => process.stdout.write(`[server] ${d}`));
    proc.stderr?.on('data', (d) => process.stderr.write(`[server] ${d}`));
    proc.on('exit', (code) => {
      if (serverProc === proc) serverProc = null;
      if (!settled) {
        fail(new Error(code === null ? 'server 进程刚启动就被终止' : `server 启动后立即退出（code=${code}）`));
        return;
      }
      void onServerExit(code);
    });

    // 最多等 25 秒。判据是「拿着令牌能调通」，而不是免令牌的 /api/health：
    // 旧逻辑在等不到 daemon.json 时会去探默认端口，端口上随便什么程序回了 200 就算成功。
    void (async () => {
      for (let i = 0; i < 50; i++) {
        if (settled) return;
        const d = readDaemon();
        if ((await verifyDaemon(d)) !== null) {
          settled = true;
          serverReadyAt = Date.now();
          smoke('server-ready', { port: d.port });
          resolve({ port: d.port as number, token: d.token });
          return;
        }
        await sleep(500);
      }
      fail(new Error('server 启动超时（25 秒内没有就绪）'));
    })();
  });
}

/** 就绪之后的异常退出：退避重启，并把状态告诉窗口，避免「窗口在、后端没了」 */
async function onServerExit(code: number | null): Promise<void> {
  if ((app as any).isQuitting) return;
  console.error(`[tribot] server 异常退出 code=${code}`);
  if (Date.now() - serverReadyAt > STABLE_MS) serverRestarts = 0;
  if (serverRestarts >= MAX_SERVER_RESTARTS) {
    win?.webContents.send('tribot:server-state', { state: 'failed', attempt: serverRestarts });
    return;
  }
  serverRestarts += 1;
  const delay = Math.min(1000 * 2 ** (serverRestarts - 1), 15_000);
  console.log(`[tribot] ${delay}ms 后第 ${serverRestarts} 次重启 server`);
  smoke('restarting', { attempt: serverRestarts, delay });
  win?.webContents.send('tribot:server-state', { state: 'restarting', attempt: serverRestarts });
  await sleep(delay);
  if ((app as any).isQuitting) return;
  try {
    const { port, token } = await spawnServer();
    loadPage(port, token);
  } catch (e: any) {
    console.error('[tribot] server 重启失败：', e?.message ?? e);
    win?.webContents.send('tribot:server-state', { state: 'failed', attempt: serverRestarts });
  }
}

/** 让窗口加载工作台页面（首次启动、server 重启后就用新的端口与令牌重新加载）。
 *  重启后令牌是新生成的，页面内存里的连接、流、缓存的状态也都得重来一遍，所以是整页重载；
 *  输入框里没发出去的草稿由渲染层存进 sessionStorage，重载后还在。 */
function loadPage(port: number, token: string): void {
  if (!win || win.isDestroyed()) return;
  pagePort = port;
  currentPage = pageUrl(port, token);
  smoke('load', { port });
  void win.loadURL(currentPage);
}

async function ensureServer(): Promise<{ port: number; token: string }> {
  // 已经在跑的 server（开发脚本先起的、上次没退干净的）：令牌对得上才复用
  const d = readDaemon();
  const port = await verifyDaemon(d);
  if (port !== null) return { port, token: d.token };
  return spawnServer();
}

/** 退出时让 server 自己收尾；3 秒还没退就连子进程一起强杀 */
async function stopServer(): Promise<void> {
  const proc = serverProc;
  serverProc = null;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
  try { proc.send?.({ tribot: 'shutdown' }); } catch { /* 通道已经断了 */ }
  let forced = false;
  const force = setTimeout(() => { forced = true; void killTree(proc); }, 3000);
  // 兜底：无论收没收拾干净，最多等 8 秒，不能让「退出」卡死
  await Promise.race([exited, sleep(8000)]);
  clearTimeout(force);
  smoke('server-stopped', { exitCode: proc.exitCode, forced });
}

/** 只放行 http / https：file:、自定义协议都能在本机拉起别的程序 */
function externalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let hideNoticeShown = false;

// 16x16 蓝色圆点托盘图标（内嵌 PNG，无需外部文件）。
// 之前内嵌的这一段数据是坏的（IDAT 解不开，新 Tray() 会抛错），所以这个兜底从来没生效过；现在这份逐块校验过 CRC。
const TRAY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAYUlEQVR42mOwbvrGQAnGJqhg' +
  '3fSt37rp237rpm//oXQ/VJygAQ1QTbhwAz4DCGnGagiys/+TgBXQDegn0YB+dAP2k2jAfnQD' +
  '/pOBqesCisOA4ligOB1QJSVSJS9QJTeShAF8XzMeFhYdJgAAAABJRU5ErkJggg==';

function showWindow(): void {
  if (!win) return;
  win.show();
  win.focus();
}

function hideToTray(): void {
  win?.hide();
  if (!hideNoticeShown && Notification.isSupported()) {
    hideNoticeShown = true;
    try {
      new Notification({
        title: 'TriBot 还在后台跑',
        body: 'Bot 继续干活。点托盘图标，或右键托盘 → 打开工作台，可以再回来。',
      }).show();
    } catch { /* 通知失败不影响 */ }
  }
}

function quitApp(): void {
  (app as any).isQuitting = true;
  app.quit();
}

function setupWindowIpc(): void {
  ipcMain.on('win:minimize', () => { if (!win) return; win.minimize(); });
  ipcMain.on('win:toggle-max', () => {
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  // X = 真正退出（此前是隐藏到托盘，看起来像没反应）；后台常驻改由托盘菜单「隐藏窗口」承担
  ipcMain.on('win:close', () => quitApp());
  ipcMain.handle('win:state', () => ({ maximized: win?.isMaximized() ?? false }));
  ipcMain.handle('dialog:pick-folder', async () => {
    const { dialog } = await import('electron');
    const r = await dialog.showOpenDialog(win ?? undefined as any, {
      title: '选择任务文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled ? null : r.filePaths[0] ?? null;
  });

  // 读取本地文本文件作为对话附件（不经过 server，任何模型都能“看到”内容）
  ipcMain.handle('file:read-text', async () => {
    const { dialog } = await import('electron');
    const fs = await import('node:fs');
    const r = await dialog.showOpenDialog(win ?? undefined as any, {
      title: '选择要放进对话的文件',
      properties: ['openFile'],
      filters: [
        { name: '文本文件', extensions: ['md', 'txt', 'json', 'ts', 'tsx', 'js', 'jsx', 'css', 'html', 'py', 'yml', 'yaml', 'toml', 'sql', 'log', 'csv'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const file = r.filePaths[0];
    try {
      const stat = fs.statSync(file);
      if (stat.size > 512 * 1024) return { error: '文件超过 512KB，先裁剪再放进对话' };
      const content = fs.readFileSync(file, 'utf8');
      return { name: file.split(/[\\/]/).pop(), path: file, content };
    } catch (e: any) {
      return { error: String(e?.message ?? e) };
    }
  });

  // Markdown 里的外链：页面自己不导航，交给这里用系统浏览器打开
  ipcMain.on('shell:open-external', (e, raw: unknown) => {
    if (!win || e.sender !== win.webContents) return;
    const url = externalUrl(raw);
    if (url) void shell.openExternal(url);
  });
}
setupWindowIpc();

/** 网页权限：只给界面实际用到的两项（复制、审批通知），其余（定位、摄像头、鼠标锁定…）一律不给 */
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'notifications']);

function createWindow(port: number, token: string): void {
  // 按屏幕工作区收窄窗口，避免窗口比屏幕大、右上角控制按钮跑到屏幕外
  const wa = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: Math.min(1440, wa.width - 80),
    height: Math.min(920, wa.height - 80),
    minWidth: 980,
    minHeight: 640,
    // 无边框：Windows 的浅色标题栏/边框会在暗色界面顶上留一条白边
    frame: false,
    backgroundColor: '#08080a',
    autoHideMenuBar: true,
    // 冒烟模式下不弹窗：这是一次无人值守的验证，不该在别人桌面上突然出现一个窗口
    show: !SMOKE,
    title: 'TriBot',
    icon: path.join(__dirname, '../assets/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  });
  // 页面只许留在自己的源里（server 或 Vite）。模型输出里要是混进了没被渲染层拦下的链接，
  // 也不能让窗口整个导航去别处——窗口里带着 preload 暴露的接口。
  const allowedOrigins = (): Set<string> => {
    const set = new Set([`http://127.0.0.1:${pagePort}`, `http://localhost:${pagePort}`]);
    if (DEV_URL) set.add(DEV_URL);
    return set;
  };
  const isAllowedNav = (raw: string): boolean => {
    try { return allowedOrigins().has(new URL(raw).origin); } catch { return false; }
  };
  win.webContents.on('will-navigate', (e, url) => {
    if (!isAllowedNav(url)) e.preventDefault();
  });
  win.webContents.on('will-redirect', (e, url) => {
    if (!isAllowedNav(url)) e.preventDefault();
  });
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  // target=_blank、window.open：一律不在应用里开新窗口，http(s) 交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    const url = externalUrl(u);
    if (url) void shell.openExternal(url);
    return { action: 'deny' };
  });
  // 页面本身没加载出来（server 刚好在加载时挂了）：没有任何界面能显示状态，用一张静态页说明情况。
  // server 恢复后 loadPage 会重新加载，这一页会自己被换掉。
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || (app as any).isQuitting || code === -3) return; // -3 = 被更新的导航打断，不算失败
    console.error(`[tribot] 页面加载失败 ${code} ${desc} ${url}`);
    if (!win || win.isDestroyed()) return;
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>TriBot</title>
<style>body{margin:0;height:100vh;display:grid;place-items:center;background:#08080a;color:#c9c5bc;
font:13px/1.7 "Segoe UI","Microsoft YaHei",sans-serif}div{max-width:420px;text-align:center}
h1{font-size:15px;font-weight:600;color:#f7f5f0;margin:0 0 10px}</style></head>
<body><div><h1>工作台页面没有加载出来</h1><p>本地服务没有应答（${code}）。它恢复后会自动重新连接，这里不用操作；
<br>一直停在这一屏的话，请右键托盘图标 → 退出 TriBot，再重新打开。</p></div></body></html>`;
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  });
  // 渲染进程崩了：重新加载。连着崩就不无限重试了，留着重启应用
  let crashes = 0;
  win.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit' || (app as any).isQuitting) return;
    crashes += 1;
    console.error(`[tribot] 渲染进程退出：${details.reason}（第 ${crashes} 次）`);
    if (crashes > 3 || !win || win.isDestroyed()) return;
    setTimeout(() => {
      if (win && !win.isDestroyed() && !(app as any).isQuitting) void win.loadURL(currentPage);
    }, 800);
  });
  loadPage(port, token);
  if (SMOKE) {
    // 页面加载完之后看一眼：令牌是不是经片段拿到了、地址栏抹干净了没有、界面是不是真的连上了。
    // 驱动脚本会在第一次连上之后杀掉 server；第二次连上说明自愈成功，这里就自己退出。
    let readyCount = 0;
    win.webContents.on('did-finish-load', () => {
      const contents = win?.webContents;
      if (!contents) return;
      setTimeout(() => {
        void contents.executeJavaScript(`JSON.stringify({
          hash: location.hash,
          hasLayout: !!document.querySelector('.layout'),
          bootTitle: document.querySelector('.boot-card h2')?.textContent ?? '',
          hasToken: !!sessionStorage.getItem('tribot_token'),
        })`).then((raw) => {
          const info = JSON.parse(String(raw));
          if (info.hasLayout) readyCount += 1;
          smoke('page', { ...info, readyCount });
          if (readyCount >= 2) setTimeout(quitApp, 500);
        }).catch((e: any) => smoke('page-check-failed', { message: String(e?.message ?? e) }));
      }, 2500);
    });
  }
  // 关窗 → 隐藏到托盘（Bot 继续干活）；托盘没建起来就直接退，避免留下看不见的进程
  win.on('close', (e) => {
    if ((app as any).isQuitting) return;
    if (!tray) return;
    e.preventDefault();
    hideToTray();
  });
  win.on('closed', () => { win = null; });
  win.on('maximize', () => win?.webContents.send('win:state-changed', { maximized: true }));
  win.on('unmaximize', () => win?.webContents.send('win:state-changed', { maximized: false }));
}

function createTray(): void {
  const iconPath = path.join(__dirname, '../assets/icon.png');
  const icon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    : nativeImage.createFromBuffer(Buffer.from(TRAY_PNG_BASE64, 'base64'));
  tray = new Tray(icon);
  tray.setToolTip('TriBot — Bot 团队工作台（双击显示）');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开工作台', click: () => showWindow() },
      { label: '隐藏窗口', click: () => win?.hide() },
      { type: 'separator' },
      { label: '退出 TriBot', click: () => quitApp() },
    ]),
  );
  tray.on('click', () => {
    if (!win) return;
    if (win.isVisible()) win.hide();
    else showWindow();
  });
  tray.on('double-click', () => showWindow());
}

app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  showWindow();
});

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));
  try {
    const { port, token } = await ensureServer();
    createWindow(port, token);
    if (!SMOKE) createTray();
  } catch (e) {
    console.error('[tribot] 启动失败：', e);
    const { dialog } = await import('electron');
    void dialog.showMessageBox({ type: 'error', message: 'TriBot 启动失败', detail: String((e as any)?.message ?? e) });
    await stopServer();
    app.quit();
  }
  app.on('activate', () => showWindow());
});

// 先让 server 自己收尾（停调度、关子进程、删 daemon.json），收完再退。
// 以前是直接 kill：Windows 上那只结束 server 一个进程，正在跑的命令和 MCP 子进程都会留下来。
app.on('before-quit', (e) => {
  if ((app as any).isQuitting) return;
  (app as any).isQuitting = true;
  e.preventDefault();
  void stopServer().finally(() => app.quit());
});
app.on('will-quit', () => {
  // 兜底：上面那一步被跳过时（比如 will-quit 由别处触发）也不能留下子进程
  const proc = serverProc;
  serverProc = null;
  if (proc) void killTree(proc);
});
app.on('window-all-closed', () => {
  // 常驻托盘，不退出（macOS 惯例同理）
});
