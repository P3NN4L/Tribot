# TriBot 角色预设（层 2：系统级角色）

把六个 TriBot 角色（总管 / 研究员 / 工程师 / 管家 / 审稿人 / 写手）做成 DSH 原生 **agentPreset**：子代理启动时系统提示**天生就是该角色**（不靠消息注入），并可按角色配置工具边界。团队模式是总管编排专家的流程，不单独设预设。

## 这是什么

| 文件 | 作用 |
|---|---|
| `presets.yml` | 6 份 agentPreset 声明（复制进 profile 的 cordis.patch.yml）+ 子代理预设白名单的写法说明（需手动写入 subagent 条目，不能直接粘贴） |
| `INSTALL.md` | 一步步安装 / 验证 / 回滚 |

每个预设 = `@deepseek-ai/dsh-agent-preset`（id: tribot-<角色>）+ 插件列表。`presets.yml` 里每个预设的插件列表都只有一项：

- `dsh-tribot-team`（本仓库的 npm 包）→ host 半为该 preset 的 agent 注册完整 `/tribot` 技能（分派卡里点名角色即按该角色契约交付）

`@deepseek-ai/dsh-agent-instructions`（工作区指令加载）**不在**这份插件列表里：preset 子代理是否还会加载 AGENTS.md 这类工作区指令，取决于 DSH 对预设的组合方式，本仓库没有验证过。

## 委派时的选择

子代理工具配置 `allowedAgentPresets` 后，模型委派时可传：

```
agent_preset: tribot-engineer
```

子代理启动即以工程师人格 + 工程师输出契约工作。

## 已知取舍

- **preset 只支持进程内 spawn**（fork 拒绝 agentPreset）→ preset 子代理首轮冷启动（全新前缀全价）；作为交换获得系统级人格
- **不要在委派时传 provider/model 覆盖**——换路由会让缓存/前缀行为劣化
- 与 skill 条目（P3NN4L/Tribot）不冲突；同名技能若重复安装以先发现者为准

## 安装

见 [INSTALL.md](INSTALL.md)。全程可回滚（安装前备份 + 一条命令还原）。
