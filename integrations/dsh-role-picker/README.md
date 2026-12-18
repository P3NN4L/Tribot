# DSH TriBot Role Picker

DSH 输入框左侧的角色选择器：点一下 **「选择角色」**，在菜单里选，自动插入 `/tribot 工程师 `。颜色、亮/暗外观和语言都跟随 DSH 设置。

## 效果

DSH 输入框左侧会出现一个小胶囊，**不显示 TriBot 字样**：

```
[ 选择角色 ▾ ]
```

点开：

```
🧭 总管      拆解、分派、合并、验收
🔍 研究员    检索、来源分级、交叉验证
🛠 工程师    读改文件、跑命令、验证
⏰ 管家      巡检、阈值判级、异常简报
🧪 审稿人    对抗审查
✍️ 写手      专业写作：文档 / 文案 / 报告
👥 团队      总管 → 专家 → 审稿人；自动建工作流
```

选中后草稿变成：

```
/tribot 工程师 
```

发送后 DSH 加载 `tribot` 技能，按工程师协议执行；技能会在回复顶部显示当前角色。

选 **团队**（或在总管角色下给出 ≥3 步、或有可并行步骤的任务）时，TriBot 会自动把步骤表编译成一次 DSH 原生的 `workflow` 调用：对话里出现可展开的工作流节点（阶段 → 子代理），子代理并行执行、审稿人最后验收，总管的上下文里只落一个最终结果。不需要你说「工作流」；宿主没有 `workflow` 工具时退回逐步执行。

`#` 仍然保留为快捷键：输入 `#` 也会弹出角色菜单，用的是与胶囊同一份角色清单，选完同样记住角色。

胶囊上的角色只反映**草稿里真实存在**的 `/tribot <角色>` 前缀。草稿里没有前缀时（比如刚开的新会话），胶囊显示「选择角色」，上次选的角色只作弱化提示：

```
[ 选择角色（上次：工程师） ▾ ]
```

这时直接发送，消息里不带角色、技能不会加载；点开胶囊选一个（或把开关从关拨到开）才会把 `/tribot <角色> ` 填进输入框。

## 安装

前提：DSH 已安装并可正常使用 `inputTriggers` 服务（当前 DSH 内置）。

```powershell
$profile = "$env:USERPROFILE\.dsh\profiles\desktop"
# 1. 链接本插件（<仓库路径> 换成本机 Tribot 仓库的位置，路径用正斜杠）
pnpm --dir $profile add "dsh-tribot-team=link:<仓库路径>/integrations/dsh-role-picker"
# 2. 把 dsh-tribot-team 加进 dsh.profile.bundles
#    编辑 $profile\package.json，在 dsh.profile.bundles 末尾加一行
```

`package.json` 示例：

```json
{
  "dependencies": {
    "dsh-tribot-team": "link:<仓库路径>/integrations/dsh-role-picker"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "...",
        "dsh-tribot-team"
      ]
    }
  }
}
```

然后重启 DSH（或重新加载 profile）。

## 构建

```bash
cd integrations/dsh-role-picker
node build.mjs
```

在包目录里 `npm run build` 等价；构建会把 `dsh.plugin.json` 的版本号同步成 `package.json` 的。

产物：

- `lib/index.js` — host 半：把随包的 `SKILL.md` 注册成 `/tribot` 技能（技能服务不可用时只告警，不影响插件加载）
- `lib/client.js` — client 半：在输入框左侧挂「选择角色」胶囊和开关，并注册 `#` 输入触发源

## 自检

```bash
node check.mjs
```

零依赖、不启动 DSH。查两处「写错了不报错、只是悄悄不生效」的地方：宿主半是否真的把 `tribot` 技能注册了进去（按 cordis 的规则模拟上下文），以及 `SKILL.md` 第 8 节的工作流骨架能否编译并在钩子上跑通。CI 会跑它。

## 说明

- 这是 **DSH 客户端插件**，不是 `SKILL.md`；`SKILL.md` 本身不能画输入框菜单。
- 不包含 API Key 或 RPC；开关状态和上次选的角色只记在浏览器 `localStorage`（开关按会话记忆）。
- 注册 `#` 触发源，并在输入框左侧挂胶囊，不改动 `@` 文件引用；host 半注册的 `tribot` 技能会出现在 `/` 技能菜单里。
- 选择后插入 `/tribot <角色>`，角色名在消息里可见。
- 胶囊旁有一个**小开关**，状态**按会话记忆**：在某个会话关闭只隐藏那边的选角 UI 并停用那边的 `#` 触发，其他会话不受影响；新会话默认开启。插件本体常驻，始终出现在插件列表。关闭**不改变当前对话的角色**，也不会往草稿里填任何东西；要退出角色，需手动发一条带停用标记 `[TriBot 角色已停用]` 的消息（见 `SKILL.md` 的停用协议）。开关从关拨到开时，如果上次选过角色且草稿还没以 `/tribot` 开头，会把该角色填进草稿（不自动发送）。
