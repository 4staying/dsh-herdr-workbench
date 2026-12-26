import assert from "node:assert/strict";
import { test } from "vitest";
import { createDshWireEndpoints } from "../src/dsh/transport.ts";

test("a withdrawn panel neither publishes a late result nor dispatches to a replacement", async () => {
  const owner = new AbortController();
  const dispatched: string[] = [];
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let remote = {
    async run() {
      dispatched.push("old");
      await pending;
      return { ok: true, value: "previous" };
    },
  };
  const old = createDshWireEndpoints(() => remote, owner.signal);
  const inFlight = old.call("run", {});
  assert.deepEqual(dispatched, ["old"]);
  owner.abort();
  remote = {
    async run() {
      dispatched.push("new");
      return { ok: true, value: "current" };
    },
  };
  finish();
  await assert.rejects(inFlight, { name: "AbortError" });
  await assert.rejects(old.call("run", {}), { name: "AbortError" });
  assert.deepEqual(dispatched, ["old"]);
  const next = createDshWireEndpoints(() => remote, new AbortController().signal);
  assert.equal(await next.call("run", {}), "current");
  assert.deepEqual(dispatched, ["old", "new"]);
});

test("stream cancellation belongs to both its caller and its panel, never a sibling", async () => {
  const owner = new AbortController(),
    sibling = new AbortController(),
    caller = new AbortController();
  const signals: AbortSignal[] = [];
  const read = () => ({
    screen(_: unknown, signal: AbortSignal) {
      signals.push(signal);
      return { dispose() {}, async *[Symbol.asyncIterator]() {} };
    },
  });
  const api = createDshWireEndpoints(read, owner.signal);
  const other = createDshWireEndpoints(read, sibling.signal);
  await api.stream("screen", {}, caller.signal);
  await api.stream("screen", {}, new AbortController().signal);
  await other.stream("screen", {}, new AbortController().signal);
  caller.abort();
  assert.deepEqual(
    signals.map((s) => s.aborted),
    [true, false, false],
  );
  owner.abort();
  assert.deepEqual(
    signals.map((s) => s.aborted),
    [true, true, false],
  );
  await assert.rejects(api.stream("screen", {}, new AbortController().signal), {
    name: "AbortError",
  });
  await assert.rejects(other.stream("screen", {}, caller.signal), { name: "AbortError" });
  assert.equal(signals.length, 3);
  sibling.abort();
  assert.ok(signals.every((s) => s.aborted));
});
