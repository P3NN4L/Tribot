// macOS / Linux 源码包：tribot_shell.py（Python + 系统 WebView）+ app/（前端 + server.cjs + 内置技能）。
// 前置：先跑 pnpm package（这里复用它的 app/）。
// 产物：site/downloads/TriBot-<版本>-shell-src.zip
// 以前这个包是手工打的：网站下载区给 macOS / Linux 的就是它，每次改了代码都得有人记得手工重打一遍，
// 否则发出去的就是旧版。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appSrc = path.join(root, 'release/TriBot-win32-x64/resources/app');
const shellSrc = path.join(root, 'shell/tribot_shell.py');
const stage = path.join(root, '.cache/shell-src-stage');
const outDir = path.join(root, 'site/downloads');
const VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

if (!fs.existsSync(path.join(appSrc, 'build/server.cjs')) || !fs.existsSync(path.join(appSrc, 'build/renderer/index.html'))) {
  console.error('找不到 release/TriBot-win32-x64/resources/app 或其中的构建产物：先跑 pnpm package');
  process.exit(1);
}
// 打包版靠 server 托管页面，页面里的资源用相对路径引用；确认一下构建产物确实在
fs.mkdirSync(outDir, { recursive: true });
fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
fs.mkdirSync(stage, { recursive: true });

fs.copyFileSync(shellSrc, path.join(stage, 'tribot_shell.py'));
fs.cpSync(appSrc, path.join(stage, 'app'), { recursive: true });
const hasSeedSkills = fs.existsSync(path.join(appSrc, 'seed-skills'));

// 换行必须是 LF（这两个平台上的脚本和说明文件）
const readme = [
  `TriBot ${VERSION} 原生壳（macOS / Linux 源码版）`,
  '====================================',
  '不使用 Electron。壳用 Python + 系统 WebView（macOS: WKWebView，Linux: WebKitGTK）。',
  '',
  '需要：',
  '  1. Node.js 22.13 或更新——在 PATH 上能找到 node，或者把 node 可执行文件放到 runtime/ 目录。',
  '     server 用到 node:sqlite，旧版本起不来。',
  '  2. Python 3.10+，以及：',
  '     python -m pip install pywebview',
  '',
  '运行：',
  '  python tribot_shell.py',
  '',
  `目录里已有 app/（前端 + server.cjs${hasSeedSkills ? ' + 内置技能' : ''}）。首次运行会在 data/ 建配置；`,
  'server 的输出写到 data/server.log，启动失败时会告诉你原因并指向这个文件。',
  'macOS 若提示缺少 WebKit，请安装系统更新；Linux 需要 GTK/WebKitGTK（发行版包名：python3-gi gir1.2-webkit2-4.1）。',
  '',
].join('\n');
fs.writeFileSync(path.join(stage, 'README.txt'), readme, 'utf8');

const out = path.join(outDir, `TriBot-${VERSION}-shell-src.zip`);
fs.rmSync(out, { force: true });
// 用 Windows 自带的 bsdtar 按 .zip 后缀压缩（和其它打包脚本一致）
const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
execFileSync(fs.existsSync(tar) ? tar : 'tar', ['-a', '-c', '-f', out, '-C', stage, 'tribot_shell.py', 'README.txt', 'app'], { stdio: 'inherit' });

fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log('built', out, (fs.statSync(out).size / 1e6).toFixed(1) + 'MB');
