import type { IBuffer, Terminal } from "@xterm/xterm";
// In xterm 6 the SGR 59 sentinel (-1) is masked to the same value as RGB
// white. Remember explicit white on the immutable extension, not on the pane.
const WHITE = 0x3ffffff;
const explicitWhite = new WeakSet<object>();
function placementColor(ext?: { underlineColor: number }) {
  const raw = ext?.underlineColor;
  if (!ext || raw === undefined || (raw === WHITE && !explicitWhite.has(ext))) return 0;
  return raw & ((raw & 0x3000000) === 0x3000000 ? 0xffffff : 0xff);
}

/** xterm 6 only persists extended attributes when an underline or URL is
 * active. Retain the placement ID at the point xterm applies SGR 58, after
 * preceding resets and without guessing which numeric parameters are colors.
 * Scope this compatibility hook to this viewer, never the shared prototype. */
export function retainKittyPlacementColors(term: Terminal) {
  type Attr = { bg: number; extended: { underlineColor: number } };
  type Input = {
    _extractColor(params: { params: Int32Array }, pos: number, attr: Attr): number;
    _processUnderline(style: number, attr: Attr): void;
  };
  const handler = (term as unknown as { _core?: { _inputHandler?: Input } })._core?._inputHandler;
  const extract = handler?._extractColor;
  const underline = handler?._processUnderline;
  if (!handler || !extract || !underline) return { dispose() {} };
  const apply: Input["_extractColor"] = function (params, pos, attr) {
    const advance = extract.call(handler, params, pos, attr);
    if (params.params[pos] === 58 && attr.extended.underlineColor & 0x3000000) {
      if (attr.extended.underlineColor === WHITE) explicitWhite.add(attr.extended);
      attr.bg |= 0x10000000; // BgFlags.HAS_EXTENDED
    }
    return advance;
  };
  // SGR 24 removes the underline style without resetting its color.
  const style: Input["_processUnderline"] = (value, attr) => {
    const id = placementColor(attr.extended);
    underline.call(handler, value, attr);
    if (id) {
      if (id === 0xffffff) explicitWhite.add(attr.extended);
      attr.bg |= 0x10000000;
    }
  };
  handler._processUnderline = style;
  handler._extractColor = apply;
  return {
    dispose() {
      if (handler._processUnderline === style) handler._processUnderline = underline;
      if (handler._extractColor === apply) handler._extractColor = extract;
    },
  };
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
      const placement = ex.hasExtendedAttrs?.() ? placementColor(ex.extended) : 0,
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
export function paletteColor(
  n: number,
  rgb: boolean,
  base: string,
  ansi?: readonly { css: string }[],
) {
  if (n < 0) return base;
  if (rgb) return "#" + n.toString(16).padStart(6, "0");
  return ansi?.[n]?.css ?? base;
}
