# 安装 / 验证 / 回滚

## 前提

- `dsh-tribot-team` 已安装到 profile（依赖已在 package.json）
- 本目录 `presets.yml` 中的 6 份预设声明

## 安装步骤

### 0. 备份 profile patch

```powershell
Copy-Item "$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml" "$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml.bak-presets"
```

回滚时用这份备份一条命令还原（见下文）。

### 1. 把 6 份预设声明复制进 profile patch

打开 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`，
把 `presets.yml` 的全部内容粘贴到文件末尾。

### 2. 给子代理工具加预设白名单

在同一文件里找到 subagent 工具的条目（`id` 含 `subagent`），
在其 `config` 里加入：

```yaml
allowedAgentPresets:
  - tribot-dispatcher
  - tribot-researcher
  - tribot-engineer
  - tribot-steward
  - tribot-reviewer
  - tribot-writer
```

> 先跑一次 `dsh --dump-config`（或在 Web 设置页看 subagent 条目的实际 id），
> 覆盖条目的 id 必须与组合中的完全一致。

### 3. 重启 DSH

## 验证

1. 新会话里让模型委派一个任务，观察子代理是否以对应角色工作
2. `dsh --dump-config`（只读）确认 6 份预设出现在组合树里
3. 插件管理页确认 `dsh-tribot-team` 已启用、无报错

## 回滚

安装前做过备份（步骤 0）：一条命令还原整个 patch 文件，再重启 DSH。

```powershell
Copy-Item "$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml.bak-presets" "$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml" -Force
```

没有备份就手动移除，再重启 DSH：打开 `cordis.patch.yml`，删掉粘贴进去的 6 份预设声明（`id` 为 `preset-tribot-*` 的条目），并把 subagent 工具条目里的 `allowedAgentPresets` 恢复成安装前的样子。

两种方式都只动预设，`dsh-tribot-team` 依赖与插件本体保留：角色胶囊和 `/tribot` 技能不受影响。

## 已知取舍

- preset 子代理走进程内 spawn：首轮冷启动（全新前缀全价），换来**系统级角色人格**
- fork 委派不接纳 preset——需要继承父上下文时用普通 spawn + 分派卡角色卡
