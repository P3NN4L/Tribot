# TriBot 下载站

静态站点，`index.html` + `style.css` + `assets/`（截图）+ `downloads/`（不入库，见 `.gitignore`）。

## 本地预览

```powershell
python -m http.server 8090 --directory site
# 打开 http://127.0.0.1:8090
```

## 生成下载产物

下面几步都往 `site/downloads/` 写产物，后三步都依赖先跑 `pnpm package` 生成 `release/TriBot-win32-x64`：

```powershell
pnpm package                               # Windows 便携版（Electron）→ release/，也是后三步的输入
node scripts/package-target-installers.mjs # = pnpm package:targets，Electron 版 Windows / macOS / Linux
pnpm package:native                        # Windows 原生壳（C# + WebView2，不带 Electron）
pnpm package:shell-src                     # macOS / Linux 源码包（Python + 系统 WebView，不带 Electron）
```

**内置技能从哪来**：`pnpm package` 只从受控来源取——仓库里的 `seed-skills/`，或 `TRIBOT_SEED_SKILLS_DIR` 指定的目录。
两个都没有时会打出一个不带内置技能的版本并在控制台提示。以前是直接拷打包机上正在用的 `data/skills`，
本机装了什么就对外发什么，没人审过。

产物（Electron 版）：

- `site/downloads/TriBot-0.1.0-win-x64.zip`（完整运行时）
- `site/downloads/TriBot-0.1.0-mac-arm64.zip`（安装脚本，首次下载 Electron）
- `site/downloads/TriBot-0.1.0-mac-x64.zip`
- `site/downloads/TriBot-0.1.0-linux-x64.tar.gz`

产物（原生壳，不带 Electron）：

- `site/downloads/TriBot-0.1.0-win-native-x64.zip`（`pnpm package:native`；`TriBotShell.exe` + `runtime/node.exe` + `app/`）
- `site/downloads/TriBot-0.1.0-shell-src.zip`（`pnpm package:shell-src`；`tribot_shell.py` + `app/` + `README.txt`。目标机器上要有 Node 22.13+ 和 pywebview）

macOS / Linux 不预置 Electron 运行时：在 Windows 上解压 mac 包会遇到符号链接/执行权限问题，
安装脚本会在目标机器上下载对应 Electron 再组装。

`index.html` 的下载区只链接两个原生壳产物：Windows 链接 `win-native-x64.zip`，macOS / Linux 都链接 `shell-src.zip`。
上面四个 Electron 版产物照样会生成，但页面没有给出下载链接。安装包都没有代码签名。

## 部署

把 `site/` 整个目录上传到任意静态托管（Cloudflare Pages / GitHub Pages / Nginx）。
`downloads/` 里的大文件需要一起上传，或改为对象存储链接。
