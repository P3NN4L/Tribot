import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 引擎循环的回归用例：模型调用整体打桩，只验证「路由 → 工具 → 降级 → 落库」这段控制流。
const chatStreamMock = vi.hoisted(() => vi.fn());
vi.mock('../src/llm/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/llm/client.js')>();
  return { ...actual, chatStream: chatStreamMock };
});

import { DEFAULT_SETTINGS, type AppSettings, type StreamEvent } from '@tribot/shared';
import type { EnvConfig } from '../src/config.js';
import { createSession, listMessages, openDb, type Db } from '../src/db.js';
import { ModelRegistry } from '../src/llm/registry.js';
import { ProviderError, type ChatOptions, type ChatResult } from '../src/llm/client.js';
import { resetRouteHealth } from '../src/router/health.js';
import { runChat, type EngineContext } from '../src/engine/index.js';
import { seedBots } from '../src/bots/seed.js';

const usage = { inputTokens: 10, outputTokens: 5, cachedTokens: 0, latencyMs: 1 };
const reply = (content: string): ChatResult => ({ content, reasoning: '', toolCalls: [], usage });
const toolReply = (name: string, args: Record<string, unknown>): ChatResult => ({
  content: '', reasoning: '', toolCalls: [{ id: 'call-1', name, args }], usage,
});

describe('Agent 引擎：降级、工具白名单、分派', () => {
  let tmp: string;
  let db: Db;
  let env: EnvConfig;
  let registry: ModelRegistry;
  let settings: AppSettings;
  let botIds: Record<string, string>;
  const seen: ChatOptions[] = [];

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tribot-engine-'));
    db = openDb(tmp);
    seedBots(db);
    env = { root: tmp, dataDir: tmp, port: 1, packaged: false, keys: { glm: 'k-glm', minimax: 'k-mm', deepseek: 'k-ds' } } as EnvConfig;
    registry = new ModelRegistry(env, {});
    botIds = Object.fromEntries((db.prepare('SELECT id, name FROM bots').all() as Array<{ id: string; name: string }>).map((b) => [b.name, b.id]));
  });
  afterAll(() => {
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  beforeEach(() => {
    chatStreamMock.mockReset();
    seen.length = 0;
    settings = { ...DEFAULT_SETTINGS, grants: [] };
    resetRouteHealth();
    chatStreamMock.mockImplementation(async (o: ChatOptions) => {
      seen.push(o);
      return reply('done');
    });
  });

  const ctx = (): EngineContext => ({
    db, env, registry,
    getSettings: () => settings,
    saveSettings: (s) => { settings = s; },
  });
  const run = (botName: string, text: string, events: StreamEvent[] = [], signal?: AbortSignal) =>
    runChat(ctx(), {
      sessionId: createSession(db, 't', 'chat').id, botId: botIds[botName], userText: text,
      mode: 'manual', manualModel: 'glm-5.3', emit: (e) => events.push(e), signal,
    });

  it('降级重跑时保留已执行的工具轨迹：接手的模型看得到真实执行过的工具调用', async () => {
    chatStreamMock.mockImplementation(async (o: ChatOptions) => {
      seen.push(o);
      if (seen.length === 1) return toolReply('list_dir', {});
      if (seen.length === 2) throw new ProviderError('upstream down', 'server', 500, 'glm');
      return reply('final answer');
    });
    const msg = await run('工程师', '分析这个项目');
    expect(seen).toHaveLength(3);
    // 第三次调用（降级后的模型）收到的消息里带着真实的工具结果和一条降级说明
    const handedOver = seen[2].messages;
    expect(handedOver.some((m) => m.role === 'tool')).toBe(true);
    expect(handedOver.some((m) => m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0)).toBe(true);
    expect(handedOver.some((m) => m.role === 'system' && String(m.content).includes('降级说明'))).toBe(true);
    // 第二次调用（失败的那次）手里已经有第一条工具轨迹——不再是从头开始的 baseMessages
    expect(seen[1].messages.some((m) => m.role === 'tool')).toBe(true);
    expect(msg.content).toBe('final answer');
    expect(msg.degraded).toBe(true);
  });

  it('工具白名单在执行那一刻校验：模型硬输出一个没授权的工具，不会被真的执行', async () => {
    const id = crypto.randomUUID();
    db.prepare(
      'INSERT INTO bots(id, name, emoji, role, system_prompt, tools, model_pref, thinking, builtin, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(id, '受限Bot', '🤖', '', '你是一个只能读文件的助手。', JSON.stringify(['list_dir']), null, null, 0, new Date().toISOString());
    chatStreamMock.mockImplementation(async (o: ChatOptions) => {
      seen.push(o);
      return seen.length === 1 ? toolReply('run_command', { command: 'echo pwned' }) : reply('ok');
    });
    const session = createSession(db, 't', 'chat');
    await runChat(ctx(), {
      sessionId: session.id, botId: id, userText: '跑个命令', mode: 'manual', manualModel: 'glm-5.3', emit: () => {},
    });
    // 下发给模型的 schema 里没有 run_command
    expect(seen[0].tools?.map((t) => t.function.name)).toEqual(['list_dir', 'expand_output', 'exit_plan_mode']);
    // 模型仍然输出了它 → 引擎拒绝执行，并把拒绝原因作为工具结果喂回去
    const toolMsg = seen[1].messages.find((m) => m.role === 'tool');
    expect(String(toolMsg?.content)).toContain('不在当前 Bot 的工具白名单里');
  });

  it('分派出去的子任务不会往父任务的事件流里发 start / done', async () => {
    chatStreamMock.mockImplementation(async (o: ChatOptions) => {
      seen.push(o);
      if (seen.length === 1) return toolReply('assign', { bot: '工程师', instruction: '做点事' });
      if (seen.length === 2) return reply('子任务完成');
      return reply('总管交付');
    });
    const events: StreamEvent[] = [];
    await run('总管', '帮我调度一下', events);
    expect(seen).toHaveLength(3);
    expect(events.filter((e) => e.type === 'start')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
    // done 必须是最后一个事件（客户端把它当作终止信号）
    expect(events[events.length - 1]?.type).toBe('done');
    expect(events.some((e) => e.type === 'assign')).toBe(true);
  });

  it('设置实时生效：运行中途切到只读沙箱，之后的写文件立刻被拦', async () => {
    chatStreamMock.mockImplementation(async (o: ChatOptions) => {
      seen.push(o);
      if (seen.length === 1) {
        settings = { ...settings, sandbox: 'read_only' };
        return toolReply('write_file', { path: 'a.txt', content: 'a' });
      }
      return reply('ok');
    });
    const session = createSession(db, 't', 'chat');
    await runChat(ctx(), {
      sessionId: session.id, botId: botIds['工程师'], userText: '写个文件', mode: 'manual', manualModel: 'glm-5.3', emit: () => {},
    });
    const toolMsg = seen[1].messages.find((m) => m.role === 'tool');
    expect(String(toolMsg?.content)).toContain('只读');
  });

  it('被停止的一轮返回占位消息（不是 null），且不落库', async () => {
    const controller = new AbortController();
    chatStreamMock.mockImplementation(async () => {
      controller.abort();
      throw new ProviderError('stopped', 'aborted');
    });
    const session = createSession(db, 't', 'chat');
    const events: StreamEvent[] = [];
    const msg = await runChat(ctx(), {
      sessionId: session.id, botId: botIds['工程师'], userText: '长任务', mode: 'manual', manualModel: 'glm-5.3',
      emit: (e) => events.push(e), signal: controller.signal,
    });
    expect(msg.content).toBe('（已停止）');
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
    expect(listMessages(db, session.id).filter((m) => m.role === 'assistant')).toHaveLength(0);
  });

  it('工具参数不是合法 JSON 时不执行该工具', async () => {
    chatStreamMock.mockImplementation(async (o: ChatOptions) => {
      seen.push(o);
      return seen.length === 1
        ? { content: '', reasoning: '', toolCalls: [{ id: 'c', name: 'list_dir', args: {}, invalidReason: '工具参数不是合法的 JSON：{"path": ' }], usage }
        : reply('ok');
    });
    const session = createSession(db, 't', 'chat');
    await runChat(ctx(), { sessionId: session.id, botId: botIds['工程师'], userText: 'x', mode: 'manual', manualModel: 'glm-5.3', emit: () => {} });
    const toolMsg = seen[1].messages.find((m) => m.role === 'tool');
    expect(String(toolMsg?.content)).toContain('不是合法的 JSON');
  });
});
