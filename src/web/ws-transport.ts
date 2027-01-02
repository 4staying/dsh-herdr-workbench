import {
  toError,
  type MethodInput,
  type MethodResult,
  type ScreenEvent,
  type StreamHandle,
  type StreamItemOf,
  type TerminalAttachOptions,
  type TerminalChannel,
  type TerminalDisplay,
  type UnaryMethod,
  type WatchSnapshot,
  type WorkbenchTransport,
} from "../protocol/index.ts";
import {
  BinaryFrameType,
  DEFAULT_WEB_CONFIG,
  decodeBinaryFrame,
  encodeBinaryFrame,
  type ClientMessage,
  type ServerMessage,
} from "./protocol.ts";
import { resolveWsUrl } from "./url.ts";

export type ConnectionHealth = "connecting" | "online" | "slow" | "reconnecting" | "auth_required";

export interface ConnectionSnapshot {
  health: ConnectionHealth;
  rttMs: number | null;
  attempt: number;
  nextRetryAt: number | null;
  lastInboundAt: number | null;
  silentMs: number;
  resumedCount: number;
  /** Elapsed ms since the last user keystroke awaiting output echo (0 when idle). */
  pendingEchoMs: number;
}

const IDEMPOTENT_METHODS: ReadonlySet<UnaryMethod> = new Set<UnaryMethod>([
  "hello",
  "machines",
  "getTerminal",
  "programs",
  "docGet",
  "sshHosts",
  "coreCandidates",
  "coreStatus",
  "checkCoreUpdate",
  "installedAgents",
  "folders",
  "screens",
]);

const CREDIT_BATCH_BYTES = 64 * 1024;
const CREDIT_BATCH_DELAY_MS = 120;
const CLIENT_ID_STORAGE_KEY = "herdr.web.clientId";

function getOrCreateClientId(): string {
  try {
    const existing = sessionStorage.getItem(CLIENT_ID_STORAGE_KEY);
    if (existing && /^[A-Za-z0-9_-]{8,128}$/.test(existing)) return existing;
    const generated =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    sessionStorage.setItem(CLIENT_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  }
}

function defaultWsUrl(): string {
  return resolveWsUrl();
}

export interface WsTransportOptions {
  url?: string;
  clientId?: string;
  rpcTimeoutMs?: number;
  keepaliveMs?: number;
  deadTimeoutMs?: number;
  slowRttMs?: number;
  silentWarnMs?: number;
  /** Optional auth probe called after unexpected WS close (distinguishes 401 from 502/504/jitter). */
  checkAuth?: () => Promise<boolean | null>;
  onAuthRequired?: () => void;
  /** Test seam for injecting a custom WebSocket constructor. */
  WebSocketImpl?: typeof WebSocket;
}

interface PendingRpc {
  id: number;
  method: UnaryMethod;
  request: unknown;
  sent: boolean;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface ActiveWatch {
  id: number;
  queue: WatchSnapshot[];
  wake?: () => void;
  ended: boolean;
  error?: Error;
  signal: AbortSignal;
  dispose: () => void;
}

interface ActiveScreen {
  id: number;
  screenId: string;
  queue: ScreenEvent[];
  wake?: () => void;
  ended: boolean;
  error?: Error;
  signal: AbortSignal;
  dispose: () => void;
}

interface ActiveAttach {
  id: number;
  address: string;
  cols: number;
  rows: number;
  display?: TerminalDisplay;
  visible: boolean;
  active: boolean;
  lastSeq: number;
  opened: boolean;
  ready: boolean;
  ended: boolean;
  pendingCredit: number;
  creditTimer?: ReturnType<typeof setTimeout>;
  resizeTimer?: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
  pendingInput: Array<{ bytes: Uint8Array; automatic: boolean }>;
  options: TerminalAttachOptions;
  resolveOpen?: (channel: TerminalChannel) => void;
  rejectOpen?: (error: Error) => void;
  channel: TerminalChannel;
}

/**
 * High-latency, jitter-tolerant WebSocket transport with Mosh-style session resume.
 *
 * Designed for 2s-10s cross-border RTT and flaky tunnels behind bastion proxies:
 * - Any inbound frame refreshes liveness (no false ping timeouts under output bursts).
 * - Differentiates `slow` (RTT >= 2s or silent >= 15s) from `reconnecting` (>= 90s silent or close).
 * - Never drops terminal xterm state on transient disconnects; replays missed bytes by `seq`.
 * - Unlimited exponential backoff with jitter + instant wake on `online`/`visibilitychange`.
 * - Never logs the user out on 502/504/timeout — only explicit HTTP 401 triggers `auth_required`.
 */
export class WsWorkbenchTransport implements WorkbenchTransport {
  readonly url: string;
  readonly clientId: string;
  private readonly wsCtor: typeof WebSocket;
  private readonly checkAuth?: () => Promise<boolean | null>;
  private readonly onAuthRequired?: () => void;

  private rpcTimeoutMs: number;
  private keepaliveMs: number;
  private deadTimeoutMs: number;
  private readonly slowRttMs: number;
  private readonly silentWarnMs: number;

  private ws: WebSocket | null = null;
  private disposed = false;
  private nextId = 1;
  private hasEverWelcomed = false;
  private socketWelcomed = false;
  private health: ConnectionHealth = "connecting";
  private rttMs: number | null = null;
  private attempt = 0;
  private nextRetryAt: number | null = null;
  private lastInboundAt: number | null = null;
  private socketOpenedAt: number | null = null;
  private lastWatchSeq = 0;
  private awaitingEcho: { channelId: number; at: number } | null = null;
  private resumedCount = 0;
  private backoffMs = 1000;

  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private keepaliveTimer?: ReturnType<typeof setInterval>;
  private healthTimer?: ReturnType<typeof setInterval>;
  private readonly pingSentAt = new Map<number, number>();
  private readonly listeners = new Set<(snap: ConnectionSnapshot) => void>();

  private readonly rpcs = new Map<number, PendingRpc>();
  private watch: ActiveWatch | null = null;
  private readonly screens = new Map<number, ActiveScreen>();
  private readonly attaches = new Map<number, ActiveAttach>();

  private readonly onOnlineBound = () => this.reconnectNow();
  private readonly onVisibilityBound = () => {
    if (typeof document !== "undefined" && !document.hidden) {
      if (this.health === "reconnecting") this.reconnectNow();
      else if (this.socketWelcomed) this.sendPing();
    }
  };

  constructor(options: WsTransportOptions = {}) {
    this.url = options.url ?? defaultWsUrl();
    this.clientId = options.clientId ?? getOrCreateClientId();
    this.wsCtor = options.WebSocketImpl ?? globalThis.WebSocket;
    this.checkAuth = options.checkAuth;
    this.onAuthRequired = options.onAuthRequired;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_WEB_CONFIG.rpcTimeoutMs;
    this.keepaliveMs = options.keepaliveMs ?? DEFAULT_WEB_CONFIG.keepaliveMs;
    this.deadTimeoutMs = options.deadTimeoutMs ?? DEFAULT_WEB_CONFIG.deadTimeoutMs;
    this.slowRttMs = options.slowRttMs ?? DEFAULT_WEB_CONFIG.slowRttMs;
    this.silentWarnMs = options.silentWarnMs ?? DEFAULT_WEB_CONFIG.silentWarnMs;

    if (typeof window !== "undefined") {
      window.addEventListener("online", this.onOnlineBound);
      document.addEventListener("visibilitychange", this.onVisibilityBound);
    }

    const healthIntervalMs = Math.min(2500, Math.max(50, Math.floor(this.deadTimeoutMs / 3)));
    this.healthTimer = setInterval(() => this.evaluateHealth(), healthIntervalMs);
    (this.healthTimer as unknown as { unref?: () => void }).unref?.();
    this.openSocket();
  }

  getSnapshot(): ConnectionSnapshot {
    const now = Date.now();
    const pendingEchoMs = this.awaitingEcho === null ? 0 : Math.max(0, now - this.awaitingEcho.at);
    return {
      health: this.health,
      rttMs: this.rttMs,
      attempt: this.attempt,
      nextRetryAt: this.nextRetryAt,
      lastInboundAt: this.lastInboundAt,
      silentMs: this.lastInboundAt === null ? 0 : Math.max(0, now - this.lastInboundAt),
      resumedCount: this.resumedCount,
      pendingEchoMs: pendingEchoMs > 30_000 ? 0 : pendingEchoMs,
    };
  }

  getRttMs(): number | undefined {
    return this.rttMs ?? undefined;
  }

  subscribe(listener: (snap: ConnectionSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  reconnectNow(): void {
    if (this.disposed || this.health === "auth_required") return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.nextRetryAt = null;
    if (
      this.ws &&
      (this.ws.readyState === this.wsCtor.OPEN || this.ws.readyState === this.wsCtor.CONNECTING)
    ) {
      if (this.socketWelcomed) {
        this.sendPing();
        return;
      }
      return;
    }
    this.openSocket();
  }

  notifyAuthRestored(): void {
    if (this.disposed) return;
    this.attempt = 0;
    this.backoffMs = 1000;
    this.health = "connecting";
    this.emitSnapshot();
    this.openSocket();
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) fn(snap);
  }

  private setHealth(next: ConnectionHealth): void {
    if (this.health === next) return;
    this.health = next;
    this.emitSnapshot();
  }

  private evaluateHealth(): void {
    if (this.disposed || this.health === "auth_required") return;
    const now = Date.now();
    if (!this.socketWelcomed) {
      if (this.ws && this.socketOpenedAt !== null) {
        const handshakeLimit = Math.min(this.deadTimeoutMs, 45_000);
        if (now - this.socketOpenedAt >= handshakeLimit) {
          const wedged = this.ws;
          try {
            wedged.close(4008, "Handshake timeout");
          } catch {}
          this.handleSocketClose(wedged);
        }
      }
      return;
    }
    if (!this.ws || this.ws.readyState !== this.wsCtor.OPEN) return;
    const silent = this.lastInboundAt === null ? 0 : now - this.lastInboundAt;
    if (silent >= this.deadTimeoutMs) {
      try {
        this.ws.close(4008, "Silent link timeout");
      } catch {}
      this.handleSocketClose(this.ws);
      return;
    }
    if (silent >= this.silentWarnMs || (this.rttMs !== null && this.rttMs >= this.slowRttMs)) {
      this.setHealth("slow");
    } else {
      this.setHealth("online");
    }
    if (this.awaitingEcho !== null) {
      if (now - this.awaitingEcho.at > 30_000) this.awaitingEcho = null;
      this.emitSnapshot();
    }
  }

  private openSocket(): void {
    if (this.disposed || this.health === "auth_required") return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.nextRetryAt = null;
    this.socketWelcomed = false;
    this.setHealth(this.hasEverWelcomed ? "reconnecting" : "connecting");

    let ws: WebSocket;
    try {
      ws = new this.wsCtor(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.socketOpenedAt = Date.now();

    ws.addEventListener("open", () => {
      if (this.ws !== ws || this.disposed) {
        try {
          ws.close();
        } catch {}
        return;
      }
      this.lastInboundAt = Date.now();
      const channels = [...this.attaches.values()]
        .filter((a) => !a.ended && a.opened)
        .map((a) => ({ id: a.id, lastSeq: a.lastSeq, visible: a.visible }));
      this.sendJsonRaw(ws, {
        type: "hello",
        clientId: this.clientId,
        resume: this.hasEverWelcomed,
        ...(this.hasEverWelcomed && this.lastWatchSeq > 0
          ? { lastWatchSeq: this.lastWatchSeq }
          : {}),
        ...(channels.length > 0 ? { channels } : {}),
      });
    });

    ws.addEventListener("message", (event) => {
      if (this.ws !== ws || this.disposed) return;
      this.lastInboundAt = Date.now();
      const data = event.data;
      if (data instanceof ArrayBuffer) {
        this.handleBinary(new Uint8Array(data));
      } else if (ArrayBuffer.isView(data)) {
        this.handleBinary(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      } else if (typeof data === "string") {
        this.handleText(data);
      }
      if (this.socketWelcomed) this.evaluateHealth();
    });

    ws.addEventListener("close", () => this.handleSocketClose(ws));
    ws.addEventListener("error", () => {
      // Close event always follows; avoid double-scheduling.
    });
  }

  private handleSocketClose(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.socketWelcomed = false;
    this.socketOpenedAt = null;
    this.awaitingEcho = null;
    this.pingSentAt.clear();
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
    }
    if (this.disposed) return;

    // Non-idempotent in-flight RPCs cannot safely auto-replay after a broken socket.
    for (const [id, rpc] of [...this.rpcs]) {
      if (rpc.sent && !IDEMPOTENT_METHODS.has(rpc.method)) {
        this.finishRpc(
          id,
          undefined,
          new Error("Connection interrupted while request was in flight"),
        );
      } else {
        rpc.sent = false;
      }
    }

    this.scheduleReconnect();

    // Only transition to auth_required on an explicit 401/authenticated:false response.
    // Network errors, 502, 504, and timeouts return null and keep silent reconnection going.
    if (this.checkAuth) {
      void this.checkAuth()
        .then((authed) => {
          if (authed === false && !this.disposed) {
            if (this.reconnectTimer) {
              clearTimeout(this.reconnectTimer);
              this.reconnectTimer = undefined;
            }
            this.nextRetryAt = null;
            this.setHealth("auth_required");
            this.onAuthRequired?.();
          }
        })
        .catch(() => {});
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.health === "auth_required" || this.reconnectTimer) return;
    this.attempt++;
    const jitter = 0.75 + Math.random() * 0.5;
    const delay = Math.round(Math.min(30_000, this.backoffMs) * jitter);
    this.backoffMs = Math.min(30_000, this.backoffMs * 1.8);
    this.nextRetryAt = Date.now() + delay;
    this.setHealth("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.nextRetryAt = null;
      this.openSocket();
    }, delay);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  private startKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = setInterval(() => {
      if (this.socketWelcomed) this.sendPing();
    }, this.keepaliveMs);
    (this.keepaliveTimer as unknown as { unref?: () => void }).unref?.();
  }

  private sendPing(): void {
    if (!this.ws || this.ws.readyState !== this.wsCtor.OPEN || !this.socketWelcomed) return;
    const id = this.nextId++;
    this.pingSentAt.set(id, Date.now());
    if (this.pingSentAt.size > 32) {
      const oldest = this.pingSentAt.keys().next().value;
      if (oldest !== undefined) this.pingSentAt.delete(oldest);
    }
    this.sendJson({ type: "ping", id, ts: Date.now() });
  }

  private sendJsonRaw(ws: WebSocket, msg: ClientMessage): boolean {
    if (ws.readyState !== this.wsCtor.OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  private sendJson(msg: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== this.wsCtor.OPEN) return false;
    return this.sendJsonRaw(this.ws, msg);
  }

  private sendBinary(frame: Uint8Array): boolean {
    if (!this.ws || this.ws.readyState !== this.wsCtor.OPEN) return false;
    try {
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  private handleText(raw: string): void {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(raw) as ServerMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

    switch (msg.type) {
      case "welcome":
        this.onWelcome(msg);
        break;
      case "pong": {
        const sent = this.pingSentAt.get(msg.id);
        this.pingSentAt.delete(msg.id);
        if (sent !== undefined) {
          const sample = Math.max(1, Date.now() - sent);
          this.rttMs = this.rttMs === null ? sample : Math.round(this.rttMs * 0.6 + sample * 0.4);
          this.emitSnapshot();
        }
        break;
      }
      case "rpc_result":
        if (msg.ok) this.finishRpc(msg.id, msg.value);
        else this.finishRpc(msg.id, undefined, new Error(msg.error?.message || "RPC failed"));
        break;
      case "watch_snapshot": {
        const w = this.watch;
        if (!w || w.id !== msg.id || w.ended) break;
        if (typeof msg.seq === "number" && msg.seq > this.lastWatchSeq) {
          this.lastWatchSeq = msg.seq;
        }
        w.queue.push(msg.snapshot);
        const wake = w.wake;
        w.wake = undefined;
        wake?.();
        break;
      }
      case "watch_error": {
        const w = this.watch;
        if (!w || w.id !== msg.id || w.ended) break;
        w.ended = true;
        w.error = new Error(msg.error?.message || "Watch failed");
        const wake = w.wake;
        w.wake = undefined;
        wake?.();
        break;
      }
      case "screen_event": {
        const s = this.screens.get(msg.id);
        if (!s || s.ended) break;
        s.queue.push(msg.event);
        const wake = s.wake;
        s.wake = undefined;
        wake?.();
        break;
      }
      case "screen_error": {
        const s = this.screens.get(msg.id);
        if (!s || s.ended) break;
        s.ended = true;
        s.error = new Error(msg.error?.message || "Screen stream failed");
        const wake = s.wake;
        s.wake = undefined;
        wake?.();
        break;
      }
      case "attach_ready": {
        const a = this.attaches.get(msg.id);
        if (!a || a.ended) break;
        a.ready = true;
        if (a.resolveOpen) {
          const ok = a.resolveOpen;
          a.resolveOpen = undefined;
          a.rejectOpen = undefined;
          ok(a.channel);
        }
        if (a.pendingInput.length > 0) {
          for (const item of a.pendingInput.splice(0)) {
            this.sendAttachInput(a, item.bytes, item.automatic);
          }
        }
        break;
      }
      case "attach_reset": {
        const a = this.attaches.get(msg.id);
        if (!a || a.ended) break;
        this.endAttach(a, { kind: "lost", message: msg.reason, reset: true });
        break;
      }
      case "attach_closed": {
        const a = this.attaches.get(msg.id);
        if (!a || a.ended) break;
        const reasonObj =
          msg.reason && typeof msg.reason === "object"
            ? (msg.reason as Record<string, unknown>)
            : null;
        const why = reasonObj && "reason" in reasonObj ? reasonObj.reason : msg.reason;
        const code =
          reasonObj && typeof reasonObj.exit_code === "number" ? reasonObj.exit_code : undefined;
        this.endAttach(a, {
          kind: why === "exited" || why === "killed" ? "exited" : "lost",
          message: typeof why === "string" ? why : undefined,
          code,
        });
        break;
      }
      case "attach_lost": {
        const a = this.attaches.get(msg.id);
        if (!a || a.ended) break;
        this.endAttach(a, { kind: "lost", message: msg.message });
        break;
      }
    }
  }

  private handleBinary(raw: Uint8Array): void {
    const decoded = decodeBinaryFrame(raw);
    if (!decoded || decoded.type !== BinaryFrameType.DATA_DOWN) return;
    const a = this.attaches.get(decoded.channelId);
    if (!a || a.ended) return;
    if (decoded.seq > 0 && decoded.seq <= a.lastSeq) return; // Deduplicate on resume.
    if (decoded.seq > 0) a.lastSeq = decoded.seq;
    if (this.awaitingEcho !== null && this.awaitingEcho.channelId === decoded.channelId) {
      this.awaitingEcho = null;
      this.emitSnapshot();
    }
    const byteLen = decoded.payload.byteLength;
    const result = a.options.onData(decoded.payload);
    if (result && typeof (result as Promise<void>).then === "function") {
      void (result as Promise<void>).finally(() => this.ackCredit(a, byteLen));
    } else {
      this.ackCredit(a, byteLen);
    }
  }

  private ackCredit(a: ActiveAttach, bytes: number): void {
    if (a.ended || bytes <= 0) return;
    a.pendingCredit += bytes;
    if (a.pendingCredit >= CREDIT_BATCH_BYTES) {
      this.flushCredit(a);
      return;
    }
    if (!a.creditTimer) {
      a.creditTimer = setTimeout(() => {
        a.creditTimer = undefined;
        this.flushCredit(a);
      }, CREDIT_BATCH_DELAY_MS);
      (a.creditTimer as unknown as { unref?: () => void }).unref?.();
    }
  }

  private flushCredit(a: ActiveAttach): void {
    if (a.creditTimer) {
      clearTimeout(a.creditTimer);
      a.creditTimer = undefined;
    }
    if (a.ended || a.pendingCredit <= 0 || !this.socketWelcomed) return;
    const bytes = a.pendingCredit;
    a.pendingCredit = 0;
    this.sendJson({ type: "attach_credit", id: a.id, bytes });
  }

  private onWelcome(msg: Extract<ServerMessage, { type: "welcome" }>): void {
    const wasResume = this.hasEverWelcomed;
    this.hasEverWelcomed = true;
    this.socketWelcomed = true;
    this.socketOpenedAt = null;
    this.attempt = 0;
    this.backoffMs = 1000;
    this.nextRetryAt = null;
    this.rpcTimeoutMs = msg.rpcTimeoutMs || this.rpcTimeoutMs;
    this.keepaliveMs = msg.keepaliveMs || this.keepaliveMs;
    this.deadTimeoutMs = msg.deadTimeoutMs || this.deadTimeoutMs;
    if (wasResume && msg.resumed) this.resumedCount++;

    this.setHealth(this.rttMs !== null && this.rttMs >= this.slowRttMs ? "slow" : "online");
    this.startKeepalive();
    this.sendPing();

    // Flush queued RPCs (initial calls or safe idempotent retries).
    for (const rpc of this.rpcs.values()) {
      if (!rpc.sent) {
        rpc.sent = this.sendJson({
          type: "rpc",
          id: rpc.id,
          method: rpc.method,
          request: rpc.request,
        });
      }
    }

    // Re-open watch whenever the server does not still hold an active watch stream
    // (initial connect, server restart, or grace period expiration).
    if (!msg.resumed || msg.watchActive === false) {
      this.lastWatchSeq = 0;
    }
    if (this.watch && !this.watch.ended && (!msg.resumed || msg.watchActive === false)) {
      this.sendJson({ type: "watch_open", id: this.watch.id });
    }
    for (const s of this.screens.values()) {
      if (!s.ended) this.sendJson({ type: "screen_open", id: s.id, request: { id: s.screenId } });
    }

    // Handle per-channel resume status.
    const statusMap = new Map<number, string>();
    for (const ch of msg.channels ?? []) statusMap.set(ch.id, ch.status);

    for (const a of [...this.attaches.values()]) {
      if (a.ended) continue;
      if (!a.opened) {
        this.sendAttachOpen(a);
      } else {
        const st = statusMap.get(a.id);
        if (msg.resumed && st === "resumed") {
          a.pendingCredit = 0;
          this.sendJson({ type: "attach_resize", id: a.id, cols: a.cols, rows: a.rows });
          this.sendJson({ type: "attach_focus", id: a.id, active: a.active });
          this.sendJson({ type: "attach_visibility", id: a.id, visible: a.visible });
        } else if (!a.ready && (!msg.resumed || st === "missing")) {
          // Initial attach_open never completed before the socket dropped; re-open transparently.
          a.opened = false;
          this.sendAttachOpen(a);
        } else if (!msg.resumed || st === "missing") {
          this.endAttach(a, {
            kind: "lost",
            message: "Session expired while disconnected",
            reset: true,
          });
        }
      }
    }

    this.emitSnapshot();
  }

  private sendAttachOpen(a: ActiveAttach): void {
    a.opened = this.sendJson({
      type: "attach_open",
      id: a.id,
      visible: a.visible,
      request: {
        terminal: a.address,
        cols: a.cols,
        rows: a.rows,
        ...(a.display ? { display: a.display } : {}),
      },
    });
  }

  private sendAttachInput(a: ActiveAttach, bytes: Uint8Array, automatic: boolean): void {
    if (a.ended || !bytes.byteLength) return;
    if (!this.socketWelcomed) {
      // Do not silently replay dangerous keypresses if completely disconnected;
      // drop stale input and let the UI show reconnecting status cleanly.
      return;
    }
    const kind = automatic ? BinaryFrameType.DATA_UP_AUTO : BinaryFrameType.DATA_UP;
    const sent = this.sendBinary(encodeBinaryFrame(kind, a.id, 0, bytes));
    if (
      sent &&
      !automatic &&
      (this.awaitingEcho === null || this.awaitingEcho.channelId !== a.id)
    ) {
      this.awaitingEcho = { channelId: a.id, at: Date.now() };
    }
  }

  private endAttach(
    a: ActiveAttach,
    event: { kind: "lost" | "exited"; message?: string; code?: number; reset?: boolean },
  ): void {
    if (a.ended) return;
    a.ended = true;
    this.attaches.delete(a.id);
    if (this.awaitingEcho?.channelId === a.id) this.awaitingEcho = null;
    if (a.creditTimer) {
      clearTimeout(a.creditTimer);
      a.creditTimer = undefined;
    }
    if (a.resizeTimer) {
      clearTimeout(a.resizeTimer);
      a.resizeTimer = undefined;
    }
    a.cleanupAbort?.();
    a.cleanupAbort = undefined;
    if (a.rejectOpen) {
      const reject = a.rejectOpen;
      a.resolveOpen = undefined;
      a.rejectOpen = undefined;
      reject(new Error(event.message || "Terminal attach ended"));
    } else {
      a.options.onEnd(event);
    }
  }

  private finishRpc(id: number, value?: unknown, error?: Error): void {
    const rpc = this.rpcs.get(id);
    if (!rpc) return;
    this.rpcs.delete(id);
    clearTimeout(rpc.timer);
    if (rpc.signal && rpc.onAbort) {
      rpc.signal.removeEventListener("abort", rpc.onAbort);
    }
    if (error) rpc.reject(error);
    else rpc.resolve(value);
  }

  call<K extends UnaryMethod>(
    method: K,
    request: MethodInput<K>,
    signal?: AbortSignal,
  ): Promise<MethodResult<K>> {
    if (this.disposed) return Promise.reject(new Error("Web transport disposed"));
    if (signal?.aborted) return Promise.reject(toError(signal.reason ?? "Aborted"));

    const id = this.nextId++;
    return new Promise<MethodResult<K>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finishRpc(
          id,
          undefined,
          new Error(`${method} timed out after ${this.rpcTimeoutMs}ms`),
        );
      }, this.rpcTimeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();

      const rpc: PendingRpc = {
        id,
        method,
        request,
        sent: false,
        resolve,
        reject,
        timer,
        signal,
      };
      if (signal) {
        const onAbort = () => {
          this.sendJson({ type: "rpc_cancel", id });
          this.finishRpc(id, undefined, toError(signal.reason ?? "Aborted"));
        };
        rpc.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.rpcs.set(id, rpc);
      if (this.socketWelcomed) {
        rpc.sent = this.sendJson({ type: "rpc", id, method, request });
      }
    });
  }

  async stream<K extends "watch" | "screen">(
    method: K,
    request: MethodInput<K>,
    signal: AbortSignal,
  ): Promise<StreamHandle<StreamItemOf<K>>> {
    if (this.disposed) throw new Error("Web transport disposed");
    signal.throwIfAborted();
    const id = this.nextId++;

    if (method === "watch") {
      this.watch?.dispose();
      this.lastWatchSeq = 0;
      const active: ActiveWatch = {
        id,
        queue: [],
        ended: false,
        signal,
        dispose: () => {
          if (active.ended) return;
          active.ended = true;
          if (this.watch === active) this.watch = null;
          this.sendJson({ type: "watch_close", id });
          const wake = active.wake;
          active.wake = undefined;
          wake?.();
        },
      };
      this.watch = active;
      signal.addEventListener("abort", active.dispose, { once: true });
      if (this.socketWelcomed) this.sendJson({ type: "watch_open", id });

      const iterable: StreamHandle<WatchSnapshot> = {
        dispose: () => {
          signal.removeEventListener("abort", active.dispose);
          active.dispose();
        },
        async *[Symbol.asyncIterator]() {
          try {
            while (!signal.aborted) {
              if (active.queue.length > 0) {
                yield active.queue.shift()!;
                continue;
              }
              if (active.ended) {
                if (active.error) throw active.error;
                return;
              }
              await new Promise<void>((resolve) => {
                active.wake = resolve;
              });
            }
          } finally {
            signal.removeEventListener("abort", active.dispose);
            active.dispose();
          }
        },
      };
      return iterable as unknown as StreamHandle<StreamItemOf<K>>;
    }

    const screenId = (request as { id: string }).id;
    const active: ActiveScreen = {
      id,
      screenId,
      queue: [],
      ended: false,
      signal,
      dispose: () => {
        if (active.ended) return;
        active.ended = true;
        this.screens.delete(id);
        this.sendJson({ type: "screen_close", id });
        const wake = active.wake;
        active.wake = undefined;
        wake?.();
      },
    };
    this.screens.set(id, active);
    signal.addEventListener("abort", active.dispose, { once: true });
    if (this.socketWelcomed) this.sendJson({ type: "screen_open", id, request: { id: screenId } });

    const iterable: StreamHandle<ScreenEvent> = {
      dispose: () => {
        signal.removeEventListener("abort", active.dispose);
        active.dispose();
      },
      async *[Symbol.asyncIterator]() {
        try {
          while (!signal.aborted) {
            if (active.queue.length > 0) {
              yield active.queue.shift()!;
              continue;
            }
            if (active.ended) {
              if (active.error) throw active.error;
              return;
            }
            await new Promise<void>((resolve) => {
              active.wake = resolve;
            });
          }
        } finally {
          signal.removeEventListener("abort", active.dispose);
          active.dispose();
        }
      },
    };
    return iterable as unknown as StreamHandle<StreamItemOf<K>>;
  }

  attach(address: string, options: TerminalAttachOptions): Promise<TerminalChannel> {
    if (this.disposed) return Promise.reject(new Error("Web transport disposed"));
    if (options.signal.aborted) return Promise.reject(toError(options.signal.reason ?? "Aborted"));

    const id = this.nextId++;
    return new Promise<TerminalChannel>((resolve, reject) => {
      const a: ActiveAttach = {
        id,
        address,
        cols: options.cols,
        rows: options.rows,
        display: options.display,
        visible: true,
        active: false,
        lastSeq: 0,
        opened: false,
        ready: false,
        ended: false,
        pendingCredit: 0,
        pendingInput: [],
        options,
        resolveOpen: resolve,
        rejectOpen: reject,
        channel: {
          input: (bytes, automatic = false) => {
            if (a.ended) return;
            if (!a.ready) {
              if (a.pendingInput.length < 128)
                a.pendingInput.push({ bytes: bytes.slice(), automatic });
              return;
            }
            this.sendAttachInput(a, bytes, automatic);
          },
          resize: (cols, rows) => {
            if (a.ended) return;
            a.cols = cols;
            a.rows = rows;
            // Debounce resize bursts (250ms) so cross-border TUIs only receive the settled grid.
            if (a.resizeTimer) clearTimeout(a.resizeTimer);
            a.resizeTimer = setTimeout(() => {
              a.resizeTimer = undefined;
              if (!a.ended && this.socketWelcomed && a.opened) {
                this.sendJson({ type: "attach_resize", id: a.id, cols: a.cols, rows: a.rows });
              }
            }, 250);
            (a.resizeTimer as unknown as { unref?: () => void }).unref?.();
          },
          focus: (active) => {
            if (a.ended) return;
            a.active = active;
            if (this.socketWelcomed && a.opened) {
              this.sendJson({ type: "attach_focus", id: a.id, active });
            }
          },
          facts: (display) => {
            if (a.ended) return;
            a.display = display;
            if (this.socketWelcomed && a.opened) {
              this.sendJson({ type: "attach_facts", id: a.id, display });
            }
          },
          visible: (shown) => {
            if (a.ended || a.visible === shown) return;
            a.visible = shown;
            if (this.socketWelcomed && a.opened) {
              this.sendJson({ type: "attach_visibility", id: a.id, visible: shown });
            }
          },
          getRttMs: () => this.getRttMs(),
          detach: () => {
            if (a.ended) return;
            a.ended = true;
            this.attaches.delete(a.id);
            if (this.awaitingEcho?.channelId === a.id) this.awaitingEcho = null;
            if (a.creditTimer) {
              clearTimeout(a.creditTimer);
              a.creditTimer = undefined;
            }
            if (a.resizeTimer) {
              clearTimeout(a.resizeTimer);
              a.resizeTimer = undefined;
            }
            a.cleanupAbort?.();
            a.cleanupAbort = undefined;
            this.sendJson({ type: "attach_close", id: a.id });
          },
        },
      };

      const onAbort = () => {
        if (!a.ended) {
          a.channel.detach();
          if (a.rejectOpen) {
            const rej = a.rejectOpen;
            a.resolveOpen = undefined;
            a.rejectOpen = undefined;
            rej(toError(options.signal.reason ?? "Aborted"));
          }
        }
      };
      a.cleanupAbort = () => options.signal.removeEventListener("abort", onAbort);
      options.signal.addEventListener("abort", onAbort, { once: true });

      this.attaches.set(id, a);
      if (this.socketWelcomed) this.sendAttachOpen(a);
    });
  }

  /** Optional visibility signal so hidden tabs pause cross-border output pushes. */
  setTerminalVisibility(address: string, visible: boolean): void {
    for (const a of this.attaches.values()) {
      if (a.address !== address || a.visible === visible) continue;
      a.visible = visible;
      if (this.socketWelcomed && a.opened) {
        this.sendJson({ type: "attach_visibility", id: a.id, visible });
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.socketOpenedAt = null;
    this.awaitingEcho = null;
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.onOnlineBound);
      document.removeEventListener("visibilitychange", this.onVisibilityBound);
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
    }
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = undefined;
    }
    for (const id of [...this.rpcs.keys()]) {
      this.finishRpc(id, undefined, new Error("Web transport disposed"));
    }
    this.watch?.dispose();
    for (const s of [...this.screens.values()]) s.dispose();
    for (const a of [...this.attaches.values()]) {
      this.endAttach(a, { kind: "lost", message: "Web transport disposed" });
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "Client disposed");
      } catch {}
      this.ws = null;
    }
    this.listeners.clear();
  }
}
