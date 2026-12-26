/**
 * Coalesces bursts of incoming terminal bytes while a pane is hidden so noisy
 * background agents do not contend with the foreground terminal on the main
 * thread, while preserving strict FIFO ordering, Kitty escape boundaries,
 * bounded memory, and instant flush when returning to view.
 */
export interface WriteCoalescerOptions {
  delayMs?: number;
  maxBufferedBytes?: number;
  /**
   * When true, visible foreground bursts arriving while xterm is actively
   * rendering a previous write are coalesced into a single packed write and
   * drained immediately when the in-flight write finishes, while applying
   * backpressure once `inFlightBytes + bufferedBytes >= maxBufferedBytes`.
   * Cuts multi-chunk cold-load replay latency dramatically without dropping
   * FIFO order or Kitty escape boundaries.
   */
  pipelineForeground?: boolean;
}

export class HiddenWriteCoalescer {
  private readonly deliver: (bytes: Uint8Array, background: boolean) => Promise<void>;
  private readonly delayMs: number;
  private readonly maxBufferedBytes: number;
  private readonly pipelineForeground: boolean;
  private chunks: Uint8Array[] = [];
  private bufferedBytes = 0;
  private bufferedBackground = false;
  private inFlightBytes = 0;
  private drainForeground = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private active = 0;
  private disposed = false;
  private pendingFit?: () => void;

  constructor(
    deliver: (bytes: Uint8Array, background: boolean) => Promise<void>,
    options: WriteCoalescerOptions = {},
  ) {
    this.deliver = deliver;
    this.delayMs = Math.max(16, options.delayMs ?? 180);
    this.maxBufferedBytes = Math.max(4096, options.maxBufferedBytes ?? 256 * 1024);
    this.pipelineForeground = options.pipelineForeground === true;
  }

  get hasPending() {
    return this.chunks.length > 0;
  }

  get isBusy() {
    return this.chunks.length > 0 || this.active > 0;
  }

  private enqueue(bytes: Uint8Array): Promise<void> {
    const background = this.bufferedBackground;
    this.bufferedBackground = false;
    this.active++;
    this.inFlightBytes += bytes.byteLength;
    const run = this.chain.then(async () => {
      try {
        if (!this.disposed) await this.deliver(bytes, background);
      } finally {
        this.active--;
        this.inFlightBytes = Math.max(0, this.inFlightBytes - bytes.byteLength);
        if (this.active === 0 && this.drainForeground && !this.disposed && this.chunks.length > 0) {
          this.drainForeground = false;
          if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
          }
          const packed = this.takePacked();
          void this.enqueue(packed).catch(() => {});
        }
        if (this.active === 0 && this.pendingFit) {
          const fit = this.pendingFit;
          this.pendingFit = undefined;
          fit();
        }
      }
    });
    // Keep the internal FIFO chain healthy even if one delivery throws so
    // subsequent terminal output is never permanently silenced.
    this.chain = run.catch(() => {});
    return run;
  }

  push(bytes: Uint8Array, hidden: boolean, background = hidden): Promise<void> {
    if (this.disposed || !bytes.byteLength) return Promise.resolve();
    // Only pack adjacent chunks with the same clipboard permissions. Preserve
    // the FIFO boundary so a new focused write cannot inherit a stale denial
    // and a delayed background write cannot acquire foreground privileges.
    const blocked = hidden || background;
    if (this.chunks.length && this.bufferedBackground !== blocked)
      void this.flush().catch(() => {});
    this.bufferedBackground = blocked;
    // A resize is waiting for the parser. Acknowledge new data only after it
    // is parsed so a busy stream cannot keep the grid change waiting forever.
    if (this.pendingFit) return this.enqueue(bytes);
    if (!hidden) {
      if (this.pipelineForeground) {
        if (this.timer !== undefined) {
          clearTimeout(this.timer);
          this.timer = undefined;
        }
        if (this.active > 0) {
          this.chunks.push(bytes);
          this.bufferedBytes += bytes.byteLength;
          this.drainForeground = true;
          return this.inFlightBytes + this.bufferedBytes >= this.maxBufferedBytes
            ? this.chain
            : Promise.resolve();
        }
        let payload = bytes;
        if (this.chunks.length > 0) {
          this.chunks.push(bytes);
          this.bufferedBytes += bytes.byteLength;
          payload = this.takePacked();
        }
        const run = this.enqueue(payload);
        return this.inFlightBytes >= this.maxBufferedBytes ? run : Promise.resolve();
      }
      if (this.chunks.length > 0) {
        this.chunks.push(bytes);
        this.bufferedBytes += bytes.byteLength;
        return this.flush();
      }
      return this.enqueue(bytes);
    }

    this.chunks.push(bytes);
    this.bufferedBytes += bytes.byteLength;
    if (this.inFlightBytes + this.bufferedBytes >= this.maxBufferedBytes) {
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

  /** Apply only the latest grid change after all old-width redraws, including
   * those received while xterm was still parsing the previous batch. */
  fitAfterWrites(fit: () => void) {
    if (this.disposed) return;
    if (!this.isBusy) return fit();
    this.pendingFit = fit;
    void this.flush().catch(() => {});
  }

  flush(): Promise<void> {
    this.drainForeground = false;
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
    this.pendingFit = undefined;
    this.drainForeground = false;
    this.inFlightBytes = 0;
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
