# TriBot · 本地 Bot 团队工作台

把任务丢给一支跑在自己电脑上的 Bot 团队：总管拆解、研究员查证、工程师动手、管家巡检、审稿人挑刺。工具、文件、审批都在本机：会话与文件存本地；对话内容和工具读到的文件内容会作为上下文发给你配置的模型供应商。

![TriBot 主界面](docs/screenshots/app.png)

## 它是什么

TriBot 不是“又一个聊天框”，而是一个可审计的本地 Agent 工作台：

- **五个内置角色**：总管 / 研究员 / 工程师 / 管家 / 审稿人，各有系统提示词、输出契约和默认思考档位（仓库根目录的 `SKILL.md` 技能另有 ✍️ 写手与 👥 团队模式，共七个条目，见下文）
- **工作区**：一个会话绑定一个目录，可追加多个目录；左侧按工作区分组，像文件夹一样展开/收起
- **文件侧栏**：直接在左侧「文件」tab 浏览工作区，Markdown / 代码 / 图片 / PDF 在右侧预览
- **会话标签页**：像文件一样打开、切换、关闭；关闭标签不删除会话
- **写前检查点**：Bot 覆盖/新建文件前自动快照，右侧「状态」面板可逐文件回滚
- **审批与沙箱**：只读 / 工作区 / 全权三档；默认「工作区」档下写工作区内文件不弹确认，跑命令、抓取网页、浏览器、桌面操作、MCP 调用逐次审批
- **真实工具**：读写文件、执行命令、浏览器、桌面自动化、MCP、SKILL.md 技能、定时任务
- **用量透明**：上轮/本会话 token、缓存命中率；设置里有按模型的饼图
- **多供应商**：GLM、MiniMax、DeepSeek 内置；任意 OpenAI 兼容供应商可自己加

![文件侧栏与 Markdown 预览](docs/screenshots/files.png)

## 省 token 做了什么

TriBot 的取舍是「固定前缀小 + 长内容不硬塞」。数字来自 `pnpm bench`（cl100k_base，真实仓库文件 / 真实 Bot 配置 / 真实工具 Schema；压缩类为实测，综合场景为估算）：

| 场景 | 不处理 | TriBot | 省 |
|---|---:|---:|---:|
| 固定前缀（system + 17 个工具 Schema + 30 个技能名） | — | **2,863 tokens** | Claude Code 约 12,200 |
| 读 2,980 行 `pnpm-lock.yaml`（一次一页） | 45.1k | 2.4k | **94.7%** |
| `cat` 打包产物（62,324 行） | 629.4k | 632 | **99.9%** |
| 40 条历史对话压缩（构造样例） | 14.3k | 5.9k | **58.5%** |
| 30 轮 + 3 次大输出 + 6 次重复调用 | 858.9k | 102.2k | **88.1%**（估算；¥0.429 → ¥0.051） |

具体机制：

1. **长工具输出落盘**：超过 6,000 字符不整段塞回上下文，只回填头 1,800 + 尾 300 字符，给模型一个 `expand_output(id)` 读回原文的把手。既不爆窗口，也不丢信息。
2. **分段读文件**：`read_file` 一次返回一页——最多 2,000 行、正文不超过 5,000 字符（装不下的留给下一页，头信息写明返回到第几行），长文件用 `offset/limit` 翻页，而不是一口气灌进去；超过 200KB 的文件直接拒绝。
3. **上下文压缩**：长会话保留最近消息 + 摘要；压缩后的原文仍可从工具输出存档读回。
4. **稳定前缀吃缓存**：系统提示按「人设 → 技能 → 任务卡 → 摘要 → 时间/环境」排序，把每分钟变化的时间戳放到最后，让多轮请求的前缀尽量不变；30 轮估算缓存再省 45.6%（假设前缀缓存 100% 命中、命中部分按输入价 10% 计）。
5. **重复调用提醒**：同一工具 + 同一参数第 3/5/8 次调用时提醒换思路，减少原地打转烧 token。

> 这些数字来自本仓库的 `pnpm bench`（`scripts/bench-context.ts`）：固定前缀与工具输出压缩是实测 token 数；综合场景的 88.1% 是估算——其中只有分页与工具输出压缩来自实测，稳定前缀缓存假设 100% 命中且按输入价 10% 计价，重复调用提醒假设 6 次里少跑 2 次。不同 tokenizer / 供应商会有 ±10% 差异。完整数据见 [docs/token-benchmark.md](docs/token-benchmark.md)，竞品对比见 [docs/positioning.md](docs/positioning.md)。
>
> 复现前置条件：`pnpm install` 之后至少跑过一次 `pnpm dev` 或 `pnpm package`（脚本要读 `packages/app/build/server.cjs`，并从本地 `data/tribot.db` 读 Bot 与技能配置），干净 clone 直接跑不了；重新构建后打包产物会变，数字也会跟着变。

## 快速开始

要求：**Node.js >= 22.5**、**pnpm >= 10**（仓库使用 pnpm 12.6）。

```bash
pnpm install
pnpm dev
```

首次启动：

1. 三步引导（介绍 → 配置模型 → 选任务文件夹）
2. 到 **设置 → 模型与凭证** 填 API Key（推荐；Key 只存在本机）
3. 新建会话，直接把任务丢给总管

只启动本地 server：

```bash
pnpm dev:server   # 另开一个终端跑 pnpm dev:web 提供页面（默认 5180）
# 浏览器打开 dev:server 控制台里打印的「浏览器入口」地址——它带着本地令牌；
# 直接打开 http://127.0.0.1:5180/ 会因为缺令牌而连不上
```

> 仓库**不包含任何 API Key**。`data/`、`.env`、`credentials.json` 等均被 `.gitignore` 排除。

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm dev` | 桌面 App（Electron + 本地 server） |
| `pnpm dev:server` | 只启动本地 server，浏览器访问 |
| `pnpm dev:web` | 只启动 Vite 渲染层 |
| `pnpm test` | 全部单测 |
| `pnpm typecheck` | 全仓类型检查 |
| `pnpm cli -- chat` | 命令行聊天（`tb`） |
| `pnpm package` | Windows Electron 便携版 → `release/` |
| `pnpm package:native` | Windows 原生壳（C# + WebView2）→ `release/TriBotNative` |
| `pnpm package:targets` | 生成下载站产物（Windows / macOS / Linux） |

## 架构

```
packages/
├── core/     引擎：模型网关、路由、配额、工具执行、审批门、沙箱、
│             上下文压缩、SKILL.md、MCP、Routine
├── server/   Fastify REST + SSE，只监听 127.0.0.1
├── app/      Electron 主进程 + React 工作台 + 原生壳资源
├── cli/      tb 命令行（零依赖 HTTP 客户端）
└── shared/   三端共享类型与协议
shell/        Windows C# + WebView2 原生壳 / macOS·Linux Python + 系统 WebView
site/         静态下载页
scripts/      打包、基准、评测
docs/         安全、角色、设计、原生壳说明
```

数据流：

```
UI → 本地 server(127.0.0.1) → 引擎（路由 / 工具循环 / 审批）
   → SQLite(data/tribot.db) + 工作区文件 + 凭证密文
```

## 会话与工作区

- 会话按工作区分组；文件夹头 `+` 直接在该工作区新建会话
- 会话标题在首轮后由模型总结生成，不再截取第一句话；双击或右键可重命名
- 自定义标题写入 `meta.titleSource = custom`，之后不会被自动覆盖
- 会话标签页持久化；关闭标签只关视图，不删会话

## 安全

- API Key 使用 **AES-256-GCM** 加密存 `data/credentials.json`
- 桌面版主密钥由系统 DPAPI / Keychain（Electron safeStorage）保护；纯 Node 模式用本机 `.localkey` 兜底
- 界面只回显 `…尾号`，不返回完整 Key
- 服务只绑定 `127.0.0.1`
- 文件读写锁在会话工作区内；路径越界直接拒绝
- 高危动作逐次审批，授权可限定「本会话 / 总是」，设置里可撤销
- 发布包不包含 `data/`、`.env`、`credentials.json`

完整说明：[docs/security.md](docs/security.md)

## 原生壳（不用 Electron）

| 平台 | 实现 | 状态 |
|---|---|---|
| Windows | C# WinForms + WebView2，原生标题栏 | 已构建 |
| macOS | Python + WKWebView | 源码包 |
| Linux | Python + WebKitGTK | 源码包 |

```bash
pnpm package:native
# release/TriBotNative/TriBotShell.exe
```

macOS / Linux 需要各自平台编译与签名，仓库提供 `shell/tribot_shell.py` 与安装说明。详见 [docs/native-shell.md](docs/native-shell.md)。

## 测试与质量

```bash
pnpm test        # 165+ 单测：路由/沙箱/审批/凭证/压缩/工具/检查点
pnpm typecheck
```

关键设计：

- 所有 Bot 默认拥有全部工具（`["*","assign"]`），风险由沙箱与审批兜底
- 写文件前先 `read_file`，避免盲写覆盖
- 工具输出过长自动落盘，模型可用 `expand_output` 读回
- 同一工具重复调用会提醒换思路
- 输出截断自动续写，不会直接失败

## DSH 角色选择器

DSH 里装一个客户端插件后，输入框左侧会多一个 **「选择角色」** 胶囊，点开即可选：

```
[ 选择角色 ▾ ]
    → 总管 / 研究员 / 工程师 / 管家 / 审稿人 / 写手 / 团队
```

颜色、亮/暗外观和语言跟随 DSH 设置；选完自动插入 `/tribot 工程师 `，也保留 `#` 快捷键。源码：[`integrations/dsh-role-picker`](../integrations/dsh-role-picker/)。这是 DSH 客户端插件，不依赖 `SKILL.md` 的菜单。

## 在 ZCode / DSH 里使用 TriBot 的 Bot

TriBot 的七个条目（六个角色 + 团队模式）合并成了一个技能，源文件是仓库根目录的 [`SKILL.md`](../SKILL.md)。ZCode 和 DSH 共用同一份内容（同时写了 `when_to_use` 与 `whenToUse`）。

**ZCode**

```bash
mkdir -p ~/.zcode/skills/tribot && cp SKILL.md ~/.zcode/skills/tribot/SKILL.md
```

**DSH（DeepSeek Harness）**

```bash
mkdir -p ~/.dsh/skills/tribot && cp SKILL.md ~/.dsh/skills/tribot/SKILL.md
```

加载 `tribot` 后会先让你选角色：

```
1. 🧭 总管   2. 🔍 研究员   3. 🛠 工程师
4. ⏰ 管家   5. 🧪 审稿人   6. ✍️ 写手   7. 👥 团队
```

回复编号或名字即可；也可以直接说「用工程师」。技能只是指令，不含可执行代码或 API Key。
详见 [zcode-skills/README.md](zcode-skills/README.md) 和 [dsh-skills/README.md](dsh-skills/README.md)。

## License

MIT © 2026 Zhanjian Li。见 [LICENSE](LICENSE)。
