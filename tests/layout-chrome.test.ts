import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  chromeNames,
  chromeTree,
  createChrome,
  findPath,
  normalizeChrome,
  renderChrome,
  resetShipped,
  updateChrome,
  type ChromeRegion,
} from "../src/layout/index.ts";
const flatten = (r: ChromeRegion | null): ChromeRegion[] =>
  r ? [r, ...r.children.flatMap(flatten)] : [];

test("original shipped trees are data, including unsupported block props; switch cycles in original order", async () => {
  let s = createChrome();
  assert.deepEqual(chromeNames(s), ["main", "terminals", "win98"]);
  for (const name of chromeNames(s)) {
    assert.equal(s.name, name);
    const ref = JSON.parse(
      await readFile(
        new URL(`../_reference/herdr-app/defaults/layouts/${name}.json`, import.meta.url),
        "utf8",
      ),
    );
    assert.deepEqual(chromeTree(s), ref);
    s = updateChrome(s, { type: "layout.switch" });
  }
  assert.equal(s.name, "main");
  const nodes = flatten(renderChrome(s));
  assert.ok(nodes.some((r) => r.kind === "spaces"));
  assert.ok(nodes.some((r) => r.kind === "agents"));
  assert.ok(nodes.some((r) => r.kind === "tabs"));
  assert.ok(nodes.some((r) => r.kind === "panes"));
  assert.equal(
    nodes.some((r) => r.id === "panel"),
    false,
  );
});
test("clicks are separate, clone copies clicks, personal edits keep opaque fields and new stable ids; reset retains previous authored file", () => {
  let s = createChrome();
  const base = structuredClone(s.files.main);
  s = updateChrome(s, { type: "layout.hide", id: "sidebar" });
  s = updateChrome(s, { type: "layout.show", id: "panel" });
  s = updateChrome(s, { type: "layout.select", stack: "panel-body", child: "changes" });
  s = updateChrome(s, { type: "layout.resize", id: "panel", px: 410 });
  let nodes = flatten(renderChrome(s));
  assert.ok(nodes.some((r) => r.id === "changes" && r.kind === "placeholder"));
  assert.equal(
    nodes.some((r) => r.id === "files" || r.kind === "spaces"),
    false,
  );
  assert.equal(nodes.find((r) => r.id === "panel")?.node.size?.px, 410);
  assert.deepEqual(s.files.main, base);
  s = updateChrome(s, { type: "layout.clone", as: "mine" });
  assert.deepEqual(s.files.mine.cloned_from, { name: "main", version: "0.1.18" });
  assert.equal(findPath(chromeTree(s), "sidebar")?.at(-1)?.hidden, true);
  assert.throws(() => updateChrome(s, { type: "layout.clone", as: "mine" }), /exists/);
  assert.throws(() => updateChrome(s, { type: "layout.clone", as: "../somewhere" }), /letters/);
  s = updateChrome(s, {
    type: "layout.set",
    layout: {
      type: "column",
      future: "never dropped",
      children: [
        { type: "block", content: { mod: "unknown", props: { url: "javascript:never-executed" } } },
        { id: "work", type: "block", content: { tab: "active" } },
      ],
    },
  });
  assert.equal(chromeTree(s).future, "never dropped");
  nodes = flatten(renderChrome(s));
  assert.ok(nodes[1].id);
  assert.equal(nodes[1].kind, "placeholder");
  assert.equal(nodes[2].kind, "panes");
  assert.deepEqual(chromeTree(JSON.parse(JSON.stringify(s))), chromeTree(s));
  s = updateChrome(s, { type: "layout.reset", name: "main" });
  assert.deepEqual(s.backups[0], { name: "main", file: base });
  s = updateChrome(s, { type: "layout.switch", name: "main" });
  assert.deepEqual(chromeTree(s), base);
});
test("shipped layout.set rejects structural edits but allows click/look fields; authored changes beat older clicks", () => {
  let s = createChrome();
  const n = chromeTree(s);
  n.children!.reverse();
  assert.throws(() => updateChrome(s, { type: "layout.set", layout: n }), /clone/);
  const edited = chromeTree(s);
  edited.font_size = 18;
  findPath(edited, "sidebar")!.at(-1)!.hidden = true;
  s = updateChrome(s, { type: "layout.set", layout: edited });
  assert.deepEqual(chromeTree(s), edited);
  s = updateChrome(s, { type: "layout.resize", id: "sidebar", px: 320 });
  assert.equal(findPath(chromeTree(s), "sidebar")!.at(-1)!.size?.px, 320);
  const newer = structuredClone(s);
  findPath(newer.files.main, "sidebar")!.at(-1)!.size = { px: 380 };
  assert.equal(findPath(chromeTree(newer), "sidebar")!.at(-1)!.size?.px, 380);
  assert.equal(findPath(chromeTree(newer), "sidebar")!.at(-1)!.hidden, true);
  s = updateChrome(s, { type: "layout.toggle", id: "root" });
  assert.equal(renderChrome(s), null);
  assert.throws(
    () => updateChrome(s, { type: "layout.select", stack: "root", child: "sidebar" }),
    /stack/,
  );
});

test("stored personal layouts are normalized: unknown files dropped, bad state never bricks the panel", () => {
  for (const broken of [
    null,
    42,
    [],
    { name: "gone" },
    { name: "mine", files: { mine: { type: "not-a-node" } }, clicks: null, backups: "x" },
  ])
    assert.equal(normalizeChrome(broken).name, "main");
  const good = {
    name: "mine",
    files: { mine: { type: "row", children: [{ type: "block", content: { mod: "x" } }] } },
    clicks: { mine: [] },
    backups: [{ name: "main", file: { type: "row", children: [] } }, { name: 1 }],
  };
  const s = normalizeChrome(good);
  assert.equal(s.name, "mine");
  assert.equal(s.backups.length, 1);
  assert.ok((s.files.mine as any).children[0].id);
  assert.throws(() => updateChrome(s, { type: "layout.switch", name: "nope" }), /No layout/);
});

test("reset restores shipped files and clicks but keeps personal layouts and their clicks", () => {
  let s = createChrome();
  s = updateChrome(s, { type: "layout.hide", id: "sidebar" });
  s = updateChrome(s, { type: "layout.clone", as: "mine" });
  s = updateChrome(s, { type: "layout.hide", id: "agents" });
  const before = structuredClone(s.files.mine);
  const r = resetShipped(s);
  assert.equal(r.name, "main");
  assert.deepEqual(r.files.main, createChrome().files.main);
  assert.deepEqual(r.clicks.main, undefined);
  assert.deepEqual(r.files.mine, before);
  assert.deepEqual(r.clicks.mine, s.clicks.mine);
  assert.ok(r.backups.some((b) => b.name === "main"));
  assert.deepEqual(chromeTree(r).children!.length, 2);
});
