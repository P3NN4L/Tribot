import type {
  AppSettings, Bot, ChatMessage, ModelInfo, ProviderId, RoutingMode, StreamEvent, TaskCard, ThinkingEffort,
} from '@tribot/shared';
import { getBot, getSetting, insertMessage, listBots } from '../db.js';
import type { Db } from '../db.js';
import type { EnvConfig } from '../config.js';
import { DEFAULT_SETTINGS } from '@tribot/shared';
import { chatStream, isFailoverWorthy, type LLMMessage } from '../llm/client.js';
import type { ModelRegistry } from '../llm/registry.js';
import { route } from '../router/index.js';
import { classifyTask, isSmallTalk, TIER_RANK } from '../router/classify.js';
import { recordRouteFailure, recordRouteSuccess } from '../router/health.js';
import { meterAggregate, recordUsage } from '../quota/index.js';
import { deepseekPeriod } from '../quota/clock.js';
import { ApprovalService } from '../tools/approval.js';
import { findTool, toolsForBot, toolSchemas, type ToolContext } from '../tools/index.js';
import { buildMessages, ensureWorkspace, maybeSummarize, resolveWorkspaces, withTimestamp } from './memory.js';
import { missingContract, roleForBotName } from '../bots/roles.js';
import { normalizeThinking, thinkingProfile, detectThinkingTrigger, raiseEffort } from './thinking.js';
import { packToolOutput } from './compress.js';

// ===== Agent 引擎：路由 → 循环调模型 → 执行工具（含审批）→ 交付 =====

export interface EngineContext {
  db: Db;
  env: EnvConfig;
  registry: ModelRegistry;
  getSettings: () => AppSettings;
  saveSettings?: (settings: AppSettings) => void;
}

export interface RunOptions {
  sessionId: string;
  botId: string;
  userText: string;
  taskCard?: TaskCard;
  mode?: RoutingMode;
  manualModel?: string;
  compareModels?: string[];
  thinking?: ThinkingEffort;
  /** 计划模式：先出计划、等用户批准再执行 */
  plan?: boolean;
  emit: (e: StreamEvent) => void;
  signal?: AbortSignal;
  /** 总管分派的子任务不再落用户消息 */
  persistUser?: boolean;
  depth?: number;
  /** 无人值守（定时例程）：需要确认的操作直接拒绝，不弹审批等人 */
  unattended?: boolean;
}

/**
 * 摘要 / 标题这类后台调用要的「最便宜的可用模型」。
 * 同样遵守用户在设置里启用了哪些模型——否则用户停用了某家，对话内容还是会经摘要发给它。
 */
export function pickBackgroundModel(
  registry: ModelRegistry,
  settings: Pick<AppSettings, 'models'>,
  keyedProviders: string[],
): ModelInfo | null {
  const enabled = settings.models?.enabled ?? null;
  const usable = registry.allModels().filter((m) => keyedProviders.includes(m.provider) && (!enabled || enabled.includes(m.id)));
  return usable.find((m) => m.tier === 'fast') ?? usable[0] ?? null;
}

/** 被用户中止时返回的占位消息：不落库，只是让调用方拿到一个结构完整的对象 */
function abortedMessage(opts: RunOptions, bot: Bot): ChatMessage {
  return {
    id: `aborted-${Date.now().toString(36)}`,
    sessionId: opts.sessionId,
    role: 'assistant',
    botId: bot.id,
    botName: bot.name,
    content: '（已停止）',
    routeReason: '已停止',
    createdAt: new Date().toISOString(),
  } as ChatMessage;
}

export function costEstimate(provider: ProviderId, model: string, registry: ModelRegistry, input: number, output: number): number {
  if (provider !== 'deepseek') return 0; // 订阅制边际成本记 0
  const m = registry.findModel(model);
  if (!m?.pricing) return 0;
  const factor = deepseekPeriod() === 'offpeak' ? 0.5 : 1;
  return ((input / 1e6) * m.pricing.input + (output / 1e6) * m.pricing.output) * factor;
}

export async function runChat(ctx: EngineContext, opts: RunOptions): Promise<ChatMessage> {
  const { db, env, registry } = ctx;
  const settings = ctx.getSettings();
  const bot = getBot(db, opts.botId);
  if (!bot) throw new Error(`Bot 不存在：${opts.botId}`);
  const depth = opts.depth ?? 0;
  // 工作目录：会话（任务）自己指定的文件夹优先，没指定才用 Bot 默认工作区
  const sessionMetaRow = db.prepare('SELECT meta FROM sessions WHERE id = ?').get(opts.sessionId) as { meta?: string } | undefined;
  const sessionMeta: Record<string, any> = (() => {
    try { return JSON.parse(sessionMetaRow?.meta || '{}'); } catch { return {}; }
  })();
  const workspaceDirs = resolveWorkspaces(env.dataDir, bot.name, sessionMeta);
  const workspaceDir = workspaceDirs[0];
  // 思考程度：请求里带的 > Bot 自己的偏好 > 全局默认；再叠加「触发词」自动升档
  const baseEffort = normalizeThinking(opts.thinking ?? bot.thinking ?? settings.thinking?.default);
  const trigger = detectThinkingTrigger(opts.userText);
  const effort = trigger ? raiseEffort(baseEffort, trigger.effort) : baseEffort;
  const profile = thinkingProfile(effort);
  if (trigger && effort !== baseEffort) {
    opts.emit({
      type: 'notice', level: 'info',
      message: `检测到「${trigger.label}」，思考档位自动升到「${profile.label}」`,
    });
  }

  // 1. 落用户消息
  if (opts.persistUser !== false && opts.userText.trim()) {
    insertMessage(db, { sessionId: opts.sessionId, role: 'user', content: opts.userText });
  }

  const emit = opts.emit;
  emit({ type: 'start', sessionId: opts.sessionId, botId: bot.id, botName: bot.name });

  // 2. 路由
  const keyedProviders = registry.allProviderIds()
    .filter((p) => !!env.keys[p] && registry.modelsOfProvider(p).length > 0);
  if (keyedProviders.length === 0) {
    const msg = '没有配置任何 API Key，请在项目根目录的 .env 里填写（参考 .env.example）';
    emit({ type: 'error', message: msg });
    const m = insertMessage(db, { sessionId: opts.sessionId, role: 'assistant', botId: bot.id, botName: bot.name, content: msg });
    emit({ type: 'message_done', message: m });
    emit({ type: 'done' });
    return m;
  }
  const quotaCtx = Object.fromEntries(
    keyedProviders.map((p) => [p, (() => {
      const agg = meterAggregate(db, p, settings);
      return {
        windowUsedTokens: agg.window5hTokens,
        weeklyUsedTokens: agg.weeklyTokens,
        windowLimitTokens: agg.window5hLimit,
        weeklyLimitTokens: agg.weeklyLimit,
      };
    })()]),
  );
  // 会话粘性：查这个会话上一轮实际用了哪个模型
  const lastModelRow = db
    .prepare("SELECT model FROM messages WHERE session_id = ? AND role = 'assistant' AND model IS NOT NULL ORDER BY created_at DESC LIMIT 1")
    .get(opts.sessionId) as { model?: string } | undefined;

  // 上一轮用的是更高档位的模型、这一句又是短追问（「继续」「按方案二来」）：不低于上一轮的档位，
  // 否则只按这半句话分类会被判成 fast 档，让轻量模型去接手一个复杂任务
  const lastUsed = lastModelRow?.model ? registry.findModel(lastModelRow.model) : undefined;
  const clsNow = classifyTask(opts.userText, !!opts.taskCard);
  const carryTier = lastUsed && clsNow.tier === 'fast' && !isSmallTalk(opts.userText) && TIER_RANK[lastUsed.tier] > TIER_RANK.fast
    ? TIER_RANK[lastUsed.tier]
    : undefined;

  const decision = route(registry, {
    mode: opts.mode ?? settings.routing.mode,
    userText: opts.userText,
    taskCard: opts.taskCard,
    manualModel: opts.manualModel ?? settings.routing.manualModel,
    compareModels: opts.compareModels ?? settings.routing.compareModels,
    botModelPref: bot.modelPref,
    keyedProviders,
    quota: quotaCtx,
    deepseekPeriod: deepseekPeriod(),
    billing: Object.fromEntries(registry.providerInfos(env).map((p) => [p.id, p.billing])),
    lastModel: lastModelRow?.model,
    enabledModels: settings.models?.enabled ?? null,
    minTierRank: carryTier,
    // B. 管家/研究员档位上限 balanced（rank≤1）；总管/工程师/审稿人不锁
    maxTierRank: bot.name === '管家' || bot.name === '研究员' ? TIER_RANK['balanced'] : undefined,
  });

  // 3. 同题对比：并行单轮，不跑工具
  if (decision.compare && decision.compare.length > 1) {
    const results = await Promise.allSettled(
      decision.compare.map(async (m, i) => {
        emit({ type: 'route', provider: m.provider, model: m.id, reason: `对比 ${i + 1}/${decision.compare!.length}`, attempt: i });
        const r = await chatStream({
          provider: m.provider,
          baseURL: registry.baseURL(m.provider),
          apiKey: registry.apiKey(env, m.provider)!,
          model: m.id,
          messages: [
            { role: 'system', content: `${bot.systemPrompt}${profile.directive ? `\n\n${profile.directive}` : ''}` },
            { role: 'user', content: withTimestamp(opts.userText) },
          ],
          temperature: profile.temperature,
          thinking: m.provider === 'glm' ? (profile.id === 'deep' ? 'enabled' : 'disabled') : undefined,
          signal: opts.signal,
        });
        recordUsage(db, {
          provider: m.provider, model: m.id,
          inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens,
          costEst: costEstimate(m.provider, m.id, registry, r.usage.inputTokens, r.usage.outputTokens),
          sessionId: opts.sessionId,
        });
        const message = insertMessage(db, {
          sessionId: opts.sessionId, role: 'assistant', botId: bot.id, botName: `${bot.name} · ${m.label}`,
          content: r.content || '（无内容）', provider: m.provider, model: m.id,
          routeReason: `同题对比 第 ${i + 1} 栏`, compareIndex: i,
          thinking: effort,
          usage: r.usage,
        });
        emit({ type: 'message_done', message });
        return message;
      }),
    );
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed > 0) emit({ type: 'error', message: `${failed} 个模型对比失败（已跳过）` });
    emit({ type: 'done' });
    const last = results.filter((r): r is PromiseFulfilledResult<ChatMessage> => r.status === 'fulfilled').at(-1);
    return last?.value ?? insertMessage(db, { sessionId: opts.sessionId, role: 'assistant', botId: bot.id, botName: bot.name, content: '（对比全部失败）' });
  }

  // 4. 主循环（含降级链）
  // A. 技能白名单：管家只留巡检类，研究员只留调研类，其余全部（总管不裁）
  const ROLE_SKILL_FILTER: Record<string, RegExp> = {
    管家: /巡检|检查|监控|清理|备份|巡检/,
    研究员: /调研|搜索|检索|引用|来源|研究/,
  };
  const roleFilter = ROLE_SKILL_FILTER[bot.name];
  const skillNames = (db.prepare('SELECT name FROM skills WHERE enabled = 1 ORDER BY name LIMIT 30').all() as any[])
    .map((r) => r.name as string)
    .filter((n) => !roleFilter || roleFilter.test(n));
  const approvals = new ApprovalService(
    db,
    { getSettings: ctx.getSettings, saveSettings: ctx.saveSettings },
    emit,
    10 * 60_000,
    opts.unattended,
  );
  // 这个 Bot 被允许用哪些工具。以前只用来生成下发给模型的 schema，模型硬输出一个没授权的工具名引擎照样执行
  const allowedTools = new Set(toolsForBot(bot).map((t) => t.name));

  const toolCtx: ToolContext = {
    db, env, bot,
    // 设置实时读取：用户在对话进行中切到「只读」或改命令白名单，要立刻对后续工具生效
    get settings() { return ctx.getSettings(); },
    sessionId: opts.sessionId,
    workspaceDir,
    workspaceDirs,
    emit,
    planMode: !!opts.plan,
    approvals,
    signal: opts.signal,
    dispatch: depth < 2 ? async (botName, instruction) => {
      const target = listBots(db).find((b) => b.name === botName || b.name.includes(botName));
      if (!target) return `没有叫 "${botName}" 的 Bot。可用的有：${listBots(db).map((b) => b.name).join('、')}`;
      emit({ type: 'assign', fromBot: bot.name, toBot: target.name, instruction });
      // 子 run 与父 run 共用一条事件流：它的 start / done 不能原样透出去，否则客户端会在运行中途看到「结束」
      const subEmit = (e: StreamEvent) => { if (e.type !== 'done' && e.type !== 'start') emit(e); };
      const sub = await runChat(ctx, {
        sessionId: opts.sessionId, botId: target.id, userText: instruction,
        emit: subEmit, signal: opts.signal, persistUser: false, depth: depth + 1,
        plan: opts.plan, unattended: opts.unattended,
      });
      return sub.content;
    } : undefined,
  };

  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(opts.sessionId) as any;
  const baseMessages = buildMessages({
    db,
    session: {
      id: session.id, title: session.title, type: session.type,
      createdAt: session.created_at, updatedAt: session.updated_at, meta: JSON.parse(session.meta || '{}'),
    },
    bot, taskCard: opts.taskCard, settings, skillNames, workspaceDir, workspaceDirs,
  });
  // 思考程度落到系统提示里（同一套模型，不同档位的目标函数不一样）
  if (baseMessages[0]) {
    const extra = [
      profile.directive,
      trigger ? `【思考触发】用户这轮明确说了「${trigger.label}」，按更高档位处理：先拆解再动手，结论要给依据。` : '',
      opts.plan
        ? '【计划模式】现在只做调研和设计：可以读文件、列目录、搜资料，但不要写文件、不要执行命令、不要抓外网。把计划整理成「目标 / 步骤 / 涉及文件 / 验收标准 / 风险与回滚」，然后调用 exit_plan_mode 提交，等用户批准后再执行。'
        : '',
    ].filter(Boolean).join('\n\n');
    if (extra) {
      baseMessages[0] = {
        ...baseMessages[0],
        content: `${baseMessages[0].content ?? ''}\n\n${extra}`,
      };
    }
  }

  const errors: string[] = [];
  // 消息数组跨 attempt 保留：换一家模型时，前面已经执行过的工具调用和结果是真实的、有副作用的，
  // 新模型必须看得到才不会把同一个命令再跑一遍（以前每次 attempt 都从 baseMessages 重来）
  const messages: LLMMessage[] = structuredClone(baseMessages);
  for (let attempt = 0; attempt < decision.chain.length; attempt++) {
    const model = decision.chain[attempt];
    const apiKey = registry.apiKey(env, model.provider);
    if (!apiKey) { errors.push(`${model.label}: 无 Key`); continue; }
    emit({
      type: 'route', provider: model.provider, model: model.id,
      reason: attempt === 0 ? decision.reason : `降级自 ${decision.chain[attempt - 1].label}：${errors[errors.length - 1] ?? ''}；${decision.reason}`,
      degraded: attempt > 0, attempt,
    });
    if (attempt > 0) {
      messages.push({
        role: 'system',
        content: `【降级说明】上一个模型（${decision.chain[attempt - 1].label}）中途失败，现在由你接手。上面的工具调用都是真实执行过的，不要重复执行；基于已有结果继续完成任务。`,
      });
    }

    let totalIn = 0, totalOut = 0, totalCached = 0, totalLatency = 0;
    // 同参数重复调用检测（对齐 DSH 的 repeat-tool-reminder：3/5/8 次时提醒，只提醒不拦截）
    const repeatCounts = new Map<string, number>();
    const repeatKey = (name: string, args: Record<string, unknown>): string => {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(args ?? {}).sort()) sorted[k] = (args as any)[k];
      return `${name}:${JSON.stringify(sorted)}`;
    };

    try {
      let finalContent = '';
      for (let step = 0; step < profile.maxSteps; step++) {
        const result = await chatStream({
          provider: model.provider,
          baseURL: registry.baseURL(model.provider),
          apiKey,
          model: model.id,
          messages,
          tools: toolSchemas(bot),
          temperature: profile.temperature,
          thinking: model.provider === 'glm' ? (profile.id === 'deep' ? 'enabled' : 'disabled') : undefined,
          signal: opts.signal,
          onDelta: (text, channel) => emit({ type: 'token', text, channel }),
        });
        totalIn += result.usage.inputTokens;
        totalOut += result.usage.outputTokens;
        totalCached += result.usage.cachedTokens ?? 0;
        totalLatency += result.usage.latencyMs ?? 0;
        if (result.finishReason === 'length') {
          emit({ type: 'notice', level: 'warn', message: '模型输出因为长度上限被截断，这条回答可能不完整。' });
        }
        recordUsage(db, {
          provider: model.provider, model: model.id,
          inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens,
          costEst: costEstimate(model.provider, model.id, registry, result.usage.inputTokens, result.usage.outputTokens),
          sessionId: opts.sessionId,
        });

        if (result.toolCalls.length === 0) {
          finalContent = result.content || '（模型未返回内容）';
          break;
        }

        // 有工具调用 → 执行后继续循环
        messages.push({
          role: 'assistant',
          content: result.content || null,
          tool_calls: result.toolCalls.map((tc) => ({
            id: tc.id, type: 'function' as const, function: { name: tc.name, arguments: JSON.stringify(tc.args) },
          })),
        });
        for (const tc of result.toolCalls) {
          // R5：已取消就别再启动新工具（每个工具入口都检查一次）
          if (opts.signal?.aborted) {
            emit({ type: 'done' });
            return insertMessage(db, { sessionId: opts.sessionId, role: 'assistant', botId: bot.id, botName: bot.name, content: '（已停止）' });
          }
          const tool = findTool(tc.name);
          emit({ type: 'tool_call', callId: tc.id, tool: tc.name, args: tc.args });
          let outcome: { ok: boolean; output: string };
          if (!tool) {
            outcome = { ok: false, output: `未知工具：${tc.name}` };
          } else if (tc.invalidReason) {
            outcome = { ok: false, output: tc.invalidReason };
          } else if (!allowedTools.has(tool.name)) {
            // 工具白名单要在执行这一刻校验：只把它用在「生成 schema」上，模型硬输出一个名字就绕过去了
            outcome = { ok: false, output: `工具 "${tc.name}" 不在当前 Bot 的工具白名单里（可在 Bot 设置里调整）` };
          } else {
            try {
              outcome = await tool.run(tc.args, toolCtx);
            } catch (e: any) {
              outcome = { ok: false, output: `工具执行异常：${e?.message ?? e}` };
            }
          }
          // 长输出先压缩再入上下文（全文落盘，模型可 expand_output 读回）
          const packed = packToolOutput({
            db, env, sessionId: opts.sessionId, tool: tc.name, output: outcome.output,
          });
          emit({
            type: 'tool_result', callId: tc.id, ok: outcome.ok,
            preview: packed.compressed
              ? `已压缩 ${packed.originalChars} → ${packed.shownChars} 字符（${packed.id}，可 expand_output 读回）`
              : outcome.output.slice(0, 200),
          });
          messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.name, content: packed.text });

          const key = repeatKey(tc.name, tc.args);
          const times = (repeatCounts.get(key) ?? 0) + 1;
          repeatCounts.set(key, times);
          if (times === 3 || times === 5 || times === 8) {
            messages.push({
              role: 'system',
              content: `【循环提醒】这是第 ${times} 次用完全相同的参数调用 ${tc.name}。先读上一次的结果，换个思路或直接收尾；不要原样重试。`,
            });
            emit({
              type: 'notice', level: 'warn',
              message: `检测到重复调用（${tc.name} ×${times}），已提醒模型换思路`,
            });
          }
        }
      }
      if (!finalContent) {
        // 工具轮次用尽：再给模型一次「不许调工具、只做收尾」的机会，而不是直接塞占位文案
        emit({ type: 'notice', level: 'warn', message: '工具调用达到上限，已停止工具并生成阶段汇总' });
        try {
          const fin = await chatStream({
            provider: model.provider,
            baseURL: registry.baseURL(model.provider),
            apiKey,
            model: model.id,
            messages: [
              ...messages,
              {
                role: 'system',
                content: '工具调用已到上限。不要再调用工具，直接基于已有信息给出最终答复；缺少什么信息就明确说明缺什么。',
              },
            ],
            temperature: profile.temperature,
            thinking: model.provider === 'glm' ? 'disabled' : undefined,
            signal: opts.signal,
          });
          finalContent = fin.content?.trim() || '（工具调用达到上限，已有结果不足，无法形成结论）';
          totalIn += fin.usage.inputTokens;
          totalOut += fin.usage.outputTokens;
          totalCached += fin.usage.cachedTokens ?? 0;
          totalLatency += fin.usage.latencyMs ?? 0;
          recordUsage(db, {
            provider: model.provider, model: model.id,
            inputTokens: fin.usage.inputTokens, outputTokens: fin.usage.outputTokens,
            costEst: costEstimate(model.provider, model.id, registry, fin.usage.inputTokens, fin.usage.outputTokens),
            sessionId: opts.sessionId,
          });
        } catch {
          finalContent = '（工具调用达到上限，收尾请求也失败；建议把任务拆小后重试）';
        }
      }

      // R6：DB 落库单独兜底——写库失败不该被当成"模型失败"去触发下一家降级重跑
      let message: ChatMessage;
      try {
        message = insertMessage(db, {
          sessionId: opts.sessionId, role: 'assistant', botId: bot.id, botName: bot.name,
          content: finalContent, provider: model.provider, model: model.id,
          routeReason: attempt === 0 ? decision.reason : `${decision.reason}（由 ${decision.chain[attempt - 1].label} 降级）`,
          degraded: attempt > 0,
          thinking: effort,
          usage: { inputTokens: totalIn, outputTokens: totalOut, cachedTokens: totalCached, latencyMs: totalLatency },
        });
      } catch (e: any) {
        emit({
          type: 'error',
          message: `回复已生成但写入数据库失败（${e?.message ?? e}）。内容如下，可复制保存：\n${finalContent.slice(0, 2000)}`,
        });
        emit({ type: 'done' });
        return {
          id: `local-${Date.now().toString(36)}`,
          sessionId: opts.sessionId,
          role: 'assistant',
          botId: bot.id,
          botName: bot.name,
          content: finalContent,
          provider: model.provider,
          model: model.id,
          degraded: true,
          createdAt: new Date().toISOString(),
        } as ChatMessage;
      }
      // 角色输出契约校验：只检查结构是否齐全，缺了就提示用户可以让它补
      if (depth === 0) {
        const role = roleForBotName(bot.name);
        const missing = role ? missingContract(role, finalContent) : [];
        if (missing.length > 0) {
          emit({
            type: 'notice', level: 'warn',
            message: `这个角色要求「${missing.join(' / ')}」，这次回复没写全。回一句「补上${missing[0]}」可以让它重写。`,
          });
        }
      }
      emit({ type: 'message_done', message });
      emit({
        type: 'done',
        usage: { inputTokens: totalIn, outputTokens: totalOut, costEst: costEstimate(model.provider, model.id, registry, totalIn, totalOut) },
        degraded: attempt > 0,
      });

      // 长对话摘要（后台）
      void maybeSummarize({
        db,
        sessionId: opts.sessionId,
        callCheap: async (prompt) => {
          const fast = pickBackgroundModel(registry, settings, keyedProviders);
          if (!fast) return '';
          const r = await chatStream({
            provider: fast.provider, baseURL: registry.baseURL(fast.provider),
            apiKey: registry.apiKey(env, fast.provider)!, model: fast.id,
            messages: [{ role: 'user', content: prompt }],
          });
          // 后台调用也要记账，否则用量页看不到这部分
          recordUsage(db, {
            provider: fast.provider, model: fast.id,
            inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens,
            costEst: costEstimate(fast.provider, fast.id, registry, r.usage.inputTokens, r.usage.outputTokens),
            sessionId: opts.sessionId,
          });
          return r.content;
        },
      });

      recordRouteSuccess(model.provider);
      return message;
    } catch (e) {
      // 用户点了停止：不要再走降级/换模型，直接把这一轮结束
      if (opts.signal?.aborted) {
        emit({ type: 'done' });
        return abortedMessage(opts, bot);
      }
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`${model.label}: ${msg}`);
      // 只有「换一家可能好」的错误才记熔断；400 这类是我们自己的请求问题，不赖供应商
      if (isFailoverWorthy(e)) recordRouteFailure(model.provider);
      if (!isFailoverWorthy(e) || attempt === decision.chain.length - 1) {
        // 不可降级的错误或已是链尾 → 报错收场
        const failContent = `全部模型调用失败。\n${errors.map((x) => `- ${x}`).join('\n')}\n\n请检查 API Key / 网络 / 余额。`;
        const m = insertMessage(db, {
          sessionId: opts.sessionId, role: 'assistant', botId: bot.id, botName: bot.name,
          content: failContent, routeReason: '执行失败', degraded: true,
        });
        emit({ type: 'message_done', message: m });
        emit({ type: 'error', message: failContent });
        emit({ type: 'done', degraded: true });
        return m;
      }
      // 继续尝试下一个模型
    }
  }

  const failContent = `没有可用的模型。\n${errors.map((x) => `- ${x}`).join('\n')}`;
  const m = insertMessage(db, { sessionId: opts.sessionId, role: 'assistant', botId: bot.id, botName: bot.name, content: failContent, routeReason: '无可用模型' });
  emit({ type: 'message_done', message: m });
  emit({ type: 'done' });
  return m;
}

export function getSettingsLive(db: Db): () => AppSettings {
  return () => getSetting(db, 'settings', DEFAULT_SETTINGS);
}
