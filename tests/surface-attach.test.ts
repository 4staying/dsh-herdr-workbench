import { test } from "vitest";
import assert from "node:assert/strict";
import type {
  TerminalAttachOptions,
  TerminalChannel,
  TerminalEnd,
} from "../src/frontend/surface/contracts.ts";
import { Attachment } from "../src/frontend/surface/attachment.ts";
function fixture() {
  let resolve!: (ch: TerminalChannel) => void, options!: TerminalAttachOptions;
  const sent: number[][] = [],
    sizes: number[][] = [],
    focus: boolean[] = [],
    text: number[][] = [],
    ends: TerminalEnd[] = [];
  let detached = 0,
    ready = 0;
  const view = new Attachment(80, 24);
  const opened = view.open(
    "mac/t1",
    async (a, o) => {
      assert.equal(a, "mac/t1");
      options = o;
      return new Promise<TerminalChannel>((r) => {
        resolve = r;
      });
    },
    {
      data: (b) => {
        text.push([...b]);
      },
      ready() {
        ready++;
      },
      end(e) {
        ends.push(e);
      },
    },
  );
  return {
    view,
    opened,
    options,
    sent,
    sizes,
    focus,
    text,
    ends,
    get detached() {
      return detached;
    },
    get ready() {
      return ready;
    },
    complete() {
      resolve({
        input: (b) => sent.push([...b]),
        resize: (c, r) => sizes.push([c, r]),
        focus: (a) => focus.push(a),
        detach: () => {
          detached++;
        },
      });
    },
  };
}
test("mount waits for attach; early replay ordered, pending input is never replayed, resize deduped", async () => {
  const f = fixture();
  assert.equal(f.options.rows, 24);
  assert.equal(f.view.input(Uint8Array.of(97)), false);
  f.options.onData(Uint8Array.of(1));
  f.options.onData(Uint8Array.of(2));
  f.view.resize(90, 30);
  f.view.focus(true);
  f.complete();
  await f.opened;
  assert.deepEqual(f.text, [[1], [2]]);
  assert.deepEqual(f.sizes, [[90, 30]]);
  assert.deepEqual(f.focus, [true]);
  assert.deepEqual(f.sent, []);
  assert.equal(f.ready, 1);
  f.view.resize(90, 30);
  f.view.focus(true);
  f.view.focus(false);
  assert.deepEqual(f.focus, [true, false]);
  assert.equal(f.sizes.length, 1);
  assert.equal(f.view.input(Uint8Array.of(0xff)), true);
  f.view.dispose();
  f.view.dispose();
  assert.ok(f.options.signal.aborted);
  assert.equal(f.detached, 1);
  f.options.onData(Uint8Array.of(3));
  assert.deepEqual(f.text, [[1], [2]]);
  assert.deepEqual(f.sent, [[255]]);
});
test("unmount before ready detaches the late channel, does not announce lost/exit or output", async () => {
  const f = fixture();
  f.options.onData(Uint8Array.of(42));
  f.view.dispose();
  f.options.onEnd({ kind: "lost" });
  f.complete();
  await f.opened;
  assert.equal(f.detached, 1);
  assert.equal(f.ready, 0);
  assert.deepEqual(f.ends, []);
  assert.deepEqual(f.text, []);
});
test("a returning viewer reclaims the current grid even if its own dimensions did not change", async () => {
  const f = fixture();
  f.complete();
  await f.opened;
  f.view.reclaimSize();
  assert.deepEqual(f.sizes, []);
  f.view.focus(true);
  f.view.focus(true);
  f.view.resize(80, 24);
  assert.deepEqual(f.sizes, [[80, 24]]);
  f.view.resize(129, 35);
  f.view.focus(false);
  f.view.reclaimSize();
  f.view.focus(true);
  f.view.reclaimSize();
  f.view.dispose();
  f.view.reclaimSize();
  assert.deepEqual(f.sizes, [
    [80, 24],
    [129, 35],
    [129, 35],
    [129, 35],
  ]);
  assert.deepEqual(f.focus, [false, true, false, true]);
  assert.equal(f.detached, 1);
});
test("focus and clicks during a fit report only the final grid, including unchanged cells", async () => {
  const f = fixture();
  f.complete();
  await f.opened;
  f.view.beginFit();
  f.view.focus(true);
  f.view.reclaimSize();
  assert.deepEqual(f.sizes, []);
  f.view.resize(129, 35);
  f.view.endFit();
  assert.deepEqual(f.sizes, [[129, 35]]);
  f.view.beginFit();
  f.view.reclaimSize();
  f.view.endFit();
  assert.deepEqual(f.sizes, [
    [129, 35],
    [129, 35],
  ]);
  f.view.beginFit();
  f.view.reclaimSize();
  f.view.focus(false);
  f.view.endFit();
  assert.equal(f.sizes.length, 2);
  f.view.dispose();
});
test("closed and lost are distinct, no input after loss, no duplicate detach", async () => {
  for (const kind of ["lost", "exited"] as const) {
    const f = fixture();
    f.complete();
    await f.opened;
    f.options.onEnd({ kind, code: 9 });
    assert.deepEqual(f.ends, [{ kind, code: 9 }]);
    assert.equal(f.detached, 1);
    assert.equal(f.view.input(Uint8Array.of(1)), false);
    f.view.dispose();
    assert.equal(f.detached, 1);
  }
});
test("very short lived terminal delivers final bytes and exit even before channel resolves", async () => {
  const f = fixture();
  f.options.onData(Uint8Array.of(75));
  f.options.onEnd({ kind: "exited", code: 0 });
  f.complete();
  await f.opened;
  assert.deepEqual(f.text, [[75]]);
  assert.equal(f.ready, 0);
  assert.deepEqual(f.ends, [{ kind: "exited", code: 0 }]);
  assert.equal(f.detached, 1);
});
test("terminal render acknowledgement can backpressure the stream consumer", async () => {
  const view = new Attachment(15, 3);
  let opts!: TerminalAttachOptions;
  let parsed!: () => void;
  const frame = new Promise<void>((r) => {
    parsed = r;
  });
  await view.open(
    "t1",
    async (_a, o) => {
      opts = o;
      return { input() {}, resize() {}, detach() {} };
    },
    {
      ready() {},
      end() {},
      data() {
        return frame;
      },
    },
  );
  assert.equal(opts.onData(new Uint8Array([65])), frame);
  parsed();
  await frame;
  view.dispose();
});

test("attach rechecks display before any deferred resize, deduplicates and recovers from hidden geometry", async () => {
  const facts = {
    bg: "#181b21",
    fg: "#ffffff",
    cursor: "#cccccc",
    cell: [8, 16] as [number, number],
  };
  let hidden = false;
  // A viewer may reuse its measurement object and update the cell in place.
  const view = new Attachment(80, 24, () => (hidden ? undefined : facts));
  const order: string[] = [];
  await view.open(
    "t1",
    async (_, opts) => {
      assert.equal(opts.display?.bg, "#181b21");
      facts.bg = "#eceae3";
      assert.equal(opts.display?.bg, "#181b21");
      view.facts();
      view.resize(70, 20);
      return {
        input() {},
        resize() {
          order.push("resize");
        },
        facts(d) {
          order.push(d.bg);
        },
        detach() {},
      };
    },
    {
      data() {},
      ready() {
        order.push("ready");
      },
      end() {
        order.push("lost");
      },
    },
  );
  view.facts();
  assert.deepEqual(order, ["#eceae3", "resize", "ready"]);
  hidden = true;
  facts.cell[1] = 20;
  view.facts();
  hidden = false;
  view.facts();
  view.facts();
  view.dispose();
  view.facts();
  assert.deepEqual(order, ["#eceae3", "resize", "ready", "#eceae3"]);
});
