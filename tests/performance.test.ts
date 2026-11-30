import test from "node:test";
import assert from "node:assert/strict";
import { encode, decode, Api } from "../src/api.ts";
import { KittyFramer } from "../src/surface/kitty-graphics.ts";
import { EventState } from "../src/host/events.ts";
import { Workspace } from "../src/model/workspace.ts";
import { WarmTabPool } from "../src/model/warm-pool.ts";
import { HiddenWriteCoalescer } from "../src/surface/coalescer.ts";
import { act, type Controls } from "../src/model/actions.ts";
import { newTab, terminalPane } from "../src/layout/document.ts";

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
  const cmds = out
    .filter((x): x is { graphics: string } => !(x instanceof Uint8Array))
    .map((x) => x.graphics);
  assert.equal(bytes.toString(), "a\x1bb\x1b_c");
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
  const api = new Api(() => ({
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
  assert.equal(delivered.at(-1), "first-second");

  coalescer.dispose();
});
