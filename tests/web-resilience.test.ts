import { test } from "vitest";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { BinaryFrameType, decodeBinaryFrame, encodeBinaryFrame } from "../src/web/protocol.ts";
import { OutputRingBuffer, SessionHub, type SocketSink } from "../src/web/session-hub.ts";
import { startWebServer } from "../src/web/server.ts";
import { AdaptivePtyScrollPacer } from "../src/frontend/model/touch-scroll.ts";
import type {
  AttachOutputFrame,
  BackendTerminalSession,
  WorkbenchBackend,
} from "../src/protocol/index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function createMockTerminal() {
  const queue: AttachOutputFrame[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let detached = false;
  const inputs: Uint8Array[] = [];

  const push = (frame: AttachOutputFrame) => {
    if (ended) return;
    queue.push(frame);
    if (frame.kind === "closed" || frame.kind === "lost") ended = true;
    const w = wake;
    wake = undefined;
    w?.();
  };

  const session: BackendTerminalSession = {
    output: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          if (queue.length > 0) {
            const item = queue.shift()!;
            yield item;
            if (item.kind === "closed" || item.kind === "lost") return;
            continue;
          }
          if (ended || detached) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    },
    input(bytes) {
      inputs.push(bytes.slice());
    },
    resize() {},
    focus() {},
    facts() {},
    detach() {
      detached = true;
      const w = wake;
      wake = undefined;
      w?.();
    },
  };

  return {
    session,
    push,
    inputs,
    get detached() {
      return detached;
    },
  };
}

function createFakeSink() {
  const texts: any[] = [];
  const binaries: ReturnType<typeof decodeBinaryFrame>[] = [];
  let bufferedAmount = 0;
  let open = true;
  const sink: SocketSink = {
    get open() {
      return open;
    },
    get bufferedAmount() {
      return bufferedAmount;
    },
    sendText(text) {
      texts.push(JSON.parse(text));
    },
    sendBinary(raw) {
      binaries.push(decodeBinaryFrame(raw));
    },
    close() {
      open = false;
    },
  };
  return {
    sink,
    texts,
    binaries,
    setBuffered(bytes: number) {
      bufferedAmount = bytes;
    },
    disconnect() {
      open = false;
    },
  };
}

test("binary terminal frame codec round-trips payload without base64", () => {
  const payload = new Uint8Array([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0xf0, 0x9f, 0x9a, 0x80]);
  const wire = encodeBinaryFrame(BinaryFrameType.DATA_DOWN, 42, 1001, payload);
  assert.equal(wire.byteLength, 9 + payload.byteLength);
  const decoded = decodeBinaryFrame(wire);
  assert.ok(decoded);
  assert.equal(decoded.type, BinaryFrameType.DATA_DOWN);
  assert.equal(decoded.channelId, 42);
  assert.equal(decoded.seq, 1001);
  assert.deepEqual([...decoded.payload], [...payload]);
});

test("OutputRingBuffer replays exact missed chunks and signals overflow cleanly", () => {
  const ring = new OutputRingBuffer(4096);
  const s1 = ring.push(enc.encode("a".repeat(1500)));
  const s2 = ring.push(enc.encode("b".repeat(1500)));
  assert.equal(s1, 1);
  assert.equal(s2, 2);

  const missed = ring.readSince(1);
  assert.ok(missed);
  assert.equal(missed.length, 1);
  assert.equal(missed[0]!.seq, 2);

  // Pushing 2500B evicts s1 (1500B), keeping s2 (1500B) + s3 (2500B) = 4000B <= 4096B.
  ring.push(enc.encode("c".repeat(2500)));
  assert.equal(ring.readSince(0), null);
  const afterS1Evicted = ring.readSince(1);
  assert.ok(afterS1Evicted);
  assert.deepEqual(
    afterS1Evicted.map((x) => x.seq),
    [2, 3],
  );

  // Pushing 1000B evicts s2 (1500B), keeping s3 (2500B) + s4 (1000B) = 3500B <= 4096B.
  ring.push(enc.encode("d".repeat(1000)));
  assert.equal(ring.readSince(1), null);
  const recent = ring.readSince(2);
  assert.ok(recent);
  assert.deepEqual(
    recent.map((x) => x.seq),
    [3, 4],
  );
});

test("SessionHub resumes seamlessly after transient disconnect without detaching or losing bytes", async () => {
  const term = createMockTerminal();
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach() {
      return term.session;
    },
    dispose() {},
  };

  const hub = new SessionHub({ backend, graceMs: 60_000, bufferBytes: 64 * 1024 });
  try {
    const { session } = hub.getOrCreateSession("client_resume_01");
    const s1 = createFakeSink();
    session.attachSocket(s1.sink, { type: "hello", clientId: "client_resume_01" });
    session.handleMessage({
      type: "attach_open",
      id: 7,
      visible: true,
      request: { terminal: "t1", cols: 80, rows: 24 },
    });
    term.push({ kind: "ready" });
    term.push({ kind: "data", bytes: enc.encode("line1\n") });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s1.binaries.length, 1);
    assert.equal(s1.binaries[0]!.seq, 1);
    assert.equal(dec.decode(s1.binaries[0]!.payload), "line1\n");

    // Simulate cross-border tunnel drop. Underlying terminal MUST stay alive!
    s1.disconnect();
    session.detachSocket(s1.sink);
    term.push({ kind: "data", bytes: enc.encode("line2\n") });
    term.push({ kind: "data", bytes: enc.encode("line3\n") });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(term.detached, false);

    // Client reconnects and resumes from lastSeq=1.
    const s2 = createFakeSink();
    session.attachSocket(
      s2.sink,
      {
        type: "hello",
        clientId: "client_resume_01",
        resume: true,
        channels: [{ id: 7, lastSeq: 1, visible: true }],
      },
      true,
    );
    const welcome = s2.texts.find((m) => m.type === "welcome");
    assert.equal(welcome.resumed, true);
    assert.deepEqual(welcome.channels, [{ id: 7, status: "resumed", replayed: 2, nextSeq: 3 }]);
    assert.equal(s2.binaries.map((b) => dec.decode(b!.payload)).join(""), "line2\nline3\n");
    assert.equal(term.detached, false);
  } finally {
    hub.dispose();
  }
});

test("SessionHub resets only the overflowed terminal on ring buffer eviction", async () => {
  const term = createMockTerminal();
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach() {
      return term.session;
    },
    dispose() {},
  };

  const hub = new SessionHub({ backend, graceMs: 60_000, bufferBytes: 4096 });
  try {
    const { session } = hub.getOrCreateSession("client_overflow_01");
    const s1 = createFakeSink();
    session.attachSocket(s1.sink, { type: "hello", clientId: "client_overflow_01" });
    session.handleMessage({
      type: "attach_open",
      id: 9,
      visible: true,
      request: { terminal: "t1", cols: 80, rows: 24 },
    });
    term.push({ kind: "ready" });
    term.push({ kind: "data", bytes: enc.encode("init") });
    await new Promise((r) => setTimeout(r, 15));

    s1.disconnect();
    session.detachSocket(s1.sink);
    // Flood past 4096B while disconnected.
    term.push({ kind: "data", bytes: enc.encode("x".repeat(3000)) });
    term.push({ kind: "data", bytes: enc.encode("y".repeat(3000)) });
    await new Promise((r) => setTimeout(r, 15));

    const s2 = createFakeSink();
    session.attachSocket(
      s2.sink,
      {
        type: "hello",
        clientId: "client_overflow_01",
        resume: true,
        channels: [{ id: 9, lastSeq: 1, visible: true }],
      },
      true,
    );
    assert.ok(s2.texts.some((m) => m.type === "attach_reset" && m.id === 9));
  } finally {
    hub.dispose();
  }
});

test("SessionHub pauses hidden background tabs and prioritizes P0 pong over backpressured P2 data", async () => {
  const term = createMockTerminal();
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach() {
      return term.session;
    },
    dispose() {},
  };

  const hub = new SessionHub({ backend, highWaterBytes: 1024, bufferBytes: 64 * 1024 });
  try {
    const { session } = hub.getOrCreateSession("client_prio_01");
    const sink = createFakeSink();
    session.attachSocket(sink.sink, { type: "hello", clientId: "client_prio_01" });
    session.handleMessage({
      type: "attach_open",
      id: 1,
      visible: false,
      request: { terminal: "t1", cols: 80, rows: 24 },
    });
    term.push({ kind: "ready" });
    term.push({ kind: "data", bytes: enc.encode("bg-1\nbg-2\n") });
    await new Promise((r) => setTimeout(r, 15));

    // Hidden tab does not push bytes over the cross-border link.
    assert.equal(sink.binaries.length, 0);

    // Even when socket bufferedAmount exceeds high-water mark, P0 pong delivers immediately.
    sink.setBuffered(4096);
    session.handleMessage({ type: "ping", id: 99, ts: 1234 });
    assert.ok(sink.texts.some((m) => m.type === "pong" && m.id === 99));

    // Making the tab visible flushes missed bytes once buffer drains.
    session.handleMessage({ type: "attach_visibility", id: 1, visible: true });
    assert.equal(sink.binaries.length, 0); // Still gated by highWaterBytes.
    sink.setBuffered(0);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sink.binaries.length, 1);
    assert.equal(dec.decode(sink.binaries[0]!.payload), "bg-1\nbg-2\n");
  } finally {
    hub.dispose();
  }
});

test("end-to-end WebSocket server tolerates high-latency ping/pong and preserves binary input", async () => {
  const term = createMockTerminal();
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call(method) {
      if (method === "hello") return { version: "0.1.20" } as any;
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach() {
      return term.session;
    },
    dispose() {},
  };

  const srv = await startWebServer({
    host: "127.0.0.1",
    port: 0,
    token: "resilience-token",
    backend,
    deadTimeoutMs: 90_000,
    rpcTimeoutMs: 60_000,
  });
  try {
    const wsUrl = srv.url.replace("http://", "ws://") + "ws";
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: "Bearer resilience-token" },
    });
    const received: any[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const raw = Buffer.isBuffer(data)
          ? new Uint8Array(data)
          : new Uint8Array(data as ArrayBuffer);
        received.push(decodeBinaryFrame(raw));
      } else {
        received.push(JSON.parse(data.toString()));
      }
    });

    ws.send(JSON.stringify({ type: "hello", clientId: "e2e_client_01" }));
    ws.send(JSON.stringify({ type: "ping", id: 2, ts: Date.now() }));
    ws.send(
      JSON.stringify({
        type: "attach_open",
        id: 10,
        visible: true,
        request: { terminal: "t1", cols: 80, rows: 24 },
      }),
    );
    term.push({ kind: "ready" });
    term.push({ kind: "data", bytes: enc.encode("hello world") });
    await new Promise((r) => setTimeout(r, 40));

    // Send binary user input.
    ws.send(encodeBinaryFrame(BinaryFrameType.DATA_UP, 10, 0, enc.encode("ls\n")));
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(received.some((m) => m.type === "welcome"));
    assert.ok(received.some((m) => m.type === "pong" && m.id === 2));
    assert.ok(received.some((m) => m.type === "attach_ready" && m.id === 10));
    assert.ok(
      received.some(
        (m) => m.type === BinaryFrameType.DATA_DOWN && dec.decode(m.payload) === "hello world",
      ),
    );
    assert.equal(dec.decode(term.inputs[0]), "ls\n");
    ws.close();
  } finally {
    await srv.close();
  }
});

test("AdaptivePtyScrollPacer tracks 2s-10s cross-border RTT samples without discarding them", () => {
  const pacer = new AdaptivePtyScrollPacer(true);
  pacer.setExternalRtt(6400);
  assert.equal(pacer.rttMs, 6400);
  assert.equal(pacer.isSlowOrCongested(Date.now()), true);
  assert.equal(pacer.allowPtyInertia(Date.now()), false);

  // An in-flight scroll reply arriving after 3.2s is now accepted instead of ignored at 1.2s.
  pacer.pushPixels(100, 18, 1, "wheel", 1000, { target: "keys" });
  const burst = pacer.takeBurst(1000);
  assert.ok(burst && burst.lines > 0);
  pacer.onOutput(4200);
  assert.ok(pacer.rttMs >= 3200 && pacer.rttMs < 6400);
});

test("SessionHub reports resumed=false when a session expired or server restarted", () => {
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach() {
      throw new Error("unused");
    },
    dispose() {},
  };
  const hub = new SessionHub({ backend, graceMs: 60_000 });
  try {
    const { session, existed } = hub.getOrCreateSession("expired_client_01");
    assert.equal(existed, false);
    const sink = createFakeSink();
    // Client believes it is resuming, but the server no longer holds the session.
    session.attachSocket(
      sink.sink,
      {
        type: "hello",
        clientId: "expired_client_01",
        resume: true,
        channels: [{ id: 1, lastSeq: 5 }],
      },
      existed,
    );
    const welcome = sink.texts.find((m) => m.type === "welcome");
    assert.equal(welcome.resumed, false);
    assert.equal(welcome.watchActive, false);
  } finally {
    hub.dispose();
  }
});

test("SessionHub delivers trailing terminal output BEFORE attach_closed under backpressure and resume", async () => {
  const term = createMockTerminal();
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach() {
      return term.session;
    },
    dispose() {},
  };
  const hub = new SessionHub({ backend, graceMs: 60_000, bufferBytes: 64 * 1024 });
  try {
    const { session } = hub.getOrCreateSession("client_exit_order_01");
    const s1 = createFakeSink();
    session.attachSocket(s1.sink, { type: "hello", clientId: "client_exit_order_01" }, false);
    session.handleMessage({
      type: "attach_open",
      id: 4,
      visible: true,
      request: { terminal: "t1", cols: 80, rows: 24 },
    });
    term.push({ kind: "ready" });
    term.push({ kind: "data", bytes: enc.encode("first\n") });
    await new Promise((r) => setTimeout(r, 15));

    // Disconnect while the process prints its final line and exits cleanly.
    s1.disconnect();
    session.detachSocket(s1.sink);
    term.push({ kind: "data", bytes: enc.encode("final-line\n") });
    term.push({ kind: "closed", reason: { reason: "exited", exit_code: 0 } });
    await new Promise((r) => setTimeout(r, 20));

    // Track strict wire delivery order across text and binary frames.
    const events: string[] = [];
    let open = true;
    const orderedSink: SocketSink = {
      get open() {
        return open;
      },
      get bufferedAmount() {
        return 0;
      },
      sendText(text) {
        const msg = JSON.parse(text);
        if (msg.type === "attach_closed" || msg.type === "attach_ready" || msg.type === "welcome") {
          events.push(msg.type);
        }
      },
      sendBinary(raw) {
        const frame = decodeBinaryFrame(raw);
        if (frame) events.push(`data:${dec.decode(frame.payload)}`);
      },
      close() {
        open = false;
      },
    };

    session.attachSocket(
      orderedSink,
      {
        type: "hello",
        clientId: "client_exit_order_01",
        resume: true,
        channels: [{ id: 4, lastSeq: 1, visible: true }],
      },
      true,
    );

    const dataIdx = events.indexOf("data:final-line\n");
    const closedIdx = events.indexOf("attach_closed");
    assert.ok(dataIdx >= 0, `expected final-line data in ${JSON.stringify(events)}`);
    assert.ok(closedIdx >= 0, `expected attach_closed in ${JSON.stringify(events)}`);
    assert.ok(dataIdx < closedIdx, `data must precede attach_closed: ${JSON.stringify(events)}`);
  } finally {
    hub.dispose();
  }
});

test("WsWorkbenchTransport re-opens watch when server session expired and wires visible()/getRttMs()", async () => {
  const { WsWorkbenchTransport } = await import("../src/web/ws-transport.ts");
  const sent: any[] = [];
  const listeners = new Map<string, Array<(ev?: any) => void>>();

  class MockWs {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    binaryType = "arraybuffer";
    constructor(_url: string) {
      queueMicrotask(() => this.emit("open"));
    }
    addEventListener(type: string, fn: (ev?: any) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    }
    send(data: string | Uint8Array) {
      if (typeof data === "string") {
        const msg = JSON.parse(data);
        sent.push(msg);
        if (msg.type === "hello") {
          queueMicrotask(() =>
            this.emit("message", {
              data: JSON.stringify({
                type: "welcome",
                resumed: false,
                watchActive: false,
                serverTime: Date.now(),
                graceMs: 300_000,
                windowBytes: 512 * 1024,
                historyLines: 500,
                keepaliveMs: 15_000,
                deadTimeoutMs: 90_000,
                rpcTimeoutMs: 60_000,
              }),
            }),
          );
        } else if (msg.type === "ping") {
          setTimeout(
            () =>
              this.emit("message", {
                data: JSON.stringify({
                  type: "pong",
                  id: msg.id,
                  ts: msg.ts,
                  serverTime: Date.now(),
                }),
              }),
            25,
          );
        } else if (msg.type === "attach_open") {
          queueMicrotask(() =>
            this.emit("message", {
              data: JSON.stringify({ type: "attach_ready", id: msg.id }),
            }),
          );
        }
      }
    }
    close() {
      this.readyState = 3;
    }
    emit(type: string, ev?: any) {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    }
  }

  const transport = new WsWorkbenchTransport({
    url: "ws://mock.local/ws",
    clientId: "mock_client_01",
    WebSocketImpl: MockWs as unknown as typeof globalThis.WebSocket,
  });
  try {
    const watchAbort = new AbortController();
    const watchStream = await transport.stream("watch", {}, watchAbort.signal);
    await new Promise((r) => setTimeout(r, 60));

    // Initial connect sent watch_open and ping measured RTT.
    assert.ok(sent.some((m) => m.type === "watch_open"));
    assert.ok((transport.getRttMs() ?? 0) > 0);

    // Attach channel exposes visible() and getRttMs().
    const attachAbort = new AbortController();
    const ch = await transport.attach("t1", {
      cols: 80,
      rows: 24,
      signal: attachAbort.signal,
      onData() {},
      onEnd() {},
    });
    assert.ok((ch.getRttMs?.() ?? 0) > 0);
    ch.visible?.(false);
    assert.ok(sent.some((m) => m.type === "attach_visibility" && m.visible === false));

    // Simulate server restart / grace expiration returning resumed:false, watchActive:false.
    const watchOpenBefore = sent.filter((m) => m.type === "watch_open").length;
    for (const fn of listeners.get("message") ?? []) {
      fn({
        data: JSON.stringify({
          type: "welcome",
          resumed: false,
          watchActive: false,
          serverTime: Date.now(),
          graceMs: 300_000,
          windowBytes: 512 * 1024,
          historyLines: 500,
          keepaliveMs: 15_000,
          deadTimeoutMs: 90_000,
          rpcTimeoutMs: 60_000,
        }),
      });
    }
    const watchOpenAfter = sent.filter((m) => m.type === "watch_open").length;
    assert.equal(watchOpenAfter, watchOpenBefore + 1);

    watchStream.dispose();
    ch.detach();
  } finally {
    transport.dispose();
  }
});

test("SessionHub coalesces rapid bursts while sending first idle chunk immediately", async () => {
  const term = createMockTerminal();
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach() {
      return term.session;
    },
    dispose() {},
  };

  const hub = new SessionHub({ backend, outputCoalesceMs: 25, bufferBytes: 64 * 1024 });
  try {
    const { session } = hub.getOrCreateSession("client_coalesce_01");
    const sink = createFakeSink();
    session.attachSocket(sink.sink, { type: "hello", clientId: "client_coalesce_01" }, false);
    session.handleMessage({
      type: "attach_open",
      id: 1,
      visible: true,
      request: { terminal: "t1", cols: 80, rows: 24 },
    });
    term.push({ kind: "ready" });
    term.push({ kind: "data", bytes: enc.encode("A") });
    await new Promise((r) => setTimeout(r, 5));
    // First idle chunk dispatched with zero coalesce wait.
    assert.equal(sink.binaries.length, 1);
    assert.equal(dec.decode(sink.binaries[0]!.payload), "A");

    // Rapid burst within 25ms coalesces into ONE binary frame.
    term.push({ kind: "data", bytes: enc.encode("B") });
    term.push({ kind: "data", bytes: enc.encode("C") });
    term.push({ kind: "data", bytes: enc.encode("D") });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sink.binaries.length, 2);
    assert.equal(dec.decode(sink.binaries[1]!.payload), "BCD");
  } finally {
    hub.dispose();
  }
});

test("SessionHub skips resending unchanged watch snapshot when client provides lastWatchSeq", async () => {
  let pushWatch: ((snap: any) => void) | undefined;
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch(signal) {
      yield { seq: 1, terminals: [], docs: true };
      await new Promise<void>((resolve) => {
        pushWatch = () => {};
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    async *screen() {},
    async attach() {
      throw new Error("unused");
    },
    dispose() {},
  };

  const hub = new SessionHub({ backend, graceMs: 60_000 });
  try {
    const { session } = hub.getOrCreateSession("client_watch_seq_01");
    const s1 = createFakeSink();
    session.attachSocket(s1.sink, { type: "hello", clientId: "client_watch_seq_01" }, false);
    session.handleMessage({ type: "watch_open", id: 2 });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(pushWatch !== undefined);
    const snap1 = s1.texts.find((m) => m.type === "watch_snapshot");
    assert.ok(snap1);

    // Reconnect with the same lastWatchSeq -> unchanged watch_snapshot is NOT resent.
    s1.disconnect();
    session.detachSocket(s1.sink);
    const s2 = createFakeSink();
    session.attachSocket(
      s2.sink,
      {
        type: "hello",
        clientId: "client_watch_seq_01",
        resume: true,
        lastWatchSeq: snap1.seq,
      },
      true,
    );
    assert.equal(
      s2.texts.some((m) => m.type === "watch_snapshot"),
      false,
    );

    // Reconnect with older lastWatchSeq -> latest watch_snapshot IS resent.
    s2.disconnect();
    session.detachSocket(s2.sink);
    const s3 = createFakeSink();
    session.attachSocket(
      s3.sink,
      {
        type: "hello",
        clientId: "client_watch_seq_01",
        resume: true,
        lastWatchSeq: 0,
      },
      true,
    );
    assert.equal(
      s3.texts.some((m) => m.type === "watch_snapshot"),
      true,
    );
  } finally {
    hub.dispose();
  }
});

test("SessionHub round-robins P2 output fairly across visible split panes", async () => {
  const t1 = createMockTerminal();
  const t2 = createMockTerminal();
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach(req) {
      return req.terminal === "t1" ? t1.session : t2.session;
    },
    dispose() {},
  };

  const hub = new SessionHub({ backend, outputCoalesceMs: 0, highWaterBytes: 1024 });
  try {
    const { session } = hub.getOrCreateSession("client_fair_01");
    const sink = createFakeSink();
    session.attachSocket(sink.sink, { type: "hello", clientId: "client_fair_01" }, false);
    session.handleMessage({
      type: "attach_open",
      id: 1,
      visible: true,
      request: { terminal: "t1", cols: 80, rows: 24 },
    });
    session.handleMessage({
      type: "attach_open",
      id: 2,
      visible: true,
      request: { terminal: "t2", cols: 80, rows: 24 },
    });
    t1.push({ kind: "ready" });
    t2.push({ kind: "ready" });
    await new Promise((r) => setTimeout(r, 15));

    // Gate output behind highWaterBytes so both panes queue up simultaneously.
    sink.setBuffered(4096);
    t1.push({ kind: "data", bytes: enc.encode("1a") });
    t1.push({ kind: "data", bytes: enc.encode("1b") });
    t2.push({ kind: "data", bytes: enc.encode("2a") });
    await new Promise((r) => setTimeout(r, 15));

    sink.setBuffered(0);
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(
      sink.binaries.map((b) => dec.decode(b!.payload)),
      ["1a", "2a", "1b"],
    );
  } finally {
    hub.dispose();
  }
});

test("WsWorkbenchTransport marks attach_reset with reset=true and tracks pendingEchoMs", async () => {
  const { WsWorkbenchTransport } = await import("../src/web/ws-transport.ts");
  const listeners = new Map<string, Array<(ev?: any) => void>>();

  class MockWs {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    binaryType = "arraybuffer";
    constructor(_url: string) {
      queueMicrotask(() => this.emit("open"));
    }
    addEventListener(type: string, fn: (ev?: any) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    }
    send(data: string | Uint8Array) {
      if (typeof data !== "string") return;
      const msg = JSON.parse(data);
      if (msg.type === "hello") {
        queueMicrotask(() =>
          this.emit("message", {
            data: JSON.stringify({
              type: "welcome",
              resumed: false,
              watchActive: false,
              serverTime: Date.now(),
              graceMs: 300_000,
              windowBytes: 512 * 1024,
              historyLines: 500,
              keepaliveMs: 15_000,
              deadTimeoutMs: 90_000,
              rpcTimeoutMs: 60_000,
            }),
          }),
        );
      } else if (msg.type === "attach_open") {
        queueMicrotask(() =>
          this.emit("message", {
            data: JSON.stringify({ type: "attach_ready", id: msg.id }),
          }),
        );
      }
    }
    close() {
      this.readyState = 3;
    }
    emit(type: string, ev?: any) {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    }
  }

  const transport = new WsWorkbenchTransport({
    url: "ws://mock.local/ws",
    clientId: "mock_reset_01",
    WebSocketImpl: MockWs as unknown as typeof globalThis.WebSocket,
  });
  try {
    let ended: any;
    const ch = await transport.attach("t1", {
      cols: 80,
      rows: 24,
      signal: new AbortController().signal,
      onData() {},
      onEnd(ev) {
        ended = ev;
      },
    });
    // User sends input -> pendingEchoMs starts ticking.
    ch.input(enc.encode("x"), false);
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(transport.getSnapshot().pendingEchoMs >= 10);

    // Server sends binary output -> pendingEchoMs clears immediately.
    const down = encodeBinaryFrame(BinaryFrameType.DATA_DOWN, 1, 1, enc.encode("x"));
    for (const fn of listeners.get("message") ?? []) {
      fn({ data: down.buffer.slice(down.byteOffset, down.byteOffset + down.byteLength) });
    }

    // Server sends attach_reset -> onEnd receives reset: true.
    for (const fn of listeners.get("message") ?? []) {
      fn({ data: JSON.stringify({ type: "attach_reset", id: 1, reason: "rotated" }) });
    }
    assert.equal(ended?.kind, "lost");
    assert.equal(ended?.reset, true);
    assert.equal(transport.getSnapshot().pendingEchoMs, 0);
  } finally {
    transport.dispose();
  }
});

test("SessionHub delivers trailing bytes before attach_closed even when creditBytes is exhausted", async () => {
  const term = createMockTerminal();
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach() {
      return term.session;
    },
    dispose() {},
  };

  // Very tiny windowBytes (64B) so the first 100B chunk exhausts credits immediately.
  const hub = new SessionHub({
    backend,
    outputCoalesceMs: 0,
    windowBytes: 64,
    bufferBytes: 64 * 1024,
  });
  try {
    const { session } = hub.getOrCreateSession("client_credit_exit_01");
    const events: string[] = [];
    let open = true;
    const orderedSink: SocketSink = {
      get open() {
        return open;
      },
      get bufferedAmount() {
        return 0;
      },
      sendText(text) {
        const msg = JSON.parse(text);
        if (msg.type === "attach_closed") events.push("attach_closed");
      },
      sendBinary(raw) {
        const frame = decodeBinaryFrame(raw);
        if (frame) events.push(`data:${dec.decode(frame.payload)}`);
      },
      close() {
        open = false;
      },
    };
    session.attachSocket(orderedSink, { type: "hello", clientId: "client_credit_exit_01" }, false);
    session.handleMessage({
      type: "attach_open",
      id: 1,
      visible: true,
      request: { terminal: "t1", cols: 80, rows: 24 },
    });
    term.push({ kind: "ready" });
    term.push({ kind: "data", bytes: enc.encode("x".repeat(100)) });
    await new Promise((r) => setTimeout(r, 15));
    // creditBytes is now -36. Push final tail output and exit without returning credits.
    term.push({ kind: "data", bytes: enc.encode("TAIL-OK\n") });
    term.push({ kind: "closed", reason: { reason: "exited", exit_code: 0 } });
    await new Promise((r) => setTimeout(r, 25));

    const tailIdx = events.indexOf("data:TAIL-OK\n");
    const closedIdx = events.indexOf("attach_closed");
    assert.ok(tailIdx >= 0, `expected TAIL-OK before attach_closed: ${JSON.stringify(events)}`);
    assert.ok(tailIdx < closedIdx);
  } finally {
    hub.dispose();
  }
});

test("SessionHub resends watch_snapshot when client lastWatchSeq is higher than restarted server seq", async () => {
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch(signal) {
      yield { seq: 1, terminals: [], docs: true };
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    async *screen() {},
    async attach() {
      throw new Error("unused");
    },
    dispose() {},
  };

  const hub = new SessionHub({ backend, graceMs: 60_000 });
  try {
    const { session } = hub.getOrCreateSession("client_watch_higher_01");
    const s1 = createFakeSink();
    session.attachSocket(s1.sink, { type: "hello", clientId: "client_watch_higher_01" }, false);
    session.handleMessage({ type: "watch_open", id: 2 });
    await new Promise((r) => setTimeout(r, 20));
    s1.disconnect();
    session.detachSocket(s1.sink);

    // Client holds stale seq=42 from an earlier generation while server is at seq=1.
    const s2 = createFakeSink();
    session.attachSocket(
      s2.sink,
      { type: "hello", clientId: "client_watch_higher_01", resume: true, lastWatchSeq: 42 },
      true,
    );
    assert.equal(
      s2.texts.some((m) => m.type === "watch_snapshot"),
      true,
    );
  } finally {
    hub.dispose();
  }
});

test("WsWorkbenchTransport scopes pendingEchoMs to the active channel", async () => {
  const { WsWorkbenchTransport } = await import("../src/web/ws-transport.ts");
  const listeners = new Map<string, Array<(ev?: any) => void>>();

  class MockWs {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    binaryType = "arraybuffer";
    constructor(_url: string) {
      queueMicrotask(() => this.emit("open"));
    }
    addEventListener(type: string, fn: (ev?: any) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    }
    send(data: string | Uint8Array) {
      if (typeof data !== "string") return;
      const msg = JSON.parse(data);
      if (msg.type === "hello") {
        queueMicrotask(() =>
          this.emit("message", {
            data: JSON.stringify({
              type: "welcome",
              resumed: false,
              watchActive: false,
              serverTime: Date.now(),
              graceMs: 300_000,
              windowBytes: 512 * 1024,
              historyLines: 500,
              keepaliveMs: 15_000,
              deadTimeoutMs: 90_000,
              rpcTimeoutMs: 60_000,
            }),
          }),
        );
      } else if (msg.type === "attach_open") {
        queueMicrotask(() =>
          this.emit("message", {
            data: JSON.stringify({ type: "attach_ready", id: msg.id }),
          }),
        );
      }
    }
    close() {
      this.readyState = 3;
    }
    emit(type: string, ev?: any) {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    }
  }

  const transport = new WsWorkbenchTransport({
    url: "ws://mock.local/ws",
    clientId: "mock_echo_scope_01",
    WebSocketImpl: MockWs as unknown as typeof globalThis.WebSocket,
  });
  try {
    const ch1 = await transport.attach("t1", {
      cols: 80,
      rows: 24,
      signal: new AbortController().signal,
      onData() {},
      onEnd() {},
    });
    const ch2 = await transport.attach("t2", {
      cols: 80,
      rows: 24,
      signal: new AbortController().signal,
      onData() {},
      onEnd() {},
    });
    ch1.input(enc.encode("a"), false);
    await new Promise((r) => setTimeout(r, 15));
    // Output on ch2 MUST NOT clear pendingEchoMs for ch1.
    const ch2Down = encodeBinaryFrame(BinaryFrameType.DATA_DOWN, 2, 1, enc.encode("spin"));
    for (const fn of listeners.get("message") ?? []) {
      fn({
        data: ch2Down.buffer.slice(ch2Down.byteOffset, ch2Down.byteOffset + ch2Down.byteLength),
      });
    }
    assert.ok(transport.getSnapshot().pendingEchoMs >= 10);

    // Output on ch1 clears pendingEchoMs immediately.
    const ch1Down = encodeBinaryFrame(BinaryFrameType.DATA_DOWN, 1, 1, enc.encode("a"));
    for (const fn of listeners.get("message") ?? []) {
      fn({
        data: ch1Down.buffer.slice(ch1Down.byteOffset, ch1Down.byteOffset + ch1Down.byteLength),
      });
    }
    assert.equal(transport.getSnapshot().pendingEchoMs, 0);
    ch1.detach();
    ch2.detach();
  } finally {
    transport.dispose();
  }
});

test("startWebServer round-trips >1 KiB payloads with perMessageDeflate enabled and disabled", async () => {
  for (const compress of [true, false]) {
    const term = createMockTerminal();
    const backend: WorkbenchBackend = {
      capabilities: {
        topology: "remote",
        localLinks: false,
        coreSelection: false,
        screenBus: true,
        binaryAttach: true,
      },
      async call() {
        return null as any;
      },
      async *watch() {},
      async *screen() {},
      async attach() {
        return term.session;
      },
      dispose() {},
    };

    const srv = await startWebServer({
      host: "127.0.0.1",
      port: 0,
      token: "compress-tok",
      backend,
      compress,
      outputCoalesceMs: 0,
    });
    try {
      const wsUrl = srv.url.replace("http://", "ws://") + "ws";
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: "Bearer compress-tok" },
        perMessageDeflate: compress,
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const big = "ANSI-LINE-0123456789\n".repeat(300); // ~6.3 KiB, highly compressible
      const got = await new Promise<string>((resolve) => {
        ws.on("message", (data, isBinary) => {
          if (!isBinary) return;
          const raw = Buffer.isBuffer(data)
            ? new Uint8Array(data)
            : new Uint8Array(data as ArrayBuffer);
          const frame = decodeBinaryFrame(raw);
          if (frame) resolve(dec.decode(frame.payload));
        });
        ws.send(JSON.stringify({ type: "hello", clientId: `cmp_client_${compress}` }));
        ws.send(
          JSON.stringify({
            type: "attach_open",
            id: 5,
            visible: true,
            request: { terminal: "t1", cols: 80, rows: 24 },
          }),
        );
        term.push({ kind: "ready" });
        term.push({ kind: "data", bytes: enc.encode(big) });
      });
      assert.equal(got, big);
      ws.close();
    } finally {
      await srv.close();
    }
  }
});

test("SessionHub tears down stale streams when a clientId reloads with resume=false", async () => {
  const term = createMockTerminal();
  let watchAborted = false;
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch(signal) {
      yield { seq: 1, terminals: [], docs: true };
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            watchAborted = true;
            resolve();
          },
          { once: true },
        );
      });
    },
    async *screen() {},
    async attach() {
      return term.session;
    },
    dispose() {},
  };

  const hub = new SessionHub({ backend, graceMs: 60_000 });
  try {
    const { session } = hub.getOrCreateSession("client_reload_01");
    const s1 = createFakeSink();
    session.attachSocket(s1.sink, { type: "hello", clientId: "client_reload_01" }, false);
    session.handleMessage({ type: "watch_open", id: 1 });
    session.handleMessage({
      type: "attach_open",
      id: 2,
      visible: true,
      request: { terminal: "t1", cols: 80, rows: 24 },
    });
    term.push({ kind: "ready" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(session.activeChannelCount, 1);

    // Reloaded page sends resume=false with the same clientId.
    const s2 = createFakeSink();
    session.attachSocket(
      s2.sink,
      { type: "hello", clientId: "client_reload_01", resume: false },
      true,
    );
    await new Promise((r) => setTimeout(r, 20));
    const welcome = s2.texts.find((m) => m.type === "welcome");
    assert.equal(welcome.resumed, false);
    assert.equal(welcome.watchActive, false);
    assert.equal(watchAborted, true);
    assert.equal(term.detached, true);
    assert.equal(session.activeChannelCount, 0);
  } finally {
    hub.dispose();
  }
});

test("SessionHub keeps hidden background tabs silent on resume until shown", async () => {
  const term = createMockTerminal();
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach() {
      return term.session;
    },
    dispose() {},
  };

  const hub = new SessionHub({ backend, outputCoalesceMs: 0, graceMs: 60_000 });
  try {
    const { session } = hub.getOrCreateSession("client_hidden_resume_01");
    const s1 = createFakeSink();
    session.attachSocket(s1.sink, { type: "hello", clientId: "client_hidden_resume_01" }, false);
    session.handleMessage({
      type: "attach_open",
      id: 3,
      visible: false,
      request: { terminal: "t1", cols: 80, rows: 24 },
    });
    term.push({ kind: "ready" });
    term.push({ kind: "data", bytes: enc.encode("hidden-a\n") });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(s1.binaries.length, 0);

    s1.disconnect();
    session.detachSocket(s1.sink);
    term.push({ kind: "data", bytes: enc.encode("hidden-b\n") });
    await new Promise((r) => setTimeout(r, 15));

    // Resume with visible=false -> MUST send 0 binary frames on reconnect.
    const s2 = createFakeSink();
    session.attachSocket(
      s2.sink,
      {
        type: "hello",
        clientId: "client_hidden_resume_01",
        resume: true,
        channels: [{ id: 3, lastSeq: 0, visible: false }],
      },
      true,
    );
    assert.equal(s2.binaries.length, 0);

    // Switching tab to visible flushes both missed chunks contiguously.
    session.handleMessage({ type: "attach_visibility", id: 3, visible: true });
    assert.equal(s2.binaries.map((b) => dec.decode(b!.payload)).join(""), "hidden-a\nhidden-b\n");
  } finally {
    hub.dispose();
  }
});

test("SessionHub ignores malformed client JSON frames without throwing", () => {
  const backend: WorkbenchBackend = {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call() {
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach() {
      throw new Error("unused");
    },
    dispose() {},
  };

  const hub = new SessionHub({ backend });
  try {
    const { session } = hub.getOrCreateSession("client_malformed_01");
    const sink = createFakeSink();
    session.attachSocket(sink.sink, { type: "hello", clientId: "client_malformed_01" }, false);
    assert.doesNotThrow(() => {
      session.handleMessage({ type: "screen_open" } as any);
      session.handleMessage({ type: "attach_open" } as any);
      session.handleMessage({ type: "attach_resize", id: 1 } as any);
      session.handleMessage({ type: "attach_focus", id: 1, active: "yes" } as any);
      session.handleMessage({ type: "attach_visibility", id: 1 } as any);
      session.handleMessage({ type: "attach_facts", id: 1 } as any);
      session.handleMessage({ type: "rpc", id: 1 } as any);
    });
  } finally {
    hub.dispose();
  }
});

test("WsWorkbenchTransport re-opens unready attach and auto-resets live attach on expired session", async () => {
  const { WsWorkbenchTransport } = await import("../src/web/ws-transport.ts");
  const listeners = new Map<string, Array<(ev?: any) => void>>();
  const sent: any[] = [];

  class MockWs {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    binaryType = "arraybuffer";
    constructor(_url: string) {
      queueMicrotask(() => this.emit("open"));
    }
    addEventListener(type: string, fn: (ev?: any) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    }
    send(data: string | Uint8Array) {
      if (typeof data !== "string") return;
      const msg = JSON.parse(data);
      sent.push(msg);
      if (msg.type === "hello") {
        queueMicrotask(() =>
          this.emit("message", {
            data: JSON.stringify({
              type: "welcome",
              resumed: false,
              watchActive: false,
              serverTime: Date.now(),
              graceMs: 300_000,
              windowBytes: 512 * 1024,
              historyLines: 500,
              keepaliveMs: 15_000,
              deadTimeoutMs: 90_000,
              rpcTimeoutMs: 60_000,
            }),
          }),
        );
      }
    }
    close() {
      this.readyState = 3;
    }
    emit(type: string, ev?: any) {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    }
  }

  const transport = new WsWorkbenchTransport({
    url: "ws://mock.local/ws",
    clientId: "mock_reopen_01",
    WebSocketImpl: MockWs as unknown as typeof globalThis.WebSocket,
  });
  try {
    await new Promise((r) => setTimeout(r, 15));
    // Start attach 1 (remains !ready).
    const attach1Promise = transport.attach("t1", {
      cols: 80,
      rows: 24,
      signal: new AbortController().signal,
      onData() {},
      onEnd() {},
    });
    assert.equal(
      sent.filter((m) => m.type === "attach_open" && m.request.terminal === "t1").length,
      1,
    );

    // Start attach 2 and mark it ready.
    let attach2End: any;
    const attach2Promise = transport.attach("t2", {
      cols: 80,
      rows: 24,
      signal: new AbortController().signal,
      onData() {},
      onEnd(ev) {
        attach2End = ev;
      },
    });
    const t2Open = sent.find((m) => m.type === "attach_open" && m.request.terminal === "t2");
    for (const fn of listeners.get("message") ?? []) {
      fn({ data: JSON.stringify({ type: "attach_ready", id: t2Open.id }) });
    }
    const ch2 = await attach2Promise;

    // Server expired/restarted: welcome arrives with resumed=false.
    for (const fn of listeners.get("message") ?? []) {
      fn({
        data: JSON.stringify({
          type: "welcome",
          resumed: false,
          watchActive: false,
          serverTime: Date.now(),
          graceMs: 300_000,
          windowBytes: 512 * 1024,
          historyLines: 500,
          keepaliveMs: 15_000,
          deadTimeoutMs: 90_000,
          rpcTimeoutMs: 60_000,
        }),
      });
    }

    // Unready t1 was transparently re-opened (2nd attach_open).
    assert.equal(
      sent.filter((m) => m.type === "attach_open" && m.request.terminal === "t1").length,
      2,
    );
    // Live t2 received reset: true so TerminalPane auto-reattaches.
    assert.equal(attach2End?.kind, "lost");
    assert.equal(attach2End?.reset, true);

    // Complete t1 so promise settles cleanly on dispose.
    const t1Open = sent.find((m) => m.type === "attach_open" && m.request.terminal === "t1");
    for (const fn of listeners.get("message") ?? []) {
      fn({ data: JSON.stringify({ type: "attach_ready", id: t1Open.id }) });
    }
    const ch1 = await attach1Promise;
    ch1.detach();
    ch2.detach();
  } finally {
    transport.dispose();
  }
});

test("WsWorkbenchTransport times out a wedged WebSocket handshake and retries", async () => {
  const { WsWorkbenchTransport } = await import("../src/web/ws-transport.ts");
  let instances = 0;
  let closedWith4008 = false;

  class WedgedWs {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    binaryType = "arraybuffer";
    constructor(_url: string) {
      instances++;
    }
    addEventListener(_type: string, _fn: (ev?: any) => void) {}
    send(_data: string | Uint8Array) {}
    close(code?: number) {
      if (code === 4008) closedWith4008 = true;
      this.readyState = 3;
    }
  }

  const transport = new WsWorkbenchTransport({
    url: "ws://mock.local/ws",
    clientId: "mock_wedged_01",
    deadTimeoutMs: 120,
    WebSocketImpl: WedgedWs as unknown as typeof globalThis.WebSocket,
  });
  try {
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(closedWith4008, true);
    assert.equal(transport.getSnapshot().health, "reconnecting");
    assert.ok(instances >= 1);
  } finally {
    transport.dispose();
  }
});
