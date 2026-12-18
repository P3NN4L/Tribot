import path from 'node:path';
import { GRANT_KEYED_TOOLS, type AppSettings, type RiskLevel, type SandboxMode, type ToolGrant } from '@tribot/shared';
import { uid } from '../config.js';

// ===== 权限策略：沙箱分级 + 工具授权（一次 / 本会话 / 永久）=====

export const SANDBOX_LABEL: Record<SandboxMode, string> = {
  read_only: '只读',
  workspace: '工作区',
  full: '全权',
};

/** 只读类工具：任何沙箱都放行 */
const READ_TOOLS = new Set(['list_dir', 'read_file', 'list_skills', 'use_skill', 'web_search']);
/** 写文件类：工作区及以上放行（路径本身已被锁在 bot 工作区内） */
const WRITE_TOOLS = new Set(['write_file']);
/** 执行 / 外网类：高危，默认要问 */
const ACT_TOOLS = new Set(['run_command', 'http_fetch']);

/** 沙箱是否直接允许（不弹审批） */
export function sandboxAllows(sandbox: SandboxMode, tool: string, risk: RiskLevel): boolean {
  if (READ_TOOLS.has(tool)) return true;
  if (sandbox === 'read_only') return false;
  if (WRITE_TOOLS.has(tool)) return risk === 'low';
  if (sandbox === 'workspace') return false; // 命令/外网仍然逐次问
  // full：中危及以下自动放行，高危（白名单外命令、管道、eval）仍要问
  void ACT_TOOLS;
  return risk !== 'high';
}

/** 沙箱是否直接拒绝，返回拒绝原因 */
export function sandboxBlocks(sandbox: SandboxMode, tool: string): string | null {
  if (sandbox !== 'read_only') return null;
  if (READ_TOOLS.has(tool)) return null;
  return `沙箱为「只读」，${tool} 被拦下。到 设置 → 权限 调到「工作区」再试。`;
}

/** 简单分词：支持双引号/单引号包裹 */
export function tokenizeCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (const ch of cmd.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/** 这些工具的每一次操作都可能完全不同（点哪里、敲什么键），不接受「本会话 / 永久」授权 */
export const NEVER_GRANTABLE = new Set(['desktop']);

/** 授权指纹里带子维度的工具；旧数据（没有 key）对它们一律不再生效 */
const KEYED_TOOLS = new Set(GRANT_KEYED_TOOLS);

/**
 * 授权指纹：一份「本会话 / 永久」授权到底覆盖多大范围。
 * 粒度越粗，被滥用的面越大，所以：
 *  - run_command：程序 + 子命令/首个参数（`git status` 与 `git push` 是两份授权）
 *  - http_fetch：按主机名
 *  - mcp_call：按「server/工具」
 *  - 其它：就是工具名
 */
export function grantKey(tool: string, args?: Record<string, unknown>): string {
  if (tool === 'run_command') {
    const tokens = tokenizeCommand(String(args?.command ?? ''));
    if (tokens.length === 0) return 'run_command';
    const prog = path.basename(tokens[0]).replace(/\.(exe|cmd|bat|com)$/i, '').toLowerCase();
    const sub = tokens[1] !== undefined && tokens[1].length <= 60 ? ` ${tokens[1]}` : '';
    return `run_command ${prog}${sub}`;
  }
  if (tool === 'http_fetch') {
    try {
      return `http_fetch ${new URL(String(args?.url ?? '')).hostname}`;
    } catch {
      return 'http_fetch';
    }
  }
  // 同一个 server 上读写工具的能力天差地别，所以指纹细到工具
  if (tool === 'mcp_call') return `mcp_call ${String(args?.server ?? '')}/${String(args?.tool ?? '')}`;
  return tool;
}

/** 找到覆盖「该工具 + 该参数 + 该会话」的授权。高危操作永远不命中（每次都要人确认）。 */
export function grantMatches(
  grants: ToolGrant[] | undefined,
  tool: string,
  args: Record<string, unknown> | undefined,
  sessionId: string,
  risk: RiskLevel = 'low',
): ToolGrant | undefined {
  if (risk === 'high' || NEVER_GRANTABLE.has(tool)) return undefined;
  const key = grantKey(tool, args);
  return (grants ?? []).find((g) => {
    if (g.tool !== tool) return false;
    if (g.scope !== 'always' && g.sessionId !== sessionId) return false;
    return g.key === undefined ? !KEYED_TOOLS.has(tool) : g.key === key;
  });
}

/** 追加一条授权（幂等：同工具同指纹同会话不重复） */
export function withGrant(
  settings: AppSettings,
  input: { tool: string; key?: string; scope: 'session' | 'always'; sessionId?: string },
): AppSettings {
  const grants = settings.grants ?? [];
  const dup = grants.find(
    (g) => g.tool === input.tool && (g.key ?? '') === (input.key ?? '') && g.scope === input.scope
      && (input.scope === 'always' || g.sessionId === input.sessionId),
  );
  if (dup) return settings;
  const grant: ToolGrant = {
    id: uid(),
    tool: input.tool,
    key: input.key ?? grantKey(input.tool),
    scope: input.scope,
    sessionId: input.scope === 'session' ? input.sessionId : undefined,
    createdAt: new Date().toISOString(),
  };
  return { ...settings, grants: [...grants, grant] };
}

export function withoutGrant(settings: AppSettings, id: string): AppSettings {
  return { ...settings, grants: (settings.grants ?? []).filter((g) => g.id !== id) };
}

/** 清理某个会话删除后的会话级授权 */
export function dropSessionGrants(settings: AppSettings, sessionId: string): AppSettings {
  return { ...settings, grants: (settings.grants ?? []).filter((g) => g.sessionId !== sessionId) };
}
