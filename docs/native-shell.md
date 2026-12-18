# 原生壳（不再用 Electron）

## 为什么换

Electron 是「Chromium + Node + 自己的窗口」，体积大、进程多、窗口控制要自己模拟，而且用户看到的是 `electron.exe`。
TriBot 的界面本来就是网页，完全可以用**系统自带 WebView** 承载；壳只负责开窗、启动本地 server、退出时收拾进程。

## Windows 实现

```
release/TriBotNative/
  TriBotShell.exe          C# WinForms，原生标题栏
  runtime/node.exe         Node 运行时
  app/                     前端构建 + server.cjs + 内置技能
  data/                    配置/会话/凭证（运行时创建；WebView2 的页面缓存也在 data/webview-data）
  Microsoft.Web.WebView2.*.dll
  WebView2Loader.dll
  icon.ico
```

- 窗口：WinForms `Form`，系统标题栏，最小化/最大化/关闭由 Windows 处理
- 页面：`WebView2` 加载 `http://127.0.0.1:<port>/#port=<port>&token=<token>`（server 直接托管前端，令牌经 URL 片段带入）
- 后端：启动 `runtime/node.exe app/build/server.cjs`，随机端口
- 安全：C# 用 DPAPI 生成/保护主密钥 `data/.shellkey`，通过 `TRIBOT_MASTER_KEY` 传给 server
- 体积：约 40MB（Electron 版 138MB）

### 启动与关停

1. 壳先选一个空闲端口，起 server 子进程，把自己的 pid 经 `TRIBOT_PARENT_PID` 告诉它
2. 等 `data/daemon.json` 里出现 **pid 等于这个子进程**的那一条，取出端口与令牌。`/api/health` 免令牌、任何本机程序都能应答，不能拿它当「就绪」
3. 加载页面。server 半路退了：提示「本地服务已停止」并关窗
4. 关窗时调需要令牌的 `POST /api/shutdown` 让 server 自己收尾（停调度、关 MCP 子进程、删 `daemon.json`），4 秒没退再用 `taskkill /T` 结束整棵进程树
5. 壳自己崩溃时，server 发现父进程没了会自行退出——不留一个还在跑定时任务的孤儿

### 窗口的限制

- **导航**：只允许留在 `http://127.0.0.1:<port>` 上，别的地址一律取消
- **新窗口**：`target=_blank` / `window.open` 不在应用里开；http(s) 交给系统浏览器，其它协议丢弃
- **WebView2 设置**：关闭开发者工具、右键菜单、状态栏、密码保存、自动填充、浏览器快捷键、WebMessage
- **网页权限**：一律拒绝（定位、摄像头、通知、读剪贴板…）。界面里的「复制」是用户手势下的只写入，不需要权限

### 编译

```powershell
node scripts/package-native-shell.mjs
# 产物：release/TriBotNative + site/downloads/TriBot-<版本>-win-native-x64.zip
```

- 用系统自带的 .NET Framework `csc`（**只支持到 C# 5**：没有 `$""` 插值、`?.`、`out var`）。改 `TriBotShell.cs` 时别用新语法
- 引用里多了一个 .NET 自带的 `System.Web.Extensions.dll`：壳要解析 `daemon.json`（JSON）才能拿到端口与令牌
- WebView2 SDK 固定版本 + 固定 SHA-256，哈希不对不编译
- 打包只替换 `app/`、`runtime/` 等构建产物；`stage\data` 不动、也不进 zip（可能有人在这个目录里直接运行过）

## macOS / Linux

壳代码在 `shell/tribot_shell.py`（Python + pywebview）：

- macOS：WKWebView
- Linux：WebKitGTK

需要 Node.js 22.13 或更新（在 `PATH` 上，或放进 `runtime/`）——server 用到 `node:sqlite`；以及 pywebview：

```bash
python -m pip install pywebview
python tribot_shell.py
```

源码包用 `pnpm package:shell-src` 生成（`tribot_shell.py` + `app/` + `README.txt`）。以前是手工打的，
而且脚本按「上一级目录」找 `app/`，照着说明直接运行会报「找不到服务端」——现在按脚本所在目录找。

和 C# 壳走同一套约定：按 pid 认领 `daemon.json` 取端口与令牌、经 URL 片段交给页面、退出时先 `POST /api/shutdown` 再结束进程组。外链由渲染层拦下交给系统浏览器（pywebview 默认也把 `target=_blank` 交给系统浏览器）。

> 这一份没有在 Windows 之外的环境里验证过（仓库只在 Windows 上构建）。pywebview 没有提供「只许导航到某个源」的接口，所以导航白名单这一条只有 C# 壳有；渲染层自己不会导航到别处，是目前的主要依靠。

没有在本机交叉编译 mac/linux 二进制：原生 WebView 壳必须在对应平台编译、签名；源码包已放到下载站。

## 与 Electron 版的关系

- 原生壳与 Electron 版共用同一个 `app/`（前端 + server + 技能）
- 数据目录相同的话，会话、技能、工作区是同一份。**凭证不是**：Electron 版的主密钥在 `data/.masterkey`，C# 壳的在 `data/.shellkey`，两把密钥互相解不开——换壳打开时已保存的 Key 会显示为未配置，需要重填（密文原样保留，不会被覆盖）。纯命令行产生的 `.localkey` 凭证在拿到 DPAPI 主密钥后会被迁移
- Electron 版仍保留，直到原生壳在三个平台都稳定
