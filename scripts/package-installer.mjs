// 轻量安装包：把便携版 + 安装/卸载脚本打成 release/TriBot-Setup
// 不依赖 NSIS / electron-builder，双击「安装 TriBot.bat」即可。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'release/TriBot-win32-x64');
const out = path.join(root, 'release/TriBot-Setup');
const payload = path.join(out, 'TriBot');
const VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

if (!fs.existsSync(path.join(src, 'TriBot.exe'))) {
  console.error('先跑 pnpm package 生成 release/TriBot-win32-x64');
  process.exit(1);
}

console.log('[installer] 复制便携版…');
fs.rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
fs.mkdirSync(out, { recursive: true });
fs.cpSync(src, payload, { recursive: true });

const BOM = '\uFEFF';
const install = `${BOM}param(
  [string]$InstallDir = "$env:LOCALAPPDATA\\Programs\\TriBot",
  [switch]$NoDesktop,
  [switch]$NoStartMenu,
  [switch]$SkipRegistry
)
$ErrorActionPreference = 'Stop'
$InstallDir = [Environment]::ExpandEnvironmentVariables($InstallDir.Trim('"')).TrimEnd('\\')
if (-not $InstallDir) { throw '安装目录不能为空' }
$src = Join-Path $PSScriptRoot 'TriBot'
if (-not (Test-Path -LiteralPath (Join-Path $src 'TriBot.exe'))) { throw '安装包不完整：找不到 TriBot.exe' }

# 装到正在运行的实例上，文件会被占用、装出来一半。先请用户从托盘退出。
$running = @(Get-Process -Name 'TriBot' -ErrorAction SilentlyContinue | Where-Object {
  $_.Path -and $_.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase)
})
if ($running.Count -gt 0) { throw 'TriBot 正在运行：请先右键托盘图标 → 退出 TriBot，再重新安装。' }

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Copy-Item -Path (Join-Path $src '*') -Destination $InstallDir -Recurse -Force
$exe = Join-Path $InstallDir 'TriBot.exe'
$icon = Join-Path $InstallDir 'resources\\app\\assets\\icon.ico'
$ws = New-Object -ComObject WScript.Shell
if (-not $NoDesktop) {
  $lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'TriBot.lnk'
  $sc = $ws.CreateShortcut($lnk)
  $sc.TargetPath = $exe; $sc.WorkingDirectory = $InstallDir
  $sc.IconLocation = "$icon,0"; $sc.Description = 'TriBot · 本地 Bot 团队工作台'
  $sc.Save()
}
if (-not $NoStartMenu) {
  $dir = Join-Path ([Environment]::GetFolderPath('Programs')) 'TriBot'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $lnk = Join-Path $dir 'TriBot.lnk'
  $sc = $ws.CreateShortcut($lnk)
  $sc.TargetPath = $exe; $sc.WorkingDirectory = $InstallDir
  $sc.IconLocation = "$icon,0"; $sc.Description = 'TriBot · 本地 Bot 团队工作台'
  $sc.Save()
}
Copy-Item (Join-Path $PSScriptRoot 'uninstall.ps1') (Join-Path $InstallDir 'uninstall.ps1') -Force
if (-not $SkipRegistry) {
  $key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\TriBot'
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name DisplayName -Value 'TriBot'
  Set-ItemProperty -Path $key -Name DisplayVersion -Value '${VERSION}'
  Set-ItemProperty -Path $key -Name Publisher -Value 'TriBot'
  Set-ItemProperty -Path $key -Name InstallLocation -Value $InstallDir
  Set-ItemProperty -Path $key -Name DisplayIcon -Value $icon
  # PowerShell 字符串里引号要用反引号转义（以前写的是 \\"，注册进去的命令是坏的）
  Set-ItemProperty -Path $key -Name UninstallString -Value "powershell -NoProfile -ExecutionPolicy Bypass -File \`"$InstallDir\\uninstall.ps1\`" -InstallDir \`"$InstallDir\`""
  Set-ItemProperty -Path $key -Name NoModify -Value 1 -Type DWord
  Set-ItemProperty -Path $key -Name NoRepair -Value 1 -Type DWord
}
Write-Host "已安装 TriBot ${VERSION} 到 $InstallDir"
Write-Host '从桌面或开始菜单启动 TriBot 即可。'
`;

const uninstall = `${BOM}param(
  [string]$InstallDir = "$env:LOCALAPPDATA\\Programs\\TriBot"
)
$ErrorActionPreference = 'SilentlyContinue'

# 只卸载「确实装着 TriBot」的目录。-InstallDir 是可以从命令行传进来的，
# 以前没有校验：传错一个目录，这条命令就变成「递归删除那个目录」。空值、盘符根目录一律拒绝。
$InstallDir = [Environment]::ExpandEnvironmentVariables($InstallDir.Trim('"')).TrimEnd('\\')
if (-not $InstallDir -or -not (Test-Path -LiteralPath (Join-Path $InstallDir 'TriBot.exe') -PathType Leaf)) {
  Write-Host "没有在 '$InstallDir' 里找到 TriBot.exe：这里不是 TriBot 的安装目录，什么都没有删除。"
  Write-Host '要卸载装在别处的 TriBot：uninstall.ps1 -InstallDir <安装目录>'
  exit 1
}

# 先让本地服务自己收尾（停调度、关 MCP 子进程），再结束还留着的进程；强杀会留下正在跑的命令
try {
  $daemon = Join-Path $env:APPDATA 'TriBot\\daemon.json'
  if (Test-Path -LiteralPath $daemon) {
    $d = Get-Content -LiteralPath $daemon -Raw | ConvertFrom-Json
    Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$($d.port)/api/shutdown" -Headers @{ Authorization = "Bearer $($d.token)" } -TimeoutSec 3 | Out-Null
    Start-Sleep -Milliseconds 800
  }
} catch { }
$running = @(Get-Process -Name 'TriBot' -ErrorAction SilentlyContinue | Where-Object {
  $_.Path -and $_.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase)
})
if ($running.Count -gt 0) {
  Write-Host 'TriBot 还在运行，先把它关掉…'
  $running | Stop-Process -Force
  Start-Sleep -Milliseconds 800
}

$ws = New-Object -ComObject WScript.Shell
$desktopLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'TriBot.lnk'
if (Test-Path -LiteralPath $desktopLnk) {
  $sc = $ws.CreateShortcut($desktopLnk)
  if ($sc.TargetPath -and $sc.TargetPath.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase)) { Remove-Item -LiteralPath $desktopLnk -Force }
}
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'TriBot'
if (Test-Path -LiteralPath $menu) {
  $menuLnk = Join-Path $menu 'TriBot.lnk'
  $removeMenu = $false
  if (Test-Path -LiteralPath $menuLnk) {
    $sc = $ws.CreateShortcut($menuLnk)
    if ($sc.TargetPath -and $sc.TargetPath.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase)) { $removeMenu = $true }
  }
  if ($removeMenu) { Remove-Item -LiteralPath $menu -Recurse -Force }
}
Remove-Item 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\TriBot' -Recurse -Force
if (Test-Path -LiteralPath $InstallDir) { Remove-Item -LiteralPath $InstallDir -Recurse -Force }
Write-Host "已卸载 TriBot（$InstallDir）"
Write-Host '会话、凭证和技能仍在 %APPDATA%\\TriBot，没有动；确定不再需要时可以手动删除。'
`;

const bat = `@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
pause
`;

const readme = `TriBot ${VERSION} 安装说明
================
1. 双击「安装 TriBot.bat」
2. 默认装到 %LOCALAPPDATA%\\Programs\\TriBot，并创建桌面/开始菜单快捷方式
3. 卸载：Windows「应用和功能」里的 TriBot，或运行安装目录里的 uninstall.ps1

数据位置：%APPDATA%\\TriBot（卸载不会删除，会话与凭证都保留）

安装前先退出正在运行的 TriBot（右键托盘图标 → 退出 TriBot），否则文件被占用、装不完整。
`;

fs.writeFileSync(path.join(out, 'install.ps1'), install, 'utf8');
fs.writeFileSync(path.join(out, 'uninstall.ps1'), uninstall, 'utf8');
fs.writeFileSync(path.join(out, '安装 TriBot.bat'), bat, 'utf8');
fs.writeFileSync(path.join(out, 'README.txt'), readme, 'utf8');

console.log('[installer] 自测：安装到临时目录 → 卸载 → 用错误的目录卸载（必须拒绝）…');
const ps = (file, ...extra) => execFileSync('powershell', [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(out, file), ...extra,
], { stdio: 'inherit' });
const testDir = path.join(process.env.TEMP ?? '.', 'TriBot-InstallTest');
const strayDir = path.join(process.env.TEMP ?? '.', 'TriBot-InstallTest-NotAnInstall');
let failed = false;
try {
  ps('install.ps1', '-InstallDir', testDir, '-NoDesktop', '-NoStartMenu', '-SkipRegistry');
  if (!fs.existsSync(path.join(testDir, 'TriBot.exe'))) throw new Error('安装后找不到 TriBot.exe');
  ps('uninstall.ps1', '-InstallDir', testDir);
  if (fs.existsSync(testDir)) throw new Error('卸载后安装目录还在');

  // 卸载脚本对着一个「不是 TriBot」的目录跑：必须拒绝，且目录原样保留
  fs.mkdirSync(path.join(strayDir, 'important'), { recursive: true });
  fs.writeFileSync(path.join(strayDir, 'important', 'keep.txt'), 'x');
  let refused = false;
  try { ps('uninstall.ps1', '-InstallDir', strayDir); } catch { refused = true; }
  if (!refused || !fs.existsSync(path.join(strayDir, 'important', 'keep.txt'))) {
    throw new Error('卸载脚本没有拒绝「不是安装目录」的路径，或者把里面的东西删了');
  }
  console.log('[installer] 自测通过，清理临时目录…');
  fs.rmSync(strayDir, { recursive: true, force: true });
} catch (e) {
  console.error('[installer] 自测失败：', e.message);
  failed = true;
}

console.log(failed ? '[installer] 完成（自测未通过）：' : '[installer] 完成：', out);
if (failed) process.exitCode = 1;
