import { CronExpressionParser } from 'cron-parser';
import type { Routine } from '@tribot/shared';
import { rowToRoutine, createSession } from '../db.js';
import type { Db } from '../db.js';
import { deepseekPeriod } from '../quota/clock.js';
import { runChat, type EngineContext } from '../engine/index.js';

// ===== Routine：定时任务（cron 五段，本地时区），后台静默执行 + 通知 =====

/** 低谷专属任务在高峰时段延后执行（不消耗 lastRun，下一个 tick 再判断） */
export function shouldDeferRoutine(routine: Pick<Routine, 'offpeakOnly'>, period: 'peak' | 'offpeak'): boolean {
  return !!routine.offpeakOnly && period === 'peak';
}

export function validateCron(expr: string): boolean {
  try {
    CronExpressionParser.parse(expr, { tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
    return true;
  } catch {
    return false;
  }
}

function prevFireTime(expr: string, now: Date): Date | null {
  try {
    const iter = CronExpressionParser.parse(expr, {
      currentDate: now,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    return iter.prev().toDate();
  } catch {
    return null;
  }
}

export interface SchedulerCallbacks {
  onRunStart?: (r: Routine) => void;
  onRunEnd?: (r: Routine, status: 'ok' | 'error', summary: string) => void;
  /**
   * 例程要占用某个会话之前先向 server 登记（和用户对话共用同一张「正在运行」表）：
   * 返回这次运行的取消信号；返回 null 表示该会话正被用户占用，本次跳过。
   * 有了它，「停止」对例程生效，「同会话不并发」对例程也成立。
   */
  beginRun?: (r: Routine) => AbortSignal | null;
  /** 运行结束（无论成败）后释放登记 */
  endRun?: (r: Routine, signal: AbortSignal) => void;
}

export class RoutineScheduler {
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  /** 正在运行的例程：同一例程不并发（定时触发 / 手动运行 / 连点两下都走这里） */
  private runningIds = new Set<string>();

  constructor(
    private ctx: EngineContext,
    private cbs: SchedulerCallbacks = {},
  ) {}

  start(intervalMs = 30_000): void {
    this.stop();
    // 上次崩溃 / 被强杀时留在「运行中」的状态收个尾，否则界面上永远显示在跑
    try {
      this.ctx.db.prepare("UPDATE routines SET last_status = 'error' WHERE last_status = 'running'").run();
      // 遗留的待审批也没有等待者了：标成已拒绝，不让审批面板里挂着永远点不动的卡片
      this.ctx.db.prepare("UPDATE approvals SET status = 'denied', decided_at = ? WHERE status = 'pending'").run(new Date().toISOString());
    } catch {
      /* 老库没有这些列时忽略 */
    }
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = new Date();
      const routines = (this.ctx.db.prepare('SELECT * FROM routines WHERE enabled = 1').all() as any[]).map(rowToRoutine);
      for (const r of routines) {
        if (shouldDeferRoutine(r, deepseekPeriod())) continue;
        const prev = prevFireTime(r.schedule, now);
        if (!prev) continue;
        const lastRun = r.lastRunAt ? new Date(r.lastRunAt).getTime() : 0;
        if (prev.getTime() <= lastRun) continue;
        // 各例程并发、互不阻塞。以前是顺序 await：一个例程卡住（比如空等审批），
        // 后面所有例程都跟着顺延。runOnce 在第一个 await 之前就会写入 last_run_at，不会被下一个 tick 重复触发。
        void this.runOnce(r.id).catch(() => { /* runOnce 自己记录状态 */ });
      }
    } finally {
      this.ticking = false;
    }
  }

  /** 立即执行一次（手动触发 / 定时触发共用） */
  async runOnce(routineId: string): Promise<{ status: 'ok' | 'error'; summary: string }> {
    const db = this.ctx.db;
    const row = db.prepare('SELECT * FROM routines WHERE id = ?').get(routineId) as any;
    if (!row) return { status: 'error', summary: 'routine 不存在' };
    const r = rowToRoutine(row);
    if (this.runningIds.has(r.id)) return { status: 'error', summary: '这个例程正在运行中，请等它结束' };

    // 对应会话被删过（比如用户清空了会话）：补一个，免得往不存在的会话里写
    if (!db.prepare('SELECT id FROM sessions WHERE id = ?').get(r.sessionId)) ensureRoutineSession(db, r.id);

    this.runningIds.add(r.id);
    let signal: AbortSignal | null = null;
    try {
      signal = this.cbs.beginRun?.(r) ?? null;
    } catch {
      signal = null;
    }
    if (signal === null && this.cbs.beginRun) {
      this.runningIds.delete(r.id);
      return { status: 'error', summary: '例程对应的会话正在被使用（可能你正在和它对话），本次跳过' };
    }

    let status: 'ok' | 'error' = 'ok';
    let summary = '';
    try {
      db.prepare('UPDATE routines SET last_run_at = ?, last_status = ? WHERE id = ?').run(new Date().toISOString(), 'running', r.id);
      this.cbs.onRunStart?.(r);
      const message = await runChat(this.ctx, {
        sessionId: r.sessionId,
        botId: r.botId,
        userText: r.prompt,
        emit: () => {}, // 后台静默：不推流，结果落会话 + 通知
        signal: signal ?? undefined,
        // 无人值守：需要确认的操作直接拒绝。以前沿用交互设置，例程遇到命令会挂在那里等 10 分钟。
        unattended: true,
      });
      summary = message.content.slice(0, 500);
      status = ['执行失败', '无可用模型', '已停止'].includes(String(message.routeReason)) ? 'error' : 'ok';
    } catch (e: any) {
      status = 'error';
      summary = String(e?.message ?? e).slice(0, 500);
    } finally {
      this.runningIds.delete(r.id);
      if (signal) this.cbs.endRun?.(r, signal);
    }
    db.prepare('UPDATE routines SET last_status = ? WHERE id = ?').run(status, r.id);
    db.prepare('INSERT INTO routine_runs(routine_id, ts, status, summary) VALUES(?,?,?,?)').run(
      r.id, new Date().toISOString(), status, summary,
    );
    this.cbs.onRunEnd?.(r, status, summary);
    return { status, summary };
  }
}

export function createRoutineWithSession(
  db: Db,
  input: { name: string; schedule: string; botId: string; prompt: string; offpeakOnly?: boolean },
): Routine {
  const session = createSession(db, `⏰ ${input.name}`, 'chat');
  const id = crypto.randomUUID();
  // last_run_at 记为「现在」：否则新建一个每天 9 点的例程，如果现在已过 9 点，
  // 下一个 tick 会把今天这次当成「错过的触发」立刻补跑一遍（界面上只提示了「已创建」）。
  db.prepare(
    'INSERT INTO routines(id, name, schedule, bot_id, prompt, session_id, enabled, offpeak_only, last_run_at) VALUES(?,?,?,?,?,?,1,?,?)',
  ).run(id, input.name, input.schedule, input.botId, input.prompt, session.id, input.offpeakOnly ? 1 : 0, new Date().toISOString());
  return rowToRoutine(db.prepare('SELECT * FROM routines WHERE id = ?').get(id) as any);
}

export function ensureRoutineSession(db: Db, routineId: string): void {
  const row = db.prepare('SELECT session_id FROM routines WHERE id = ?').get(routineId) as any;
  if (!row) return;
  const exists = db.prepare('SELECT id FROM sessions WHERE id = ?').get(row.session_id);
  if (!exists) {
    const s = createSession(db, '⏰ Routine', 'chat');
    db.prepare('UPDATE routines SET session_id = ? WHERE id = ?').run(s.id, routineId);
  }
}
