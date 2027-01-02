import {
  ProtocolError,
  toProtocolError,
  type BackendTerminalSession,
  type CallContext,
  type MethodInput,
  type TerminalDisplay,
  type UnaryMethod,
  type WatchSnapshot,
  type WorkbenchBackend,
} from "../protocol/index.ts";
import {
  BinaryFrameType,
  DEFAULT_WEB_CONFIG,
  encodeBinaryFrame,
  type ClientMessage,
  type ResumeChannelResult,
  type ResumeChannelState,
  type SerializedProtocolError,
  type ServerMessage,
} from "./protocol.ts";

export interface SocketSink {
  readonly open: boolean;
  readonly bufferedAmount: number;
  sendText(text: string): void;
  sendBinary(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface SessionHubOptions {
  backend: WorkbenchBackend;
  graceMs?: number;
  bufferBytes?: number;
  windowBytes?: number;
  highWaterBytes?: number;
  watchCoalesceMs?: number;
  /** Optional override for burst output coalescing (default 16ms). Set 0 to disable. */
  outputCoalesceMs?: number;
  outputCoalesceMaxBytes?: number;
  rpcTimeoutMs?: number;
  keepaliveMs?: number;
  deadTimeoutMs?: number;
  historyLines?: number;
}

function serializeError(error: unknown): SerializedProtocolError {
  if (error instanceof ProtocolError) {
    return { message: error.message, code: error.code, kind: error.kind };
  }
  const err = toProtocolError(error);
  return { message: err.message, code: err.code, kind: err.kind };
}

interface BufferedChunk {
  seq: number;
  bytes: Uint8Array;
}

/**
 * Bounded per-channel byte ring buffer storing sequenced terminal output chunks
 * so transient tunnel drops can replay exact missed bytes without clearing or
 * remounting xterm.
 */
export class OutputRingBuffer {
  readonly maxBytes: number;
  private chunks: BufferedChunk[] = [];
  private head = 0;
  private totalBytes = 0;
  private _lastSeq = 0;
  private _evictedThroughSeq = 0;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(4096, maxBytes);
  }

  get lastSeq(): number {
    return this._lastSeq;
  }

  get evictedThroughSeq(): number {
    return this._evictedThroughSeq;
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  push(bytes: Uint8Array): number {
    const seq = ++this._lastSeq;
    const copy = bytes.slice();
    this.chunks.push({ seq, bytes: copy });
    this.totalBytes += copy.byteLength;
    while (this.totalBytes > this.maxBytes && this.head < this.chunks.length) {
      const oldest = this.chunks[this.head++]!;
      this.totalBytes -= oldest.bytes.byteLength;
      this._evictedThroughSeq = oldest.seq;
    }
    this.compact();
    return seq;
  }

  /**
   * Returns chunks with `seq > afterSeq`, or `null` if the client fell behind
   * the evicted watermark and needs a single-terminal reset/re-attach.
   */
  readSince(afterSeq: number): BufferedChunk[] | null {
    if (afterSeq < this._evictedThroughSeq) return null;
    if (afterSeq >= this._lastSeq) return [];
    const out: BufferedChunk[] = [];
    for (let i = this.head; i < this.chunks.length; i++) {
      const item = this.chunks[i]!;
      if (item.seq > afterSeq) out.push(item);
    }
    return out;
  }

  clear(): void {
    this.chunks = [];
    this.head = 0;
    this.totalBytes = 0;
  }

  private compact(): void {
    if (this.head === this.chunks.length) {
      this.chunks.length = 0;
      this.head = 0;
    } else if (this.head >= 64 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }
}

interface AttachedChannel {
  id: number;
  terminal: string;
  controller: AbortController;
  session?: BackendTerminalSession;
  ring: OutputRingBuffer;
  visible: boolean;
  ready: boolean;
  ended: boolean;
  closedReason?: unknown;
  lostMessage?: string;
  /** Latest seq already sent on the currently attached live socket. */
  sentSeq: number;
  /** Remaining credits granted by the browser for live streaming. */
  creditBytes: number;
  /** Whether a background pause notice needs replay on return to foreground. */
  pausedDirty: boolean;
  /** Pending resize buffered if open is still in progress. */
  pendingResize?: { cols: number; rows: number };
  pendingFocus?: boolean;
  pendingFacts?: TerminalDisplay;
  /** Short burst coalescer state to pack rapid TUI/agent chunks into fewer WS frames. */
  coalesceChunks: Uint8Array[];
  coalesceBytes: number;
  coalesceTimer?: ReturnType<typeof setTimeout>;
  lastBurstAt: number;
}

interface WatchChannel {
  id: number;
  controller: AbortController;
  seq: number;
  latest?: WatchSnapshot;
  pendingSnapshot?: WatchSnapshot;
  coalesceTimer?: ReturnType<typeof setTimeout>;
  hasSentBaseline: boolean;
}

interface ScreenChannel {
  id: number;
  controller: AbortController;
}

type OutboxItem =
  | { priority: 0; kind: "text"; data: string }
  | { priority: 1; kind: "text"; data: string }
  | { priority: 2; kind: "binary"; channelId: number; seq: number; data: Uint8Array }
  | { priority: 2; kind: "end"; channelId: number; data: string }
  | { priority: 3; kind: "binary"; channelId: number; seq: number; data: Uint8Array }
  | { priority: 3; kind: "end"; channelId: number; data: string };

/**
 * Per-client logical session kept alive across transient WebSocket drops.
 * Guarantees:
 * - Disconnect/timeout never kills underlying herdr-core terminals (only detaches viewer after grace).
 * - Sequenced ring buffers allow zero-flicker, zero-clear resume after jitter or tunnel resets.
 * - Priority queue (P0 keepalive > P1 control > P2 foreground data > P3 background data) eliminates HOL starvation.
 * - Hidden terminals pause cross-border pushes while keeping recent bytes in the local ring buffer.
 */
export class ClientSession {
  readonly clientId: string;
  private readonly hub: SessionHub;
  private readonly peerId: string;
  private socket: SocketSink | null = null;
  private graceTimer?: ReturnType<typeof setTimeout>;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  private readonly rpcControllers = new Map<number, AbortController>();
  private readonly channels = new Map<number, AttachedChannel>();
  private watchChannel: WatchChannel | null = null;
  private readonly screenChannels = new Map<number, ScreenChannel>();

  private readonly p0: OutboxItem[] = [];
  private readonly p1: OutboxItem[] = [];
  private readonly p2: OutboxItem[] = [];
  private readonly p3: OutboxItem[] = [];

  constructor(clientId: string, hub: SessionHub) {
    this.clientId = clientId;
    this.hub = hub;
    this.peerId = `web:${clientId}`;
  }

  get isAttached(): boolean {
    return this.socket !== null && this.socket.open;
  }

  get activeChannelCount(): number {
    return this.channels.size;
  }

  private get ctx(): CallContext {
    return { peerId: this.peerId };
  }

  attachSocket(
    socket: SocketSink,
    hello: Extract<ClientMessage, { type: "hello" }>,
    existed = false,
  ): void {
    if (this.disposed) return;
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = undefined;
    }
    const previous = this.socket;
    this.socket = socket;
    if (previous && previous !== socket && previous.open) {
      try {
        previous.close(4000, "Replaced by newer connection");
      } catch {}
    }

    // Clear stale queued frames from the old socket; channels replay exact seqs cleanly.
    this.p0.length = 0;
    this.p1.length = 0;
    this.p2.length = 0;
    this.p3.length = 0;
    // Flush any in-flight burst chunks into their ring buffers immediately so
    // the replay watermark is always exact on reconnect.
    for (const ch of this.channels.values()) {
      this.flushChannelCoalesce(ch, false);
    }

    // Only report resumed=true when the server actually retained this session.
    const resumed = hello.resume === true && existed;
    if (!resumed) {
      // Fresh page load reusing the same clientId (or expired session): tear down
      // any stale streams from the previous page instance so nothing leaks or
      // sends unsolicited frames.
      for (const ctrl of this.rpcControllers.values()) ctrl.abort();
      this.rpcControllers.clear();
      this.closeWatch();
      for (const id of [...this.screenChannels.keys()]) this.closeScreen(id);
      for (const id of [...this.channels.keys()]) this.closeAttachChannel(id);
    }
    const channelResults: ResumeChannelResult[] = [];
    const replayTasks: Array<() => void> = [];

    if (resumed && Array.isArray(hello.channels)) {
      for (const req of hello.channels) {
        if (typeof req?.id !== "number" || typeof req?.lastSeq !== "number") continue;
        const ch = this.channels.get(req.id);
        if (!ch) {
          channelResults.push({ id: req.id, status: "missing", replayed: 0 });
          continue;
        }
        if (typeof req.visible === "boolean") ch.visible = req.visible;
        const missed = ch.ring.readSince(req.lastSeq);
        if (missed === null) {
          channelResults.push({ id: req.id, status: "reset", replayed: 0 });
          replayTasks.push(() => {
            this.enqueueJson(1, {
              type: "attach_reset",
              id: ch.id,
              reason: "Session replay buffer overflowed during disconnect",
            });
            this.closeAttachChannel(ch.id);
          });
          continue;
        }
        // Reset viewer credits on resume so replayed bytes are never blocked by stale credit debt.
        ch.creditBytes = this.hub.windowBytes;
        ch.sentSeq = req.lastSeq;
        ch.pausedDirty = !ch.visible && !ch.ended && missed.length > 0;
        channelResults.push({
          id: req.id,
          status: "resumed",
          replayed: missed.length,
          nextSeq: ch.ring.lastSeq,
        });
        replayTasks.push(() => {
          if (ch.ready) {
            this.enqueueJson(1, { type: "attach_ready", id: ch.id, resumed: true });
          }
          if (ch.visible || ch.ended) {
            for (const item of missed) {
              this.enqueueBinary(ch, item.seq, item.bytes, ch.visible ? 2 : 3);
              ch.sentSeq = item.seq;
            }
          }
          if (ch.ended) {
            const endMsg: ServerMessage =
              ch.lostMessage !== undefined
                ? { type: "attach_lost", id: ch.id, message: ch.lostMessage }
                : { type: "attach_closed", id: ch.id, reason: ch.closedReason };
            // Enqueue termination on the same FIFO priority queue as this channel's
            // output bytes so trailing output is NEVER dropped behind p1 control frames.
            this.enqueueChannelEnd(ch, endMsg, ch.visible ? 2 : 3);
            this.channels.delete(ch.id);
          }
        });
      }
    }

    this.enqueueJson(1, {
      type: "welcome",
      resumed,
      watchActive: this.watchChannel !== null,
      serverTime: Date.now(),
      graceMs: this.hub.graceMs,
      windowBytes: this.hub.windowBytes,
      historyLines: this.hub.historyLines,
      keepaliveMs: this.hub.keepaliveMs,
      deadTimeoutMs: this.hub.deadTimeoutMs,
      rpcTimeoutMs: this.hub.rpcTimeoutMs,
      ...(resumed ? { channels: channelResults } : {}),
    });

    // Skip resending watch_snapshot only when the client already holds the exact current seq.
    const watchSeqChanged =
      typeof hello.lastWatchSeq !== "number" ||
      (this.watchChannel !== null && this.watchChannel.seq !== hello.lastWatchSeq);
    if (resumed && this.watchChannel?.latest && watchSeqChanged) {
      this.enqueueJson(1, {
        type: "watch_snapshot",
        id: this.watchChannel.id,
        seq: this.watchChannel.seq,
        snapshot: this.watchChannel.latest,
      });
    }

    for (const task of replayTasks) task();
    this.drain();
  }

  detachSocket(socket: SocketSink): void {
    if (this.socket !== socket) return;
    this.socket = null;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.p0.length = 0;
    this.p1.length = 0;
    this.p2.length = 0;
    this.p3.length = 0;
    // Flush any in-flight burst chunks into their ring buffers immediately so
    // the replay watermark is always exact on reconnect.
    for (const ch of this.channels.values()) {
      this.flushChannelCoalesce(ch, false);
    }
    if (this.disposed) return;
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      if (!this.socket) this.hub.expireSession(this.clientId);
    }, this.hub.graceMs);
    this.graceTimer.unref?.();
  }

  handleMessage(msg: ClientMessage): void {
    if (this.disposed) return;
    switch (msg.type) {
      case "ping":
        if (typeof msg.id !== "number") break;
        this.enqueueJson(0, { type: "pong", id: msg.id, ts: msg.ts, serverTime: Date.now() });
        this.drain();
        break;
      case "rpc":
        if (typeof msg.id !== "number" || typeof msg.method !== "string") break;
        void this.handleRpc(msg.id, msg.method, msg.request);
        break;
      case "rpc_cancel": {
        if (typeof msg.id !== "number") break;
        const ctrl = this.rpcControllers.get(msg.id);
        if (ctrl) {
          this.rpcControllers.delete(msg.id);
          ctrl.abort();
        }
        break;
      }
      case "watch_open":
        if (typeof msg.id !== "number") break;
        this.openWatch(msg.id);
        break;
      case "watch_close":
        if (typeof msg.id !== "number") break;
        if (this.watchChannel && this.watchChannel.id === msg.id) {
          this.closeWatch();
        }
        break;
      case "screen_open":
        if (typeof msg.id !== "number" || typeof msg.request?.id !== "string") break;
        this.openScreen(msg.id, msg.request.id);
        break;
      case "screen_close":
        if (typeof msg.id !== "number") break;
        this.closeScreen(msg.id);
        break;
      case "attach_open":
        if (
          typeof msg.id !== "number" ||
          !msg.request ||
          typeof msg.request.terminal !== "string"
        ) {
          break;
        }
        void this.openAttach(msg.id, msg.request, msg.visible !== false);
        break;
      case "attach_resize": {
        if (
          typeof msg.id !== "number" ||
          !Number.isInteger(msg.cols) ||
          !Number.isInteger(msg.rows)
        ) {
          break;
        }
        const ch = this.channels.get(msg.id);
        if (!ch || ch.ended) break;
        if (ch.session) ch.session.resize(msg.cols, msg.rows);
        else ch.pendingResize = { cols: msg.cols, rows: msg.rows };
        break;
      }
      case "attach_focus": {
        if (typeof msg.id !== "number" || typeof msg.active !== "boolean") break;
        const ch = this.channels.get(msg.id);
        if (!ch || ch.ended) break;
        if (ch.session) ch.session.focus(msg.active);
        else ch.pendingFocus = msg.active;
        break;
      }
      case "attach_facts": {
        if (typeof msg.id !== "number" || !msg.display || typeof msg.display !== "object") break;
        const ch = this.channels.get(msg.id);
        if (!ch || ch.ended) break;
        if (ch.session) ch.session.facts(msg.display);
        else ch.pendingFacts = msg.display;
        break;
      }
      case "attach_visibility": {
        if (typeof msg.id !== "number" || typeof msg.visible !== "boolean") break;
        const ch = this.channels.get(msg.id);
        if (!ch) break;
        const becameVisible = !ch.visible && msg.visible;
        ch.visible = msg.visible;
        if (becameVisible && ch.pausedDirty) {
          this.flushPausedChannel(ch);
        }
        break;
      }
      case "attach_credit": {
        if (typeof msg.id !== "number") break;
        const ch = this.channels.get(msg.id);
        if (!ch || !Number.isFinite(msg.bytes) || msg.bytes <= 0) break;
        ch.creditBytes = Math.min(this.hub.windowBytes * 2, ch.creditBytes + Math.floor(msg.bytes));
        this.flushChannelTail(ch);
        this.drain();
        break;
      }
      case "attach_close":
        if (typeof msg.id !== "number") break;
        this.closeAttachChannel(msg.id);
        break;
    }
  }

  handleBinary(channelId: number, payload: Uint8Array, automatic: boolean): void {
    const ch = this.channels.get(channelId);
    if (!ch || ch.ended || !ch.session) return;
    try {
      ch.session.input(payload, automatic);
    } catch (error) {
      if (error instanceof ProtocolError && error.kind === "terminal_detached") return;
      this.enqueueJson(1, {
        type: "attach_lost",
        id: channelId,
        message: serializeError(error).message,
      });
      this.drain();
    }
  }

  private async handleRpc(id: number, method: UnaryMethod, request: unknown): Promise<void> {
    const ctrl = new AbortController();
    this.rpcControllers.set(id, ctrl);
    try {
      const value = await this.hub.backend.call(method, request as MethodInput<UnaryMethod>, {
        peerId: this.peerId,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted || this.disposed) return;
      this.enqueueJson(1, { type: "rpc_result", id, ok: true, value });
    } catch (error) {
      if (ctrl.signal.aborted || this.disposed) return;
      this.enqueueJson(1, { type: "rpc_result", id, ok: false, error: serializeError(error) });
    } finally {
      if (this.rpcControllers.get(id) === ctrl) this.rpcControllers.delete(id);
      this.drain();
    }
  }

  private openWatch(id: number): void {
    this.closeWatch();
    const ctrl = new AbortController();
    const ch: WatchChannel = {
      id,
      controller: ctrl,
      seq: 0,
      hasSentBaseline: false,
    };
    this.watchChannel = ch;
    void (async () => {
      try {
        for await (const snapshot of this.hub.backend.watch(ctrl.signal, this.ctx)) {
          if (ctrl.signal.aborted || this.watchChannel !== ch || this.disposed) break;
          ch.latest = snapshot;
          const urgent = !ch.hasSentBaseline || snapshot.docs || snapshot.machines;
          if (urgent) {
            if (ch.coalesceTimer) {
              clearTimeout(ch.coalesceTimer);
              ch.coalesceTimer = undefined;
            }
            ch.pendingSnapshot = undefined;
            ch.hasSentBaseline = true;
            this.enqueueJson(1, {
              type: "watch_snapshot",
              id: ch.id,
              seq: ++ch.seq,
              snapshot,
            });
            this.drain();
          } else {
            ch.pendingSnapshot = snapshot;
            if (!ch.coalesceTimer) {
              ch.coalesceTimer = setTimeout(() => {
                ch.coalesceTimer = undefined;
                if (this.watchChannel !== ch || ctrl.signal.aborted || !ch.pendingSnapshot) return;
                const next = ch.pendingSnapshot;
                ch.pendingSnapshot = undefined;
                this.enqueueJson(1, {
                  type: "watch_snapshot",
                  id: ch.id,
                  seq: ++ch.seq,
                  snapshot: next,
                });
                this.drain();
              }, this.hub.watchCoalesceMs);
              ch.coalesceTimer.unref?.();
            }
          }
        }
      } catch (error) {
        if (!ctrl.signal.aborted && this.watchChannel === ch && !this.disposed) {
          this.enqueueJson(1, {
            type: "watch_error",
            id: ch.id,
            error: serializeError(error),
          });
          this.drain();
        }
      } finally {
        if (ch.coalesceTimer) {
          clearTimeout(ch.coalesceTimer);
          ch.coalesceTimer = undefined;
        }
        if (this.watchChannel === ch) this.watchChannel = null;
      }
    })();
  }

  private closeWatch(): void {
    if (!this.watchChannel) return;
    const ch = this.watchChannel;
    this.watchChannel = null;
    if (ch.coalesceTimer) {
      clearTimeout(ch.coalesceTimer);
      ch.coalesceTimer = undefined;
    }
    ch.controller.abort();
  }

  private openScreen(id: number, screenId: string): void {
    this.closeScreen(id);
    const ctrl = new AbortController();
    const ch: ScreenChannel = { id, controller: ctrl };
    this.screenChannels.set(id, ch);
    void (async () => {
      try {
        for await (const event of this.hub.backend.screen(screenId, ctrl.signal, this.ctx)) {
          if (ctrl.signal.aborted || this.disposed) break;
          this.enqueueJson(1, { type: "screen_event", id, event });
          this.drain();
        }
      } catch (error) {
        if (!ctrl.signal.aborted && !this.disposed) {
          this.enqueueJson(1, {
            type: "screen_error",
            id,
            error: serializeError(error),
          });
          this.drain();
        }
      } finally {
        if (this.screenChannels.get(id) === ch) this.screenChannels.delete(id);
      }
    })();
  }

  private closeScreen(id: number): void {
    const ch = this.screenChannels.get(id);
    if (!ch) return;
    this.screenChannels.delete(id);
    ch.controller.abort();
  }

  private async openAttach(
    id: number,
    request: { terminal: string; cols: number; rows: number; display?: TerminalDisplay },
    visible: boolean,
  ): Promise<void> {
    this.closeAttachChannel(id);
    const ctrl = new AbortController();
    const ch: AttachedChannel = {
      id,
      terminal: request.terminal,
      controller: ctrl,
      ring: new OutputRingBuffer(this.hub.bufferBytes),
      visible,
      ready: false,
      ended: false,
      sentSeq: 0,
      creditBytes: this.hub.windowBytes,
      pausedDirty: false,
      coalesceChunks: [],
      coalesceBytes: 0,
      lastBurstAt: 0,
    };
    this.channels.set(id, ch);

    try {
      const session = await this.hub.backend.attach(request, ctrl.signal, this.ctx);
      if (ctrl.signal.aborted || this.channels.get(id) !== ch || this.disposed) {
        session.detach();
        return;
      }
      ch.session = session;
      if (ch.pendingFacts) {
        session.facts(ch.pendingFacts);
        ch.pendingFacts = undefined;
      }
      if (ch.pendingResize) {
        session.resize(ch.pendingResize.cols, ch.pendingResize.rows);
        ch.pendingResize = undefined;
      }
      if (ch.pendingFocus !== undefined) {
        session.focus(ch.pendingFocus);
        ch.pendingFocus = undefined;
      }

      for await (const frame of session.output) {
        if (ctrl.signal.aborted || this.channels.get(id) !== ch || this.disposed) break;
        if (frame.kind === "ready") {
          ch.ready = true;
          this.enqueueJson(1, { type: "attach_ready", id });
          this.drain();
        } else if (frame.kind === "data") {
          this.pushChannelData(ch, frame.bytes);
        } else if (frame.kind === "closed") {
          this.flushChannelCoalesce(ch, false);
          ch.ended = true;
          ch.closedReason = frame.reason;
          if (this.isAttached) {
            const prio: 2 | 3 = ch.visible ? 2 : 3;
            this.enqueueFinalTail(ch, prio);
            this.enqueueChannelEnd(ch, { type: "attach_closed", id, reason: frame.reason }, prio);
            this.drain();
            this.channels.delete(id);
          }
          break;
        } else {
          this.flushChannelCoalesce(ch, false);
          ch.ended = true;
          ch.lostMessage = "Lost the core connection";
          if (this.isAttached) {
            const prio: 2 | 3 = ch.visible ? 2 : 3;
            this.enqueueFinalTail(ch, prio);
            this.enqueueChannelEnd(ch, { type: "attach_lost", id, message: ch.lostMessage }, prio);
            this.drain();
            this.channels.delete(id);
          }
          break;
        }
      }
    } catch (error) {
      if (!ctrl.signal.aborted && this.channels.get(id) === ch && !this.disposed) {
        this.flushChannelCoalesce(ch, false);
        ch.ended = true;
        ch.lostMessage = serializeError(error).message;
        if (this.isAttached) {
          const prio: 2 | 3 = ch.visible ? 2 : 3;
          this.enqueueFinalTail(ch, prio);
          this.enqueueChannelEnd(ch, { type: "attach_lost", id, message: ch.lostMessage }, prio);
          this.drain();
          this.channels.delete(id);
        }
      }
    } finally {
      ch.session?.detach();
      ch.session = undefined;
    }
  }

  /**
   * Adaptive burst coalescer:
   * - Idle / first chunk dispatches immediately (0ms added delay for typing echo).
   * - Rapid back-to-back chunks within `outputCoalesceMs` (16ms) merge into one
   *   binary WS frame (up to 64 KiB) to slash cross-border framing/TLS overhead.
   */
  private pushChannelData(ch: AttachedChannel, bytes: Uint8Array): void {
    if (!bytes.byteLength) return;
    const windowMs = this.hub.outputCoalesceMs;
    const now = Date.now();
    const shouldImmediate =
      windowMs <= 0 ||
      !this.isAttached ||
      !ch.visible ||
      (ch.coalesceBytes === 0 &&
        now - ch.lastBurstAt > windowMs &&
        (this.socket?.bufferedAmount ?? 0) === 0);

    ch.lastBurstAt = now;
    if (shouldImmediate) {
      if (ch.coalesceBytes > 0) this.flushChannelCoalesce(ch, false);
      this.commitChannelBytes(ch, bytes);
      return;
    }

    ch.coalesceChunks.push(bytes.slice());
    ch.coalesceBytes += bytes.byteLength;
    if (ch.coalesceBytes >= this.hub.outputCoalesceMaxBytes) {
      this.flushChannelCoalesce(ch, true);
      return;
    }
    if (!ch.coalesceTimer) {
      ch.coalesceTimer = setTimeout(() => {
        ch.coalesceTimer = undefined;
        this.flushChannelCoalesce(ch, true);
      }, windowMs);
      ch.coalesceTimer.unref?.();
    }
  }

  private flushChannelCoalesce(ch: AttachedChannel, doDrain: boolean): void {
    if (ch.coalesceTimer) {
      clearTimeout(ch.coalesceTimer);
      ch.coalesceTimer = undefined;
    }
    if (ch.coalesceBytes === 0) return;
    let payload: Uint8Array;
    if (ch.coalesceChunks.length === 1) {
      payload = ch.coalesceChunks[0]!;
    } else {
      payload = new Uint8Array(ch.coalesceBytes);
      let offset = 0;
      for (const chunk of ch.coalesceChunks) {
        payload.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    ch.coalesceChunks.length = 0;
    ch.coalesceBytes = 0;
    this.commitChannelBytes(ch, payload, doDrain);
  }

  private commitChannelBytes(ch: AttachedChannel, bytes: Uint8Array, doDrain = true): void {
    const seq = ch.ring.push(bytes);
    if (!this.isAttached) return;
    if (!ch.visible) {
      ch.pausedDirty = true;
      return;
    }
    if (ch.creditBytes <= 0 || ch.sentSeq < seq - 1) {
      ch.pausedDirty = true;
      return;
    }
    ch.creditBytes -= bytes.byteLength;
    ch.sentSeq = seq;
    this.enqueueBinary(ch, seq, bytes, 2);
    if (doDrain) this.drain();
  }

  /**
   * Flush any remaining unsent ring bytes right before a terminal's final
   * attach_closed/attach_lost frame, bypassing stale credit pauses because
   * the channel is permanently ending and total bytes stay bounded by ring size.
   */
  private enqueueFinalTail(ch: AttachedChannel, priority: 2 | 3): void {
    const missed = ch.ring.readSince(ch.sentSeq);
    if (!missed) return;
    for (const chunk of missed) {
      ch.sentSeq = chunk.seq;
      this.enqueueBinary(ch, chunk.seq, chunk.bytes, priority);
    }
    ch.pausedDirty = false;
  }

  private flushPausedChannel(ch: AttachedChannel): void {
    this.flushChannelCoalesce(ch, false);
    const missed = ch.ring.readSince(ch.sentSeq);
    if (missed === null) {
      ch.pausedDirty = false;
      this.enqueueJson(1, {
        type: "attach_reset",
        id: ch.id,
        reason: "Background terminal buffer rotated while hidden",
      });
      this.closeAttachChannel(ch.id);
      this.drain();
      return;
    }
    this.flushChannelTail(ch, missed);
    this.drain();
  }

  private flushChannelTail(ch: AttachedChannel, preloaded?: BufferedChunk[]): void {
    if (!this.isAttached || !ch.visible || ch.creditBytes <= 0) return;
    const missed = preloaded ?? ch.ring.readSince(ch.sentSeq);
    if (missed === null) {
      ch.pausedDirty = false;
      this.enqueueJson(1, {
        type: "attach_reset",
        id: ch.id,
        reason: "Terminal buffer rotated while waiting for credit",
      });
      this.closeAttachChannel(ch.id);
      return;
    }
    for (const chunk of missed) {
      if (ch.creditBytes <= 0) {
        ch.pausedDirty = true;
        return;
      }
      ch.creditBytes -= chunk.bytes.byteLength;
      ch.sentSeq = chunk.seq;
      this.enqueueBinary(ch, chunk.seq, chunk.bytes, 2);
    }
    ch.pausedDirty = false;
  }

  private closeAttachChannel(id: number): void {
    const ch = this.channels.get(id);
    if (!ch) return;
    this.channels.delete(id);
    if (ch.coalesceTimer) {
      clearTimeout(ch.coalesceTimer);
      ch.coalesceTimer = undefined;
    }
    ch.coalesceChunks.length = 0;
    ch.coalesceBytes = 0;
    ch.controller.abort();
    ch.session?.detach();
    ch.ring.clear();
  }

  private enqueueJson(priority: 0 | 1, msg: ServerMessage): void {
    if (!this.isAttached) return;
    const item: OutboxItem = { priority, kind: "text", data: JSON.stringify(msg) };
    if (priority === 0) this.p0.push(item);
    else this.p1.push(item);
  }

  private enqueueBinary(
    ch: AttachedChannel,
    seq: number,
    bytes: Uint8Array,
    priority: 2 | 3,
  ): void {
    if (!this.isAttached) return;
    const frame = encodeBinaryFrame(BinaryFrameType.DATA_DOWN, ch.id, seq, bytes);
    const item: OutboxItem = { priority, kind: "binary", channelId: ch.id, seq, data: frame };
    if (priority === 2) this.p2.push(item);
    else this.p3.push(item);
  }

  private enqueueChannelEnd(ch: AttachedChannel, msg: ServerMessage, priority: 2 | 3): void {
    if (!this.isAttached) return;
    const item: OutboxItem = { priority, kind: "end", channelId: ch.id, data: JSON.stringify(msg) };
    if (priority === 2) this.p2.push(item);
    else this.p3.push(item);
  }

  /**
   * Fair round-robin pop within a priority queue so a noisy split pane cannot
   * monopolize bandwidth while another visible split pane is waiting to echo.
   */
  private takeFair(queue: OutboxItem[]): OutboxItem {
    if (queue.length <= 1) return queue.shift()!;
    const first = queue[0]!;
    if (first.kind === "text") return queue.shift()!;
    const prevChannel = this.lastDrainedChannel;
    if (first.channelId !== prevChannel) {
      this.lastDrainedChannel = first.channelId;
      return queue.shift()!;
    }
    const altIdx = queue.findIndex(
      (item) => item.kind !== "text" && item.channelId !== prevChannel,
    );
    if (altIdx > 0) {
      const [alt] = queue.splice(altIdx, 1);
      if (alt && alt.kind !== "text") this.lastDrainedChannel = alt.channelId;
      return alt!;
    }
    return queue.shift()!;
  }

  private lastDrainedChannel = -1;

  private drain(): void {
    const sock = this.socket;
    if (!sock || !sock.open) return;

    // P0 (keepalive/pong) and P1 (control RPC/errors/watch) always flush immediately.
    while (this.p0.length > 0 && sock.open) {
      const item = this.p0.shift()!;
      if (item.kind === "text") sock.sendText(item.data);
    }
    while (this.p1.length > 0 && sock.open) {
      const item = this.p1.shift()!;
      if (item.kind === "text") sock.sendText(item.data);
    }

    // Gate bulk terminal output (P2/P3) behind socket high-water mark so slow
    // cross-border links never bloat Node RAM or starve control messages.
    // Channel end frames (attach_closed/lost) share this FIFO queue so trailing
    // bytes are always delivered before channel teardown.
    while (this.p2.length > 0 && sock.open) {
      if (sock.bufferedAmount >= this.hub.highWaterBytes) {
        this.scheduleDrain();
        return;
      }
      const item = this.takeFair(this.p2);
      if (item.kind === "binary") sock.sendBinary(item.data);
      else if (item.kind === "end") sock.sendText(item.data);
    }
    while (this.p3.length > 0 && sock.open) {
      if (sock.bufferedAmount >= this.hub.highWaterBytes) {
        this.scheduleDrain();
        return;
      }
      const item = this.takeFair(this.p3);
      if (item.kind === "binary") sock.sendBinary(item.data);
      else if (item.kind === "end") sock.sendText(item.data);
    }
  }

  private scheduleDrain(): void {
    if (this.flushTimer || this.disposed) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.drain();
    }, 32);
    this.flushTimer.unref?.();
  }

  /** Detach all viewer streams (never kills underlying herdr-core terminals). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = undefined;
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    for (const ctrl of this.rpcControllers.values()) ctrl.abort();
    this.rpcControllers.clear();
    this.closeWatch();
    for (const id of [...this.screenChannels.keys()]) this.closeScreen(id);
    for (const id of [...this.channels.keys()]) this.closeAttachChannel(id);
    const sock = this.socket;
    this.socket = null;
    if (sock && sock.open) {
      try {
        sock.close(1001, "Session disposed");
      } catch {}
    }
  }
}

export class SessionHub {
  readonly backend: WorkbenchBackend;
  readonly graceMs: number;
  readonly bufferBytes: number;
  readonly windowBytes: number;
  readonly highWaterBytes: number;
  readonly watchCoalesceMs: number;
  readonly outputCoalesceMs: number;
  readonly outputCoalesceMaxBytes: number;
  readonly rpcTimeoutMs: number;
  readonly keepaliveMs: number;
  readonly deadTimeoutMs: number;
  readonly historyLines: number;
  private readonly sessions = new Map<string, ClientSession>();

  constructor(options: SessionHubOptions) {
    this.backend = options.backend;
    this.graceMs = options.graceMs ?? DEFAULT_WEB_CONFIG.graceMs;
    this.bufferBytes = options.bufferBytes ?? DEFAULT_WEB_CONFIG.bufferBytes;
    this.windowBytes = options.windowBytes ?? DEFAULT_WEB_CONFIG.windowBytes;
    this.highWaterBytes = options.highWaterBytes ?? DEFAULT_WEB_CONFIG.highWaterBytes;
    this.watchCoalesceMs = options.watchCoalesceMs ?? DEFAULT_WEB_CONFIG.watchCoalesceMs;
    this.outputCoalesceMs = options.outputCoalesceMs ?? DEFAULT_WEB_CONFIG.outputCoalesceMs;
    this.outputCoalesceMaxBytes =
      options.outputCoalesceMaxBytes ?? DEFAULT_WEB_CONFIG.outputCoalesceMaxBytes;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_WEB_CONFIG.rpcTimeoutMs;
    this.keepaliveMs = options.keepaliveMs ?? DEFAULT_WEB_CONFIG.keepaliveMs;
    this.deadTimeoutMs = options.deadTimeoutMs ?? DEFAULT_WEB_CONFIG.deadTimeoutMs;
    this.historyLines = options.historyLines ?? DEFAULT_WEB_CONFIG.historyLines;
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  getOrCreateSession(clientId: string): { session: ClientSession; existed: boolean } {
    const existing = this.sessions.get(clientId);
    if (existing) return { session: existing, existed: true };
    const created = new ClientSession(clientId, this);
    this.sessions.set(clientId, created);
    return { session: created, existed: false };
  }

  expireSession(clientId: string): void {
    const session = this.sessions.get(clientId);
    if (!session) return;
    this.sessions.delete(clientId);
    session.dispose();
  }

  dispose(): void {
    for (const session of this.sessions.values()) session.dispose();
    this.sessions.clear();
  }
}

export type { ResumeChannelState };
