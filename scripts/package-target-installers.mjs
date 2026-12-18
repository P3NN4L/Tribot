// macOS / Linux 安装包：不预置 Electron 运行时（Windows 上解不了 mac 的符号链接），
// 由目标机器上的脚本首次运行时下载对应 Electron 并组装。Windows 版仍是完整 zip。
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appSrc = path.join(root, 'release/TriBot-win32-x64/resources/app');
const winBuild = path.join(root, 'release/TriBot-win32-x64');
const outDir = path.join(root, 'site/downloads');
const stageRoot = path.join(root, '.cache/target-stage');
const VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
// 和开发环境、Windows 版实际用的 Electron 保持同一个版本。以前这里写死 38.8.6，和装的对不上，
// mac / Linux 用户拿到的运行时从来不是测过的那一个。
const ELECTRON_VERSION = JSON.parse(
  fs.readFileSync(path.join(root, 'packages/app/node_modules/electron/package.json'), 'utf8'),
).version;
const MIRROR = `https://npmmirror.com/mirrors/electron/${ELECTRON_VERSION}`;
const OFFICIAL = `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/SHASUMS256.txt`;
const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-x64'];

if (!fs.existsSync(path.join(appSrc, 'build/server.cjs')) || !fs.existsSync(path.join(winBuild, 'TriBot.exe'))) {
  console.error('找不到 release/TriBot-win32-x64：先跑 pnpm package');
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });

function fetchText(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('重定向次数过多'));
    const req = https.get(url, { headers: { 'User-Agent': 'tribot-packager' } }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        fetchText(new URL(res.headers.location, url).toString(), redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode} ${url}`)); return; }
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve(body));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

/**
 * 目标机器上要下载的三个 Electron 包的 SHA-256，写进安装脚本里逐个校验。
 * 以前是 curl 下来直接 unzip、直接运行：镜像上换一个字节，用户的机器上跑的就是别的东西。
 * 哈希的权威来源是官方发布页；拿不到时退而求其次用镜像自己的校验文件（只能防下载损坏，防不了镜像本身），并明确提示。
 */
async function electronHashes() {
  const cacheFile = path.join(root, '.cache', `electron-shasums-v${ELECTRON_VERSION}.json`);
  let result = null;
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (cached.version === ELECTRON_VERSION && Object.keys(cached.hashes || {}).length === 3) result = cached;
  } catch { /* 没有缓存 */ }
  if (!result) {
    const parse = (text) => {
      const map = {};
      for (const line of text.split(/\r?\n/)) {
        const m = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
        if (m) map[m[2]] = m[1];
      }
      return Object.fromEntries(TARGETS.map((t) => {
        const file = `electron-v${ELECTRON_VERSION}-${t}.zip`;
        return [t, map[file] ?? null];
      }));
    };
    let text = null;
    let source = OFFICIAL;
    try {
      text = await fetchText(OFFICIAL);
    } catch (e) {
      console.warn(`[targets] ⚠ 官方发布页取不到（${e.message}），改用镜像上的校验文件：只能防下载损坏，防不了镜像本身`);
      source = `${MIRROR}/SHASUMS256.txt`;
      try { text = await fetchText(source); } catch (e2) { throw new Error(`镜像上也取不到 SHASUMS256.txt：${e2.message}`); }
    }
    const hashes = parse(text);
    if (Object.values(hashes).some((h) => !h)) throw new Error('SHASUMS256.txt 里找不到对应的三个包');
    result = { version: ELECTRON_VERSION, source, hashes };
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(result, null, 2));
  }
  return result;
}

let hashes = null;
try {
  hashes = await electronHashes();
  console.log(`[targets] Electron v${ELECTRON_VERSION} 的运行时哈希已取到（来源：${hashes.source}）`);
} catch (e) {
  if (process.env.TRIBOT_SKIP_ELECTRON_HASH !== '1') {
    console.error(`[targets] 取不到 Electron 运行时的校验值：${e.message}`);
    console.error('[targets] 不生成「下载了不校验」的安装脚本。确认网络后重试；确实要跳过：TRIBOT_SKIP_ELECTRON_HASH=1 pnpm package:targets');
    process.exit(1);
  }
  console.warn('[targets] ⚠ 已按 TRIBOT_SKIP_ELECTRON_HASH=1 跳过运行时校验：目标机器下载的 Electron 不会被核对');
}

function prepare(name) {
  const dir = path.join(stageRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(appSrc, path.join(dir, 'app'), { recursive: true });
  return dir;
}

function zip(dir, out, entries = ['.']) {
  fs.rmSync(out, { force: true });
  execFileSync('tar', ['-a', '-c', '-f', out, '-C', dir, ...entries], { stdio: 'inherit' });
}

function tar(dir, out) {
  fs.rmSync(out, { force: true });
  execFileSync('tar', ['-czf', out, '-C', dir, '.'], { stdio: 'inherit' });
}

const short = (h) => (h ? `${h.slice(0, 12)}…` : '');
const VERIFY_NOTE = hashes
  ? '安装脚本会校验运行时的 SHA-256：对不上就停下，不运行。'
  : '注意：这份安装脚本没有内置运行时校验值（打包时取不到官方校验文件）。';

// ---------- macOS ----------
for (const arch of ['arm64', 'x64']) {
  const dir = prepare(`mac-${arch}`);
  const expected = hashes?.hashes[`darwin-${arch}`] ?? '';
  fs.writeFileSync(path.join(dir, 'install.command'), `#!/bin/bash
set -e
cd "$(dirname "$0")"
EXPECTED='${expected}'
echo "下载 Electron 运行时（${arch} ${ELECTRON_VERSION}）…"
curl -fL --retry 3 "${MIRROR}/electron-v${ELECTRON_VERSION}-darwin-${arch}.zip" -o electron.zip
if [ -n "$EXPECTED" ]; then
  ACTUAL=$(shasum -a 256 electron.zip | awk '{print $1}')
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "运行时校验失败（期望 \${EXPECTED:0:12}…，实际 \${ACTUAL:0:12}…）。不要运行这个包：重新下载，或到项目主页反馈。"
    exit 1
  fi
  echo "运行时校验通过"
fi
unzip -oq electron.zip
# 重复运行也要得到干净的结果（以前第二次运行会把 Electron.app 挪进已有的 TriBot.app 里）
rm -rf TriBot.app
mv Electron.app TriBot.app
mv "TriBot.app/Contents/MacOS/Electron" "TriBot.app/Contents/MacOS/TriBot"
rm -f "TriBot.app/Contents/Resources/default_app.asar"
rm -rf "TriBot.app/Contents/Resources/app"
cp -R app "TriBot.app/Contents/Resources/app"
PLIST="TriBot.app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleExecutable TriBot" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Set :CFBundleName TriBot" "$PLIST" 2>/dev/null || true
# 改完名字和 Info.plist 之后，.app 的签名封印就对不上了：重新做一次本地签名（adhoc）
codesign --deep --force --sign - TriBot.app 2>/dev/null || true
xattr -dr com.apple.quarantine TriBot.app 2>/dev/null || true
rm -f electron.zip
open TriBot.app
`);
  // 文件名用 ASCII：Windows 上的 bsdtar 写进 zip 的中文文件名不带 UTF-8 标志，mac 上解压出来是乱码
  fs.writeFileSync(path.join(dir, 'README.txt'), `TriBot ${VERSION} for macOS（${arch}）
=====================
解压后在本目录执行：
  bash install.command

它会下载 Electron 运行时 v${ELECTRON_VERSION}（约 110MB）并组装 TriBot.app，然后打开。
${VERIFY_NOTE}
这个应用没有经过 Apple 公证：首次打开若被 Gatekeeper 拦截，右键 TriBot.app → 打开。
`);
  const out = path.join(outDir, `TriBot-${VERSION}-mac-${arch}.zip`);
  zip(dir, out);
  console.log('built', out, (fs.statSync(out).size / 1e6).toFixed(1) + 'MB', expected ? `（运行时 ${short(expected)}）` : '（未校验）');
}

// ---------- Linux ----------
{
  const dir = prepare('linux-x64');
  const expected = hashes?.hashes['linux-x64'] ?? '';
  fs.writeFileSync(path.join(dir, 'install.sh'), `#!/bin/sh
set -e
cd "$(dirname "$0")"
EXPECTED='${expected}'
echo "下载 Electron 运行时（linux-x64 ${ELECTRON_VERSION}）…"
curl -fL --retry 3 "${MIRROR}/electron-v${ELECTRON_VERSION}-linux-x64.zip" -o electron.zip
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'
  fi
}
if [ -n "$EXPECTED" ]; then
  ACTUAL=$(sha256_of electron.zip)
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "运行时校验失败（期望 $EXPECTED，实际 $ACTUAL）。不要运行这个包：重新下载，或到项目主页反馈。"
    exit 1
  fi
  echo "运行时校验通过"
fi
rm -rf runtime
mkdir -p runtime
unzip -oq electron.zip -d runtime
rm -f runtime/resources/default_app.asar
rm -rf runtime/resources/app
cp -R app runtime/resources/app
chmod +x runtime/electron
rm -f electron.zip
# 默认带着 Chromium 的沙箱运行。只有在很老的内核上（没有可用的用户命名空间）Electron 才会拒绝启动；
# 那种情况下由用户自己决定是否关沙箱：TRIBOT_NO_SANDBOX=1 sh install.sh
if [ "\${TRIBOT_NO_SANDBOX:-}" = "1" ]; then
  echo "警告：按 TRIBOT_NO_SANDBOX=1 关闭了 Chromium 沙箱，网页渲染进程不再和系统隔离。"
  exec ./runtime/electron --no-sandbox "$@"
fi
exec ./runtime/electron "$@"
`);
  fs.writeFileSync(path.join(dir, 'README.txt'), `TriBot ${VERSION} for Linux（x64）
=====================
解压后在本目录执行：
  sh install.sh

它会下载 Electron 运行时 v${ELECTRON_VERSION}（约 110MB）并启动 TriBot。
${VERIFY_NOTE}
需要图形桌面；无显示器用 xvfb-run。
如果启动时报 sandbox 相关的错误（多见于很老的内核），并且你清楚后果：
  TRIBOT_NO_SANDBOX=1 sh install.sh
`);
  const out = path.join(outDir, `TriBot-${VERSION}-linux-x64.tar.gz`);
  tar(dir, out);
  console.log('built', out, (fs.statSync(out).size / 1e6).toFixed(1) + 'MB', expected ? `（运行时 ${short(expected)}）` : '（未校验）');
}

// ---------- Windows（完整运行时） ----------
{
  const out = path.join(outDir, `TriBot-${VERSION}-win-x64.zip`);
  zip(winBuild, out);
  console.log('built', out, (fs.statSync(out).size / 1e6).toFixed(1) + 'MB');
}

console.log('done');
