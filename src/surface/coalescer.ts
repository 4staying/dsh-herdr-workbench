/**
 * Coalesces bursts of incoming terminal bytes while a pane is hidden so noisy
 * background agents do not contend with the foreground terminal on the main
 * thread, while preserving strict FIFO ordering, Kitty escape boundaries,
 * bounded memory, and instant flush when returning to view.
 */
export interface WriteCoalescerOptions {
  delayMs?: number;
  maxBufferedBytes?: number;
}

export class HiddenWriteCoalescer {
  private readonly deliver: (bytes: Uint8Array) => Promise<void>;
  private readonly delayMs: number;
  private readonly maxBufferedBytes: number;
  private chunks: Uint8Array[] = [];
  private bufferedBytes = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private active = 0;
  private disposed = false;

  constructor(deliver: (bytes: Uint8Array) => Promise<void>, options: WriteCoalescerOptions = {}) {
    this.deliver = deliver;
    this.delayMs = Math.max(16, options.delayMs ?? 180);
    this.maxBufferedBytes = Math.max(4096, options.maxBufferedBytes ?? 256 * 1024);
  }

  get hasPending() {
    return this.chunks.length > 0;
  }

  get isBusy() {
    return this.chunks.length > 0 || this.active > 0;
  }

  private enqueue(bytes: Uint8Array): Promise<void> {
    this.active++;
    const run = this.chain.then(async () => {
      try {
        if (!this.disposed) await this.deliver(bytes);
      } finally {
        this.active--;
      }
    });
    // Keep the internal FIFO chain healthy even if one delivery throws so
    // subsequent terminal output is never permanently silenced.
    this.chain = run.catch(() => {});
    return run;
  }

  push(bytes: Uint8Array, hidden: boolean): Promise<void> {
    if (this.disposed || !bytes.byteLength) return Promise.resolve();
    if (!hidden) {
      if (this.chunks.length > 0) {
        this.chunks.push(bytes);
        this.bufferedBytes += bytes.byteLength;
        return this.flush();
      }
      return this.enqueue(bytes);
    }

    this.chunks.push(bytes);
    this.bufferedBytes += bytes.byteLength;
    if (this.bufferedBytes >= this.maxBufferedBytes) {
      return this.flush();
    }
    if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush().catch(() => {});
      }, this.delayMs);
      (this.timer as unknown as { unref?: () => void }).unref?.();
    }
    return Promise.resolve();
  }

  flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.disposed || !this.chunks.length) return this.chain;
    const packed = this.takePacked();
    return this.enqueue(packed);
  }

  dispose() {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.chunks.length = 0;
    this.bufferedBytes = 0;
  }

  private takePacked(): Uint8Array {
    if (this.chunks.length === 1) {
      const only = this.chunks[0]!;
      this.chunks.length = 0;
      this.bufferedBytes = 0;
      return only;
    }
    const out = new Uint8Array(this.bufferedBytes);
    let offset = 0;
    for (let i = 0; i < this.chunks.length; i++) {
      const part = this.chunks[i]!;
      out.set(part, offset);
      offset += part.byteLength;
    }
    this.chunks.length = 0;
    this.bufferedBytes = 0;
    return out;
  }
}
