import { test } from "vitest";
import assert from "node:assert/strict";
import { Workspace } from "../src/frontend/model/workspace.ts";
import { createDshClient } from "../src/dsh/transport.ts";
import { act, type Controls } from "../src/frontend/model/actions.ts";
import { ScreenBus } from "../src/backend/screens.ts";
import { descriptors, schemas, uplink } from "../src/dsh/typert.ts";
import { newTab, terminalPane } from "../src/frontend/layout/document.ts";
import { modelRects } from "../src/frontend/layout/tree.ts";

const doc = () => ({
  spaces: [
    {
      id: "sp",
      name: "untouched",
      folder: "/start",
      tabs: [newTab("tab", terminalPane("p", "t1"))],
    },
  ],
});
const splitDoc = () => ({
  spaces: [
    {
      id: "sp",
      name: "untouched",
      folder: "/start",
      tabs: [
        {
          id: "tab",
          name: "split",
          root: {
            id: "root",
            type: "row",
            children: [terminalPane("a", "t1"), terminalPane("b", "t2")],
          },
        },
      ],
    },
  ],
});
const terminalsOf = (d: any) =>
  d.spaces.flatMap((s: any) =>
    s.tabs.flatMap((t: any) => {
      const out: string[] = [];
      const walk = (n: any) => {
        if (n.content?.terminal) out.push(n.content.terminal);
        for (const c of n.children ?? []) walk(c);
      };
      walk(t.root);
      return out;
    }),
  );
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
function harness(make = doc) {
  try {
    sessionStorage.clear();
  } catch {}
  const calls: { method: string; r: any }[] = [];
  const records = new Map<string, any>();
  const fail = new Map<string, string>();
  const db = new Map(["", "test"].map((m) => [m, { value: make(), version: 1 }]));
  let n = 2;
  const endpoints = new Proxy(
    {},
    {
      get: (_, method: string) => async (r: any) => {
        calls.push({ method, r: structuredClone(r) });
        if (fail.has(method)) {
          const e = new Error("fixture " + fail.get(method)) as any;
          e.details = { kind: fail.get(method) };
          throw e;
        }
        let value: any;
        const row = db.get(r.machine ?? "")!;
        if (method === "docGet") value = structuredClone(row);
        else if (method === "docSet") {
          assert.equal(r.version, row.version);
          row.value = structuredClone(r.value);
          value = { version: ++row.version };
        } else if (method === "run") value = (r.machine ? r.machine + "/" : "") + "t" + n++;
        else if (method === "getTerminal")
          value = {
            address: r.terminal,
            state: "live",
            keep: true,
            labels: {},
            ...records.get(r.terminal),
          };
        else value = {};
        return { ok: true, value };
      },
    },
  );
  const w = new Workspace(createDshClient(() => endpoints));
  w.select("");
  async function boot() {
    w.phase = "online";
    w.live = new AbortController();
    for (const m of db.keys()) w.accept(m, (await w.store(m).refresh()).document);
    w.raw = [
      { address: "t1", state: "live", foreground: { cwd: "/local/here" } },
      { address: "test/t1", state: "live", foreground: { cwd: "/remote/here" } },
    ];
    w.derive();
    return w;
  }
  return { w, calls, db, boot, records, fail };
}
test("construction is inert; shared commands only operate on intended machine and folder", async () => {
  const { w, boot, calls, db } = harness();
  assert.equal(calls.length, 0);
  await boot();
  w.select("test");
  await act(w, ui, "tab.new", { name: "background", focus: false });
  assert.equal(w.selected("test").t?.id, "tab");
  const r = calls.find((x) => x.method === "run")!.r;
  assert.equal(r.cwd, "/remote/here");
  assert.equal(r.machine, "test");
  assert.equal(r.follow, true);
  assert.equal(db.get("test")!.value.spaces[0].tabs[1].name, "background");
  await act(w, ui, "space.new", { name: "local" }, true);
  assert.equal(calls.filter((x) => x.method === "run").at(-1)!.r.cwd, undefined);
  assert.equal(db.get("")!.value.spaces.at(-1)!.name, "local");
  assert.equal(
    calls.some((x) => x.method === "kill"),
    false,
  );
});
test("last pane confirmation cancellation and scripts without confirmation make no writes or kills", async () => {
  const { w, boot, calls } = harness();
  await boot();
  calls.length = 0;
  assert.deepEqual(await act(w, ui, "pane.close", { pane: "test/p" }), { cancelled: true });
  await assert.rejects(act(w, ui, "space.close", { id: "test/sp" }, true), /confirmed/);
  assert.equal(calls.length, 0);
  await act(w, ui, "tab.close", { id: "test/tab", confirmed: true }, true);
  assert.deepEqual(
    calls.map((x) => x.method),
    ["docSet", "kill"],
  );
  assert.equal(calls[1].r.terminal, "test/t1");
  assert.equal(w.doc("").spaces.length, 1);
});
test("non-last tab and pane closes also ask before killing terminals, scripts need confirmed:true", async () => {
  const twoTabs = () => {
    const d = doc();
    d.spaces[0].tabs.push(newTab("tab2", terminalPane("p2", "t2")));
    return d;
  };
  const { w, calls, boot } = harness(twoTabs);
  await boot();
  calls.length = 0;
  const prompts: string[] = [];
  const confirmUi: Controls = {
    ...ui,
    ask: async (q) => {
      prompts.push(q);
      return null;
    },
  };
  assert.deepEqual(await act(w, confirmUi, "tab.close", { id: "tab2" }), { cancelled: true });
  assert.deepEqual(await act(w, confirmUi, "pane.close", { pane: "p" }), { cancelled: true });
  assert.equal(prompts.length, 2);
  assert.match(prompts[0]!, /tab "2"/);
  assert.equal(calls.length, 0);
  for (const [c, a] of [
    ["tab.close", { id: "tab2" }],
    ["pane.close", { pane: "p2" }],
  ] as const) {
    await assert.rejects(act(w, ui, c, { ...a }, true), /confirmed:true/);
  }
  assert.equal(calls.length, 0);
  const yesUi: Controls = { ...confirmUi, ask: async () => "yes" };
  await act(w, yesUi, "tab.close", { id: "tab2" });
  assert.deepEqual(
    calls.map((x) => x.method),
    ["docSet", "kill"],
  );
});
test("scripted pane.close accepts a boolean confirmation and targets the named remote split only", async () => {
  const { w, calls, boot } = harness(splitDoc);
  await boot();
  calls.length = 0;
  for (const confirmed of [undefined, false, "true", 1]) {
    await assert.rejects(
      act(w, ui, "pane.close", { pane: "test/a", confirmed }, true),
      /confirmed/,
    );
  }
  assert.equal(calls.length, 0);
  await act(w, ui, "pane.close", { pane: "test/a", confirmed: true }, true);
  assert.deepEqual(
    calls.map((x) => x.method),
    ["docSet", "kill"],
  );
  assert.equal(calls[0].r.machine, "test");
  assert.equal(calls[1].r.terminal, "test/t1");
  assert.deepEqual(terminalsOf(w.doc("test")), ["t2"]);
  assert.deepEqual(terminalsOf(w.doc("")), ["t1", "t2"]);
});
test("UI arguments cannot bypass confirmation, even from a custom key binding", async () => {
  const { w, calls, boot } = harness(splitDoc);
  await boot();
  calls.length = 0;
  const prompts: string[] = [];
  const cancel = {
    ...ui,
    ask: async (q: string) => {
      prompts.push(q);
      return null;
    },
  };
  for (const [c, args] of [
    ["tab.close", { id: "tab" }],
    ["space.close", { id: "sp" }],
    ["pane.close", { pane: "a" }],
  ] as const)
    assert.deepEqual(await act(w, cancel, c, { ...args, confirmed: true }), { cancelled: true });
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /pane "t1"/);
  assert.equal(calls.length, 0);
});
test("confirmation stays bound to its machine and rejects a changed target while open", async () => {
  const { w, calls, boot, db } = harness(splitDoc);
  await boot();
  calls.length = 0;
  const moved = {
    ...ui,
    ask: async () => {
      const row = db.get("")!;
      row.value.spaces[0].tabs[0]!.root = terminalPane("a", "t9");
      row.version++;
      w.accept("", (await w.store("").refresh()).document);
      return "yes";
    },
  };
  await assert.rejects(act(w, moved, "pane.close", { pane: "a" }), /changed/i);
  assert.ok(!calls.some((x) => x.method === "docSet" || x.method === "kill"));
  calls.length = 0;
  await act(
    w,
    {
      ...ui,
      ask: async () => {
        w.select("");
        return "yes";
      },
    },
    "pane.close",
    { pane: "test/a" },
  );
  assert.equal(calls[0].r.machine, "test");
  assert.equal(calls[1].r.terminal, "test/t1");
});
test("disconnect during review invalidates destructive decision; close and disconnect never conflate", async () => {
  const { w, boot, calls } = harness();
  await boot();
  calls.length = 0;
  await assert.rejects(
    w.close("space.close", "sp", false, async () => {
      w.disconnect();
      return true;
    }),
    /connection changed/i,
  );
  assert.equal(calls.length, 0);
});
test("composition focus forbids implicit pane commands; script errors propagate from the actual terminal", async () => {
  const { w, boot, calls } = harness();
  await boot();
  calls.length = 0;
  await assert.rejects(
    act(w, { ...ui, nonModelFocus: () => true }, "pane.close", {}),
    /not a tab pane/,
  );
  const dispatch = Object.assign(() => true, {
    execute: async () => {
      throw Error("Clipboard permission denied");
    },
  });
  await assert.rejects(
    act(w, { ...ui, term: () => dispatch }, "terminal.paste", {}, true),
    /Clipboard permission denied/,
  );
  assert.equal(calls.length, 0);
});
test("pane.resize works from the model when a background tab has no measured pixels", async () => {
  const { w, boot, db, calls } = harness(splitDoc);
  await boot();
  calls.length = 0;
  w.raw = [...w.raw, { address: "t2", state: "live" }];
  await act(w, ui, "pane.resize", { pane: "a", direction: "right", px: 40 });
  assert.equal(calls.filter((x) => x.method === "docSet").length, 1);
  const root: any = db.get("")!.value.spaces[0].tabs[0].root;
  assert.ok(root.children[0].size.weight > 1);
  assert.ok(root.children[1].size.weight < 1);
});
test("scripted pane.go and pane.swap use layout geometry when nothing is on screen", async () => {
  const { w, boot, calls } = harness(splitDoc);
  await boot();
  w.setScreen("", {
    ...w.screen(""),
    active: "sp",
    spaces: { sp: "tab" },
    tabs: { tab: { focused: "a", before: [], zoomed: null, settled: null } },
  });
  calls.length = 0;
  await act(w, ui, "pane.go", { direction: "right" });
  assert.equal(w.screen("").tabs.tab.focused, "b");
  await act(w, ui, "pane.go", { direction: "left" });
  assert.equal(w.screen("").tabs.tab.focused, "a");
  await act(w, ui, "pane.swap", { pane: "a", direction: "right" });
  const root: any = calls.find((x) => x.method === "docSet")!.r.value.spaces[0].tabs[0].root;
  assert.deepEqual(
    root.children.map((c: any) => c.content.terminal),
    ["t2", "t1"],
  );
  assert.equal(w.screen("").tabs.tab.focused, "a");
});
test("model geometry shares weight, honors px and follows the active stack child", () => {
  const tab: any = {
    id: "t",
    name: "n",
    root: {
      id: "r",
      type: "column",
      children: [
        { id: "top", type: "block", size: { px: 100 }, content: { terminal: "t1" } },
        {
          id: "rest",
          type: "row",
          size: { weight: 3 },
          children: [
            { id: "l", type: "block", size: { weight: 1 }, content: { terminal: "t2" } },
            {
              id: "s",
              type: "stack",
              active: "b",
              size: { weight: 3 },
              children: [
                { id: "a", type: "block", content: { terminal: "t3" } },
                { id: "b", type: "block", content: { terminal: "t4" } },
              ],
            },
          ],
        },
      ],
    },
  };
  const rects = modelRects(tab, 1000, 800);
  assert.deepEqual(Object.fromEntries(rects), {
    top: { x: 0, y: 0, width: 1000, height: 100 },
    l: { x: 0, y: 100, width: 250, height: 700 },
    b: { x: 250, y: 100, width: 750, height: 700 },
  });
  assert.ok(!rects.has("a"));
});
test("update checks and settings sections open the right panel", async () => {
  const { w, boot } = harness();
  await boot();
  const seen: any[] = [];
  const ui2 = { ...ui, dialog: (name: string, args?: any) => seen.push([name, args]) };
  await act(w, ui2, "app.check_updates", {});
  await act(w, ui2, "app.settings", { section: "machines" });
  await act(w, ui2, "app.settings", { section: "updates" });
  await act(w, ui2, "app.settings", { section: "look" });
  assert.deepEqual(seen, [
    ["updates", { auto: true }],
    ["machines", undefined],
    ["updates", { auto: true }],
    ["app.settings", { section: "look" }],
  ]);
});
test("space.move converts a global index inside the machine block; tab.select skips settled tabs", async () => {
  const { w, boot, db, calls } = harness();
  await boot();
  const local = {
    spaces: [
      { id: "s1", name: "one", folder: "", tabs: [] },
      { id: "s2", name: "two", folder: "", tabs: [] },
    ],
  };
  const remote = {
    spaces: ["r1", "r2", "r3"].map((id) => ({ id, name: id, folder: "", tabs: [] })),
  };
  const put = async (m: string, value: any) => {
    const row = db.get(m)!;
    row.value = value;
    row.version++;
    w.accept(m, (await w.store(m).refresh()).document);
  };
  await put("", local);
  await put("test", remote);
  await act(w, ui, "space.move", { id: "test/r3", index: 3 }, false); // global 3 = first remote
  assert.deepEqual(
    db.get("test")!.value.spaces.map((x: any) => x.id),
    ["r3", "r1", "r2"],
  );
  await act(w, ui, "space.move", { id: "test/r1", index: 5 }, false); // global 5 = last remote
  assert.deepEqual(
    db.get("test")!.value.spaces.map((x: any) => x.id),
    ["r3", "r2", "r1"],
  );
  const tabs = {
    spaces: [
      {
        id: "sp",
        name: "",
        folder: "/x",
        tabs: ["a", "b", "c"].map((id) => ({
          id,
          name: id,
          root: { id: "", type: "row", children: [terminalPane("p" + id, id)] },
        })),
      },
    ],
  };
  await put("test", tabs as any);
  w.setScreen("test", {
    ...w.screen("test"),
    active: "sp",
    spaces: { sp: "a" },
    tabs: {
      a: { focused: "pa", before: [], zoomed: null, settled: null },
      b: { focused: "pb", before: [], zoomed: null, settled: 1 },
      c: { focused: "pc", before: [], zoomed: null, settled: null },
    },
  });
  w.select("test");
  await act(w, ui, "tab.select", { index: 2 }, false);
  assert.equal(w.screen("test").spaces.sp, "c");
});

test("terminal.show overrides one pane and restores it; agent.select follows the published order", async () => {
  const { w, boot } = harness();
  await boot();
  w.raw = [
    ...w.raw,
    { address: "tX", state: "live" },
    { address: "a1", state: "live", status: { state: "working" } },
    { address: "a2", state: "live", status: { state: "blocked" } },
  ];
  w.derive();
  w.setScreen("", {
    ...w.screen(""),
    active: "sp",
    spaces: { sp: "tab" },
    tabs: { tab: { focused: "p", before: [], zoomed: null, settled: null } },
  });
  await act(w, ui, "terminal.show", { pane: "p", terminal: "tX" }, false);
  assert.equal(w.screen("").shown.p, "tX");
  await act(w, ui, "terminal.show", { pane: "p" }, false);
  assert.equal(w.screen("").shown.p, undefined);
  const ui2 = { ...ui, order: () => ["a1", "a2"] };
  await act(w, ui2, "agent.select", { index: 2 }, false);
  assert.equal(w.screen("").peek, "a2");
});

test("keep and park use label→keep→CAS order and never kill; explicit kill carries the placed set", async () => {
  const { w, boot, calls, records } = harness();
  await boot();
  records.set("t9", { labels: {}, keep: false });
  calls.length = 0;
  await w.place("t9", "tab");
  assert.deepEqual(
    calls.map((c) => c.method),
    ["getTerminal", "label", "keep", "docSet"],
  );
  assert.deepEqual(calls[1].r.labels, {
    "herdr.space": "sp",
    "herdr.tab": calls[1].r.labels["herdr.tab"],
  });
  assert.equal(calls[2].r.kept, true);
  assert.deepEqual(terminalsOf(w.doc("")), ["t1", "t9"]);
  records.set("t9", { labels: { "herdr.space": "sp", "herdr.tab": "x" }, keep: true });
  calls.length = 0;
  await w.place("t9", "park");
  assert.deepEqual(
    calls.map((c) => c.method),
    ["label", "keep", "docSet"],
  );
  assert.deepEqual(calls[0].r.labels, { "herdr.space": "", "herdr.tab": "" });
  assert.equal(calls[1].r.kept, false);
  assert.equal(
    calls.some((c) => c.method === "kill"),
    false,
  );
  calls.length = 0;
  await act(w, ui, "terminal.kill", { terminal: "t9" }, false);
  assert.deepEqual(
    calls.map((c) => [c.method, c.r.mode]),
    [["kill", "explicit"]],
  );
  assert.deepEqual(calls[0].r.placed, ["t1", "test/t1"]);
  // Parking the last remaining pane on a machine and restoring it creates a new space.
  records.set("t1", { labels: { "herdr.space": "sp", "herdr.tab": "tab" }, keep: true });
  await w.place("t1", "park");
  assert.equal(w.doc("").spaces.length, 0);
  await w.place("t1", "tab");
  assert.equal(w.doc("").spaces.length, 1);
  assert.deepEqual(terminalsOf(w.doc("")), ["t1"]);
});

test("adoption uses a fresh record check and keep before writing a labeled terminal", async () => {
  const { w, boot, calls, records } = harness();
  await boot();
  w.raw = [
    ...w.raw,
    {
      address: "tA",
      labels: { "herdr.space": "sp", "herdr.tab": "tab" },
      foreground: { cwd: "/w" },
    },
  ];
  records.set("tA", {
    labels: { "herdr.space": "sp", "herdr.tab": "tab" },
    keep: true,
    foreground: { cwd: "/w" },
  });
  calls.length = 0;
  const signal = new AbortController().signal;
  await w.reconcile([], signal);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["getTerminal", "docSet"],
  );
  assert.ok(terminalsOf(w.doc("")).includes("tA"));
});

test("a launch answered after disconnect is reported and never writes a pane", async () => {
  const { w, boot, calls } = harness();
  await boot();
  calls.length = 0;
  const original = w.api.call.bind(w.api);
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const running = new Promise<void>((r) => (started = r));
  (w.api as any).call = async (name: any, request: any) => {
    if (name === "run") {
      started();
      await gate;
    }
    return original(name, request);
  };
  const pending = w.launch("space", {}, "");
  await running;
  w.disconnect();
  release();
  await assert.rejects(pending, /connection changed|after the connection changed/i);
  assert.equal(
    calls.some((c) => c.method === "docSet"),
    false,
  );
});

test("a pane is pruned only on positive exit evidence, never on a lookup failure", async () => {
  const { w, boot, calls, fail } = harness();
  await boot();
  w.raw = [];
  w.derive();
  calls.length = 0;
  const signal = new AbortController().signal;
  fail.set("getTerminal", "network");
  await w.reconcile(["t1"], signal);
  assert.ok(terminalsOf(w.doc("")).includes("t1"));
  assert.equal(
    calls.some((c) => c.method === "docSet"),
    false,
  );
  fail.delete("getTerminal");
  fail.set("getTerminal", "not_found");
  calls.length = 0;
  await w.reconcile([], signal);
  assert.equal(
    calls.some((c) => c.method === "docSet"),
    true,
  );
  assert.equal(terminalsOf(w.doc("")).includes("t1"), false);
});

test("pin and right-click write the native label values through the shared dispatcher", async () => {
  const { w, boot, calls } = harness();
  await boot();
  calls.length = 0;
  await act(w, ui, "terminal.pin", { terminal: "t1", pinned: true }, false);
  await act(w, ui, "terminal.pin", { terminal: "t1", pinned: false }, false);
  await act(w, ui, "terminal.right_click", { terminal: "t1", to: "program" }, false);
  await act(w, ui, "terminal.right_click", { terminal: "t1", to: "menu" }, false);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["label", "label", "label", "label"],
  );
  assert.deepEqual(
    calls.map((c) => c.r.labels),
    [
      { "herdr.pinned": "1" },
      { "herdr.pinned": "" },
      { "herdr.right-click": "program" },
      { "herdr.right-click": "" },
    ],
  );
  await assert.rejects(
    act(w, ui, "terminal.right_click", { terminal: "t1", to: "elsewhere" }, false),
    /Expected menu or program/,
  );
});

test("rename trims values and an empty name clears it again", async () => {
  const { w, boot, db } = harness();
  await boot();
  await act(w, ui, "space.rename", { id: "sp", name: "  work  " }, false);
  assert.equal(db.get("")!.value.spaces[0].name, "work");
  await act(w, ui, "space.rename", { id: "sp", name: "" }, false);
  assert.equal(db.get("")!.value.spaces[0].name, "");
  await act(w, ui, "pane.rename", { pane: "p", name: " logs " }, false);
  assert.equal((db.get("")!.value.spaces[0].tabs[0].root as any).children[0].title, "logs");
  await act(w, ui, "pane.rename", { pane: "p", name: "" }, false);
  assert.equal((db.get("")!.value.spaces[0].tabs[0].root as any).children[0].title, undefined);
});

test("terminal.open names a tab from an explicit name, the program basename, or shell", async () => {
  const { w, boot, db } = harness();
  await boot();
  await act(w, ui, "terminal.open", { argv: ["/opt/bin/claude", "--flag"] }, false);
  assert.equal(db.get("")!.value.spaces[0].tabs.at(-1)!.name, "claude");
  await act(w, ui, "terminal.open", { argv: ["cargo", "test"] }, false);
  assert.equal(db.get("")!.value.spaces[0].tabs.at(-1)!.name, "cargo");
  await act(w, ui, "terminal.open", {}, false);
  assert.equal(db.get("")!.value.spaces[0].tabs.at(-1)!.name, "shell");
  await act(w, ui, "terminal.open", { name: "  logs  " }, false);
  assert.equal(db.get("")!.value.spaces[0].tabs.at(-1)!.name, "logs");
  await assert.rejects(
    act(w, ui, "terminal.open", { place: "sideways" }, false),
    /Unknown placement/,
  );
});

test("agent and pane labels use the merged program table, including match aliases and paths", async () => {
  const { w, boot } = harness();
  await boot();
  w.raw = [
    { address: "t1", state: "live", status: { app: "claude-code" } },
    { address: "t2", state: "live", foreground: { process: "/usr/bin/node" } },
    { address: "t3", state: "live", status: { app: "unknown-thing" } },
  ];
  w.setPrograms({
    claude: { name: "Claude Code", match: ["claude-code"] },
    node: { name: "Node" },
  });
  assert.deepEqual(
    w.terms.map((t) => [t.address, t.program?.name]),
    [
      ["t1", "Claude Code"],
      ["t2", "Node"],
      ["t3", "unknown-thing"],
    ],
  );
  w.setPrograms({});
  assert.deepEqual(
    w.terms.map((t) => t.program?.name),
    ["claude-code", "/usr/bin/node", "unknown-thing"],
  );
});

test("derived terminals carry machine-qualified pane, tab and space owners for tab status dots", async () => {
  const { w, boot } = harness();
  await boot();
  const local = w.terms.find((t) => t.address === "t1")!,
    remote = w.terms.find((t) => t.address === "test/t1")!;
  assert.deepEqual([local.pane, local.tab, local.space], ["p", "tab", "sp"]);
  assert.deepEqual([remote.pane, remote.tab, remote.space], ["p", "test/tab", "test/sp"]);
});

test("a failed first connection reports once, stays off and never starts a watch stream", async () => {
  const { w, boot, calls } = harness();
  await boot();
  calls.length = 0;
  let hellos = 0,
    watches = 0;
  const original = w.api.call.bind(w.api);
  (w.api as any).call = async (name: any, request: any) => {
    if (name === "hello") {
      hellos++;
      throw Error("no core here");
    }
    return original(name, request);
  };
  (w.api as any).stream = async () => {
    watches++;
    throw Error("must not subscribe");
  };
  await w.connect();
  assert.equal(hellos, 1, "no retry storm before a baseline");
  assert.equal(watches, 0, "no events subscription after a failed hello");
  assert.equal(w.phase, "off");
  assert.match(w.error, /no core here/);
  assert.equal(
    calls.some((c) => c.method === "docGet"),
    false,
  );
});

test("owner screen tickets are exact-once and disconnect releases all waiters", async () => {
  const bus = new ScreenBus(),
    life = new AbortController(),
    it = bus.listen("screen", "browser-1", life.signal);
  await it.next();
  assert.deepEqual(bus.list(), ["screen"]);
  const promise = bus.execute("screen", "ls", {});
  const { value: r } = await it.next();
  const ticket = (r as any).ticket;
  assert.throws(() => bus.reply("screen", ticket, "someone-else", true, {}));
  bus.reply("screen", ticket, "browser-1", true, ["ok"]);
  assert.deepEqual(await promise, ["ok"]);
  assert.throws(() => bus.reply("screen", ticket, "browser-1", true, {}));
  const pending = assert.rejects(bus.execute("screen", "status", {}), /disconnected/);
  life.abort();
  await it.return(undefined);
  await pending;
  assert.deepEqual(bus.list(), []);

  // Service disposal must immediately unblock open listeners and fail pending tickets.
  const bus2 = new ScreenBus(),
    life2 = new AbortController(),
    it2 = bus2.listen("screen-2", "browser-2", life2.signal);
  await it2.next();
  const pending2 = assert.rejects(bus2.execute("screen-2", "status", {}), /unloaded/);
  bus2.dispose();
  assert.equal((await it2.next()).done, true);
  await pending2;
  assert.deepEqual(bus2.list(), []);
  await assert.rejects(bus2.execute("screen-2", "status", {}), /disposed/);
});
test("both descriptor faces preserve opaque JSON keys; no silent integer corruption, unknown request fields rejected", () => {
  const value = JSON.parse('{"__proto__":{"opaque":true},"constructor":"safe"}');
  for (const checked of [
    schemas.docSet.parse({ machine: "", version: 0, value }).value,
    descriptors
      .find((d) => d.method === "docGet")!
      .result.create()
      .parse(value),
  ])
    assert.deepEqual(checked, value);
  assert.throws(() => schemas.docSet.parse({ machine: "", value: { large: 2 ** 54 }, version: 0 }));
  assert.throws(() => schemas.kill.parse({ terminal: "t1", arbitrary: "command" }));
  assert.throws(() => uplink.parse({ kind: "input", data: "a!!=", automatic: false }));
  assert.equal(
    schemas.label.parse({ terminal: "t1", labels: { "herdr.pinned": "1" } }).labels["herdr.pinned"],
    "1",
  );
  assert.equal(schemas.docGet.parse({ machine: "开发机 1" }).machine, "开发机 1");
  assert.equal(
    schemas.attach.parse({ terminal: "开发机 1/t1g", cols: 80, rows: 24 }).terminal,
    "开发机 1/t1g",
  );
  assert.deepEqual(
    schemas.installedAgents.parse({
      machine: "开发机 1",
      commands: ["codex", "/opt/homebrew/bin/claude", "~/.local/bin/pi"],
    }).commands,
    ["codex", "/opt/homebrew/bin/claude", "~/.local/bin/pi"],
  );
  assert.throws(() => schemas.docGet.parse({ machine: "-bad" }));
  assert.throws(() => schemas.installedAgents.parse({ machine: "", commands: ["-bad"] }));
});
test("document updates with zero remote machines refresh docs without re-listing machines", async () => {
  let machineCalls = 0,
    docCalls = 0;
  let releaseStream!: () => void;
  const end = new Promise<void>((r) => (releaseStream = r));
  const api = {
    async call(method: string) {
      if (method === "hello") return { version: "0.1.22", generation: 1 };
      if (method === "machines") {
        machineCalls++;
        return { machines: [] };
      }
      if (method === "docGet") {
        docCalls++;
        return { version: docCalls, value: { spaces: [] } };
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
          yield { terminals: [], docs: true, machines: true, exited: [] };
          yield { terminals: [], docs: true, machines: false, exited: [] };
          await end;
        },
      };
    },
  } as any;
  const w = new Workspace(api);
  const run = w.connect();
  while (docCalls < 2) await new Promise((r) => setTimeout(r, 5));
  w.disconnect();
  await run;
  assert.equal(machineCalls, 1);
  assert.equal(docCalls, 2);
});

test("launch samples current viewer geometry and never accepts display fields from action arguments", async () => {
  const { w, boot, calls } = harness();
  await boot();
  const display = {
    bg: "#eceae3",
    fg: "#1f2328",
    cursor: "#3664c2",
    cell: [11, 21] as [number, number],
  };
  const size = { cols: 111, rows: 42 };
  w.launchView = (kind) => ({ display, ...(kind === "tab" ? { size } : {}) });
  await w.launch("tab", { display: { bg: "wrong" }, size: { cols: 0, rows: 0 } });
  display.cell = [12, 22];
  await w.launch("right", {});
  const runs = calls.filter((c) => c.method === "run").map((c) => c.r);
  assert.deepEqual(runs[0].display.cell, [11, 21]);
  assert.deepEqual(runs[0].size, size);
  assert.deepEqual(runs[1].display, display);
  assert.ok(!("size" in runs[1]));
});
