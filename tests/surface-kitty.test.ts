import { test } from "vitest";
import assert from "node:assert/strict";
import xterm from "@xterm/xterm";
import type { Terminal } from "@xterm/xterm";
import { kittyMode, kittyKey, kittyStroke } from "../src/frontend/surface/kitty-keys.ts";
import { KittyFramer, KittyImages } from "../src/frontend/surface/kitty-graphics.ts";
import {
  diacriticIndex,
  placeholderRuns,
  gridSlice,
  retainKittyPlacementColors,
} from "../src/frontend/surface/kitty-grid.ts";
const write = (t: Terminal, b: string) => new Promise<void>((r) => t.write(b, r));
const open = () => new xterm.Terminal({ allowProposedApi: true, cols: 20, rows: 4 });
test("Kitty keyboard flag stack/query on real VT, separate normal and alternate screens", async () => {
  const t = open(),
    replies: string[] = [];
  const mode = kittyMode(t, (s) => replies.push(s));
  try {
    await write(t, "\x1b[>1u\x1b[?u\x1b[>8u\x1b[=2;2u\x1b[?u");
    assert.deepEqual(replies, ["\x1b[?1u", "\x1b[?10u"]);
    await write(t, "\x1b[<u\x1b[?1049h\x1b[?u\x1b[>3u\x1b[?1049l\x1b[?u");
    assert.deepEqual(replies.slice(-2), ["\x1b[?0u", "\x1b[?1u"]);
    await write(t, "\x1b[<99u");
    assert.equal(mode.flags(), 0);
  } finally {
    mode.dispose();
    t.dispose();
  }
});
test("enhanced keyboard disambiguates modified keys, negotiated release, alternate key and text; IME stays native", () => {
  assert.equal(kittyKey(1, { key: "Escape" }), "\x1b[27u");
  assert.equal(kittyKey(1, { key: "Enter" }), undefined);
  assert.equal(kittyStroke(1, "ctrl-i"), "\x1b[105;5u");
  assert.equal(kittyStroke(1, "ctrl-enter"), "\x1b[13;5u");
  assert.equal(kittyKey(3, { key: "ArrowUp", ctrlKey: true, type: "keyup" }), "\x1b[1;5:3A");
  assert.equal(kittyKey(1, { key: "ArrowUp", type: "keyup" }), undefined);
  assert.equal(kittyKey(31, { key: "A", code: "KeyA", shiftKey: true }), "\x1b[97:65;2;65u");
  assert.equal(kittyKey(31, { key: "Process" }), undefined);
  assert.equal(kittyKey(0, { key: "Escape" }), undefined);
});
test("APC parser is fragmentation invariant, preserves other VT bytes, cancels unterminated images safely", () => {
  const data = Buffer.from("文\x1b[2J\x1b_Xx\x1b\\\x1b_Ga=T,i=9;Yg==\x1b\\🚗\x1b_Gbroken\x18x");
  for (let chunk = 1; chunk <= data.length; chunk++) {
    const f = new KittyFramer(),
      bytes: Uint8Array[] = [],
      commands: string[] = [];
    for (let i = 0; i < data.length; i += chunk)
      for (const v of f.feed(data.subarray(i, i + chunk))) {
        if (v instanceof Uint8Array) bytes.push(v);
        else if ("graphics" in v) commands.push(v.graphics);
      }
    assert.deepEqual(commands, ["a=T,i=9;Yg=="]);
    assert.equal(Buffer.concat(bytes).toString(), "文\x1b[2J\x1b_Xx\x1b\\\x1b_\x1b\\🚗\x1b_\x18x");
  }
});
test("protocol validates/chunks/places/deletes inline images; local file/shared memory access is refused", async () => {
  const t = open(),
    replies: string[] = [];
  let decoded = 0,
    closed = 0;
  const model = new KittyImages(
    t,
    (s) => replies.push(s),
    async (bytes, format, width, height) => {
      decoded++;
      assert.equal(format, 24);
      assert.deepEqual([...bytes], [255, 0, 0]);
      return {
        width,
        height,
        source: {} as ImageBitmap,
        close() {
          closed++;
        },
      };
    },
  );
  try {
    await model.command("a=T,i=7,p=8,f=24,s=1,v=1,c=1,r=1,m=1;/w", 8, 16);
    assert.equal(replies.length, 0);
    await model.command("m=0;AA", 8, 16);
    assert.equal(decoded, 1);
    assert.equal(replies[0], "\x1b_Gi=7,p=8;OK\x1b\\");
    assert.equal(model.placements[0].marker?.line, 0);
    await model.command("a=p,i=7,p=1,U=1,c=2,r=3", 8, 16);
    assert.equal(model.placements[1].virtual, true);
    assert.equal(model.placements[1].cols, 2);
    await model.command("a=q,t=f,i=5;L3RtcC94", 8, 16);
    assert.match(replies.at(-1)!, /ENOTSUP/);
    await model.command("a=q,t=s,i=6;Zm9v", 8, 16);
    assert.match(replies.at(-1)!, /ENOTSUP/);
    assert.equal(decoded, 1);
    await model.command("a=d,d=I,i=7", 8, 16);
    assert.equal(model.placements.length, 0);
    assert.equal(model.images.size, 0);
    assert.equal(closed, 1);
    await model.command("a=T,i=6,f=32,s=9000,v=2;AA==", 8, 16);
    assert.match(replies.at(-1)!, /E2BIG/);
  } finally {
    model.dispose();
    t.dispose();
  }
});
test("real xterm cell placeholders preserve partial runs, inherited columns, raw RGB image ID and scrollback", async () => {
  const t = open();
  try {
    await write(t, "\x1b[38;5;7m\u{10eeee}\u030e\u0310\u{10eeee}  \u{10eeee}\u030e\u033f");
    const runs = placeholderRuns(t.buffer.active, t.cols, t.rows);
    assert.equal(runs.length, 2);
    assert.deepEqual(gridSlice(runs[0], 8, 4, 8, 4, 8, 8), [3, 2, 2, 1, 0, 0, 16, 8]);
    assert.deepEqual(gridSlice(runs[1], 8, 4, 8, 4, 8, 8), [7, 2, 1, 1, 32, 0, 8, 8]);
    retainKittyPlacementColors(t);
    await write(t, "\r\n\x1b[38;2;2;3;4;58;2;5;6;7m\u{10eeee}\u030d\u030e\u030d\r\n\r\n\r\n");
    const next = placeholderRuns(t.buffer.active, t.cols, t.rows);
    assert.equal(next.length, 1);
    assert.equal(next[0].image, 0x01020304);
    assert.equal(next[0].placement, 0x050607);
    assert.equal(next[0].y, 0);
    assert.equal(diacriticIndex(0x1d244), 296);
    assert.equal(diacriticIndex(0x301), undefined);
  } finally {
    t.dispose();
  }
});

test("SGR placement follows xterm parsing order across resets, padded modes and subparameters", async () => {
  const t = open(),
    sub = retainKittyPlacementColors(t);
  try {
    for (const [sgr, want] of [
      ["0;38;2;2;3;4;58;2;5;6;7", 0x050607],
      ["0;38;2;2;3;4;058;02;5;6;7", 0x050607],
      ["0;38:2::2:3:4;58:2::5:6:7", 0x050607],
      ["0;38;2;2;3;4;58;2;5;6;7;59", 0],
      ["0;58;2;5;6;7;0;38;5;58", 0],
      ["0;38;5;7;58;5;58", 58],
      ["0;58;2;5;6;7;24", 0x050607],
      ["0;4;58;2;5;6;7;59", 0],
      ["0;58;2;255;255;255;4;24", 0xffffff],
      ["0;58;2;5;6;7;58;5;4", 4],
    ] as const) {
      await write(t, "\x1b[H\x1b[" + sgr + "m\u{10eeee}");
      const run = placeholderRuns(t.buffer.active, t.cols, t.rows)[0]!;
      assert.equal(run.placement, want);
    }
    await write(t, "\x1b[H\x1b[0;38;2;1;58;3mX");
    const c = t.buffer.active.getLine(0)!.getCell(0)! as unknown as { hasExtendedAttrs(): number };
    assert.equal(!!c.hasExtendedAttrs(), false);
  } finally {
    sub.dispose();
    t.dispose();
  }
});
test("Kitty command interruptions cancel stale multipart data without consuming a deletion or replacement", async () => {
  const t = open(),
    model = new KittyImages(
      t,
      () => {},
      async (_bytes, _format, width, height) => ({
        width,
        height,
        source: {} as ImageBitmap,
        close() {},
      }),
    );
  const command = (s: string) => model.command(s, 8, 16);
  try {
    await command("a=t,i=1,f=24,s=1,v=1;AAAA");
    await command("a=t,i=2,f=24,s=1,v=1,m=1;AA");
    await command("a=d,d=I,i=1");
    assert.equal(model.images.size, 0);
    await command("a=t,i=3,f=24,s=1,v=1,m=1;AA");
    await command("a=t,i=4,f=24,s=1,v=1;AAAA");
    assert.deepEqual([...model.images.keys()], [4]);
  } finally {
    model.dispose();
    t.dispose();
  }
});

test("consuming Kitty payloads preserves VT parser boundaries across all transport splits", async () => {
  for (const prefix of ["\x1b[31", "\x1b]2;title", "\x1bPq"]) {
    const payload = Buffer.from(prefix + "\x1b_Ga=d\x1b\\mX");
    const state = async (bytes: Buffer) => {
      const t = open();
      try {
        await write(t, bytes.toString());
        const buf = t.buffer.active;
        return [buf.cursorX, buf.getLine(0)!.getCell(0)!.getFgColor()];
      } finally {
        t.dispose();
      }
    };
    const want = await state(payload);
    for (let cut = 0; cut <= payload.length; cut++) {
      const f = new KittyFramer();
      const frames = [...f.feed(payload.subarray(0, cut)), ...f.feed(payload.subarray(cut))];
      assert.deepEqual(
        await state(Buffer.concat(frames.filter((v): v is Uint8Array => v instanceof Uint8Array))),
        want,
      );
    }
  }
});
