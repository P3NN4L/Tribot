import { describe, expect, it } from 'vitest';
import { EventStreamQueue, type WritableLike } from '../src/sse.js';

// ===== SSE 写队列：背压必须是真的 =====

class FakeRaw implements WritableLike {
  written: string[] = [];
  /** false = 模拟「内核缓冲已满」：write 返回 false，数据没有写出去 */
  accept = true;
  ended = false;
  private handlers = new Map<string, Array<() => void>>();

  write(chunk: string): boolean {
    if (!this.accept) return false;
    this.written.push(chunk);
    return true;
  }
  end(): void {
    this.ended = true;
  }
  on(event: 'drain' | 'close' | 'error', listener: () => void): unknown {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), listener]);
  }
  emit(event: 'drain' | 'close' | 'error'): void {
    for (const fn of this.handlers.get(event) ?? []) fn();
  }
}

const token = (i: number) => ({ type: 'token' as const, text: `t${i}` });

describe('EventStreamQueue', () => {
  it('缓冲满时停下、等到 drain 才继续写（旧实现会无视背压继续往里塞）', () => {
    const raw = new FakeRaw();
    raw.accept = false;
    const q = new EventStreamQueue(raw, 1000, 60_000);
    for (let i = 0; i < 50; i++) q.send(token(i));

    // 旧实现：每来一个事件都再调一次 write（50 次全被拒收），队列始终是 0、缓冲无界增长
    // 新实现：只试了 1 次，剩下 49 条留在有上限的队列里，等 drain
    expect(q.isWriting).toBe(true);
    expect(q.pending).toBe(49);

    raw.accept = true;
    raw.emit('drain');
    expect(raw.written).toHaveLength(49);
    expect(q.pending).toBe(0);
    expect(q.isWriting).toBe(false);
  });

  it('非终止事件超过队列上限会被丢弃，但终止事件（done / error）永远入队', () => {
    const raw = new FakeRaw();
    raw.accept = false;
    const q = new EventStreamQueue(raw, 10, 60_000);
    for (let i = 0; i < 500; i++) q.send(token(i));
    expect(q.pending).toBeLessThanOrEqual(11);
    q.send({ type: 'error', message: 'x' });
    q.send({ type: 'done' });
    raw.accept = true;
    raw.emit('drain');
    const text = raw.written.join('');
    expect(text).toContain('"type":"error"');
    expect(text.endsWith('data: {"type":"done"}\n\n')).toBe(true);
    expect(q.doneSent).toBe(true);
  });

  it('队列写空后 end() 才真正关闭连接；客户端一直不读则到点硬断', () => {
    const raw = new FakeRaw();
    const q = new EventStreamQueue(raw, 1000, 60_000);
    q.send(token(1));
    q.send({ type: 'done' });
    expect(raw.ended).toBe(false);
    q.end();
    expect(raw.ended).toBe(true);
    expect(q.isClosed).toBe(true);

    const slow = new FakeRaw();
    slow.accept = false;
    const stuck = new EventStreamQueue(slow, 1000, 30);
    stuck.send({ type: 'done' });
    stuck.end();
    expect(slow.ended).toBe(false);
    return new Promise((resolve) => setTimeout(() => {
      expect(slow.ended).toBe(true);
      resolve(null);
    }, 80));
  });

  it('连接已关闭后不再写入', () => {
    const raw = new FakeRaw();
    const q = new EventStreamQueue(raw);
    raw.emit('close');
    q.send(token(1));
    expect(raw.written).toHaveLength(0);
    expect(q.isClosed).toBe(true);
  });
});
