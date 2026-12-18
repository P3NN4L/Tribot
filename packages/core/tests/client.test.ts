import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatStream, isFailoverWorthy, type ChatOptions } from '../src/llm/client.js';

// ===== chatStream 的流式解析：真实实现 + 打桩的 fetch =====

const enc = new TextEncoder();

function sse(...chunks: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const x of chunks) c.enqueue(enc.encode(x));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const chunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;

const base: ChatOptions = {
  provider: 'glm', baseURL: 'http://llm.test', apiKey: 'k', model: 'm',
  messages: [{ role: 'user', content: 'hi' }],
};

afterEach(() => vi.unstubAllGlobals());

describe('chatStream：结束判定', () => {
  it('收到 finish_reason 与 [DONE] → 完整返回', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse(chunk({ content: '你好' }), chunk({}, 'stop'), 'data: [DONE]\n\n')));
    const r = await chatStream(base);
    expect(r.content).toBe('你好');
    expect(r.finishReason).toBe('stop');
  });

  it('只有 [DONE]、没有 finish_reason 也算正常结束', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse(chunk({ content: 'a' }), 'data: [DONE]\n\n')));
    const r = await chatStream(base);
    expect(r.content).toBe('a');
  });

  it('连接正常关闭但没有结束标志（被上游截断）→ 拒绝，不把半截内容当成功', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse(chunk({ content: '半截回' }))));
    await expect(chatStream(base)).rejects.toMatchObject({ kind: 'truncated', provider: 'glm' });
  });

  it('读流途中出错 → 拒绝（以前只要已有半截内容就吞掉异常当成功）', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(chunk({ content: '半截回' })));
        c.error(new Error('socket hang up'));
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));
    await expect(chatStream(base)).rejects.toMatchObject({ kind: 'network' });
  });

  it('用户取消 → aborted（即使 body 的 read() 不会自己拒绝）', async () => {
    const controller = new AbortController();
    // 这个流在收到数据后既不关闭也不报错：只有取消信号能让它退出
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(chunk({ content: '开始' })));
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));
    setTimeout(() => controller.abort(), 20);
    await expect(chatStream({ ...base, signal: controller.signal })).rejects.toMatchObject({ kind: 'aborted' });
  }, 3_000);

  it('输出因长度上限被截断时带上 finishReason=length，由引擎提示用户', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse(chunk({ content: '写到一半' }), chunk({}, 'length'), 'data: [DONE]\n\n')));
    const r = await chatStream(base);
    expect(r.finishReason).toBe('length');
  });
});

describe('chatStream：工具调用与错误分类', () => {
  it('工具参数不是合法 JSON → 标记 invalidReason，不把 { _raw } 当参数交给工具', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse(
      chunk({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'run_command', arguments: '{"command": "ec' } }] }),
      chunk({}, 'tool_calls'),
      'data: [DONE]\n\n',
    )));
    const r = await chatStream(base);
    expect(r.toolCalls).toHaveLength(1);
    expect(r.toolCalls[0].invalidReason).toContain('不是合法的 JSON');
    expect(r.toolCalls[0].args).toEqual({});
  });

  it('HTTP 400 且响应体提示上下文超长 → context_overflow（换一家可能好）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response("This model's maximum context length is 128000 tokens", { status: 400 })));
    const err = await chatStream(base).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ kind: 'context_overflow' });
    expect(isFailoverWorthy(err)).toBe(true);
  });

  it('HTTP 400 的其它原因 → bad_request（不降级，是我们自己的请求问题）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('invalid parameter: temperature', { status: 400 })));
    const err = await chatStream(base).catch((e) => e);
    expect(err).toMatchObject({ kind: 'bad_request' });
    expect(isFailoverWorthy(err)).toBe(false);
  });

  it('HTTP 404（模型下线 / 不存在）→ not_found（降级到下一个模型）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('model not found', { status: 404 })));
    const err = await chatStream(base).catch((e) => e);
    expect(err).toMatchObject({ kind: 'not_found', status: 404 });
    expect(isFailoverWorthy(err)).toBe(true);
  });

  it('发请求前就被取消 → aborted，而不是误报成超时', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      init.signal?.throwIfAborted();
      return sse('data: [DONE]\n\n');
    }));
    await expect(chatStream({ ...base, signal: controller.signal })).rejects.toMatchObject({ kind: 'aborted' });
  });
});
