// 便携版打包：electron 运行时 + 我们自己的 app（build/ + assets/）
// 产物：release/TriBot-win32-x64/TriBot.exe（双击即用，数据在 %APPDATA%\TriBot）
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const appDir = path.join(repoRoot, 'packages/app');
const esbuild = createRequire(path.join(appDir, 'package.json'))('esbuild');
const buildDir = path.join(appDir, 'build');
const releaseDir = path.join(repoRoot, 'release/TriBot-win32-x64');
const staging = path.join(appDir, 'build/app');
const VERSION = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;

fs.mkdirSync(buildDir, { recursive: true });

console.log('[package] 1/5 编译主进程与 server…');
for (const [entry, out] of [
  ['electron/main.ts', 'main.cjs'],
  ['electron/preload.ts', 'preload.cjs'],
  ['electron/server-entry.ts', 'server.cjs'],
]) {
  await esbuild.build({
    entryPoints: [path.join(appDir, entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile: path.join(buildDir, out),
    external: ['electron', 'playwright-core', 'chromium-bidi', 'chromium-bidi/*'],
    logLevel: 'error',
  });
}

console.log('[package] 2/5 构建渲染层…');
// Windows Defender 会锁系统 TEMP 里的 esbuild 临时文件；构建时改用仓库内临时目录
const esbuildTmp = path.join(appDir, '..', '..', '.cache', 'esbuild-tmp');
fs.mkdirSync(esbuildTmp, { recursive: true });
execFileSync(process.execPath, [
  path.join(appDir, 'node_modules/vite/bin/vite.js'),
  'build',
  '-c', path.join(appDir, 'renderer/vite.config.mts'),
], {
  cwd: appDir,
  stdio: 'inherit',
  env: { ...process.env, TEMP: esbuildTmp, TMP: esbuildTmp },
});
// 打包版是从本地 server 取页面的（http://127.0.0.1:<port>/）：没有 build/renderer，窗口里只剩一句 404
if (!fs.existsSync(path.join(buildDir, 'renderer/index.html'))) {
  throw new Error('渲染层没有构建出 index.html：打包版靠 server 托管页面，缺了它窗口里什么都没有');
}

console.log('[package] 3/5 组装 app…');
fs.rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
fs.mkdirSync(path.join(staging, 'build'), { recursive: true });
for (const f of ['main.cjs', 'preload.cjs', 'server.cjs']) {
  fs.copyFileSync(path.join(buildDir, f), path.join(staging, 'build', f));
}
fs.cpSync(path.join(buildDir, 'renderer'), path.join(staging, 'build/renderer'), { recursive: true });
fs.cpSync(path.join(appDir, 'assets'), path.join(staging, 'assets'), { recursive: true });

// 内置技能：只从受控来源取，不再读开发机上正在用的 data/skills。
// data/ 是真实数据目录（gitignored）：以前打包会把开发机当时装着的所有技能原样打进安装包——
// 本机装了什么就对外发什么，中间没有人审过。现在的来源：
//   TRIBOT_SEED_SKILLS_DIR > 仓库里的 seed-skills/（随代码一起走 review）。
// 要沿用旧行为（把本机全部技能都打进去）得显式写 TRIBOT_SEED_SKILLS_DIR=data/skills。
function seedSkillsSource() {
  const explicit = (process.env.TRIBOT_SEED_SKILLS_DIR || '').trim();
  const dir = explicit ? path.resolve(repoRoot, explicit) : path.join(repoRoot, 'seed-skills');
  if (!fs.existsSync(dir)) {
    if (explicit) throw new Error(`TRIBOT_SEED_SKILLS_DIR 指向的目录不存在：${dir}`);
    return null;
  }
  return dir;
}
const seedSrc = seedSkillsSource();
if (!seedSrc) {
  console.warn('[package] ⚠ 没有内置技能：仓库里没有 seed-skills/，也没设 TRIBOT_SEED_SKILLS_DIR。');
  console.warn('[package]   装出来的版本首次启动不带任何技能（用户可以自己装）。');
  console.warn('[package]   要内置：把要发布的技能目录放进 seed-skills/（每个目录一份 SKILL.md），或 TRIBOT_SEED_SKILLS_DIR=<目录> pnpm package。');
} else {
  let count = 0;
  for (const ent of fs.readdirSync(seedSrc, { withFileTypes: true })) {
    // 只收「目录里有 SKILL.md」的条目：README、.bin 之类的垫片不会被打进去；符号链接也不跟
    if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    if (!fs.existsSync(path.join(seedSrc, ent.name, 'SKILL.md'))) continue;
    fs.cpSync(path.join(seedSrc, ent.name), path.join(staging, 'seed-skills', ent.name), {
      recursive: true,
      filter: (p) => !/[\\/](?:node_modules|\.git)(?:[\\/]|$)/.test(p),
    });
    count += 1;
  }
  console.log(`[package] 内置技能 ${count} 个（来源：${path.relative(repoRoot, seedSrc) || seedSrc}）`);
}

// playwright-core 不能 bundle（依赖自身 browsers.json），以真实包形式随应用携带
const pwCore = path.join(repoRoot, 'packages/core/node_modules/playwright-core');
if (fs.existsSync(pwCore)) {
  fs.cpSync(pwCore, path.join(staging, 'node_modules/playwright-core'), { recursive: true, dereference: true });
}
fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify({
  name: 'tribot',
  version: VERSION,
  description: 'TriBot · 本地 Bot 团队工作台',
  main: 'build/main.cjs',
  private: true,
}, null, 2));

console.log('[package] 4/5 复制 Electron 运行时…');
fs.rmSync(releaseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
if (fs.existsSync(releaseDir)) throw new Error(`清理 ${releaseDir} 失败（先关闭 TriBot）`);
fs.cpSync(path.join(appDir, 'node_modules/electron/dist'), releaseDir, { recursive: true });
const exe = path.join(releaseDir, 'electron.exe');
if (fs.existsSync(exe)) fs.renameSync(exe, path.join(releaseDir, 'TriBot.exe'));
const defaultApp = path.join(releaseDir, 'resources/default_app.asar');
if (fs.existsSync(defaultApp)) fs.rmSync(defaultApp);

console.log('[package] 5/5 放入 app…');
const appDest = path.join(releaseDir, 'resources/app');
try {
  fs.rmSync(appDest, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
} catch (e) {
  throw new Error(`清理 ${appDest} 失败（先关闭正在运行的 TriBot）：${e.message}`);
}
if (fs.existsSync(appDest)) throw new Error(`清理 ${appDest} 失败：目录仍存在（先关闭 TriBot）`);
fs.cpSync(staging, appDest, { recursive: true });

console.log('[package] 完成:', path.join(releaseDir, 'TriBot.exe'), `v${VERSION}`);
