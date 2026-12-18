import type { StreamEvent } from '@tribot/shared';

// ===== SSE 写队列（带背压）=====
// 模型的 token 一块块产生，客户端（浏览器 / 原生壳）可能读得很慢。直接 raw.write() 会把
// 没发出去的数据无界堆在内存里，所以中间放一个有上限的队列，并严格遵守 Node 的背压信号。

/** Node 可写流里本模块用到的那一小部分（ServerResponse / fake 都满足） */
export interface WritableLike {
  write(chunk: string): boolean;
  end(cb?: () => void): unknown;
  on(event: 'drain', listener: () => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

export class EventStreamQueue {
  private queue: string[] = [];
  private writing = false;
  private closed = false;
  private ending = false;
  private endTimer: NodeJS.Timeout | undefined;
  /** done 是否已经入过队（协议上一次运行只发一个 done） */
  private doneQueued = false;

  constructor(
    private readonly raw: WritableLike,
    private readonly maxQueue = 1000,
    /** 收尾后客户端一直不读：最多再等这么久就硬断 */
    private readonly endGraceMs = 10_000,
  ) {
    raw.on('drain', () => {
      this.writing = false;
      this.pump();
    });
    raw.on('close', () => { this.closed = true; this.clearEndTimer(); });
    raw.on('error', () => { this.closed = true; this.clearEndTimer(); });
  }

  get doneSent(): boolean {
    return this.doneQueued;
  }

  get pending(): number {
    return this.queue.length;
  }

  get isWriting(): boolean {
    return this.writing;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private clearEndTimer(): void {
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = undefined;
  }

  /** 入队。非终止事件在队列满时丢弃（防内存无界增长）；终止事件（done / error）永远入队。 */
  enqueue(chunk: string, terminal = false): void {
    if (this.closed) return;
    if (!terminal && this.queue.length >= this.maxQueue) return;
    this.queue.push(chunk);
    this.pump();
  }

  send(event: StreamEvent): void {
    if (event.type === 'done') this.doneQueued = true;
    this.enqueue(`data: ${JSON.stringify(event)}\n\n`, event.type === 'done' || event.type === 'error');
  }

  /** 本次运行结束：把剩下的数据写完后关连接 */
  end(): void {
    this.ending = true;
    this.pump();
    // 兜底：客户端迟迟不读（不触发 drain）时不能让这次运行永远挂着
    this.clearEndTimer();
    this.endTimer = setTimeout(() => this.hardClose(), this.endGraceMs);
    this.endTimer.unref?.();
  }

  private pump(): void {
    if (this.writing || this.closed) return;
    this.writing = true;
    try {
      while (this.queue.length > 0) {
        const chunk = this.queue.shift()!;
        // 缓冲满：保持 writing = true 并停下来，等 drain 再继续。
        // （以前的实现在这里直接 return，随后 finally 把 writing 清回 false，背压等于不存在。）
        if (!this.raw.write(chunk)) return;
      }
    } catch {
      this.closed = true;
      return;
    }
    this.writing = false;
    this.maybeFinish();
  }

  private maybeFinish(): void {
    if (this.ending && !this.writing && this.queue.length === 0 && !this.closed) this.hardClose();
  }

  private hardClose(): void {
    this.clearEndTimer();
    if (this.closed) return;
    this.closed = true;
    try { this.raw.end(); } catch { /* ignore */ }
  }
}
