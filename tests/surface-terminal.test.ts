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
import { oscClipboard, terminalClipboard } from "../src/frontend/surface/clipboard.ts";
import { sendKey, terminalShortcut } from "../src/frontend/surface/keys.ts";
import {
  adaptSgrParams,
  LightSgrAdapter,
  mapLightSurfaceBg,
} from "../src/frontend/surface/sgr-adapt.ts";
import { KittyFramer } from "../src/frontend/surface/kitty-graphics.ts";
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

test("LightSgrAdapter lifts dark truecolor backgrounds by hue without touching foregrounds", () => {
  const dec = new TextDecoder();
  const adapt = (s: string, enabled = true) => {
    const a = new LightSgrAdapter(enabled);
    return dec.decode(a.push(new TextEncoder().encode(s))) + dec.decode(a.flush());
  };
  const sample =
    "\x1b[48;2;4;71;0;38;2;230;219;116m+ added\x1b[0m" +
    "\x1b[48;2;92;2;0;38;2;248;248;242m- removed\x1b[0m" +
    "\x1b[48;2;50;50;50;38;2;177;185;249m❯ prompt\x1b[0m" +
    "\x1b[48;2;0;0;0m■\x1b[49m\x1b[38;2;255;255;255mW";
  const out = adapt(sample);
  assert.ok(
    out.includes("\x1b[48;2;210;251;208;38;2;230;219;116m+ added"),
    "bg mapped, fg untouched",
  );
  assert.ok(out.includes("\x1b[48;2;251;209;208;38;2;248;248;242m- removed"));
  assert.ok(out.includes("\x1b[48;2;230;230;230;38;2;177;185;249m❯ prompt"));
  assert.ok(out.includes("\x1b[48;2;0;0;0m■"), "pure black fill preserved");
  assert.ok(out.includes("\x1b[38;2;255;255;255mW"), "pure white text untouched");

  // Arbitrary app palettes (not from any fixed list) map to same-hue pastels; mapping is idempotent.
  for (const [r, g, b] of [
    [40, 10, 70], // dark purple
    [16, 24, 39], // dark navy
    [0, 60, 90], // dark teal
  ] as const) {
    const mapped = mapLightSurfaceBg(r, g, b)!;
    assert.ok(mapped !== null);
    const input = `\x1b[48;2;${r};${g};${b}mX`;
    const once = adapt(input);
    assert.equal(once, `\x1b[48;2;${mapped.join(";")}mX`);
    assert.equal(adapt(once), once, "idempotent on light backgrounds");
  }
  assert.equal(mapLightSurfaceBg(0, 0, 0), null);
  assert.equal(mapLightSurfaceBg(240, 240, 240), null);

  // Token walker must never confuse fg RGB channels or 256-color indices with bg mode 48.
  assert.equal(adaptSgrParams("38;2;1;2;48"), null);
  assert.equal(adaptSgrParams("38;5;48"), null);
  assert.equal(adaptSgrParams("58;2;4;71;0"), null, "underline color is not background");
  assert.equal(adaptSgrParams("38;5;48;48;2;4;71;0"), "38;5;48;48;2;210;251;208");
  assert.equal(adaptSgrParams("48;2;999;0;0"), null);

  // Byte-identical across every split point, including inside CSI params.
  const bytes = new TextEncoder().encode(sample + "中文\x1b[?1000h\x1b]0;48;2;4;71;0\x07");
  for (let cut = 0; cut <= bytes.length; cut++) {
    const a = new LightSgrAdapter(true);
    const joined = concatForTest(a.push(bytes.subarray(0, cut)), a.push(bytes.subarray(cut)));
    assert.equal(
      dec.decode(joined) + dec.decode(a.flush()),
      adapt(sample) + "中文\x1b[?1000h\x1b]0;48;2;4;71;0\x07",
    );
  }

  // Dark surfaces and toggling off mid-sequence never rewrite or drop bytes.
  assert.equal(adapt(sample, false), sample);
  const off = new LightSgrAdapter(true);
  off.push(new TextEncoder().encode("\x1b[48;2;4;71"));
  off.enabled = false;
  const rest = dec.decode(off.push(new TextEncoder().encode(";0mhi")));
  assert.equal(rest, "\x1b[48;2;4;71;0mhi");
  assert.equal(adaptSgrParams("38;5;123"), null);
  assert.equal(adaptSgrParams("4:3"), null);
});

test("LightSgrAdapter never touches OSC/DCS/APC payloads, even with ST splits or BEL", () => {
  const dec = new TextDecoder(),
    enc = new TextEncoder();
  const run = (b: Uint8Array) => {
    const a = new LightSgrAdapter(true);
    return concatForTest(a.push(b), a.flush());
  };
  const sgr = "\x1b[48;2;4;71;0m";
  const mapped = "\x1b[48;2;210;251;208m";
  // String payloads carry SGR-looking numbers, URLs and base64 (never raw ESC, which in VT
  // semantics terminates the string). None of their bytes may be altered.
  const inner = "48;2;4;71;0,38;2;177;185;249;x%1b[48;2;4;71;0m";
  const stream =
    "\x1b]8;;https://example.test/?q=" +
    inner +
    "\x1b\\link\x1b]8;;\x07" +
    "\x1b]52;c;QUIzREVG" +
    inner +
    "\x07" +
    "\x1b_Ga=T,f=32;" +
    inner +
    "\x1b\\" +
    sgr +
    "ok" +
    "\x1bP1$r" +
    inner +
    "\x1b\\";
  const expected = stream.replace(sgr + "ok", mapped + "ok");
  const bytes = enc.encode(stream);
  assert.equal(dec.decode(run(bytes)), expected);
  // Split at every byte offset: including inside OSC ST (ESC \), CSI params and APC payload.
  for (let cut = 0; cut <= bytes.length; cut++) {
    const a = new LightSgrAdapter(true);
    const joined = concatForTest(a.push(bytes.subarray(0, cut)), a.push(bytes.subarray(cut)));
    assert.equal(dec.decode(concatForTest(joined, a.flush())), expected, `cut=${cut}`);
  }

  // Per xterm/VT semantics an ESC inside an OSC aborts the string: a following CSI is real SGR
  // (verified against real xterm, which paints 48;2;4;71;0 there).
  assert.equal(
    dec.decode(run(enc.encode("\x1b]0;title" + sgr + "x"))),
    "\x1b]0;title" + mapped + "x",
  );

  // Large base64-like APC stream with no ESC passes byte-identical in chunks without payload buffering.
  const big = "\x1b_G" + "QUJDREVGRw".repeat(16384) + "\x1b\\" + sgr;
  const bigBytes = enc.encode(big);
  const a = new LightSgrAdapter(true);
  const chunks: Uint8Array[] = [];
  for (let off = 0; off < bigBytes.length; off += 4096)
    chunks.push(a.push(bigBytes.subarray(off, Math.min(bigBytes.length, off + 4096))));
  chunks.push(a.flush());
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const joined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    joined.set(c, off);
    off += c.length;
  }
  assert.equal(dec.decode(joined), big.replace(sgr, mapped));
});

function concatForTest(a: Uint8Array, b: Uint8Array) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

test("LightSgrAdapter output lands in real xterm cells with light backgrounds", async () => {
  const term = new xterm.Terminal({
    allowProposedApi: true,
    cols: 40,
    rows: 3,
    logLevel: "off",
    theme: { background: "#e4e8ee", foreground: "#1f2328" },
  });
  try {
    const adapter = new LightSgrAdapter(true);
    const raw = new TextEncoder().encode(
      "\x1b[48;2;4;71;0m+ ok\x1b[0m\r\n\x1b[48;2;92;2;0m- no\x1b[0m",
    );
    await write(term, adapter.push(raw));
    const c0 = term.buffer.active.getLine(0)!.getCell(0)!;
    const c1 = term.buffer.active.getLine(1)!.getCell(0)!;
    assert.equal(c0.isBgRGB(), true);
    assert.equal(c1.isBgRGB(), true);
    assert.equal(c0.getBgColor(), (210 << 16) | (251 << 8) | 208);
    assert.equal(c1.getBgColor(), (251 << 16) | (209 << 8) | 208);
  } finally {
    term.dispose();
  }
});

test("LightSgrAdapter handles adjacent ESC sequences and composes cleanly with KittyFramer", () => {
  const dec = new TextDecoder(),
    enc = new TextEncoder();
  // ESC ESC [ ... m: first ESC is cancelled, second starts a real SGR — must still be adapted.
  assert.equal(
    dec.decode(new LightSgrAdapter(true).push(enc.encode("\x1b\x1b[48;2;4;71;0mA"))),
    "\x1b\x1b[48;2;210;251;208mA",
  );

  // Feed an interleaved Kitty APC image + SGR + text stream in 1-byte chunks through
  // LightSgrAdapter and then KittyFramer; graphics commands and text must both survive intact.
  const apc1 = "\x1b_Ga=T,f=24,t=d,s=1,v=1;" + "QUJD".repeat(30) + "\x1b\\";
  const apc2 = "\x1b_Gm=1;" + "REVG".repeat(20) + "\x1b\\";
  const sgr = "\x1b[48;2;4;71;0m",
    mapped = "\x1b[48;2;210;251;208m";
  const input = "pre" + apc1 + sgr + "mid" + apc2 + "post\x1b[0m";
  const expectedLiteral = input.replace(apc1, "").replace(apc2, "").replace(sgr, mapped);

  for (const step of [1, 2, 3, 5, 17]) {
    const adapter = new LightSgrAdapter(true);
    const framer = new KittyFramer();
    const bytes = enc.encode(input);
    const literals: Uint8Array[] = [];
    const graphics: string[] = [];
    let litLen = 0;
    for (let off = 0; off < bytes.length; off += step) {
      for (const f of framer.feed(
        adapter.push(bytes.subarray(off, Math.min(bytes.length, off + step))),
      )) {
        if (f instanceof Uint8Array) {
          literals.push(f);
          litLen += f.length;
        } else graphics.push(f.graphics);
      }
    }
    for (const f of framer.feed(adapter.flush())) {
      if (f instanceof Uint8Array) {
        literals.push(f);
        litLen += f.length;
      } else graphics.push(f.graphics);
    }
    const lit = new Uint8Array(litLen);
    let pos = 0;
    for (const l of literals) {
      lit.set(l, pos);
      pos += l.length;
    }
    assert.equal(dec.decode(lit), expectedLiteral, `literal stream mismatch at step=${step}`);
    assert.equal(
      graphics.join(""),
      apc1.replace("\x1b_G", "").replace("\x1b\\", "") +
        apc2.replace("\x1b_G", "").replace("\x1b\\", ""),
      `kitty payload mismatch at step=${step}`,
    );
  }
});

test("LightSgrAdapter stays in sync across aborted CSIs and embedded control bytes", async () => {
  const dec = new TextDecoder(),
    enc = new TextEncoder();
  const sgr = "\x1b[48;2;4;71;0m",
    mapped = "\x1b[48;2;210;251;208m";
  // Verified against real xterm: incomplete CSI aborted by ESC/CAN/SUB, plus C0/DEL bytes
  // inside CSI that execute/ignore without terminating the CSI.
  const cases: Array<[string, string]> = [
    ["\x1b[\x1b[", sgr + "A"],
    ["\x1b[48;2;9;\x1b[", sgr + "B"],
    ["\x1b[48;2;9;\x18\x1b[", sgr + "C"],
    ["\x1b[48;2;9;\x1a\x1b[", sgr + "D"],
    ["\x1b[48;2;4;\x0771;0m", sgr + "E"],
    ["\x1b[48;2;4;\x0d71;0m", sgr + "F"],
    ["\x1b[48;2;4;\x7f71;0m", sgr + "G"],
  ];
  for (const [prefix, tail] of cases) {
    const input = prefix + tail;
    const expected = input.replace(sgr, mapped);
    const bytes = enc.encode(input);
    for (let cut = 0; cut <= bytes.length; cut++) {
      const a = new LightSgrAdapter(true);
      const out = dec.decode(
        concatForTest(
          concatForTest(a.push(bytes.subarray(0, cut)), a.push(bytes.subarray(cut))),
          a.flush(),
        ),
      );
      assert.equal(out, expected, `prefix=${JSON.stringify(prefix)} cut=${cut}`);
    }
    // Real xterm must land the trailing SGR on a light pastel cell.
    const term = new xterm.Terminal({
      allowProposedApi: true,
      cols: 40,
      rows: 3,
      logLevel: "off",
      theme: { background: "#e4e8ee", foreground: "#1f2328" },
    });
    try {
      const a = new LightSgrAdapter(true);
      for (let off = 0; off < bytes.length; off += 2)
        await write(term, a.push(bytes.subarray(off, off + 2)));
      await write(term, a.flush());
      const line = term.buffer.active.getLine(0)!;
      let found = false;
      for (let x = 0; x < line.length; x++) {
        const c = line.getCell(x)!;
        if (c.getChars() && c.getChars() === tail[tail.length - 1]) {
          assert.equal(c.getBgColor(), (210 << 16) | (251 << 8) | 208);
          found = true;
        }
      }
      assert.ok(found, `cell not found for prefix=${JSON.stringify(prefix)}`);
    } finally {
      term.dispose();
    }
  }
});

test("LightSgrAdapter handles large ST-terminated OSC streams in linear time", () => {
  // Regression guard: searching to EOF for BEL per OSC was O(N^2) on hyperlink-heavy
  // output (multi-megabyte replay froze the main thread for seconds).
  const enc = new TextEncoder(),
    line = "\x1b]8;;https://example.test/src/file.ts\x1b\\src/file.ts\x1b]8;;\x1b\\\r\n";
  const reps = 32000;
  const bytes = enc.encode(line.repeat(reps));
  assert.ok(bytes.length > 1_500_000);
  const a = new LightSgrAdapter(true);
  const started = Date.now();
  const out = a.push(bytes);
  const tail = a.flush();
  assert.equal(tail.byteLength, 0);
  // Nothing dark-truecolor in pure OSC links: returned zero-copy unchanged.
  assert.equal(out, bytes);
  assert.ok(
    Date.now() - started < 2000,
    "OSC-heavy stream must be processed linearly, well under the O(N^2) budget",
  );
});
