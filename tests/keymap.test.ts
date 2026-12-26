import assert from "node:assert/strict";
import { test } from "vitest";
import { readFileSync } from "node:fs";
import {
  defaultKeys,
  parseKeys,
  resolveKey,
  expandBinding,
  checkArgs,
  type Keymap,
} from "../src/frontend/model/keymap.ts";
import {
  scriptCommands,
  scriptWorld,
  scriptStatus,
  folderDisplay,
} from "../src/frontend/model/script-view.ts";
import {
  createScreen,
  decodeDocument,
  reconcileScreen,
  updateScreen,
} from "../src/frontend/layout/index.ts";
const ref = (name: string) =>
  readFileSync(new URL("../src/assets/herdr/" + name, import.meta.url), "utf8");
// Parse the vendored upstream command manual independently, not the generated command descriptor.
const original = [
  ...ref("commands.md").matchAll(/^## `([^`]+)`\n\n([^\n]+)([\s\S]*?)(?=^## |(?![\s\S]))/gm),
].map(([, name, about, body]) => ({
  name,
  args: [...body.matchAll(/^\| `([^`]+)` \| (yes|no) \|/gm)].map(([, arg, req]) => ({
    name: arg,
    required: req === "yes",
  })),
  about,
}));
function event(
  key: string,
  mods: Partial<
    Pick<
      KeyboardEvent,
      "shiftKey" | "altKey" | "ctrlKey" | "metaKey" | "isComposing" | "code" | "getModifierState"
    >
  > = {},
) {
  return {
    key,
    code: "",
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    getModifierState: () => false,
    ...mods,
  };
}
const keyEvents: Record<string, string> = {
  left: "ArrowLeft",
  right: "ArrowRight",
  up: "ArrowUp",
  down: "ArrowDown",
  pageup: "PageUp",
  pagedown: "PageDown",
  enter: "Enter",
  insert: "Insert",
  backspace: "Backspace",
};
for (const macOS of [false, true])
  test(`${macOS ? "Mac" : "Linux/Windows"}: every shipped physical binding selects its Rust command and full typed arguments`, () => {
    const raw = ref(macOS ? "keys.macos.json" : "keys.json"),
      reference = JSON.parse(raw) as Record<string, Record<string, string>>;
    const bindings = parseKeys(raw, macOS);
    assert.deepEqual(defaultKeys(macOS), reference);
    let total = 0;
    for (const [section, defs] of Object.entries(reference))
      for (const [keystroke, id] of Object.entries(defs)) {
        const parts = keystroke.replace(/--$/, "-MINUS").split("-"),
          key = parts.pop()!.replace("MINUS", "-");
        const shifted = parts.includes("shift");
        const k =
          keyEvents[key] ??
          (key.match(/^f\d+$/) ? key.toUpperCase() : shifted ? key.toUpperCase() : key);
        const ev = event(k, {
          metaKey: parts.includes("cmd"),
          ctrlKey: parts.includes("ctrl"),
          altKey: parts.includes("alt"),
          shiftKey: shifted,
        });
        const found = resolveKey(ev, bindings, section === "terminal", "terminals", { macOS });
        assert.equal(found, id, keystroke);
        // Key bindings that hold colon literals use Rust's special numeric-index preference.
        const [name, ...rest] = id.split(":"),
          value = rest.join(":"),
          cs = original.find((x) => x.name === name);
        assert.ok(cs || name === "send", id);
        const args = !rest.length
          ? {}
          : name === "send"
            ? { text: value }
            : cs!.args.some((a) => a.name === "index") && /^\d+$/.test(value)
              ? { index: +value }
              : { [cs!.args[0].name]: value };
        assert.deepEqual(expandBinding(found!), { command: name, args }, keystroke);
        checkArgs(name, args);
        total++;
      }
    assert.equal(total, macOS ? 69 : 68);
  });
test("layout and terminal context outrank global; reserved reset and escape, terminal passthrough, invalid object consumes the trigger", () => {
  const map = parseKeys(
    JSON.stringify({
      global: { F6: "app.help", "ctrl-tab": "tab.next", f7: "terminal" },
      "layout:wide": { f6: "tab.prev" },
      terminal: { f6: "terminal", f8: { command: "pane.close", args: { pan: 3 } } },
    }),
  );
  const k = (s: string, term: boolean, layout = "wide") => resolveKey(event(s), map, term, layout);
  assert.equal(k("F6", true), "terminal");
  assert.equal(k("F6", false), "tab.prev");
  assert.equal(k("F6", false, "other"), "app.help");
  assert.equal(k("F7", true, "other"), undefined);
  assert.throws(() => expandBinding(k("F8", true)!), /unknown argument/);
  assert.equal(
    resolveKey(event("Escape", { ctrlKey: true, shiftKey: true, altKey: true }), map, true, ""),
    "app.reset",
  );
  assert.equal(resolveKey(event("Escape"), map, true, "", { overlay: true }), "overlay.close");
  assert.equal(
    resolveKey(event("Tab", { ctrlKey: true, shiftKey: true }), map, true, ""),
    undefined,
  );
  for (const raw of [
    { global: { "shift-ctrl-alt-escape": "tab.new" } },
    { global: { "ctrl-cat-x": "tab.new" } },
    { whatever: {} },
    { global: { x: "typo" } },
    { global: { x: 2 } },
    { global: { "x y": "tab.new" } },
  ])
    assert.throws(() => parseKeys(JSON.stringify(raw)));
});
test("no spurious shifted-letter, IME or AltGr capture; punctuation uses supplied keyboard layout including non-US base characters", () => {
  const map = parseKeys(
    JSON.stringify({
      global: {
        "cmd-q": "app.quit",
        "cmd-shift-]": "tab.next",
        "cmd-shift-7": "tab.prev",
        "cmd-shift-ö": "app.help",
        "ctrl-?": "app.help",
        "cmd-super-h": "app.hide",
      },
    }),
    true,
  );
  assert.equal(
    resolveKey(event("Q", { metaKey: true, shiftKey: true }), map, false, ""),
    undefined,
  );
  assert.equal(
    resolveKey(event("}", { metaKey: true, shiftKey: true, code: "BracketRight" }), map, false, ""),
    "tab.next",
  );
  assert.equal(
    resolveKey(event("/", { metaKey: true, shiftKey: true, code: "Digit7" }), map, false, "", {
      unshiftedKey: "7",
    }),
    "tab.prev",
  );
  assert.equal(
    resolveKey(event("Ö", { metaKey: true, shiftKey: true }), map, false, "", {
      unshiftedKey: "ö",
    }),
    "app.help",
  );
  assert.equal(resolveKey(event("?", { ctrlKey: true }), map, false, ""), "app.help");
  assert.equal(
    resolveKey(event("q", { metaKey: true, isComposing: true }), map, false, ""),
    undefined,
  );
  assert.equal(
    resolveKey(
      event("q", { metaKey: true, getModifierState: (m) => m === "AltGraph" }),
      map,
      false,
      "",
    ),
    undefined,
  );
});
test("string payload stays literal; project/context aliases, typed object arguments, malformed targets, missing Mods", () => {
  for (const name of ["{", '{"name":"work"}', ":", "null", "[true]", "  {bad}", "-1", "001", ""])
    assert.deepEqual(expandBinding("space.new:" + name), { command: "space.new", args: { name } });
  assert.deepEqual(expandBinding("mod.open:start"), { command: "tab.new", args: {} });
  assert.deepEqual(expandBinding("context.select:03"), {
    command: "tab.select",
    args: { index: 3 },
  });
  assert.deepEqual(expandBinding("project.select:sp"), {
    command: "space.select",
    args: { index: "sp" },
  });
  assert.deepEqual(expandBinding("tab.move:4"), { command: "tab.move", args: { index: 4 } });
  assert.deepEqual(expandBinding("send:\u001b:a"), { command: "send", args: { text: "\u001b:a" } });
  assert.deepEqual(
    expandBinding({ command: "tab.new", args: { props: { nested: [null, 5, "a:b"] } } }).args,
    { props: { nested: [null, 5, "a:b"] } },
  );
  for (const b of [
    {},
    { command: "app.help", extra: 1 },
    { command: "app.help", args: null },
    { command: "nope" },
    { command: "space.new:{work}" },
    { command: "pane.close", args: { pane: 10 } },
    { command: "layout.set", args: [] },
  ]) {
    const map = parseKeys(JSON.stringify({ global: { f6: b } }));
    const found = resolveKey(event("F6"), map, false, "")!;
    assert.deepEqual(found, b);
    assert.throws(() => expandBinding(found));
  }
  const removed = parseKeys('{"terminal":{"f6":"ribbon.next"},"global":{"f6":"app.help"}}');
  assert.equal(resolveKey(event("F6"), removed, true, ""), "app.help");
  assert.throws(() => checkArgs("space.close", { confirmed: "true" }));
  assert.throws(() => checkArgs("space.close", { space: "wrong" }));
  assert.throws(() => checkArgs("tab.select", { id: [] }));
});
test("script commands match the ordered reference except for mandatory close confirmation", () => {
  assert.equal(original.length, 79);
  const expected = structuredClone(original);
  for (const item of expected)
    if (["tab.close", "space.close", "pane.close"].includes(item.name)) {
      item.args = item.args.filter((a) => a.name !== "confirmed");
      item.args.push({ name: "confirmed", required: true });
    }
  assert.deepEqual(scriptCommands(), expected);
});
test("world and status match the native object shapes: per-machine identities, terminal children, optional fields and viewed zoom", () => {
  const doc = decodeDocument({
    spaces: [
      {
        id: "s",
        folder: "/born",
        tabs: [
          {
            id: "c",
            root: {
              id: "c",
              type: "row",
              children: [
                { id: "p", type: "block", content: { terminal: "t1" } },
                { id: "editor", type: "block", content: { mod: "editor" } },
              ],
            },
          },
          {
            id: "c2",
            name: "Logs",
            root: { id: "p2", type: "block", content: { terminal: "gone" } },
          },
        ],
      },
    ],
  });
  const v = reconcileScreen(createScreen(), doc),
    remote = updateScreen(v, doc, { type: "tab.settle", id: "c2", now: 1 });
  v.recent = [{ name: "Previous", folder: "/old" }];
  const raw = [
    { address: "t1", foreground: { cwd: "/usr/me" } },
    {
      address: "r/t1",
      status: { state: "error", app: "codex" },
      name: "Main",
      foreground: { cwd: "/app/project" },
    },
    { address: "r/t9", parent: "r/t1" },
    { address: "r/t4", parent: "r/t1" },
  ];
  const w = {
    docs: new Map([
      ["r", doc],
      ["", doc],
    ]),
    machine: "r",
    raw,
    terms: raw.map((r) => ({ ...r, status: r.status?.state })),
    failures: new Map([["", "unsafe document"]]),
    selection: {
      s: doc.spaces[0],
      t: doc.spaces[0].tabs[0],
      p: doc.spaces[0].tabs[0].root.children![0],
      v: remote,
      d: doc,
    },
    screen: (m?: string) => (m === "r" ? remote : v),
  };
  const ls = scriptWorld(w, { home: "/usr/me" });
  assert.deepEqual(Object.keys(ls), ["spaces", "recent"]);
  assert.deepEqual(ls.recent, v.recent);
  assert.deepEqual(
    ls.spaces.map(({ id, name, active, machine }) => [id, name, active, machine]),
    [
      ["s", "~", false, null],
      ["r/s", "project", true, "r"],
    ],
  );
  assert.deepEqual(ls.spaces[1], {
    id: "r/s",
    name: "project",
    folder: "/born",
    machine: "r",
    active: true,
    tabs: [
      {
        id: "r/c",
        name: "1",
        active: true,
        settled: false,
        terminals: [
          {
            terminal: "r/t1",
            pane: "r/p",
            status: "blocked",
            app: "codex",
            name: "Main",
            sub_agents: ["r/t4", "r/t9"],
          },
        ],
      },
      {
        id: "r/c2",
        name: "Logs",
        active: false,
        settled: true,
        terminals: [
          { terminal: "r/gone", pane: "r/p2", status: null, app: null, name: null, sub_agents: [] },
        ],
      },
    ],
  });
  const status = scriptStatus(w, {
    zoom: 1.25,
    fontSize: 15,
    uiFontSize: 13,
    layout: "focus",
    agent: "not-live",
    overlays: ["peek", "confirm"],
    errors: ["keys: foo"],
  });
  assert.deepEqual(status, {
    zoom: 1.25,
    font_size: 18.75,
    ui_font_size: 16.25,
    space: "r/s",
    tab: "r/c",
    focused_pane: "r/p",
    layout: "focus",
    agent: "r/t1",
    floats: {},
    overlays: ["peek", "confirm"],
    errors: ["keys: foo", "layout local: unsafe document"],
  });
  assert.equal(folderDisplay("C:\\Users\\Me\\", "c:\\users\\me", true), "~");
  assert.equal(folderDisplay("/", "/home"), "/");
  assert.equal(folderDisplay("", ""), "~");
});
