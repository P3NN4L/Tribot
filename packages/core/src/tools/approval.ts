import type { AppSettings, Approval, ApprovalScope, RiskLevel, StreamEvent } from '@tribot/shared';
import type { Db } from '../db.js';
import { nowIso, uid } from '../config.js';
import { NEVER_GRANTABLE, SANDBOX_LABEL, grantKey, grantMatches, sandboxAllows, sandboxBlocks, withGrant } from './policy.js';

// ===== 审批门 =====
// 优先级：沙箱拒绝 > 已有授权 > 沙箱放行 > 审批模式（ask_first / auto）> 无人值守直接拒绝 > 问用户
// 用户批准时可选择作用域：仅本次 / 本会话 / 永久（后两者写入 settings.grants）。
// 高危操作不接受「本会话 / 永久」：每次都要人确认。

export type Decision = 'approved' | 'denied' | 'timeout';

export interface ApprovalDeps {
  getSettings: () => AppSettings;
  saveSettings?: (settings: AppSettings) => void;
}

/** 全局审批路由表：server 的 HTTP 决定 → 正在等待的 chat 运行 */
const approvalHub: Map<string, (d: Decision, scope?: ApprovalScope) => void> =
  ((globalThis as any).__tribotApprovalHub ??= new Map());

/** 从外部（HTTP/API）决定一个挂起的审批。返回是否有等待者。 */
export function resolveApproval(id: string, decision: 'approved' | 'denied', scope: ApprovalScope = 'once'): boolean {
  const fn = approvalHub.get(id);
  if (!fn) return false;
  approvalHub.delete(id);
  fn(decision, scope);
  return true;
}

interface PendingEntry {
  resolve: (d: Decision, scope?: ApprovalScope) => void;
  timer: NodeJS.Timeout;
}

export class ApprovalService {
  private pending = new Map<string, PendingEntry>();
  /** 本次 run 里已经被拒绝过的「工具 + 参数」：不再反复弹窗 */
  private deniedThisRun = new Set<string>();

  constructor(
    private db: Db,
    private deps: ApprovalDeps,
    private emit: (e: StreamEvent) => void,
    private timeoutMs = 10 * 60_000,
    /** 无人值守（定时例程）：没人会来点批准，需要确认的操作直接拒绝而不是空等 */
    private unattended = false,
  ) {}

  /** 返回 approved / denied / timeout / aborted */
  async request(input: {
    sessionId: string;
    botName: string;
    tool: string;
    args: Record<string, unknown>;
    risk: RiskLevel;
    reason: string;
    /** R5：用户点「停止」/ 连接断开时，审批等待必须能被打断 */
    signal?: AbortSignal;
  }): Promise<Decision> {
    const settings = this.deps.getSettings();
    const blocked = sandboxBlocks(settings.sandbox, input.tool);
    const grant = grantMatches(settings.grants, input.tool, input.args, input.sessionId, input.risk);
    const sandboxPass = !blocked && sandboxAllows(settings.sandbox, input.tool, input.risk);
    const fingerprint = `${input.tool}:${JSON.stringify(input.args ?? {})}`;

    let decision: Decision | null = null;
    let note = '';
    if (blocked) {
      decision = 'denied';
      note = blocked;
    } else if (grant) {
      decision = 'approved';
      note = `已有${grant.scope === 'always' ? '永久' : '本会话'}授权（${grant.key ?? grant.tool}）`;
    } else if (sandboxPass) {
      decision = 'approved';
      note = `沙箱「${SANDBOX_LABEL[settings.sandbox]}」放行`;
    } else if (settings.approval === 'auto') {
      decision = input.risk === 'high' ? 'denied' : 'approved';
      note = input.risk === 'high' ? '自动模式：高危直接拒绝' : '自动模式放行';
    } else if (this.deniedThisRun.has(fingerprint)) {
      decision = 'denied';
      note = '本轮已拒绝过同样的操作，不再重复询问';
    } else if (this.unattended) {
      decision = 'denied';
      note = '无人值守：需要确认的操作不会等待，直接拒绝';
    }

    const id = uid();
    this.db.prepare(
      'INSERT INTO approvals(id, session_id, bot_name, tool, args, risk, reason, status, created_at, decided_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(
      id, input.sessionId, input.botName, input.tool, JSON.stringify(input.args), input.risk,
      blocked ? `${input.reason}（${blocked}）` : input.reason,
      decision ?? 'pending', nowIso(), decision ? nowIso() : null,
    );

    if (decision) {
      if (note) this.emit({ type: 'tool_result', callId: `policy_${id}`, ok: decision === 'approved', preview: `权限：${note}` });
      return decision;
    }

    const approval: Approval = { ...input, id, status: 'pending', createdAt: nowIso() };
    this.emit({ type: 'approval_request', approval });

    // R5：已取消就不再等
    if (input.signal?.aborted) {
      try { this.mark(id, 'denied'); } catch { /* 库已关闭 */ }
      return 'denied';
    }

    return new Promise<Decision>((resolve) => {
      const cleanup = () => {
        approvalHub.delete(id);
        clearTimeout(timer);
        this.pending.delete(id);
        input.signal?.removeEventListener('abort', onAbort);
      };
      const settle = (d: Decision, scope?: ApprovalScope) => {
        cleanup();
        try { this.mark(id, d); } catch { /* 库已关闭 */ }
        if (d === 'denied' || d === 'timeout') this.deniedThisRun.add(fingerprint);
        // 高危操作只认「仅本次」：不写入会话/永久授权（见 grantMatches 的同一条规则）
        const grantable = input.risk !== 'high' && !NEVER_GRANTABLE.has(input.tool);
        if (d === 'approved' && grantable && scope && scope !== 'once') {
          this.grant(input.tool, grantKey(input.tool, input.args), scope, input.sessionId);
        }
        resolve(d);
      };
      const onAbort = () => {
        cleanup();
        try { this.mark(id, 'denied'); } catch { /* 库已关闭 */ }
        resolve('denied');
      };
      const timer = setTimeout(() => {
        approvalHub.delete(id);
        this.pending.delete(id);
        input.signal?.removeEventListener('abort', onAbort);
        try { this.mark(id, 'timeout'); } catch { /* 库已关闭 */ }
        resolve('timeout');
      }, this.timeoutMs);
      input.signal?.addEventListener('abort', onAbort, { once: true });
      approvalHub.set(id, settle);
      this.pending.set(id, { resolve: settle, timer });
    });
  }

  /** 写入授权（本会话 / 永久）并落库 */
  grant(tool: string, key: string, scope: 'session' | 'always', sessionId: string): void {
    try {
      const next = withGrant(this.deps.getSettings(), { tool, key, scope, sessionId });
      this.deps.saveSettings?.(next);
    } catch {
      // 授权写入失败不影响本次放行
    }
  }

  decide(id: string, decision: 'approved' | 'denied', scope: ApprovalScope = 'once'): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    entry.resolve(decision, scope);
    return true;
  }

  private mark(id: string, status: Approval['status']) {
    this.db.prepare('UPDATE approvals SET status = ?, decided_at = ? WHERE id = ?').run(status, nowIso(), id);
  }

  listPending(): Approval[] {
    const rows = this.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 50")
      .all() as any[];
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      botName: r.bot_name,
      tool: r.tool,
      args: JSON.parse(r.args),
      risk: r.risk,
      reason: r.reason,
      status: r.status,
      createdAt: r.created_at,
    }));
  }
}
