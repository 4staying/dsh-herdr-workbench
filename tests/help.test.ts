import { test } from "vitest";
import assert from "node:assert/strict";
import { helpRows } from "../src/frontend/model/help.ts";

const keys = {
  global: {
    "ctrl-shift-t": "tab.new",
    "ctrl-p": "space.new:work",
    "ctrl-shift-r": { command: "layout.resize", args: { id: "sidebar", px: 320 } },
    f9: "not.a.command",
  },
  terminal: { "cmd-f": "terminal.search" },
  "layout:terminals": { "ctrl-shift-pageup": "space.prev" },
} as const;

test("help rows expose stroke, command, payload/args and the catalog description", () => {
  const sections = helpRows(keys as any);
  assert.deepEqual(
    sections.map((s) => s.section),
    ["global", "terminal", "layout:terminals"],
  );
  const global = sections[0]!.rows;
  assert.deepEqual(
    global.map((r) => r.stroke),
    ["ctrl-shift-t", "ctrl-p", "ctrl-shift-r", "f9"],
  );
  assert.equal(global[0]!.command, "tab.new");
  assert.ok(global[0]!.about.includes("tab"));
  assert.equal(global[1]!.payload, "work");
  assert.deepEqual(global[2]!.args, { id: "sidebar", px: 320 });
  assert.equal(global[3]!.command, "not.a.command");
  assert.equal(global[3]!.about, "");
});

test("filtering matches stroke, command, payload and description without losing section order", () => {
  assert.deepEqual(
    helpRows(keys as any, "ctrl-shift").map((s) => s.section),
    ["global", "layout:terminals"],
  );
  assert.deepEqual(
    helpRows(keys as any, "ctrl-shift")[0]!.rows.map((r) => r.stroke),
    ["ctrl-shift-t", "ctrl-shift-r"],
  );
  assert.deepEqual(
    helpRows(keys as any, "SEARCH").map((s) => s.section),
    ["terminal"],
  );
  assert.deepEqual(
    helpRows(keys as any, "work")[0]!.rows.map((r) => r.stroke),
    ["ctrl-p"],
  );
  assert.deepEqual(
    helpRows(keys as any, "tab")[0]!
      .rows.map((r) => r.command)
      .includes("tab.new"),
    true,
  );
  const layout = helpRows(keys as any, "space.prev");
  assert.deepEqual(
    layout.map((s) => s.section),
    ["layout:terminals"],
  );
  assert.deepEqual(helpRows(keys as any, "nothing-matches-xyz"), []);
});
