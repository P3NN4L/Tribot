// 打包 Windows 原生壳（C# WinForms + WebView2，无 Electron）
// 前置：先跑 pnpm package（这里复用它的 app/ 与渲染层构建产物）
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = path.join(root, 'release/TriBotNative');
const appSrc = path.join(root, 'release/TriBot-win32-x64/resources/app');
const sdkDir = path.join(root, '.cache/webview2');
const sdkDlls = path.join(sdkDir, 'lib/net462');
const outDir = path.join(root, 'site/downloads');
const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

// WebView2 SDK 固定版本 + 固定哈希：这个包会被编译进发布出去的 exe，
// 以前每次都是现下现用、不校验，镜像上换一个字节也没人知道。
const SDK_VERSION = '1.0.4314.35';
const SDK_SHA256 = '90778deb1b77e36292828b4b5833c9255c27533f40e0ddd55891ae718944edc4';
const sdkUrl = `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${SDK_VERSION}/microsoft.web.webview2.${SDK_VERSION}.nupkg`;

if (!fs.existsSync(path.join(appSrc, 'build/server.cjs'))) {
  console.error('找不到 release/TriBot-win32-x64/resources/app：先跑 pnpm package');
  process.exit(1);
}
if (!fs.existsSync(csc)) {
  console.error('找不到 .NET Framework 的 C# 编译器：', csc);
  process.exit(1);
}
// 原生壳带的是「当前这个 node」：server 用到 node:sqlite，旧版本起不来
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`runtime/node.exe 需要是 Node >= 22.13（当前 ${process.versions.node}）`);
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(stage, { recursive: true });

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('重定向次数过多'));
    const req = https.get(url, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        download(new URL(res.headers.location, url).toString(), dest, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode + ' ' + url)); return; }
      const tmp = `${dest}.part`;
      const file = fs.createWriteStream(tmp);
      res.pipe(file);
      file.on('finish', () => file.close(() => { fs.renameSync(tmp, dest); resolve(); }));
      file.on('error', (e) => { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } reject(e); });
    });
    req.on('error', reject);
  });
}

async function ensureSdk() {
  const have = path.join(sdkDlls, 'Microsoft.Web.WebView2.Core.dll');
  if (fs.existsSync(have)) return;
  const zip = path.join(root, '.cache/webview2.zip');
  // 缓存的包哈希不对（半截、被换过、版本升级过）就不信它，重新下载
  let fresh = false;
  if (fs.existsSync(zip) && sha256(zip) !== SDK_SHA256) fs.rmSync(zip, { force: true });
  if (!fs.existsSync(zip)) {
    console.log(`[native] 下载 WebView2 SDK ${SDK_VERSION}…`);
    await download(sdkUrl, zip);
    fresh = true;
  }
  const got = sha256(zip);
  if (got !== SDK_SHA256) {
    if (fresh) fs.rmSync(zip, { force: true });
    throw new Error(`WebView2 SDK 包的 SHA-256 对不上：期望 ${SDK_SHA256}，实际 ${got}。不编译来源不明的包。`);
  }
  fs.rmSync(sdkDir, { recursive: true, force: true });
  fs.mkdirSync(sdkDir, { recursive: true });
  execFileSync('tar', ['-xf', zip, '-C', sdkDir], { stdio: 'inherit' });
}

await ensureSdk();

const shellDlls = ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll'];
execFileSync(csc, [
  '/nologo', '/target:winexe', '/platform:x64',
  `/out:${path.join(stage, 'TriBotShell.exe')}`,
  `/win32icon:${path.join(root, 'packages/app/assets/icon.ico')}`,
  '/r:System.dll', '/r:System.Core.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll', '/r:System.Net.dll',
  // 壳要读 data\daemon.json（JSON）才能拿到端口与令牌，用的是 .NET 自带的 JavaScriptSerializer
  '/r:System.Web.Extensions.dll',
  ...shellDlls.map((dll) => `/r:${path.join(sdkDlls, dll)}`),
  path.join(root, 'shell/TriBotShell.cs'),
], { stdio: 'inherit' });

// 只替换构建产物。stage\\data 可能是有人在这个目录里直接运行过留下的真实数据，不动它，也不打进 zip
for (const d of ['app', 'runtime']) fs.rmSync(path.join(stage, d), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
fs.cpSync(appSrc, path.join(stage, 'app'), { recursive: true });
fs.mkdirSync(path.join(stage, 'runtime'), { recursive: true });
fs.copyFileSync(process.execPath, path.join(stage, 'runtime/node.exe'));
fs.copyFileSync(path.join(root, 'packages/app/assets/icon.ico'), path.join(stage, 'icon.ico'));
for (const dll of shellDlls) fs.copyFileSync(path.join(sdkDlls, dll), path.join(stage, dll));
fs.copyFileSync(path.join(sdkDir, 'runtimes/win-x64/native/WebView2Loader.dll'), path.join(stage, 'WebView2Loader.dll'));
fs.writeFileSync(path.join(stage, 'README.txt'), `TriBot 原生壳 ${VERSION}（Windows，不使用 Electron）
================================================
双击 TriBotShell.exe。

结构：
  TriBotShell.exe       C# WinForms + WebView2 外壳（原生标题栏）
  runtime\\node.exe      Node 运行时
  app\\                  前端 + server.cjs + 内置技能
  data\\                 首次运行创建：会话、凭证、技能、页面缓存

要求：Windows 10/11 + Microsoft Edge WebView2 Runtime（新版系统自带）。
卸载：直接删目录；数据在 data\\。
`);

const out = path.join(outDir, `TriBot-${VERSION}-win-native-x64.zip`);
fs.rmSync(out, { force: true });
const entries = fs.readdirSync(stage).filter((name) => name !== 'data' && name !== 'webview-data');
if (entries.length !== fs.readdirSync(stage).length) {
  console.warn('[native] stage 目录里有 data/ 或 webview-data/（在这个目录里直接运行过）：没有打进 zip');
}
execFileSync('tar', ['-a', '-c', '-f', out, '-C', stage, ...entries], { stdio: 'inherit' });
console.log('built', out, (fs.statSync(out).size / 1e6).toFixed(1) + 'MB');
