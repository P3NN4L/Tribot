import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 调度器的控制流测试：模型调用整体打桩，只验证「何时触发、是否并发、如何登记」。
const runChatMock = vi.hoisted(() => vi.fn());
vi.mock('../src/engine/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/engine/index.js')>();
  return { ...actual, runChat: runChatMock };
});

import { DEFAULT_SETTINGS } from '@tribot/shared';
import type { EnvConfig } from '../src/config.js';
import { openDb, type Db } from '../src/db.js';
import { seedBots } from '../src/bots/seed.js';
import type { ModelRegistry } from '../src/llm/registry.js';
import type { Routine } from '@tribot/shared';
import {
  RoutineScheduler, createRoutineWithSession, shouldDeferRoutine, validateCron, type SchedulerCallbacks,
} from '../src/routines/scheduler.js';
import type { EngineContext } from '../src/engine/index.js';

describe('Routine 低谷调度', () => {
  it('低谷专属任务在高峰延后，低谷执行', () => {
    expect(shouldDeferRoutine({ offpeakOnly: true }, 'peak')).toBe(true);
    expect(shouldDeferRoutine({ offpeakOnly: true }, 'offpeak')).toBe(false);
  });

  it('普通任务不受时段影响', () => {
    expect(shouldDeferRoutine({ offpeakOnly: false }, 'peak')).toBe(false);
    expect(shouldDeferRoutine({}, 'peak')).toBe(false);
  });

  it('cron 校验', () => {
    expect(validateCron('0 9 * * 1-5')).toBe(true);
    expect(validateCron('不是 cron')).toBe(false);
  });
});

describe('RoutineScheduler 运行控制', () => {
  let tmp: string;
  let db: Db;
  let ctx: EngineContext;
  let botId: string;
  const done = (content: string) => ({ id: 'm1', sessionId: 's', role: 'assistant' as const, botId, botName: 'b', content, createdAt: '' });

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tribot-routine-'));
    db = openDb(tmp);
    seedBots(db);
    botId = (db.prepare('SELECT id FROM bots LIMIT 1').get() as { id: string }).id;
    const env = { root: tmp, dataDir: tmp, port: 1, packaged: false, keys: {} } as EnvConfig;
    ctx = { db, env, registry: {} as ModelRegistry, getSettings: () => DEFAULT_SETTINGS };
  });
  afterAll(() => {
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  // 注意用块体：beforeEach 若直接返回 mock（箭头函数隐式返回），测试框架会把它当成「用例后的清理回调」再调用一次
  beforeEach(() => {
    runChatMock.mockReset();
  });

  const makeRoutine = (name: string) => createRoutineWithSession(db, { name, schedule: '0 9 * * *', botId, prompt: '巡检一下' });

  it('新建的例程不会把今天已经过去的触发时间当成「错过」来补跑', () => {
    const r = makeRoutine('新例程');
    expect(r.enabled).toBe(true);
    expect(r.offpeakOnly).toBe(false);
    const age = Date.now() - new Date(r.lastRunAt!).getTime();
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(60_000); // last_run_at 就是「现在」
  });

  it('按无人值守运行：带取消信号、unattended=true，结束后释放登记', async () => {
    const r = makeRoutine('登记');
    const calls: Array<{ signal: AbortSignal | null; r: Routine }> = [];
    const releases: AbortSignal[] = [];
    runChatMock.mockImplementation(async (_c: unknown, opts: { unattended?: boolean; signal?: AbortSignal }) => {
      expect(opts.unattended).toBe(true);
      expect(opts.signal).toBeTruthy();
      return done('巡检完成');
    });
    const cbs: SchedulerCallbacks = {
      beginRun: (routine) => { const s = new AbortController().signal; calls.push({ signal: s, r: routine }); return s; },
      endRun: (_routine, signal) => { releases.push(signal); },
    };
    const scheduler = new RoutineScheduler(ctx, cbs);
    const res = await scheduler.runOnce(r.id);
    expect(res.status).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0].r.id).toBe(r.id);
    expect(releases).toEqual([calls[0].signal]);
  });

  it('会话正被用户占用（beginRun 返回 null）→ 跳过，不调用模型', async () => {
    const r = makeRoutine('占用');
    const scheduler = new RoutineScheduler(ctx, { beginRun: () => null, endRun: vi.fn() });
    const res = await scheduler.runOnce(r.id);
    expect(res.status).toBe('error');
    expect(res.summary).toContain('正在被使用');
    expect(runChatMock).not.toHaveBeenCalled();
  });

  it('同一例程不并发：第一次还没跑完时，第二次「立即运行」被拒', async () => {
    const r = makeRoutine('并发');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    runChatMock.mockImplementation(async () => { await gate; return done('ok'); });
    const scheduler = new RoutineScheduler(ctx, {});
    const first = scheduler.runOnce(r.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await scheduler.runOnce(r.id);
    expect(second.status).toBe('error');
    expect(second.summary).toContain('正在运行中');
    expect(runChatMock).toHaveBeenCalledTimes(1);
    release();
    expect((await first).status).toBe('ok');
  });

  it('被停止的例程记为失败而不是成功', async () => {
    const r = makeRoutine('停止');
    runChatMock.mockResolvedValue({ ...done('（已停止）'), routeReason: '已停止' });
    const res = await new RoutineScheduler(ctx, {}).runOnce(r.id);
    expect(res.status).toBe('error');
  });

  it('启动时把上次崩溃留下的「运行中」状态收尾', async () => {
    const r = makeRoutine('崩溃');
    db.prepare("UPDATE routines SET last_status = 'running' WHERE id = ?").run(r.id);
    const scheduler = new RoutineScheduler(ctx, {});
    scheduler.start(1_000_000);
    scheduler.stop();
    const row = db.prepare('SELECT last_status FROM routines WHERE id = ?').get(r.id) as { last_status: string };
    expect(row.last_status).toBe('error');
  });
});
