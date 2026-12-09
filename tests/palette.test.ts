import { test } from "vitest";
import assert from "node:assert/strict";
import { paletteEntries, paletteGroup, paletteTitle } from "../src/frontend/model/palette.ts";

const flat = (r: ReturnType<typeof paletteEntries>) =>
  [...r.recent, ...r.groups.flatMap((g) => g.entries)].map((e) => e.command);

test("palette titles and groups follow the command id, with App/Other fallbacks", () => {
  assert.equal(paletteTitle("tab.new"), "New");
  assert.equal(paletteTitle("app.zoom_in"), "Zoom in");
  assert.equal(paletteTitle("space.rename"), "Rename");
  assert.equal(paletteGroup("terminal.paste"), "Terminal");
  assert.equal(paletteGroup("pane.split"), "Pane");
  assert.equal(paletteGroup("agent.next"), "Agent");
  assert.equal(paletteGroup("layout.toggle"), "Layout");
  assert.equal(paletteGroup("window.close"), "App");
  assert.equal(paletteGroup("overlay.close"), "App");
  assert.equal(paletteGroup("mod.open"), "Other");
});

test("empty query lists recent first, then groups in order, never excluded or duplicated", () => {
  const r = paletteEntries(["tab.new", "nope", "tab.new", "pane.zoom"], "", {
    global: {
      "ctrl-shift-t": "tab.new",
      "cmd-t": "tab.new",
      "cmd-,": "app.settings",
      "cmd-shift-p": "app.palette",
    },
  });
  assert.deepEqual(
    r.recent.map((e) => e.command),
    ["tab.new", "pane.zoom"],
  );
  assert.equal(r.recent[0]!.hint, "ctrl-shift-t");
  assert.deepEqual(
    r.groups.map((g) => g.name),
    ["App", "Space", "Tab", "Pane", "Terminal", "Agent"],
  );
  const all = flat(r);
  assert.equal(new Set(all).size, all.length);
  for (const excluded of [
    "app.theme",
    "mod.clone",
    "mod.open",
    "app.quit",
    "app.hide",
    "app.hide_others",
    "app.show_all",
    "window.close",
    "window.minimize",
    "window.maximize",
    "app.update",
    "app.whats_new",
    "app.feedback",
    "overlay.close",
    "app.palette",
    "layout.switch",
    "layout.toggle",
    "space.select",
    "tab.select",
    "tab.move",
    "pane.focus",
    "pane.swap",
    "terminal.scroll",
  ]) {
    assert.ok(!all.includes(excluded), `expected ${excluded} to be excluded`);
  }
  assert.ok(all.includes("app.settings") && all.includes("pane.split"));
  assert.equal(
    r.groups.find((g) => g.name === "App")!.entries.find((e) => e.command === "app.settings")!.hint,
    undefined,
    "DSH-reserved shortcut hints are omitted",
  );
  assert.ok(r.groups.find((g) => g.name === "Tab")!.entries.every((e) => e.command !== "tab.new"));
});

test("typing filters command, title and description and keeps recent matches first", () => {
  assert.deepEqual(flat(paletteEntries([], "split")), ["pane.split"]);
  const split = paletteEntries([], "split").groups[0]!.entries[0]!;
  assert.equal(split.title, "Split");
  assert.deepEqual(split.required, ["direction"]);
  assert.deepEqual(split.args, ["direction", "pane", "argv", "mod", "props"]);
  const recent = paletteEntries(["pane.split"], "split");
  assert.deepEqual(
    recent.recent.map((e) => e.command),
    ["pane.split"],
  );
  assert.equal(recent.groups.length, 0);
  assert.ok(
    flat(paletteEntries([], "machine")).some((c) => c === "space.new"),
    "description words are searchable",
  );
  assert.equal(flat(paletteEntries([], "no-such-command-xyz")).length, 0);
  assert.ok(paletteEntries(["nope"], "").recent.length === 0);
  assert.ok(
    paletteEntries(["app.theme"], "").recent.length === 0,
    "excluded ids never surface through recents",
  );
});
