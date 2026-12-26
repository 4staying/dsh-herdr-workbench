import { test } from "vitest";
import assert from "node:assert/strict";
import xterm from "@xterm/xterm";
import searchPkg from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";
import {
  colorLuminance,
  quotePaths,
  terminalLinks,
  resolveAddress,
  logicalLine,
  listenInput,
  searchView,
  externalUrl,
  hexOf,
  selectionPoints,
} from "../src/frontend/surface/terminal-tools.ts";
import {
  oscClipboard,
  terminalClipboard,
  watchClipboard,
} from "../src/frontend/surface/clipboard.ts";
import { sendKey, terminalShortcut } from "../src/frontend/surface/keys.ts";
const write = (t: Terminal, b: string | Uint8Array) => new Promise<void>((r) => t.write(b, r));

test("real xterm restores split UTF8, grid, cursor, alternate TUI and distinguishes engine replies from typing", async () => {
  const term = new xterm.Terminal({ allowProposedApi: true, cols: 24, rows: 4, logLevel: "off" }),
    events: { data: string; automatic: boolean }[] = [];
  const input = listenInput(term, (data, automatic) => events.push({ data, automatic }));
  try {
    const b = new TextEncoder().encode("家中🚗");
    await write(term, b.subarray(0, 2));
    await write(term, b.subarray(2));
    assert.equal(term.buffer.active.getLine(0)?.translateToString(true), "家中🚗");
    await write(term, "\x1b[?1049h\x1b[2;3H界\x1b[6n");
    assert.equal(term.buffer.active.type, "alternate");
    assert.equal(term.buffer.active.getLine(1)?.translateToString(true), "  界");
    assert.equal(term.buffer.active.cursorX, 4);
    assert.deepEqual(events, [{ data: "\x1b[2;5R", automatic: true }]);
    term.input("\x1b[2;5R", true);
    assert.equal(
      events.at(-1)?.automatic,
      false,
      "typing identical reply bytes is NOT an engine reply",
    );
    await write(term, "\x1b[?1049l");
    assert.equal(term.buffer.active.type, "normal");
    assert.equal(term.buffer.active.getLine(0)?.translateToString(true), "家中🚗");
  } finally {
    input.dispose();
    term.dispose();
  }
});
test("real xterm search addon navigates retained history and wraps while copy selection stays independent", async () => {
  const term = new xterm.Terminal({ allowProposedApi: true, cols: 12, rows: 3 }),
    search = new searchPkg.SearchAddon();
  const virtual = searchView(term);
  search.activate(virtual);
  try {
    await write(term, "needle\r\nline2\r\nline3\r\nline4\r\nneedle");
    assert.ok(term.buffer.active.baseY > 0);
    assert.equal(search.findNext("needle"), true);
    const first = virtual.getSelectionPosition()!;
    assert.equal(first.start.y, 0);
    assert.equal(search.findNext("needle"), true);
    assert.ok(virtual.getSelectionPosition()!.start.y > first.start.y);
    assert.equal(search.findPrevious("needle"), true);
    assert.deepEqual(virtual.getSelectionPosition(), first);
    assert.equal(term.hasSelection(), false);
    assert.equal(search.findNext("no such text"), false);
  } finally {
    search.dispose();
    term.dispose();
  }
});
test("terminal.select geometry counts absolute history rows, clamps, and expands words/lines", () => {
  const line = (text: string) => ({ getCell: (x: number) => ({ getChars: () => text[x] ?? "" }) });
  const rows = ["abcd efgh", "line2", "line3", "line4", "last"] as const;
  const buf = { length: rows.length, baseY: 3, cursorY: 1, cursorX: 4 };
  const at = (row: number) => rows[row] ?? "";
  assert.deepEqual(
    selectionPoints(buf, 10, {}, (r) => line(at(r))),
    { anchor: { row: 4, col: 4 }, moving: { row: 4, col: 4 }, follow: false },
  );
  assert.deepEqual(
    selectionPoints(buf, 10, { at: { row: 1, col: 3 }, to: { row: 0, col: 8 } }, (r) =>
      line(at(r)),
    ),
    { anchor: { row: 1, col: 3 }, moving: { row: 0, col: 8 }, follow: true },
  );
  assert.deepEqual(
    selectionPoints(buf, 10, { at: { row: 99, col: 99 } }, (r) => line(at(r))),
    { anchor: { row: 4, col: 9 }, moving: { row: 4, col: 9 }, follow: false },
  );
  assert.deepEqual(
    selectionPoints(buf, 10, { at: { row: 0, col: 6 }, mode: "word" }, (r) => line(at(r))),
    { anchor: { row: 0, col: 5 }, moving: { row: 0, col: 8 }, follow: false },
  );
  assert.deepEqual(
    selectionPoints(buf, 10, { at: { row: 0, col: 4 }, mode: "word" }, (r) => line(at(r))),
    { anchor: { row: 0, col: 4 }, moving: { row: 0, col: 4 }, follow: false },
  );
  assert.deepEqual(
    selectionPoints(buf, 10, { at: { row: 1, col: 4 }, mode: "line" }, (r) => line(at(r))),
    { anchor: { row: 1, col: 0 }, moving: { row: 1, col: 9 }, follow: false },
  );
  assert.deepEqual(
    selectionPoints(
      buf,
      10,
      { at: { row: 3, col: 4 }, to: { row: 1, col: 2 }, mode: "line" },
      (r) => line(at(r)),
    ),
    { anchor: { row: 3, col: 9 }, moving: { row: 1, col: 0 }, follow: true },
  );
  assert.deepEqual(
    selectionPoints(buf, 10, { at: "cursor" }, (r) => line(at(r))),
    { anchor: { row: 4, col: 4 }, moving: { row: 4, col: 4 }, follow: false },
  );
  for (const bad of [
    { at: { row: -1, col: 0 } },
    { to: { row: 0.5, col: 1 } },
    { mode: "paragraph" },
    { mode: 3 },
  ])
    assert.throws(() => selectionPoints(buf, 10, bad, (r) => line(at(r))), /Invalid selection/);
});
test("machine addresses, wrapped links and wide character columns resolve without matching names or paths", async () => {
  const live = new Set(["mac/t7", "other/t7", "t7"]);
  assert.equal(resolveAddress("t7", "mac/t1", live), "mac/t7");
  assert.equal(resolveAddress("t7", "t1", live), "t7");
  assert.equal(resolveAddress("other/t7", "mac/t1", live), "other/t7");
  const text = "🫖 (t7). other/t7 local/t7 /tmp/t7 https://example.com/t7.";
  assert.deepEqual(
    terminalLinks(text, "mac/t1", live).map((l) => [l.kind, l.value, text.slice(l.start, l.end)]),
    [
      ["address", "mac/t7", "t7"],
      ["address", "other/t7", "other/t7"],
      ["url", "https://example.com/t7", "https://example.com/t7"],
    ],
  );
  assert.equal(externalUrl("javascript:alert(1)"), undefined);
  assert.equal(externalUrl("data:text/html,hello"), undefined);
  const term = new xterm.Terminal({ allowProposedApi: true, cols: 9, rows: 4 });
  try {
    await write(term, "文 https://example.org");
    const l = logicalLine(term.buffer.active, 2, term.cols);
    const url = terminalLinks(l.text, "t1", live)[0];
    assert.equal(url.value, "https://example.org/");
    assert.deepEqual(l.starts[url.start], { x: 4, y: 1 });
    assert.equal(l.ends[url.end - 1].y, 3);
  } finally {
    term.dispose();
  }
});
test("file/image blobs go only to selected address, quote returned paths, newline never submits", async () => {
  const ctl = new AbortController(),
    data: string[] = [];
  // Native clipboard/textarea cannot run headless: assert what is handed to
  // xterm.paste (not raw input), so xterm applies the live bracketed-paste mode.
  const term = {
    paste: (s: string) => data.push(s),
    input: () => assert.fail("raw input must not be used for files"),
    getSelection: () => "",
    hasSelection: () => false,
  };
  const img = new File([Uint8Array.of(0x89, 0x50, 0x4e, 0x47)], "test.png", { type: "image/png" });
  const clip = terminalClipboard(term, {
    address: "mac/t2",
    windows: true,
    signal: ctl.signal,
    ready: () => true,
    activity() {},
    transfer: () => async (address, files, sig) => {
      assert.equal(address, "mac/t2");
      assert.equal(sig, ctl.signal);
      assert.equal(files[0], img);
      return ["/tmp/图 O'Brien.png"];
    },
  });
  await clip.files([img]);
  assert.deepEqual(data, ["'/tmp/图 O'\\''Brien.png' "]);
  assert.throws(() => quotePaths(["/good", "bad\nname"], "mac/t1", false), /control/);
  assert.equal(quotePaths(["C:\\O'Brien"], "t1", true), "'C:\\O''Brien' ");
  assert.equal(quotePaths(["/tmp/a,b"], "mac/t1", true), "/tmp/a,b ");
});
test("a completed upload after the viewer disconnects never pastes into its replacement", async () => {
  const term = new xterm.Terminal(),
    ctl = new AbortController(),
    out: string[] = [];
  const sub = term.onData((s) => out.push(s));
  try {
    const clip = terminalClipboard(term, {
      address: "t1",
      windows: false,
      signal: ctl.signal,
      ready: () => !ctl.signal.aborted,
      activity() {},
      transfer: () => async () => {
        ctl.abort();
        return ["/uploaded"];
      },
    });
    await clip.files([new File(["test"], "a.txt")]);
    assert.deepEqual(out, []);
  } finally {
    sub.dispose();
    term.dispose();
  }
});
test("clipboard program writes are bounded UTF-8; reads and unsupported selections never disclose data", () => {
  assert.equal(oscClipboard("c;" + Buffer.from("中文").toString("base64")), "中文");
  assert.equal(oscClipboard(";"), "");
  assert.equal(oscClipboard("c;?"), undefined);
  assert.equal(oscClipboard("s;YQ=="), undefined);
  assert.equal(oscClipboard("p;YQ=="), undefined);
  assert.equal(oscClipboard("c;/w=="), undefined);
  assert.equal(oscClipboard("c;" + Buffer.alloc(1024 * 1024 + 1).toString("base64")), undefined);
});
test("terminal key priority supports platform find, passthrough and application cursor mode", () => {
  const key = (k: string, c = false, s = false, a = false, m = false) => ({
    key: k,
    ctrlKey: c,
    shiftKey: s,
    altKey: a,
    metaKey: m,
  });
  assert.equal(terminalShortcut(key("c", true), false), undefined);
  assert.equal(terminalShortcut(key("f", true, true), false), "terminal.search");
  assert.equal(terminalShortcut(key("f", false, false, false, true), true), "terminal.search");
  assert.equal(sendKey("up", true), "\x1bOA");
  assert.equal(sendKey("up", false), "\x1b[A");
  assert.equal(sendKey("ctrl-c", false), "\x03");
  assert.equal(sendKey("ctrl-shift-left", true), "\x1b[1;6D");
  assert.equal(sendKey("alt-backspace", false), "\x1b\x7f");
  assert.throws(() => sendKey("ctrl-no-key", false));
});

test("hexOf parses #hex, rgb/rgba, and Chromium CSS Color 4 color(srgb ...) outputs accurately", () => {
  assert.equal(hexOf("#abc", "#000000"), "#aabbcc");
  assert.equal(hexOf("rgb(15, 17, 21)", "#000000"), "#0f1115");
  assert.equal(hexOf("rgba(244, 241, 234, 0.9)", "#000000"), "#f4f1ea");
  assert.equal(hexOf("color(srgb 0.967 0.967 0.968)", "#181b21"), "#f7f7f7");
  assert.equal(hexOf("color(srgb 0.1 0.2 0.3 / 0.8)", "#000000"), "#1a334d");
  assert.equal(hexOf("color(srgb 50% 0% 100%)", "#000000"), "#8000ff");
  assert.equal(hexOf("transparent", "#181b21"), "#181b21");
  assert.ok(colorLuminance("#f7f7f7") > 0.5);
  assert.ok(colorLuminance("#181b21") < 0.1);
});

test("OSC 52 requires permission throughout each fragmented payload and resets on cancellation", async () => {
  const t = new xterm.Terminal({ allowProposedApi: true });
  let allow = false,
    count = 0;
  const sub = watchClipboard(
    t,
    () => allow,
    () => {
      count++;
    },
  );
  try {
    await write(t, "\x1b]52;c;QQ==");
    allow = true;
    await write(t, "\x07");
    assert.equal(count, 0);
    await write(t, "\x1b]52;c;");
    allow = false;
    await write(t, "QQ==");
    allow = true;
    await write(t, "\x07\x1b]52;c;QQ==\x18");
    assert.equal(count, 0);
    await write(t, "\x1b]52;c;QQ==\x07");
    assert.equal(count, 1);
    sub.dispose();
    await write(t, "\x1b]52;c;QQ==\x07");
    assert.equal(count, 1);
  } finally {
    t.dispose();
  }
});
