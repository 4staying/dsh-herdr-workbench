import type { IBuffer, Terminal } from "@xterm/xterm";
/** xterm 6 does not retain SGR 58 on a cell unless it is actually
 * underlined. The Kitty image ID lives in that color even with no underline.
 * Set only the persistence bit for such SGRs; the normal parser still handles
 * all colors/styles. Do not patch a global prototype or change the glyph. */
export function retainKittyPlacementColors(term: Terminal) {
  const inputHandler = (
    term as unknown as { _core?: { _inputHandler?: { getAttrData(): { bg: number } } } }
  )._core?._inputHandler;
  return term.parser.registerCsiHandler({ final: "m" }, (params) => {
    const len = params.length;
    if (!len || !inputHandler) return false;
    for (let i = 0; i < len; i++) {
      const p = params[i];
      if (p === 58 || (Array.isArray(p) && p[0] === 58)) {
        inputHandler.getAttrData().bg |= 0x10000000;
        break;
      }
    }
    return false;
  });
}
// Unicode 6.0 wire identifiers, not a dynamic Unicode category. Protocol table:
// https://raw.githubusercontent.com/kovidgoyal/kitty/master/gen/rowcolumn-diacritics.txt
const ranges = `0305 030d-030e 0310 0312 033d-033f 0346 034a-034c 0350-0352 0357 035b 0363-036f 0483-0487 0592-0595 0597-0599 059c-05a1 05a8-05a9 05ab-05ac 05af 05c4 0610-0617 0657-065b 065d-065e 06d6-06dc 06df-06e2 06e4 06e7-06e8 06eb-06ec 0730 0732-0733 0735-0736 073a 073d 073f-0741 0743 0745 0747 0749-074a 07eb-07f1 07f3 0816-0819 081b-0823 0825-0827 0829-082d 0951 0953-0954 0f82-0f83 0f86-0f87 135d-135f 17dd 193a 1a17 1a75-1a7c 1b6b 1b6d-1b73 1cd0-1cd2 1cda-1cdb 1ce0 1dc0-1dc1 1dc3-1dc9 1dcb-1dcc 1dd1-1de6 1dfe 20d0-20d1 20d4-20d7 20db-20dc 20e1 20e7 20e9 20f0 2cef-2cf1 2de0-2dff a66f a67c-a67d a6f0-a6f1 a8e0-a8f1 aab0 aab2-aab3 aab7-aab8 aabe-aabf aac1 fe20-fe26 10a0f 10a38 1d185-1d189 1d1aa-1d1ad 1d242-1d244`;
const marks = new Map<number, number>();
for (const range of ranges.split(" ")) {
  const [a, b] = range.split("-").map((x) => parseInt(x, 16));
  for (let n = a; n <= (b ?? a); n++) marks.set(n, marks.size);
}
export const diacriticIndex = (code: number) => marks.get(code);
export interface PlaceholderRun {
  x: number;
  y: number;
  row: number;
  col: number;
  image: number;
  placement: number;
  width: number;
  background: number;
  rgb: boolean;
}
/** Read source colors from the VT's cells, never the contrast-adjusted pixels.
 * A missing diacritic inherits the previous cell only within a contiguous run. */
export function placeholderRuns(buf: IBuffer, cols: number, rows: number): PlaceholderRun[] {
  const runs: PlaceholderRun[] = [],
    cell = buf.getNullCell();
  for (let y = 0; y < rows; y++) {
    const line = buf.getLine(buf.viewportY + y);
    if (!line) continue;
    let prev: PlaceholderRun | undefined;
    for (let x = 0; x < cols; x++) {
      const c = line.getCell(x, cell);
      if (!c) {
        prev = undefined;
        continue;
      }
      const chars = c.getChars();
      if (chars.codePointAt(0) !== 0x10eeee) {
        prev = undefined;
        continue;
      }
      const points = [...chars.slice(2)].slice(0, 3).map((v) => diacriticIndex(v.codePointAt(0)!));
      const row = points[0],
        col = points[1],
        high = points[2],
        low = Math.max(0, c.getFgColor());
      // xterm 6.0.0 exposes the raw SGR 58 color here; otherwise defaults to zero.
      const ex = c as typeof c & {
        extended?: { underlineColor: number };
        hasExtendedAttrs?(): number;
      };
      const raw = ex.hasExtendedAttrs?.() ? ex.extended?.underlineColor : undefined;
      const placement = raw !== undefined && raw >= 0 ? raw & 0xffffff : 0,
        bg = c.getBgColor(),
        rgb = c.isBgRGB();
      if (
        prev &&
        (prev.image & 0xffffff) === low &&
        (high === undefined || high === Math.floor(prev.image / 0x1000000)) &&
        prev.placement === placement &&
        (col === undefined || col === prev.col + prev.width) &&
        (row === undefined || prev.row === row) &&
        prev.background === bg &&
        prev.rgb === rgb
      )
        prev.width++;
      else {
        prev = {
          x,
          y,
          row: row ?? 0,
          col: col ?? 0,
          width: 1,
          image: low + ((high ?? 0) & 255) * 0x1000000,
          placement,
          background: bg,
          rgb,
        };
        runs.push(prev);
      }
    }
  }
  return runs;
}
/** Center the image in the virtual grid preserving aspect. Calculate source and
 * dest slices from shared cell edges, so partial/scrolled rows align. */
export function gridSlice(
  run: PlaceholderRun,
  iw: number,
  ih: number,
  cols: number,
  rows: number,
  cw: number,
  ch: number,
) {
  cols = cols || Math.ceil(iw / cw);
  rows = rows || Math.ceil(ih / ch);
  if (run.col >= cols || run.row >= rows) return;
  const scale = Math.min((cols * cw) / iw, (rows * ch) / ih),
    left = (cols * cw - iw * scale) / 2,
    top = (rows * ch - ih * scale) / 2;
  const x0 = Math.max(run.col * cw, left),
    x1 = Math.min((run.col + run.width) * cw, left + iw * scale),
    y0 = Math.max(run.row * ch, top),
    y1 = Math.min((run.row + 1) * ch, top + ih * scale);
  if (x1 <= x0 || y1 <= y0) return;
  return [
    (x0 - left) / scale,
    (y0 - top) / scale,
    (x1 - x0) / scale,
    (y1 - y0) / scale,
    (run.x - run.col) * cw + x0,
    (run.y - run.row) * ch + y0,
    x1 - x0,
    y1 - y0,
  ] as const;
}
export function paletteColor(n: number, rgb: boolean, base: string) {
  if (n < 0) return base;
  if (rgb) return "#" + n.toString(16).padStart(6, "0");
  if (n < 16)
    return [
      "#2e3436",
      "#cc0000",
      "#4e9a06",
      "#c4a000",
      "#3465a4",
      "#75507b",
      "#06989a",
      "#d3d7cf",
      "#555753",
      "#ef2929",
      "#8ae234",
      "#fce94f",
      "#729fcf",
      "#ad7fa8",
      "#34e2e2",
      "#eeeeec",
    ][n];
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const v = n - 16,
    r = [0, 95, 135, 175, 215, 255];
  return `rgb(${r[Math.floor(v / 36)]},${r[Math.floor(v / 6) % 6]},${r[v % 6]})`;
}
