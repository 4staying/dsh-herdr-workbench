import assert from "node:assert/strict";
import { test } from "vitest";
import {
  decodeDocument,
  encodeDocument,
  newTab,
  terminalPane,
  panes,
  applyLayout,
  closePreview,
  LayoutStore,
  paneForTerminal,
  dropZone,
  nearestPane,
  dividerFor,
  shiftTab,
  createScreen,
  updateScreen,
  reconcileScreen,
  afterLayout,
  keepTerminal,
  parkTerminal,
  adoptLabeled,
  pruneExited,
  activeTab,
  newTabFolder,
  type LayoutDocument,
  type LayoutOp,
  type TerminalPlacementIO,
} from "../src/frontend/layout/index.ts";

function initial() {
  return decodeDocument({
    spaces: [
      { id: "s", tabs: [newTab("a", terminalPane("p", "t1"))] },
      { id: "other", tabs: [newTab("b", terminalPane("q", "t2"))] },
    ],
  });
}
function split(): LayoutOp {
  return {
    type: "pane.split",
    pane: "p",
    direction: "down",
    block: terminalPane("p2", "t3"),
    container: "c",
  };
}
function fixture(initialValue: unknown = encodeDocument(initial())) {
  let version = 7,
    value = structuredClone(initialValue),
    gets = 0,
    writes = 0,
    attempts = 0;
  const io = {
    get: async () => {
      gets++;
      return { version, value: structuredClone(value) };
    },
    set: async (v: number, data: LayoutDocument) => {
      attempts++;
      if (v !== version) return { conflict: true, version, value };
      writes++;
      value = structuredClone(data);
      return { version: ++version };
    },
  };
  return {
    io,
    stats: () => ({ value, version, gets, writes, attempts }),
    replace: (v: unknown) => {
      value = structuredClone(v);
      version++;
    },
    a: new LayoutStore(io),
    b: new LayoutStore(io),
  };
}

test("lossless wire round-trip: omitted serde defaults, unknown document/space/tab/node/content fields, floats and mod props", () => {
  const raw = JSON.parse(
    '{"__proto__":{"future":true},"future":[1,{}],"spaces":[{"id":"s","color":"teal","tabs":[{"id":"old"},{"id":"a","floating":[{"pane":{"terminal":"t2"}}],"root":{"type":"row","id":"a","children":[{"type":"block","id":"mod","content":{"mod":"not-installed","props":{"terminal":"t1"}},"floating":[]},{"type":"future","id":"x","children":{"foreign":[7]},"extra":true}]}}]}]}',
  );
  const doc = decodeDocument(raw);
  assert.equal(doc.spaces[0].name, "");
  assert.deepEqual(doc.spaces[0].tabs[0].root.children, []);
  assert.deepEqual(encodeDocument(doc), raw);
  const changed = applyLayout(doc, { type: "space.rename", id: "s", name: " test " });
  raw.spaces[0].name = "test";
  assert.deepEqual(encodeDocument(changed.document), raw);
  assert.throws(
    () => applyLayout(doc, { type: "space.close", id: "s", confirmed: true }),
    /unknown/,
  );
});
test("malformed, unsafe and ambiguous documents never fall back to a writable empty layout", async () => {
  for (const bad of [
    { spaces: 0 },
    { spaces: [{ id: "s", tabs: [{ id: "a", root: { type: "row" } }] }] },
    { spaces: [{ id: "s" }, { id: "s" }] },
    { future: 2 ** 55 },
  ]) {
    const f = fixture(bad);
    await assert.rejects(() => f.a.refresh());
    await assert.rejects(() =>
      f.a.commit({ type: "space.new", id: "new", tab: newTab("t", terminalPane("p", "t1")) }),
    );
    assert.equal(f.stats().attempts, 0);
  }
  const empty = fixture(null);
  const result = await empty.a.commit({
    type: "space.new",
    id: "s",
    folder: "/work",
    tab: newTab("a", terminalPane("p", "t1")),
  });
  assert.equal(result.document.spaces.length, 1);
  await assert.rejects(
    () =>
      new LayoutStore({
        get: async () => ({ version: 0 }),
        set: async () => {
          throw Error("unexpected");
        },
      }).refresh(),
    /Missing layout value/,
  );
});
test("two clients: conflicts reread and rebase different fields, including newly added foreign nodes", async () => {
  const f = fixture();
  await Promise.all([f.a.refresh(), f.b.refresh()]);
  await f.a.commit(split());
  await f.b.commit({ type: "space.rename", id: "s", name: "mine" });
  // Host's conflict return already includes the doc.get snapshot. No duplicate get.
  assert.deepEqual(f.stats().gets, 2);
  assert.equal(f.stats().attempts, 3);
  assert.equal(f.stats().writes, 2);
  const doc = (await f.a.refresh()).document;
  assert.equal(doc.spaces[0].name, "mine");
  assert.ok(paneForTerminal(doc, "t3"));
  await f.a.commit({ type: "space.rename", id: "s", name: "theirs" });
  await assert.rejects(
    () => f.b.commit({ type: "space.rename", id: "s", name: "overwrite" }),
    /target changed/i,
  );
  assert.equal(f.stats().writes, 3);
});
test("stale close confirmation must never terminate concurrent additions or discard remote data", async () => {
  const f = fixture();
  const a = await f.a.refresh();
  await f.b.refresh();
  const expected = closePreview(a.document, { type: "pane.close", id: "p" });
  assert.equal(expected.kind, "space");
  assert.equal(expected.requiresConfirmation, true);
  await f.b.commit(split());
  await assert.rejects(
    () => f.a.commit({ type: "space.close", id: "s", confirmed: true, expected }),
    /changed/,
  );
  assert.equal(f.stats().writes, 1);
  await assert.rejects(
    () => f.a.commit({ type: "pane.close", id: "p", confirmed: true, expected }),
    /changed/,
  );
  assert.equal(f.stats().writes, 1);
  await assert.rejects(f.a.commit({ type: "pane.close", id: "p" }), /confirmation required/);
  const removed = await f.a.commit({ type: "pane.close", id: "p", confirmed: true });
  assert.deepEqual(removed.terminals, ["t1"]);
  assert.ok(paneForTerminal(removed.document, "t3"));
  await assert.rejects(() => f.a.commit({ type: "tab.close", id: "a" }), /confirmation required/);
  const closed = await f.a.commit({ type: "tab.close", id: "a", confirmed: true });
  assert.deepEqual(closed.terminals, ["t3"]);
  assert.deepEqual(
    closed.document.spaces.map((s) => s.id),
    ["other"],
  );
});
test("conflict budget and lost write acknowledgement never become blind unconditional writes", async () => {
  const f = fixture();
  let writes = 0;
  const busy = new LayoutStore(
    {
      ...f.io,
      set: async () => {
        writes++;
        throw { data: { kind: "conflict" } };
      },
    },
    1,
  );
  await assert.rejects(() => busy.commit(split()), /still changing/);
  assert.equal(writes, 2);
  const noAck = new LayoutStore({
    ...f.io,
    set: async (v, d) => {
      await f.io.set(v, d);
      throw Error("offline");
    },
  });
  await assert.rejects(() => noAck.commit(split()), /offline/);
  assert.equal(noAck.current, null);
  assert.equal(f.stats().writes, 1);
  assert.ok(paneForTerminal((await noAck.refresh()).document, "t3"));
  const invalidAck = new LayoutStore({ ...f.io, set: async () => ({}) });
  await assert.rejects(
    () => invalidAck.commit({ type: "space.rename", id: "s", name: "x" }),
    /version/,
  );
  assert.equal(invalidAck.current, null);
});
test("same-axis share, perpendicular wrapper, swap keeps slot sizes, center/edge drop, collapse", () => {
  const f = initial();
  let doc = applyLayout(f, {
    type: "pane.split",
    pane: "p",
    direction: "right",
    block: terminalPane("r", "t3"),
  }).document;
  assert.deepEqual(
    doc.spaces[0].tabs[0].root.children?.map((n) => n.size),
    [{ weight: 0.5 }, { weight: 0.5 }],
  );
  doc = applyLayout(doc, split()).document;
  const tab = () => doc.spaces[0].tabs[0];
  assert.equal(tab().root.children![0].type, "column");
  assert.deepEqual(tab().root.children![0].size, { weight: 0.5 });
  assert.equal(tab().root.children![0].children![0].size, undefined);
  doc = applyLayout(doc, { type: "pane.swap", pane: "p2", target: "r" }).document;
  assert.deepEqual(
    panes(tab().root).map((n) => n.id),
    ["p", "r", "p2"],
  );
  assert.deepEqual(paneForTerminal(doc, "t1")?.id, "p");
  doc = applyLayout(doc, {
    type: "pane.drag",
    pane: "r",
    target: "p2",
    edge: "top",
    container: "d",
  }).document;
  assert.deepEqual(
    panes(tab().root).map((n) => n.id),
    ["p", "r", "p2"],
  );
  assert.equal(tab().root.children![1].type, "column");
  assert.throws(() => applyLayout(doc, { type: "pane.swap", pane: "p", target: "q" }), /same tab/);
  assert.equal(dropZone({ x: 0, y: 0, width: 300, height: 600 }, 20, 300), "left");
  assert.equal(dropZone({ x: 0, y: 0, width: 300, height: 600 }, 150, 300), null);
  assert.equal(dropZone({ x: 0, y: 0, width: 300, height: 600 }, -1, 0), undefined);
});
test("opaque siblings and decorated wrappers survive removing the last known pane", () => {
  const raw = {
    spaces: [
      {
        id: "s",
        tabs: [
          {
            id: "a",
            root: {
              id: "a",
              type: "row",
              children: [
                {
                  id: "group",
                  type: "column",
                  future: { keep: true },
                  children: [
                    terminalPane("p", "t1"),
                    { id: "future", type: "custom", opaque: [1, 2] },
                  ],
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const doc = applyLayout(decodeDocument(raw), { type: "terminal.park", terminal: "t1" }).document;
  const group = doc.spaces[0].tabs[0].root.children![0];
  assert.deepEqual(group.future, { keep: true });
  assert.deepEqual(group.children![0].opaque, [1, 2]);
});
test("reorder rebases relative to original anchor; tab.shift skips settled, wraps. Divider resize honors measured pair", async () => {
  const f = fixture();
  await f.a.refresh();
  await f.b.refresh();
  await f.a.commit({
    type: "space.new",
    id: "new",
    tab: newTab("new-tab", terminalPane("n", "t4")),
  });
  await f.a.commit({ type: "space.move", id: "new", index: 1 });
  const moved = await f.b.commit({ type: "space.move", id: "s", index: 2 });
  assert.deepEqual(
    moved.document.spaces.map((s) => s.id),
    ["new", "other", "s"],
  );
  let d = initial();
  for (const id of ["c", "d"])
    d = applyLayout(d, {
      type: "tab.new",
      tab: newTab(id, terminalPane(id + "p", id + "term")),
      space: "s",
    }).document;
  assert.deepEqual(
    shiftTab(d, "a", -1, (id) => id === "c"),
    { type: "tab.move", id: "a", index: 3 },
  );
  d = applyLayout(d, {
    type: "pane.split",
    pane: "p",
    direction: "right",
    block: terminalPane("left", "fresh"),
  }).document;
  const pair = dividerFor(d.spaces[0].tabs[0], "left", "right")!;
  const resized = applyLayout(d, {
    type: "pane.resize",
    tab: "a",
    ...pair,
    firstPx: 100,
    secondPx: 100,
    deltaPx: 30,
  });
  assert.deepEqual(
    resized.document.spaces[0].tabs[0].root.children?.map((n) => n.size),
    [{ weight: 0.65 }, { weight: 0.35 }],
  );
  assert.equal(
    nearestPane(
      { x: 0, y: 0, width: 80, height: 100 },
      "right",
      [
        ["p1", { x: 82, y: 0, width: 100, height: 60 }],
        ["p2", { x: 82, y: 60, width: 100, height: 40 }],
      ],
      ["p2"],
    ),
    "p2",
  );
});
test("two screens: focus history, zoom, peek, collapse, settle are private and reconcile after close", () => {
  const initialDoc = initial(),
    d = applyLayout(initialDoc, split()).document,
    other = reconcileScreen(createScreen(), d);
  let s = afterLayout(reconcileScreen(createScreen(), initialDoc), initialDoc, d, split());
  assert.equal(s.tabs.a.focused, "p2");
  s = updateScreen(s, d, { type: "pane.zoom", pane: "p2" });
  s = updateScreen(s, d, { type: "pane.focus", pane: "p" });
  assert.equal(s.tabs.a.zoomed, "p");
  s = updateScreen(s, d, { type: "space.collapse", id: "s" });
  s = updateScreen(s, d, { type: "terminal.peek", terminal: "sub" });
  assert.equal(other.peek, null);
  assert.equal(other.tabs.a.zoomed, null);
  assert.deepEqual(other.collapsed, []);
  const closed = applyLayout(d, { type: "pane.close", id: "p", confirmed: true }).document;
  s = reconcileScreen(s, closed, d);
  assert.equal(s.tabs.a.zoomed, null);
  assert.equal(s.tabs.a.focused, "p2");
  assert.equal(
    newTabFolder(s, closed, "s", (id) => (id === "t3" ? "/fresh/cwd" : undefined)),
    "/fresh/cwd",
  );
  const tab = applyLayout(closed, {
    type: "tab.new",
    space: "s",
    tab: newTab("c", terminalPane("c1", "t7")),
  }).document;
  s = updateScreen(s, tab, { type: "tab.settle", id: "a", now: 10 });
  assert.equal(activeTab(s, tab)?.id, "c");
  assert.equal(s.tabs.a.settled, 10);
  s = updateScreen(s, tab, { type: "tab.select", id: "a" });
  assert.equal(s.tabs.a.settled, null);
  assert.equal(JSON.stringify(encodeDocument(tab)).includes("settled"), false);
});
test("keep/park use ordered labels→keep→CAS; keep existing focuses; failure does not remove panes", async () => {
  const f = fixture();
  const { document: d } = await f.a.refresh(),
    screen = reconcileScreen(createScreen(), d),
    calls: unknown[] = [];
  const io: TerminalPlacementIO = {
    get: async () => ({ state: "live", name: "child" }),
    label: async (t, l) => {
      calls.push([t, l]);
    },
    keep: async (t, k) => {
      calls.push([t, k]);
    },
  };
  const kept = await keepTerminal(f.a, screen, "sub", "right", io);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ["sub", { "herdr.space": "s", "herdr.tab": "a" }]);
  assert.deepEqual(calls[1], ["sub", true]);
  assert.equal(kept.screen.tabs.a.focused, kept.pane);
  await keepTerminal(f.a, kept.screen, "sub", "tab", io);
  assert.equal(calls.length, 2);
  await assert.rejects(
    () =>
      parkTerminal(f.a, "sub", {
        ...io,
        keep: async () => {
          throw Error("denied");
        },
      }),
    /denied/,
  );
  assert.ok(paneForTerminal(f.a.current!.document, "sub"));
  const result = await parkTerminal(f.a, "sub", io);
  assert.deepEqual(calls.slice(-2), [
    ["sub", { "herdr.space": "", "herdr.tab": "" }],
    ["sub", false],
  ]);
  assert.deepEqual(result.terminals, []);
  assert.equal(paneForTerminal(result.document, "sub"), undefined);
  await assert.rejects(() => keepTerminal(f.a, screen, "other/t1", "right", io), /this machine/);
});
test("keepTerminal creates a new space when restoring a parked terminal on a 0-space machine", async () => {
  const f = fixture({ spaces: [{ id: "s", tabs: [newTab("a", terminalPane("p", "t1"))] }] });
  await f.a.refresh();
  const calls: unknown[] = [];
  const io: TerminalPlacementIO = {
    get: async () => ({ state: "live", name: "solo", foreground: { cwd: "/repo" } }),
    label: async (t, l) => {
      calls.push([t, l]);
    },
    keep: async (t, k) => {
      calls.push([t, k]);
    },
  };
  const parked = await parkTerminal(f.a, "t1", io);
  assert.equal(parked.document.spaces.length, 0);
  calls.length = 0;
  const restored = await keepTerminal(
    f.a,
    reconcileScreen(createScreen(), parked.document),
    "t1",
    "tab",
    io,
  );
  assert.equal(restored.document.spaces.length, 1);
  assert.equal(restored.document.spaces[0].folder, "/repo");
  assert.equal(paneForTerminal(restored.document, "t1")?.id, restored.pane);
  assert.equal(restored.screen.active, restored.document.spaces[0].id);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ["t1", true]);
});
test("adoption verifies fresh labels and keep, does not steal focus or duplicate concurrent adoptions; exit must match evidence+pair", async () => {
  const f = fixture(),
    d = (await f.a.refresh()).document,
    s = reconcileScreen(createScreen(), d);
  await f.b.refresh();
  let keep = 0;
  const observed = {
    labels: { "herdr.space": "adopted", "herdr.tab": "x" },
    state: "live",
    foreground: { cwd: "/live" },
  };
  const io = {
    get: async () => observed,
    keep: async () => {
      keep++;
    },
  };
  assert.equal(
    await adoptLabeled(f.a, "sub", observed, {
      ...io,
      get: async () => ({ ...observed, state: "finished" }),
    }),
    null,
  );
  assert.equal(keep, 0);
  assert.equal(
    await adoptLabeled(f.a, "sub", observed, {
      ...io,
      get: async () => ({ ...observed, labels: { "herdr.space": "changed" } }),
    }),
    null,
  );
  const [adopted] = await Promise.all([
    adoptLabeled(f.a, "sub", observed, io),
    adoptLabeled(f.b, "sub", observed, io),
  ]);
  assert.ok(adopted);
  assert.equal(f.stats().writes, 1);
  assert.equal(reconcileScreen(s, adopted.document, d).active, "s");
  assert.equal(adopted.document.spaces.at(-1)?.folder, "/live");
  const p = paneForTerminal(adopted.document, "sub")!;
  assert.equal(
    await pruneExited(f.a, p.id, "sub", { source: "stream", reason: "disconnected" }),
    null,
  );
  assert.equal(await pruneExited(f.a, p.id, "sub", { source: "record", reason: "lost" }), null);
  assert.equal(
    await pruneExited(f.a, "another-pane", "sub", { source: "lookup-error", kind: "not_found" }),
    null,
  );
  const pruned = await pruneExited(f.a, p.id, "sub", { source: "stream", reason: "exited" });
  assert.ok(pruned);
  assert.equal(paneForTerminal(pruned.document, "sub"), undefined);
  assert.deepEqual(pruned.terminals, []);
});
test("reconcileScreen survives partial or corrupted persisted screen objects", () => {
  const doc = decodeDocument({
    spaces: [
      {
        id: "s1",
        name: "work",
        folder: "/tmp",
        tabs: [{ id: "t1", name: "1", root: terminalPane("p1", "t1g") }],
      },
    ],
  });
  const recovered = reconcileScreen({ active: "s1", tabs: { t1: {} } } as any, doc);
  assert.equal(recovered.active, "s1");
  assert.equal(recovered.spaces.s1, "t1");
  assert.equal(recovered.tabs.t1.focused, "p1");
  assert.deepEqual(recovered.collapsed, []);
});

test("close previews and direct layout writes require confirmation even for one of several panes or tabs", () => {
  const d = applyLayout(initial(), split()).document;
  d.spaces[0]!.tabs.push(newTab("third", terminalPane("shared", "t1")));
  for (const close of [
    { type: "pane.close", id: "p" },
    { type: "tab.close", id: "a" },
    { type: "space.close", id: "s" },
  ] as const) {
    assert.equal(closePreview(d, close).requiresConfirmation, true);
    assert.throws(() => applyLayout(d, close), /confirmation required/);
  }
  const op = { type: "tab.close", id: "a" } as const;
  const expected = closePreview(d, op);
  assert.deepEqual(expected.terminals, ["t3"]);
  assert.deepEqual(applyLayout(d, { ...op, expected, confirmed: true }).terminals, ["t3"]);
  // A still-shared terminal cannot silently become an additional kill target.
  d.spaces[0]!.tabs.pop();
  d.spaces[0]!.tabs.push(newTab("fourth", terminalPane("unrelated", "t4")));
  assert.throws(() => applyLayout(d, { ...op, expected, confirmed: true }), /changed/);
});
