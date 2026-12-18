import type { ProviderId } from '@tribot/shared';

// ===== 统一的 LLM 消息/工具类型（OpenAI 兼容格式）=====

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>; // JSON Schema
  };
}

export type ErrorKind =
  | 'rate_limit'
  | 'quota'
  | 'auth'
  | 'timeout'
  | 'network'
  | 'server'
  | 'bad_request'
  | 'context_overflow'
  | 'not_found'
  | 'aborted'
  | 'truncated'
  | 'other';

export class ProviderError extends Error {
  kind: ErrorKind;
  status?: number;
  provider?: ProviderId;
  constructor(message: string, kind: ErrorKind, status?: number, provider?: ProviderId) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = status;
    this.provider = provider;
  }
}

/** 降级链应该跳过该 provider 的错误类型。
 *  上下文超长（400 里的一类）和模型不存在（404）也算：换一家窗口更大 / 模型还在的供应商可能就好了。 */
export function isFailoverWorthy(e: unknown): boolean {
  if (e instanceof ProviderError) {
    return ['rate_limit', 'quota', 'timeout', 'network', 'server', 'auth', 'context_overflow', 'not_found'].includes(e.kind);
  }
  return false;
}

export interface ChatResult {
  content: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; invalidReason?: string }>;
  /** 模型给出的结束原因：length 表示输出被长度上限截断 */
  finishReason?: string;
  usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; latencyMs?: number };
}

export interface ChatOptions {
  provider: ProviderId;
  baseURL: string;
  apiKey: string;
  model: string;
  messages: LLMMessage[];
  tools?: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
  /** 智谱 GLM 专用：disabled 关闭推理，能显著降低首字延迟 */
  thinking?: 'enabled' | 'disabled';
  timeoutMs?: number;
  signal?: AbortSignal;
  onDelta?: (text: string, channel: 'reasoning' | 'answer') => void;
}

function classifyStatus(status: number, body: string): ErrorKind {
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'quota';
  if (status === 404) return 'not_found';
  if (status === 400) {
    // 各家对「上下文超长」的措辞不统一，只能按关键字认
    return /context[_ ]?(length|window|size)|maximum context|too many tokens|exceeds?[^\n]{0,40}(token|context)|prompt is too long|input length|max_tokens|reduce the length/i.test(body)
      ? 'context_overflow'
      : 'bad_request';
  }
  if (status >= 500) return 'server';
  void body;
  return 'other';
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 3));
}

/** 两次收到数据之间允许的最长间隔：模型「卡住不吐字」时尽早放手，而不是一直等到总超时 */
const IDLE_TIMEOUT_MS = 90_000;
/** 一次生成允许的总时长：深度档的长回答本身就要好几分钟，所以比空闲超时长得多 */
const TOTAL_TIMEOUT_MS = 15 * 60_000;

/** 调 OpenAI 兼容 /chat/completions（流式），返回完整结果 */
export async function chatStream(opts: ChatOptions): Promise<ChatResult> {
  const {
    provider, baseURL, apiKey, model, messages, tools, temperature, maxTokens,
    timeoutMs = TOTAL_TIMEOUT_MS, signal, onDelta,
  } = opts;

  if (signal?.aborted) {
    // 已经取消了就别再发请求（已取消的 signal 不会再触发 abort 事件，下面监听不到）
    return Promise.reject(new ProviderError(`${provider} 请求被取消`, 'aborted', undefined, provider));
  }

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(new Error('aborted'));
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  // 超时分两层：总时长（timeoutMs）与空闲间隔。以前是一个 180 秒的总定时器——
  // 深度档的长回答超过 3 分钟就被掐断，而那其实是正常生成。
  let idleTimer: NodeJS.Timeout | undefined;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(new Error('idle timeout')), IDLE_TIMEOUT_MS);
  };
  const totalTimer = setTimeout(() => controller.abort(new Error('total timeout')), timeoutMs);
  const clearTimers = () => { clearTimeout(idleTimer); clearTimeout(totalTimer); };
  const startedAt = Date.now();

  let res: Response;
  try {
    armIdle();
    res = await fetch(`${baseURL.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        ...(tools && tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
        ...(temperature != null ? { temperature } : {}),
        ...(maxTokens != null ? { max_tokens: maxTokens } : {}),
        ...(provider === 'glm' && opts.thinking ? { thinking: { type: opts.thinking } } : {}),
        stream_options: { include_usage: true },
      }),
      signal: controller.signal,
    });
  } catch (e: any) {
    clearTimers();
    signal?.removeEventListener('abort', onOuterAbort);
    if (signal?.aborted) {
      return Promise.reject(new ProviderError(`${provider} 请求被取消`, 'aborted', undefined, provider));
    }
    if (e?.name === 'AbortError' || /timeout/i.test(String(e?.message || e))) {
      return Promise.reject(new ProviderError(`${provider} 请求超时（${timeoutMs}ms 内没有拿到响应）`, 'timeout', undefined, provider));
    }
    return Promise.reject(new ProviderError(`${provider} 网络错误：${e?.message ?? e}`, 'network', undefined, provider));
  }

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    clearTimers();
    signal?.removeEventListener('abort', onOuterAbort);
    const kind = classifyStatus(res.status, text);
    // 部分服务在 4xx body 里写明额度问题
    const isQuota = /balance|quota|insufficient|欠费|额度/i.test(text);
    return Promise.reject(new ProviderError(
      `${provider} HTTP ${res.status}：${text.slice(0, 300)}`,
      isQuota ? 'quota' : kind,
      res.status,
      provider,
    ));
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; latencyMs?: number } | undefined;
  // tool_calls 增量按 index 聚合
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  // 这条流有没有「正常结束」：收到 finish_reason 或 [DONE] 才算。
  // 以前读流出错时只要有半截内容就吞掉异常当成功，于是超时、断线、用户点停止留下的半截回答会被当成完整回复落库。
  let sawFinish = false;
  let finishReason: string | undefined;
  let sawDone = false;

  const handleChunk = (payload: string) => {
    if (payload === '[DONE]') {
      sawDone = true;
      return;
    }
    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      return;
    }
    if (json.usage) {
      // 各家缓存字段名不一样：DeepSeek 用 prompt_cache_hit_tokens，OpenAI 兼容用
      // prompt_tokens_details.cached_tokens，Anthropic 风格用 cache_read_input_tokens
      const cached = json.usage.prompt_cache_hit_tokens
        ?? json.usage.prompt_tokens_details?.cached_tokens
        ?? json.usage.cache_read_input_tokens
        ?? json.usage.cached_tokens
        ?? 0;
      usage = {
        inputTokens: json.usage.prompt_tokens ?? 0,
        outputTokens: json.usage.completion_tokens ?? 0,
        cachedTokens: Number(cached) || 0,
        latencyMs: Date.now() - startedAt,
      };
    }
    const choice = json.choices?.[0];
    if (!choice) return;
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      sawFinish = true;
      finishReason = choice.finish_reason;
    }
    const delta = choice.delta ?? {};
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      reasoning += delta.reasoning_content;
      onDelta?.(delta.reasoning_content, 'reasoning');
    }
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      onDelta?.(delta.content, 'answer');
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        const cur = toolAcc.get(idx) ?? { id: '', name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        toolAcc.set(idx, cur);
      }
    }
  };

  /** 流没有正常收尾时统一走这里：不把半截内容交出去 */
  const incomplete = (why: string, kind: ErrorKind) => new ProviderError(
    `${provider} ${why}：回答没有正常结束（已收到约 ${content.length} 字符，内容不完整，已丢弃）`,
    kind,
    undefined,
    provider,
  );

  try {
    for (;;) {
      // 用户点「停止」必须立刻生效：不能只指望 body 的 read() 会因为 abort 而拒绝，
      // 所以这里自己也在等同一个取消信号，谁先到算谁
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          if (signal?.aborted) reject(new Error('aborted'));
          else signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
      ]);
      if (done) break;
      armIdle();
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        handleChunk(line.slice(5).trim());
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith('data:')) handleChunk(tail.slice(5).trim());
  } catch (e: any) {
    // 退出读取后把流关掉，别让底层连接一直挂着
    try { await reader.cancel().catch(() => {}); } catch { /* 已关闭 */ }
    const reason = controller.signal.aborted ? String((controller.signal.reason as Error | undefined)?.message ?? '') : '';
    if (signal?.aborted) return Promise.reject(incomplete('请求被取消', 'aborted'));
    if (/timeout/.test(reason) || e?.name === 'AbortError') return Promise.reject(incomplete('等待模型输出超时', 'timeout'));
    return Promise.reject(incomplete(`流读取中断：${e?.message ?? e}`, 'network'));
  } finally {
    clearTimers();
    signal?.removeEventListener('abort', onOuterAbort);
    try { await reader.cancel().catch(() => {}); } catch { /* 已关闭 */ }
  }

  if (!sawFinish && !sawDone) {
    // 连接正常关闭但模型没给出结束标志：多半是被上游（代理、网关）截断
    return Promise.reject(incomplete('数据流在没有结束标志的情况下断开', 'truncated'));
  }

  const toolCalls: ChatResult['toolCalls'] = [];
  for (const [idx, tc] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
    if (!tc.name) continue;
    let args: Record<string, unknown> = {};
    let invalidReason: string | undefined;
    try {
      args = tc.args ? JSON.parse(tc.args) : {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数不是 JSON 对象');
    } catch {
      // 参数坏了就不执行：以前会把 { _raw: "…" } 原样传给工具，等于拿一串坏数据去跑命令
      args = {};
      invalidReason = `工具参数不是合法的 JSON：${tc.args.slice(0, 200)}`;
    }
    toolCalls.push({ id: tc.id || `call_${idx}_${Date.now()}`, name: tc.name, args, invalidReason });
  }

  if (!content && toolCalls.length === 0) {
    return Promise.reject(new ProviderError(`${provider} 返回空内容`, 'server', undefined, provider));
  }

  return {
    content,
    reasoning,
    toolCalls,
    finishReason,
    usage: usage ?? {
      inputTokens: estimateTokens(messages.map((m) => m.content ?? '').join('')),
      outputTokens: estimateTokens(content),
      cachedTokens: 0,
      latencyMs: Date.now() - startedAt,
    },
  };
}
