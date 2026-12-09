import { onTestFinished, test } from "vitest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { unlink, rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  METHOD_MODES,
  METHOD_NAMES,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_VERSION,
  ProtocolError,
  STREAM_METHODS,
  exportProtocolSpec,
  type AttachRequest,
  type CallContext,
  type WireUplinkItem,
} from "../src/protocol/index.ts";
import { HerdrBackend } from "../src/backend/index.ts";
import {
  WireBackendAdapter,
  WireClientTransport,
  createDirectClient,
  createWorkbenchClient,
  type WireClientEndpoints,
  type WireStreamHandle,
} from "../src/adapters/index.ts";
import { TYPERT, TYPERT_REMOTE, descriptors } from "../src/dsh/typert.ts";
import { Workspace } from "../src/frontend/model/workspace.ts";
import { newTab, terminalPane } from "../src/frontend/layout/document.ts";
import { fixture, chunk } from "./host-fixture.ts";

test("language-agnostic protocol spec covers every method, mode, uplink, and error code", () => {
  const spec = exportProtocolSpec();
  assert.equal(spec.protocolVersion, PROTOCOL_VERSION);
  assert.equal(spec.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.deepEqual(spec.errorCodes, PROTOCOL_ERROR_CODES);
  assert.deepEqual(Object.keys(spec.methods).sort(), [...METHOD_NAMES].sort());
  for (const name of METHOD_NAMES) {
    const entry = spec.methods[name];
    assert.equal(entry.mode, METHOD_MODES[name]);
    assert.equal(entry.input.type, "object");
    assert.equal(entry.input.additionalProperties, false);
    if (name === "attach") {
      assert.ok(entry.uplink, "attach duplex spec must expose uplink schema");
    } else {
      assert.equal(entry.uplink, undefined);
    }
  }
  // DSH Typert manifests remain 1:1 with the protocol catalog.
  assert.equal(descriptors.length, METHOD_NAMES.length);
  assert.equal(TYPERT.invocations.length, METHOD_NAMES.length);
  assert.equal(TYPERT_REMOTE.descriptors.length, METHOD_NAMES.length);
  for (const d of descriptors) {
    assert.equal(Boolean(d.mode === "stream"), STREAM_METHODS.has(d.method));
  }
});

test("HerdrBackend runs standalone without DSH, validates inputs, enforces topology, and disposes streams", async () => {
  const { host } = fixture((r, p) => {
    if (r.method === "doc.get") p.reply(r.id, { version: 3, value: { spaces: [] } });
    else if (r.method === "events.subscribe") p.reply(r.id, { channel: 9, seq: 1, terminals: [] });
  });
  const backend = new HerdrBackend({ host, topology: "hub" });
  const ctx: CallContext = { peerId: "peer-a" };

  assert.equal(backend.capabilities.topology, "hub");
  assert.equal(backend.capabilities.localLinks, false);
  assert.equal(backend.capabilities.binaryAttach, true);

  const doc = await backend.call("docGet", { machine: "" }, ctx);
  assert.deepEqual(doc, { version: 3, value: { spaces: [] } });

  // Strict schema rejection maps to ProtocolError("invalid_request").
  await assert.rejects(
    backend.call("docGet", { machine: "-bad" }, ctx),
    (e: unknown) => e instanceof ProtocolError && e.code === "invalid_request",
  );

  // Remote/hub topology refuses local link reveals even for local addresses.
  await assert.rejects(
    backend.call("revealLocalLink", { terminal: "t1", path: "/tmp/file" }, ctx),
    /Remote paths cannot be opened locally/,
  );

  // ScreenBus works independently of DSH peer wrappers.
  const screenId = randomUUID();
  const ac = new AbortController();
  const stream = backend.screen(screenId, ac.signal, ctx)[Symbol.asyncIterator]();
  assert.deepEqual((await stream.next()).value, { ready: true });
  assert.deepEqual(await backend.call("screens", {}, ctx), [screenId]);
  const pending = backend.call("execute", { id: screenId, command: "status", args: {} }, ctx);
  const ticket = (await stream.next()).value;
  assert.ok("ticket" in ticket);
  assert.equal(
    await backend.call(
      "reply",
      { id: screenId, ticket: ticket.ticket, ok: true, value: { ok: 1 } },
      ctx,
    ),
    true,
  );
  assert.deepEqual(await pending, { ok: 1 });

  // Dispose terminates open streams and rejects new operations.
  backend.dispose();
  assert.equal((await stream.next()).done, true);
  await assert.rejects(backend.call("hello", {}, ctx), /disposed/);
});

test("DirectBackendTransport connects Workspace & binary attach/paste directly to HerdrBackend with zero base64", async () => {
  let docVersion = 1;
  let docValue: any = {
    spaces: [
      {
        id: "s1",
        name: "direct",
        folder: "/work",
        tabs: [newTab("tab1", terminalPane("p1", "t1"))],
      },
    ],
  };
  const { host, peers } = fixture(
    (r, p) => {
      if (r.method === "doc.get") p.reply(r.id, { version: docVersion, value: docValue });
      else if (r.method === "doc.set") {
        docVersion++;
        docValue = r.params.value;
        p.reply(r.id, { version: docVersion });
      } else if (r.method === "events.subscribe") {
        p.reply(r.id, {
          channel: 5,
          seq: 1,
          terminals: [{ address: "t1", state: "live", title: "shell" }],
        });
      } else if (r.method === "terminal.attach") {
        p.reply(r.id, { channel: 7, terminal: { address: "t1" }, automatic_input: true });
      }
    },
    {
      cli: async (args) => {
        if (args[0] === "machine" && args[1] === "ls") {
          return { code: 0, stdout: JSON.stringify({ machines: [] }), stderr: "" };
        }
        return { code: 0, stdout: "{}", stderr: "" };
      },
    },
  );

  const backend = new HerdrBackend({ host });
  onTestFinished(() => backend.dispose());

  // Spy on base64 pasteFile vs direct pasteFileBytes to prove zero-copy fast path is taken.
  let base64PasteCalls = 0;
  let binaryPasteCalls = 0;
  const origCall = backend.call.bind(backend);
  backend.call = (async (method: any, req: any, ctx: CallContext) => {
    if (method === "pasteFile") base64PasteCalls++;
    return origCall(method, req, ctx);
  }) as typeof backend.call;
  const origPasteBytes = backend.pasteFileBytes.bind(backend);
  backend.pasteFileBytes = async (terminal, name, bytes, ctx) => {
    binaryPasteCalls++;
    return origPasteBytes(terminal, name, bytes, ctx);
  };

  const client = createDirectClient(backend, { peerId: "direct-test" });

  // 1. Frontend Workspace connects over DirectBackendTransport without any DSH layer.
  const workspace = new Workspace(client);
  const online = new Promise<void>((resolve) => {
    const unsub = workspace.subscribe(() => {
      if (workspace.phase === "online" && workspace.docs.has("")) {
        unsub();
        resolve();
      }
    });
  });
  const loop = workspace.connect();
  await online;
  assert.equal(workspace.docs.get("")?.spaces[0]?.name, "direct");
  assert.equal(workspace.terms[0]?.address, "t1");

  // 2. Binary terminal attach transfers arbitrary bytes cleanly without base64.
  const ac = new AbortController();
  const received: Uint8Array[] = [];
  let ended: { kind: string; code?: number } | null = null;
  const payload = new Uint8Array([0x00, 0x1b, 0x5b, 0x33, 0x32, 0x6d, 0xff, 0xfe]);
  const channel = await client.attach("t1", {
    cols: 120,
    rows: 40,
    signal: ac.signal,
    onData(bytes) {
      received.push(new Uint8Array(bytes));
    },
    onEnd(ev) {
      ended = ev;
    },
  });
  const peer = peers[0]!;
  channel.input(new Uint8Array([0x01, 0x02, 0xff]), false);
  channel.resize(132, 42);
  channel.focus?.(true);
  peer.stdout.write(chunk(7, 0, Buffer.from(payload)));
  peer.stdout.write(chunk(7, 2, JSON.stringify({ reason: "exited", exit_code: 0 })));
  while (!ended) await new Promise((r) => setTimeout(r, 5));
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], payload);
  assert.deepEqual(ended, { kind: "exited", message: "exited", code: 0 });
  assert.ok(
    peer.frames.some((f) => f.id === 7 && f.k === 0 && Buffer.from([1, 2, 255]).equals(f.b)),
  );
  assert.ok(peer.frames.some((f) => f.id === 7 && f.k === 3));
  assert.ok(peer.frames.some((f) => f.id === 7 && f.k === 4));

  // 3. Direct pasteFiles uses pasteFileBytes binary fast path (0 base64 RPCs).
  const file = new File([new Uint8Array([9, 8, 7, 6])], "sample.bin", {
    type: "application/octet-stream",
  });
  const [stagedPath] = await client.pasteFiles("t1", [file], new AbortController().signal);
  assert.ok(stagedPath?.endsWith("sample.bin"));
  assert.equal(binaryPasteCalls, 1);
  assert.equal(base64PasteCalls, 0);
  await unlink(stagedPath!).catch(() => {});
  await rmdir(dirname(stagedPath!)).catch(() => {});

  workspace.disconnect();
  await loop;
});

test("WireBackendAdapter + WireClientTransport round-trip JSON+base64 streams and >16KiB chunked input", async () => {
  const { host, peers } = fixture((r, p) => {
    if (r.method === "terminal.attach") {
      p.reply(r.id, { channel: 11, terminal: { address: "t1" } });
    }
  });
  const backend = new HerdrBackend({ host });
  onTestFinished(() => backend.dispose());
  const server = new WireBackendAdapter(backend);
  const peerCtx: CallContext = { peerId: "wire-peer" };

  // Simulate an in-memory JSON-framed wire (as a remote WebSocket or HTTP/2 hub would carry).
  const endpoints: WireClientEndpoints = {
    call: (method, request) =>
      server.call(method as any, JSON.parse(JSON.stringify(request)), peerCtx),
    async stream(method, request, signal): Promise<WireStreamHandle> {
      const localAbort = new AbortController();
      const combined = AbortSignal.any([signal, localAbort.signal]);
      if (method === "attach") {
        const queue: WireUplinkItem[] = [];
        let wake: (() => void) | undefined;
        let closed = false;
        const uplink: AsyncIterable<WireUplinkItem> = {
          async *[Symbol.asyncIterator]() {
            while (!closed && !combined.aborted) {
              if (queue.length) yield queue.shift()!;
              else await new Promise<void>((r) => (wake = r));
            }
          },
        };
        const gen = server.attach(
          JSON.parse(JSON.stringify(request)) as AttachRequest,
          uplink,
          combined,
          peerCtx,
        );
        return {
          send(item) {
            queue.push(JSON.parse(JSON.stringify(item)));
            wake?.();
            wake = undefined;
          },
          dispose() {
            closed = true;
            localAbort.abort();
            wake?.();
            void gen.return(undefined);
          },
          [Symbol.asyncIterator]: () => gen[Symbol.asyncIterator](),
        };
      }
      throw new Error("Unexpected stream method: " + method);
    },
  };

  const client = createWorkbenchClient(new WireClientTransport(endpoints));
  const hello = await client.call("hello", {});
  assert.equal(hello.generation, 1);

  const ac = new AbortController();
  const out: Uint8Array[] = [];
  let closedEvent: { kind: string; code?: number } | null = null;
  const channel = await client.attach("t1", {
    cols: 80,
    rows: 24,
    signal: ac.signal,
    onData(bytes) {
      out.push(new Uint8Array(bytes));
    },
    onEnd(ev) {
      closedEvent = ev;
    },
  });

  // Send a 40 KiB binary payload to exercise 16 KiB wire chunking while the terminal is live.
  const largeInput = new Uint8Array(40_000);
  for (let i = 0; i < largeInput.length; i++) largeInput[i] = i & 0xff;
  channel.input(largeInput, false);
  channel.resize(90, 30);
  await new Promise<void>((r) => setImmediate(r));

  const wirePeer = peers[0]!;
  const downBytes = new Uint8Array(256);
  for (let i = 0; i < 256; i++) downBytes[i] = i;
  wirePeer.stdout.write(chunk(11, 0, Buffer.from(downBytes)));
  wirePeer.stdout.write(chunk(11, 2, JSON.stringify({ reason: "killed", exit_code: 137 })));

  while (!closedEvent) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(closedEvent, { kind: "exited", message: "killed", code: 137 });
  assert.deepEqual(Buffer.concat(out), Buffer.from(downBytes));

  const sentBytes = Buffer.concat(
    wirePeer.frames.filter((f) => f.id === 11 && f.k === 0).map((f) => f.b),
  );
  assert.deepEqual(sentBytes, Buffer.from(largeInput));
  assert.ok(
    wirePeer.frames.filter((f) => f.id === 11 && f.k === 0).length >= 3,
    "40 KiB input must be split into <=16 KiB wire chunks",
  );
});
