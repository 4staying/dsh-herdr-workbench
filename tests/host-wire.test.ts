import { onTestFinished, test } from "vitest";
import assert from "node:assert/strict";
import { HerdrHost } from "../src/backend/index.ts";
import { Wire, checkHello, frame, Framer } from "../src/backend/wire.ts";
import { EventState } from "../src/backend/events.ts";
import { Peer, hello, fixture, tick, chunk, response } from "./host-fixture.ts";

const addr = "fixture/t7",
  opts = { terminal: addr, cols: 80, rows: 24 };
const live = (address: string) => ({ address, state: "live", title: "", labels: {} });

test("binary header and fragmented payload are little endian, partial headers and zero-length frames are legal", () => {
  assert.deepEqual(
    [...frame(0x01020304, 3, Buffer.from([80, 0, 24, 0]))],
    [4, 3, 2, 1, 3, 4, 0, 0, 0, 80, 0, 24, 0],
  );
  const input = Buffer.concat([chunk(3, 0, "中文"), chunk(7, 2, "")]);
  for (let split = 0; split <= input.length; split++) {
    const f = new Framer(),
      seen: any[] = [];
    for (const s of [input.subarray(0, split), input.subarray(split)])
      f.feed(s, (id, k, b) => seen.push([id, k, b.toString()]));
    assert.deepEqual(seen, [
      [3, 0, "中文"],
      [7, 2, ""],
    ]);
  }
  const h = Buffer.alloc(9);
  h.writeUInt32LE(0xffffffff, 5);
  assert.throws(() => new Framer().feed(h, () => {}), /Oversized/);
});
test("hello rejects incompatible generation, method set and old versions before any RPC", async () => {
  for (const v of [
    { ...hello, generation: 2 },
    { ...hello, version: "0.1.10" },
    { ...hello, methods: [] },
  ]) {
    const { host, peers } = fixture(() => assert.fail("no RPC expected"), {}, v);
    await assert.rejects(host.hello(), /generation|missing/i);
    assert.equal(peers[0].stopped, 1);
    host.dispose();
  }
  assert.equal(checkHello({ ...hello, version: "hc 0.1.11" }).version, "hc 0.1.11");
});
test("structured startup failure keeps hint; missing handshake times out and reaps only child", async () => {
  const p = new Peer(() => {}, hello, false),
    w = new Wire(p, 300);
  p.stderr.write('{"error":{"message":"fixture unavailable","hint":"check fixture socket"}}');
  p.stdout.end();
  await assert.rejects(w.ready, /fixture unavailable.*check fixture socket/);
  assert.equal(p.stopped, 1);
  const p2 = new Peer(() => {}, hello, false);
  await assert.rejects(new Wire(p2, 10).ready, /timed out/);
  assert.equal(p2.stopped, 1);
});
test("racing replay before response, two viewers, focus/resize/facts/automatic, cancel never kills", async () => {
  let next = 40;
  const { host, peers } = fixture((r, p) => {
    assert.equal(r.method, "terminal.attach");
    assert.deepEqual(r.params, { ...opts, history: 2000, display: { bg: "#101010" } });
    const ch = ++next;
    p.stdout.write(
      Buffer.concat([
        chunk(ch, 0, Buffer.of(0, 255, 27)),
        response(r.id, { channel: ch, terminal: { address: addr }, automatic_input: ch === 41 }),
      ]),
    );
  });
  onTestFinished(() => host.dispose());
  const stop = new AbortController(),
    other = new AbortController(),
    v = await host.attach({ ...opts, display: { bg: "#101010" } }, stop.signal),
    v2 = await host.attach({ ...opts, display: { bg: "#101010" } }, other.signal);
  const one = v.output[Symbol.asyncIterator](),
    two = v2.output[Symbol.asyncIterator]();
  assert.deepEqual((await one.next()).value, { kind: "data", bytes: Buffer.of(0, 255, 27) });
  await two.next();
  v.input(Buffer.of(0x80));
  v.input(Buffer.from("q"), true);
  v2.input(Buffer.from("old"), true);
  v.resize(300, 100);
  v.focus(true);
  v.facts({ cell: [8, 15] });
  const p = peers[0];
  assert.deepEqual(
    p.frames.filter((f) => f.id !== 0).map((f) => [f.id, f.k, [...f.b]]),
    [
      [41, 0, [128]],
      [41, 6, [113]],
      [42, 0, [111, 108, 100]],
      [41, 3, [44, 1, 100, 0]],
      [41, 4, [1]],
      [41, 5, [...Buffer.from('{"cell":[8,15]}')]],
    ],
  );
  const pending = one.next();
  stop.abort();
  assert.equal((await pending).done, true);
  assert.throws(() => v.input(Buffer.of(1)), /detached/);
  assert.deepEqual(
    p.frames.filter((f) => f.k === 2).map((f) => f.id),
    [41],
  );
  const wait = two.next();
  p.send(42, 2, JSON.stringify({ reason: "exited", exit_code: 19 }));
  assert.deepEqual((await wait).value, {
    kind: "closed",
    reason: { reason: "exited", exit_code: 19 },
  });
  assert.equal((await two.next()).done, true);
  assert.ok(p.requests.every((r) => r.method === "terminal.attach"));
});
test("lost connection != exit: reattach same address, no typed bytes replayed and pending RPC fails", async () => {
  const { host, peers } = fixture((r, p) => {
    if (r.method === "terminal.attach") p.reply(r.id, { channel: 91 });
  });
  onTestFinished(() => host.dispose());
  const v = await host.attach(opts, new AbortController().signal);
  v.input(Buffer.from("one user key"));
  const it = v.output[Symbol.asyncIterator]();
  const out = it.next();
  const doc = host.docGet("");
  await tick();
  peers[0].stdout.end();
  await assert.rejects(doc, /Lost the core/);
  assert.deepEqual((await out).value, { kind: "lost" });
  const v2 = await host.attach(opts, new AbortController().signal);
  assert.equal(peers.length, 2);
  assert.deepEqual(
    peers[1].requests.map((r) => [r.method, r.params.terminal]),
    [["terminal.attach", addr]],
  );
  assert.equal(peers[1].frames.filter((f) => f.id !== 0 && f.k === 0).length, 0);
  v2.detach();
});
test("cancel before attach reply closes late channel; no leak or second viewer disruption", async () => {
  const { host, peers } = fixture((r, p) => {
    if (r.params.terminal === "t1") p.reply(r.id, { channel: 1 });
  });
  onTestFinished(() => host.dispose());
  const anchor = await host.attach({ ...opts, terminal: "t1" }, new AbortController().signal);
  const a = new AbortController(),
    work = host.attach(opts, a.signal);
  await tick();
  a.abort();
  await assert.rejects(work, /abort/i);
  const p = peers[0];
  p.reply(p.requests.at(-1)!.id, { channel: 9 });
  await tick();
  assert.deepEqual(
    p.frames.filter((f) => f.k === 2).map((f) => f.id),
    [9],
  );
  anchor.input(Buffer.from("x"));
  anchor.detach();
});
test("baseline, overlapping stale seq, fragmented UTF8, explicit exits, missed and implicit gap recovery", async () => {
  let subs = 0;
  const { host, peers } = fixture((r, p) => {
    assert.equal(r.method, "events.subscribe");
    subs++;
    p.reply(r.id, {
      channel: subs,
      seq: subs === 1 ? 5 : 100,
      terminals: [live(subs === 1 ? "t1" : "t3")],
    });
  });
  onTestFinished(() => host.dispose());
  const a = new AbortController(),
    it = host.watch(a.signal);
  const first = await it.next();
  assert.equal(first.value?.docs, true);
  assert.equal(first.value?.seq, 5);
  const p = peers[0];
  assert.equal(p.frames.find((f) => f.k === 1)?.b.readUInt32LE(), 1024 * 1024);
  p.event(1, "event", { seq: 5, type: "removed", terminal: "t1" });
  const s = Buffer.from(
    JSON.stringify({
      method: "event",
      params: { seq: 6, type: "title", terminal: "t1", data: { title: "编程🚀" } },
    }) + "\n",
  );
  for (const b of s) p.send(1, 0, Buffer.of(b));
  const title = (await it.next()).value!;
  assert.equal(title.terminals[0].title, "编程🚀");
  assert.equal(title.docs, false);
  p.event(1, "event", { seq: 7, type: "lost", terminal: "t1", data: {} });
  const lost = (await it.next()).value!;
  assert.equal(lost.terminals[0].state, "live");
  assert.equal(lost.exited, undefined);
  p.event(1, "event", {
    seq: 8,
    type: "finished",
    terminal: "t1",
    data: { reason: "exited", exit_code: 0 },
  });
  const finished = (await it.next()).value!;
  assert.deepEqual(finished.exited, ["t1"]);
  assert.equal(finished.terminals.length, 0);
  p.event(1, "missed", { seq: 20, terminals: [live("t2")] });
  assert.deepEqual((await it.next()).value, {
    seq: 20,
    docs: true,
    machines: true,
    terminals: [live("t2")],
  });
  p.event(1, "event", { seq: 21, type: "doc" });
  assert.equal((await it.next()).value!.docs, true);
  p.event(1, "event", {
    seq: 25,
    type: "title",
    terminal: "t2",
    data: { title: "must not apply" },
  });
  assert.deepEqual((await it.next()).value, {
    seq: 100,
    docs: true,
    machines: true,
    terminals: [live("t3")],
  });
  assert.equal(subs, 2);
  assert.deepEqual(
    p.frames.filter((f) => f.k === 2).map((f) => f.id),
    [1],
  );
  const pending = it.next();
  a.abort();
  assert.ok((await pending).done);
  assert.deepEqual(
    p.frames.filter((f) => f.k === 2).map((f) => f.id),
    [1, 2],
  );
});
test("a document edit refreshes layouts without re-listing machines; only machine events ask for the list", () => {
  const s = new EventState({ seq: 1, terminals: [] });
  s.push(Buffer.from(JSON.stringify({ method: "event", params: { seq: 2, type: "doc" } }) + "\n"));
  const doc = s.snapshot(true);
  assert.equal(doc.docs, true);
  assert.equal(doc.machines, false);
  s.push(
    Buffer.from(JSON.stringify({ method: "event", params: { seq: 3, type: "machine" } }) + "\n"),
  );
  const machine = s.snapshot(true);
  assert.equal(machine.machines, true);
  assert.equal(s.snapshot(false).machines, false);
});
test("late channel allocation after timeout is closed without input or kill", async () => {
  let id = 0;
  const { host, peers } = fixture(
    (r) => {
      id = r.id;
    },
    { timeoutMs: 10 },
  );
  onTestFinished(() => host.dispose());
  await assert.rejects(
    host.attach({ terminal: "t1", cols: 80, rows: 24 }, new AbortController().signal),
    /no reply/,
  );
  peers[0].reply(id, { channel: 120 });
  await tick();
  assert.deepEqual(
    peers[0].frames.filter((f) => f.id === 120).map((f) => f.k),
    [2],
  );
  assert.deepEqual(
    peers[0].requests.map((r) => r.method),
    ["terminal.attach"],
  );
});
test("an idle adapter neither spawns on construction nor keeps abandoned connections", async () => {
  let starts = 0;
  const p = new Peer(() => {}),
    host = new HerdrHost({
      connect: () => {
        starts++;
        return p;
      },
    });
  assert.equal(starts, 0);
  await host.hello();
  await new Promise((ok) => setTimeout(ok, 90));
  assert.equal(p.stopped, 1);
  host.dispose();
});
test("parent normalization prioritizes machine identity over ambiguous hostname; preserve prior status since", () => {
  const s = new EventState({
    seq: 1,
    terminals: [
      { ...live("m/t1"), parent: "c-local/t3", status: "idle", status_ms: 123 },
      { ...live("m/t2"), parent: "ambiguous/t4" },
    ],
  });
  const machines = [
    { name: "a", host: "ambiguous" },
    { name: "b", host: "ambiguous" },
  ];
  assert.deepEqual(
    s.snapshot(true, hello, machines).terminals.map((v) => v.parent),
    ["t3", "ambiguous/t4"],
  );
  s.push(
    Buffer.from(
      JSON.stringify({
        method: "event",
        params: {
          seq: 2,
          terminal: "m/t1",
          type: "labels",
          data: {
            record: { ...live("m/t1"), status: { state: "idle" }, labels: { "herdr.pinned": "1" } },
          },
        },
      }) + "\n",
    ),
  );
  assert.equal(s.snapshot(false).terminals[0].agent_since, 123);
});
