import { test } from "vitest";
import assert from "node:assert/strict";
import {
  contrastRatio,
  softenFill,
  terminalTheme,
} from "../src/frontend/surface/terminal-colors.ts";
import { colorLuminance } from "../src/frontend/surface/terminal-tools.ts";
import { KittyFramer } from "../src/frontend/surface/kitty-graphics.ts";
import { paletteColor } from "../src/frontend/surface/kitty-grid.ts";

test("automatic contrast follows surface polarity and manual values take precedence", () => {
  assert.equal(contrastRatio(true), 4.5);
  assert.equal(contrastRatio(false), 1);
  for (const light of [true, false])
    for (const ratio of [1, 2.2, 7, 21]) assert.equal(contrastRatio(light, ratio), ratio);
});

test("ANSI black and white are distinguishable even for cells excluded from text contrast", () => {
  for (const preset of ["paper-light", "soft-dark", "warm-dark"] as const) {
    const theme = terminalTheme({} as HTMLElement, preset);
    const black = colorLuminance(theme.black),
      white = colorLuminance(theme.white),
      bright = colorLuminance(theme.brightWhite);
    assert.ok(black < white && white < bright && (white + 0.05) / (black + 0.05) > 4.5);
    assert.equal(paletteColor(-1, false, theme.background), theme.background);
    assert.equal(
      paletteColor(1, false, theme.background, [{ css: theme.black }, { css: theme.red }]),
      theme.red,
    );
    assert.equal(paletteColor(0x010203, true, theme.background), "#010203");
  }
});

test("optional light fills preserve dark shade order and exclude graph cells and strong accents", () => {
  const tint = (bg: number, c = 65) => softenFill(bg, 0xeceae3, c);
  assert.ok(tint(0x141414) > 0x141414 && tint(0x141414) < tint(0x525252));
  for (let v = 12; v < 100; v++) assert.ok(tint(v * 0x010101) < tint((v + 1) * 0x010101));
  for (const rgb of [0x000000, 0x040405, 0x004400, 0x800080, 0xff0011, 0xffffff])
    assert.equal(tint(rgb), rgb);
  for (const c of [0x4e00, 0x20000, 0x2f8fe, 0x31350])
    assert.equal(tint(0x323232, c), tint(0x323232));
  for (const c of [0x2501, 0x2580, 0x259f, 0x2801, 0xe0b0, 0x1f4bb, 0x1fb00, 0xf0001, 0x10eeee])
    assert.equal(tint(0x323232, c), 0x323232);
});

test("the VT byte path preserves padded, mixed and oversized SGR exactly at every split", () => {
  for (const sgr of [
    "038;2;48;2;4;23;22",
    "38;02;48;2;4;23;22",
    "38;05;48;2;4;27;22",
    "048;2;4;71;0",
    "48:2::4:71:0",
    "0;38:2::3:4:5;48;2;40;41;42;58;5;13",
    "48;2;4;71;0;" + "0".repeat(260) + "1",
  ]) {
    const bytes = Buffer.from("\x1b[" + sgr + "mX");
    for (let cut = 0; cut <= bytes.length; cut++) {
      const framer = new KittyFramer();
      const frames = [...framer.feed(bytes.subarray(0, cut)), ...framer.feed(bytes.subarray(cut))];
      assert.ok(frames.every((f) => f instanceof Uint8Array));
      assert.ok(Buffer.concat(frames).equals(bytes));
    }
  }
  const burst = Buffer.from("\x1b[38;2;1;2;3;48;2;4;71;0mX".repeat(10000));
  const frames = new KittyFramer().feed(burst);
  assert.equal(frames.length, 1);
  assert.ok(frames[0] instanceof Uint8Array && frames[0].buffer === burst.buffer);
});
