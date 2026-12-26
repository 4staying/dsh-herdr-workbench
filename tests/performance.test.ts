import { onTestFinished, test } from "vitest";
import assert from "node:assert/strict";
import { encode, decode } from "../src/adapters/codec.ts";
import { createDshClient } from "../src/dsh/transport.ts";
import { KittyFramer } from "../src/frontend/surface/kitty-graphics.ts";
import { EventState } from "../src/backend/events.ts";
import { Workspace } from "../src/frontend/model/workspace.ts";
import { WarmTabPool } from "../src/frontend/model/warm-pool.ts";
import { HiddenWriteCoalescer } from "../src/frontend/surface/coalescer.ts";
import { act, type Controls } from "../src/frontend/model/actions.ts";
import { newTab, terminalPane } from "../src/frontend/layout/document.ts";
import { listBinaries } from "../src/backend/discovery.ts";
import { externalUrl, terminalLinks } from "../src/frontend/surface/terminal-tools.ts";
import { HerdrHost } from "../src/backend/host.ts";
import { fixture, chunk, Peer } from "./host-fixture.ts";

test("KittyFramer keeps ordinary ANSI bursts as a single zero-split frame", () => {
  const f = new KittyFramer();
  const payload = Buffer.from(
    "\x1b[32mhello\x1b[0m \x1b[1;38;5;196mworld\x1b[0m \x1b]0;title\x07 \x1b_Xnot-kitty\x1b\\".repeat(
      200,
    ),
  );
  const frames = f.feed(payload);
  assert.equal(frames.length, 1);
  assert.ok(frames[0] instanceof Uint8Array);
  assert.equal(Buffer.from(frames[0]).toString(), payload.toString());

  // Consecutive ESC right before a real Kitty APC must still intercept cleanly.
  const tricky = Buffer.from("a\x1b\x1b_Ga=T,i=1;AA==\x1b\\b\x1b_\x1b_Ga=d\x1b\\c");
  const out = new KittyFramer().feed(tricky);
  const bytes = Buffer.concat(out.filter((x): x is Uint8Array => x instanceof Uint8Array));
  const cmds = out.filter((x): x is { graphics: string } => "graphics" in x).map((x) => x.graphics);
  assert.equal(bytes.toString(), "a\x1b\x1b_\x1b\\b\x1b_\x1b_\x1b\\c");
  assert.deepEqual(cmds, ["a=T,i=1;AA==", "a=d"]);
});

test("base64 encode/decode round-trips arbitrary binary buffers accurately", () => {
  const bytes = new Uint8Array(65539);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff;
  const encoded = encode(bytes);
  const decoded = decode(encoded);
  assert.equal(decoded.length, bytes.length);
  assert.deepEqual(decoded, bytes);
});

test("EventState skips no-op title, size, turn, keep, and foreground updates", () => {
  const s = new EventState({
    seq: 1,
    terminals: [
      {
        address: "t1",
        state: "live",
        title: "same",
        turn: 3,
        keep: true,
        cols: 80,
        rows: 24,
        foreground: { cwd: "/work", process: "zsh", pid: 10 },
      },
    ],
  });
  const send = (seq: number, type: string, data: Record<string, unknown>) =>
    s.push(
      Buffer.from(
        JSON.stringify({ method: "event", params: { seq, type, terminal: "t1", data } }) + "\n",
      ),
    );
  assert.equal(send(2, "title", { title: "same" }).changed, false);
  assert.equal(send(3, "turn", { turn: 3 }).changed, false);
  assert.equal(send(4, "keep", { keep: true }).changed, false);
  assert.equal(send(5, "size", { cols: 80, rows: 24 }).changed, false);
  assert.equal(send(6, "foreground", { cwd: "/work", process: "zsh", pid: 10 }).changed, false);
  assert.equal(send(7, "title", { title: "updated" }).changed, true);
  assert.equal(s.snapshot(false).terminals[0].title, "updated");
});

test("agent.focus and cross-machine switches batch into a single store notification and skip no-ops", async () => {
  const db = new Map<string, { value: any; version: number }>([
    [
      "",
      {
        version: 1,
        value: {
          spaces: [
            { id: "s1", name: "one", folder: "/a", tabs: [newTab("t1", terminalPane("p1", "a1"))] },
            { id: "s2", name: "two", folder: "/b", tabs: [newTab("t2", terminalPane("p2", "a2"))] },
          ],
        },
      },
    ],
    [
      "remote",
      {
        version: 1,
        value: {
          spaces: [
            {
              id: "rs1",
              name: "rem",
              folder: "/r",
              tabs: [newTab("rt1", terminalPane("rp1", "ra1"))],
            },
          ],
        },
      },
    ],
  ]);
  const api = createDshClient(() => ({
    docGet: async ({ machine }: { machine: string }) => ({
      ok: true,
      value: structuredClone(db.get(machine ?? "")!),
    }),
  }));
  const w = new Workspace(api);
  w.phase = "online";
  w.live = new AbortController();
  for (const m of db.keys()) w.accept(m, (await w.store(m).refresh()).document);
  w.raw = [
    { address: "a1", state: "live", status: { state: "idle" } },
    { address: "a2", state: "live", status: { state: "working" } },
    { address: "remote/ra1", state: "live", status: { state: "blocked" } },
  ];
  w.derive();
  w.select("");
  w.view({ type: "pane.focus", pane: "p1" }, "");

  let notifications = 0;
  w.subscribe(() => {
    notifications++;
  });
  const ui: Controls = {
    ask: async () => null,
    modal: () => "",
    dialog() {},
    dismiss() {},
    term: () => undefined,
    focusAddr: () => undefined,
    order: () => [],
    measure: () => new Map(),
    chrome() {},
    zoom() {},
    reset() {},
  };

  // Switching to an agent on another space/machine must emit exactly 1 notification.
  await act(w, ui, "agent.focus", { terminal: "remote/ra1" });
  assert.equal(notifications, 1);
  assert.equal(w.machine, "remote");
  assert.equal(w.selection.p?.id, "rp1");

  // Re-focusing the already focused agent must be a 0-notification no-op.
  await act(w, ui, "agent.focus", { terminal: "remote/ra1" });
  assert.equal(notifications, 1);

  // Switching back to local space/tab must also emit exactly 1 notification.
  await act(w, ui, "agent.focus", { terminal: "a2" });
  assert.equal(notifications, 2);
  assert.equal(w.machine, "");
  assert.equal(w.selection.s?.id, "s2");
  assert.equal(w.selection.t?.id, "t2");
  assert.equal(w.selection.p?.id, "p2");
});

test("WarmTabPool enforces tab count, pane budget, stable DOM order, and idle TTL eviction", () => {
  const pool = new WarmTabPool({ maxTabs: 4, maxPanes: 6, idleMs: 60_000 });
  const live = new Map<string, number>([
    ["t1", 2],
    ["t2", 2],
    ["t3", 2],
    ["t4", 4],
    ["t5", 8],
  ]);

  assert.deepEqual(pool.sync(live, "t1", 1000), ["t1"]);
  assert.equal(pool.nextExpiryMs("t1", 1000), null);
  assert.deepEqual(pool.sync(live, "t2", 2000), ["t1", "t2"]);
  assert.deepEqual(pool.sync(live, "t3", 3000), ["t1", "t2", "t3"]);
  // Touching t1 keeps DOM order stable (t1 stays first) while making t1 most recent.
  assert.deepEqual(pool.sync(live, "t1", 4000), ["t1", "t2", "t3"]);

  // Adding t4 (4 panes) pushes total to 10 > maxPanes(6): evicts LRU t2 then t3, keeping t1 (2) + t4 (4) = 6.
  assert.deepEqual(pool.sync(live, "t4", 5000), ["t1", "t4"]);

  // Active tab exceeding maxPanes by itself (t5 = 8 panes) is never evicted; inactive tabs are evicted.
  assert.deepEqual(pool.sync(live, "t5", 6000), ["t5"]);

  // Idle TTL eviction releases untouched background tabs while keeping active tab.
  pool.sync(live, "t1", 10_000);
  pool.sync(live, "t2", 20_000);
  assert.equal(pool.nextExpiryMs("t2", 25_000), 45_000);
  assert.deepEqual(pool.sync(live, "t2", 70_000), ["t2"]);

  // Pruning removes deleted tabs immediately.
  pool.sync(live, "t3", 71_000);
  live.delete("t2");
  assert.deepEqual(pool.sync(live, "t3", 72_000), ["t3"]);
});

test("HiddenWriteCoalescer batches hidden bursts, preserves FIFO order, flushes on overflow and restore", async () => {
  const delivered: string[] = [];
  const coalescer = new HiddenWriteCoalescer(
    async (bytes) => {
      delivered.push(Buffer.from(bytes).toString());
    },
    { delayMs: 25, maxBufferedBytes: 4096 },
  );

  // Visible writes pass through immediately without batching.
  await coalescer.push(Buffer.from("v1"), false);
  await coalescer.push(Buffer.from("v2"), false);
  assert.deepEqual(delivered, ["v1", "v2"]);

  // Hidden writes coalesce into a single delivery.
  await coalescer.push(Buffer.from("h1-"), true);
  await coalescer.push(Buffer.from("h2-"), true);
  await coalescer.push(Buffer.from("h3"), true);
  assert.equal(delivered.length, 2);
  assert.equal(coalescer.hasPending, true);

  // Explicit flush (e.g. tab becoming visible) delivers the coalesced chunk immediately in order.
  await coalescer.flush();
  assert.deepEqual(delivered, ["v1", "v2", "h1-h2-h3"]);
  assert.equal(coalescer.hasPending, false);

  // Overflow beyond maxBufferedBytes flushes immediately with backpressure.
  const big = new Uint8Array(5000).fill(65);
  await coalescer.push(big, true);
  assert.equal(delivered.length, 4);
  assert.equal(delivered[3]!.length, 5000);

  // Timer flush drains hidden bytes when left in background.
  await coalescer.push(Buffer.from("bg-a"), true);
  await coalescer.push(Buffer.from("bg-b"), true);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(delivered.at(-1), "bg-abg-b");

  // Transition from hidden to visible preserves strict FIFO order across buffered + new bytes.
  await coalescer.push(Buffer.from("first-"), true);
  await coalescer.push(Buffer.from("second"), false);
  assert.deepEqual(delivered.slice(-2), ["first-", "second"]);

  coalescer.dispose();
});

test("HiddenWriteCoalescer recovers from a delivery error without poisoning subsequent writes", async () => {
  const delivered: string[] = [];
  let failOnce = true;
  const coalescer = new HiddenWriteCoalescer(
    async (bytes) => {
      const text = Buffer.from(bytes).toString();
      if (failOnce && text === "boom") {
        failOnce = false;
        throw new Error("transient failure");
      }
      delivered.push(text);
    },
    { delayMs: 20 },
  );

  await assert.rejects(coalescer.push(Buffer.from("boom"), false), /transient failure/);
  // Chain must remain healthy after an error.
  await coalescer.push(Buffer.from("after-1"), false);
  await coalescer.push(Buffer.from("after-2"), true);
  assert.equal(coalescer.isBusy, true);
  await coalescer.flush();
  assert.equal(coalescer.isBusy, false);
  assert.deepEqual(delivered, ["after-1", "after-2"]);
  coalescer.dispose();
});

test("HiddenWriteCoalescer pipelines foreground bursts into a single packed write while enforcing backpressure", async () => {
  const delivered: string[] = [];
  const gates: Array<() => void> = [];
  const coalescer = new HiddenWriteCoalescer(
    async (bytes) => {
      await new Promise<void>((resolve) => {
        gates.push(() => {
          delivered.push(Buffer.from(bytes).toString());
          resolve();
        });
      });
    },
    { delayMs: 25, maxBufferedBytes: 4096, pipelineForeground: true },
  );

  // First chunk starts immediately without blocking the stream reader (under maxBufferedBytes).
  await coalescer.push(Buffer.from("chunk-1|"), false);
  assert.equal(gates.length, 1);

  // Chunks arriving while xterm is busy rendering chunk-1 are coalesced without stalling the reader.
  await coalescer.push(Buffer.from("chunk-2|"), false);
  await coalescer.push(Buffer.from("chunk-3|"), false);
  await coalescer.push(Buffer.from("chunk-4"), false);
  assert.equal(gates.length, 1);
  assert.equal(coalescer.hasPending, true);

  // Finishing chunk-1 automatically drains chunks 2..4 in ONE packed delivery.
  gates.shift()!();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(gates.length, 1);
  gates.shift()!();
  await coalescer.flush();

  assert.deepEqual(delivered, ["chunk-1|", "chunk-2|chunk-3|chunk-4"]);
  assert.equal(coalescer.isBusy, false);
  coalescer.dispose();
});

test("Wire Inbox coalesces queued burst frames while preserving order, credits, and close boundary", async () => {
  const { host, peers } = fixture((r, p) => {
    if (r.method === "terminal.attach") p.reply(r.id, { channel: 7, terminal: { address: "t1" } });
  });
  onTestFinished(() => host.dispose());
  const link = await host.attach(
    { terminal: "t1", cols: 80, rows: 24 },
    new AbortController().signal,
  );
  const p = peers[0]!;
  // Push 40 small frames + close synchronously before reading from the iterator.
  const packets: Buffer[] = [];
  for (let i = 0; i < 40; i++) packets.push(chunk(7, 0, `line-${i}\n`));
  packets.push(chunk(7, 2, JSON.stringify({ reason: "exited", exit_code: 0 })));
  p.stdout.write(Buffer.concat(packets));

  const received: Array<{ kind: string; text?: string; reason?: any }> = [];
  for await (const item of link.output) {
    if (item.kind === "data")
      received.push({ kind: "data", text: Buffer.from(item.bytes).toString() });
    else received.push({ kind: item.kind, reason: item.kind === "closed" ? item.reason : null });
  }
  const dataFrames = received.filter((r) => r.kind === "data");
  assert.equal(dataFrames.length, 1);
  assert.equal(dataFrames[0]!.text, Array.from({ length: 40 }, (_, i) => `line-${i}\n`).join(""));
  assert.equal(received.at(-1)?.kind, "closed");
  assert.deepEqual(received.at(-1)?.reason, { reason: "exited", exit_code: 0 });
  // Coalescing must collapse 40 tiny data frames into at most 1 credit frame.
  const creditFrames = p.frames.filter((f) => f.id === 7 && f.k === 1);
  assert.ok(creditFrames.length <= 1);
});

test("EventState skips duplicate status and label updates while applying real changes", () => {
  const s = new EventState({
    seq: 1,
    terminals: [
      {
        address: "t1",
        state: "live",
        status: { state: "working", app: "claude" },
        labels: { "herdr.pinned": "1" },
        agent_since: 5000,
      },
    ],
  });
  const send = (seq: number, type: string, data: Record<string, unknown>) =>
    s.push(
      Buffer.from(
        JSON.stringify({ method: "event", params: { seq, type, terminal: "t1", data } }) + "\n",
      ),
    );
  assert.equal(
    send(2, "status", { status: { state: "working", app: "claude" }, status_ms: 5000 }).changed,
    false,
  );
  assert.equal(send(3, "labels", { labels: { "herdr.pinned": "1" } }).changed, false);
  assert.equal(
    send(4, "status", { status: { state: "blocked", app: "claude" }, status_ms: 6000 }).changed,
    true,
  );
  assert.equal(send(5, "labels", { labels: { "herdr.pinned": "" } }).changed, true);
  const snap = s.snapshot(false);
  assert.equal(snap.terminals[0].status.state, "blocked");
  assert.equal(snap.terminals[0].labels["herdr.pinned"], "");
});

test("KittyFramer decodes large ASCII APC payloads accurately and drops oversized payloads safely", () => {
  const f = new KittyFramer();
  const payload = "A".repeat(40_000);
  const out = f.feed(Buffer.from(`pre\x1b_Ga=t,f=100;${payload}\x1b\\post`));
  assert.equal(out.length, 5);
  assert.equal(Buffer.from(out[0] as Uint8Array).toString(), "pre");
  assert.deepEqual(out[3], { graphics: `a=t,f=100;${payload}` });
  assert.equal(Buffer.from(out[4] as Uint8Array).toString(), "post");

  const huge = "B".repeat(70_000);
  const dropped = new KittyFramer().feed(Buffer.from(`ok1\x1b_G${huge}\x1b\\ok2`));
  assert.equal(
    Buffer.concat(dropped.filter((x): x is Uint8Array => x instanceof Uint8Array)).toString(),
    "ok1\x1b_\x1b\\ok2",
  );
  assert.equal(dropped.filter((x) => "graphics" in x).length, 0);
});

test("listBinaries parallel discovery preserves deterministic priority order and symlink deduplication", async () => {
  const probed: string[] = [];
  const res = await listBinaries({
    home: "/h",
    path: "/first:/second",
    platform: "darwin",
    async realpath(p) {
      // Delay earlier path longer than later path to prove order stays deterministic.
      await new Promise((r) => setTimeout(r, p.startsWith("/first") ? 20 : 2));
      if (p === "/second/hc") return "/first/herdr-core";
      return p;
    },
    async version(p) {
      probed.push(p);
      await new Promise((r) => setTimeout(r, p.startsWith("/first") ? 15 : 2));
      if (p === "/first/herdr-core") return "hc 0.1.22";
      if (p === "/second/herdr-core") return "hc 0.1.21";
      return null;
    },
    async loginPath() {
      return null;
    },
  });
  assert.deepEqual(
    res.candidates.map((c) => [c.path, c.version, c.aliases]),
    [
      ["/first/herdr-core", "0.1.22", ["/second/hc"]],
      ["/second/herdr-core", "0.1.21", []],
    ],
  );
  assert.equal(probed.includes("/second/hc"), false);
});

test("Workspace layoutRevision and ownerByAddress remain stable across non-layout terminal updates", () => {
  const api = createDshClient(() => ({}));
  const w = new Workspace(api);
  w.accept("", {
    spaces: [
      { id: "s1", name: "", folder: "/work", tabs: [newTab("t1", terminalPane("p1", "a1"))] },
    ],
  });
  w.raw = [{ address: "a1", state: "live", title: "v1", foreground: { cwd: "/work/repo" } }];
  w.derive();
  const rev0 = w.layoutRevision;
  const owners0 = w.ownerByAddress;

  // Title/status updates without CWD or doc changes must not bump layoutRevision or rebuild owners.
  w.raw = [
    {
      address: "a1",
      state: "live",
      title: "v2",
      status: { state: "working" },
      foreground: { cwd: "/work/repo" },
    },
  ];
  w.derive();
  assert.equal(w.layoutRevision, rev0);
  assert.equal(w.ownerByAddress, owners0);
  assert.equal(w.terms[0]!.spaceName, "repo");

  // Changing CWD refreshes spaceName in ownerByAddress.
  w.raw = [{ address: "a1", state: "live", title: "v2", foreground: { cwd: "/work/other" } }];
  w.derive();
  assert.notEqual(w.ownerByAddress, owners0);
  assert.equal(w.terms[0]!.spaceName, "other");
});

test("externalUrl and terminalLinks fast-path handle plain words, URLs, and balanced brackets", () => {
  assert.equal(externalUrl("plainword"), undefined);
  assert.equal(externalUrl("javascript:alert(1)"), undefined);
  assert.equal(externalUrl("https://example.com/a(b)"), "https://example.com/a(b)");
  const links = terminalLinks(
    "see (https://example.com/x(1)) and a1 in /tmp/file.txt",
    "a1",
    new Set(["a1"]),
    true,
  );
  assert.deepEqual(
    links.map((l) => [l.kind, l.value]),
    [
      ["url", "https://example.com/x(1)"],
      ["address", "a1"],
      ["path", "/tmp/file.txt"],
    ],
  );
});

test("Workspace.connect renders local workspace immediately without blocking on slow machines CLI", async () => {
  let releaseMachines!: () => void;
  const machinesGate = new Promise<void>((r) => {
    releaseMachines = r;
  });
  let releaseStream!: () => void;
  const streamEnd = new Promise<void>((r) => {
    releaseStream = r;
  });
  const localDoc = {
    spaces: [
      { id: "s1", name: "local", folder: "/work", tabs: [newTab("t1", terminalPane("p1", "a1"))] },
    ],
  };
  const remoteDoc = {
    spaces: [
      {
        id: "rs1",
        name: "rem",
        folder: "/remote",
        tabs: [newTab("rt1", terminalPane("rp1", "ra1"))],
      },
    ],
  };
  const api = {
    async call(method: string, req: any) {
      if (method === "hello") return { version: "0.1.22", generation: 1 };
      if (method === "machines") {
        await machinesGate;
        return { machines: [{ name: "dev", state: "connected" }] };
      }
      if (method === "docGet") {
        return { version: 1, value: req.machine === "dev" ? remoteDoc : localDoc };
      }
      return {};
    },
    async stream(_name: string, _args: unknown, sig?: AbortSignal) {
      sig?.addEventListener("abort", releaseStream, { once: true });
      return {
        dispose() {
          releaseStream();
        },
        async *[Symbol.asyncIterator]() {
          yield {
            terminals: [{ address: "a1", state: "live" }],
            docs: true,
            machines: true,
            exited: [],
          };
          await streamEnd;
        },
      };
    },
  } as any;

  const w = new Workspace(api);
  const ready = new Promise<void>((resolve) => {
    const unsub = w.subscribe(() => {
      if (w.phase === "online" && w.docs.has("")) {
        unsub();
        resolve();
      }
    });
  });
  const run = w.connect();
  await ready;
  // Local workspace is online and rendered while `hc machine ls` is still blocked!
  assert.equal(w.phase, "online");
  assert.equal(w.docs.get("")?.spaces[0]?.name, "local");
  assert.equal(w.docs.has("dev"), false);

  // Once `machines` resolves in the background, remote machine layout populates smoothly.
  const remoteReady = new Promise<void>((resolve) => {
    const unsub = w.subscribe(() => {
      if (w.docs.has("dev")) {
        unsub();
        resolve();
      }
    });
  });
  releaseMachines();
  await remoteReady;
  assert.equal(w.machines.length, 1);
  assert.equal(w.docs.get("dev")?.spaces[0]?.name, "rem");

  // Warm snapshot round-trip preserves docs/machines/raw across panel remounts.
  const snap = w.exportWarmSnapshot();
  const w2 = new Workspace(api);
  w2.hydrateWarmSnapshot(snap);
  assert.equal(w2.docs.get("")?.spaces[0]?.name, "local");
  assert.equal(w2.docs.get("dev")?.spaces[0]?.name, "rem");
  assert.equal(w2.machines.length, 1);

  w.disconnect();
  await run;
});

test("HerdrHost honors configured idleMs to keep hc connect warm across quick panel switches", async () => {
  let starts = 0;
  const peers: Peer[] = [];
  const host = new HerdrHost({
    idleMs: 300,
    connect: () => {
      starts++;
      const p = new Peer(() => {});
      peers.push(p);
      return p;
    },
  });
  await host.hello();
  assert.equal(starts, 1);
  // After 80ms (< 300ms), wire stays warm and second hello reuses the same child.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(peers[0]!.stopped, 0);
  await host.hello();
  assert.equal(starts, 1);
  // Explicit dispose closes immediately without waiting for idleMs.
  host.dispose();
  assert.equal(peers[0]!.stopped, 1);
});

test("link suffix trimming retains balanced brackets and scans long wrapped punctuation once", () => {
  const live = new Set<string>();
  const base = "https://example.test/";
  const [link] = terminalLinks(base + "doc(x)[y])].", "t1", live);
  assert.equal(link?.value, base + "doc(x)[y]");
  const start = performance.now();
  for (const char of [".", ")", "]", "!"]) {
    const token = base + char.repeat(32768) + "z";
    const links = terminalLinks(token + "!", "t1", live);
    assert.equal(links.length, 1);
    assert.equal(links[0]!.end, token.length);
  }
  assert.ok(performance.now() - start < 1000);
});

test("a focus change neither promotes queued data nor blocks the next focused clipboard write", async () => {
  for (const pipelineForeground of [true, false]) {
    const flags: boolean[] = [];
    const queue = new HiddenWriteCoalescer(
      async (_bytes, background) => {
        flags.push(background);
      },
      { pipelineForeground },
    );
    await queue.push(Uint8Array.of(1), true);
    await queue.push(Uint8Array.of(2), false);
    await queue.flush();
    await queue.push(Uint8Array.of(3), false, true);
    await queue.flush();
    await queue.push(Uint8Array.of(4), false);
    await queue.flush();
    assert.deepEqual(flags, [true, false, true, false]);
    queue.dispose();
  }
});

test("buffered focus changes preserve FIFO and batching behind a slow render", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delivered: Array<[number[], boolean]> = [];
  const queue = new HiddenWriteCoalescer(
    async (bytes, blocked) => {
      delivered.push([[...bytes], blocked]);
      await pending;
    },
    { pipelineForeground: true },
  );
  await queue.push(Uint8Array.of(1), false);
  await queue.push(Uint8Array.of(2), true);
  await queue.push(Uint8Array.of(3), false, true);
  await queue.push(Uint8Array.of(4), false);
  await queue.push(Uint8Array.of(5), false);
  await queue.push(Uint8Array.of(6), false, true);
  release();
  await queue.flush();
  assert.deepEqual(delivered, [
    [[1], false],
    [[2, 3], true],
    [[4, 5], false],
    [[6], true],
  ]);
  queue.dispose();
});

test("a grid change waits for buffered and in-flight redraws, then precedes the next input", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((r) => {
    release = r;
  });
  const widths: number[] = [];
  let cols = 166;
  const queue = new HiddenWriteCoalescer(
    async () => {
      await blocked;
      widths.push(cols);
    },
    { pipelineForeground: true },
  );
  await queue.push(Uint8Array.of(1), false);
  await queue.push(Uint8Array.of(2), true);
  queue.fitAfterWrites(() => {
    cols = 100;
  });
  const tail = queue.push(Uint8Array.of(3), false);
  queue.fitAfterWrites(() => {
    cols = 129;
  });
  assert.equal(cols, 166);
  release();
  await tail;
  assert.equal(cols, 129);
  await queue.push(Uint8Array.of(4), false);
  await queue.flush();
  assert.deepEqual(widths, [166, 166, 166, 129]);
  queue.dispose();
});

test("unmount cancels a grid change even when a parser callback is outstanding", async () => {
  let count = 0;
  const queue = new HiddenWriteCoalescer(async () => {});
  queue.fitAfterWrites(() => count++);
  await queue.push(Uint8Array.of(1), true);
  queue.fitAfterWrites(() => count++);
  queue.dispose();
  await queue.flush();
  assert.equal(count, 1);
});
