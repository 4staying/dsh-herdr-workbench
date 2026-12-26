import type { IBuffer, Terminal } from "@xterm/xterm";

export function quotePaths(paths: readonly string[], address: string, windows: boolean) {
  if (!paths.length) throw Error("No files received.");
  const ps = windows && !address.includes("/");
  return (
    paths
      .map((p) => {
        if (!p || /[\u0000-\u001f\u007f-\u009f]/u.test(p))
          throw Error("A path contains control characters; nothing was pasted.");
        if ((ps ? /^[a-zA-Z0-9/._+=:@%~-]+$/ : /^[a-zA-Z0-9/._+=:@%~,\-]+$/).test(p)) return p;
        return `'${p.replace(/'/g, ps ? "''" : "'\\''")}'`;
      })
      .join(" ") + " "
  );
}
export function resolveAddress(token: string, source: string, live: ReadonlySet<string>) {
  const slash = source.indexOf("/");
  const address =
    slash === -1 || token.includes("/") ? token : `${source.slice(0, slash)}/${token}`;
  return live.has(address) ? address : undefined;
}
const URL_PROTOCOLS = new Set([
  "https:",
  "http:",
  "mailto:",
  "ftp:",
  "tel:",
  "ssh:",
  "git:",
  "ipfs:",
  "ipns:",
  "gemini:",
  "gopher:",
  "news:",
  "magnet:",
  "vscode:",
  "cursor:",
]);
const URL_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const LINK_TOKEN_RE = /(?:[a-z][a-z0-9+.-]+:(?:\/\/)?[^\s<>"'`]+|(?:[\p{L}\p{N}~_$@./-])+)/giu;
const LINK_PATH_RE = /^(?:file:\/\/|\.\.?\/|~\/|\/(?!\/)|\$\w+\/)/;
// Scan only the suffix. A greedy unanchored punctuation regex repeatedly
// rescans long runs when they are followed by an ordinary URL character.
function trimLinkToken(token: string) {
  let end = token.length;
  while (end && ".,;:!?".includes(token[end - 1]!)) end--;
  if (end && ")]".includes(token[end - 1]!)) {
    let parens = 0,
      brackets = 0;
    for (let i = 0; i < end; i++) {
      if (token[i] === ")") parens++;
      else if (token[i] === "(") parens--;
      else if (token[i] === "]") brackets++;
      else if (token[i] === "[") brackets--;
    }
    while (end) {
      if (token[end - 1] === ")" && parens > 0) parens--;
      else if (token[end - 1] === "]" && brackets > 0) brackets--;
      else break;
      end--;
    }
  }
  return token.slice(0, end);
}
export function externalUrl(s: string) {
  const colon = s.indexOf(":");
  if (colon <= 0 || URL_CONTROL_RE.test(s)) return undefined;
  if (!URL_PROTOCOLS.has(s.slice(0, colon + 1).toLowerCase())) return undefined;
  try {
    const u = new URL(s);
    return URL_PROTOCOLS.has(u.protocol) ? u.href : undefined;
  } catch {
    return undefined;
  }
}
export type SurfaceLink = {
  kind: "address" | "url" | "path";
  value: string;
  start: number;
  end: number;
};
export function terminalLinks(
  text: string,
  source: string,
  live: ReadonlySet<string>,
  paths = false,
): SurfaceLink[] {
  const out: SurfaceLink[] = [];
  // Consume the entire token, so t7 inside /tmp/t7 or a URL never resolves as an agent.
  for (const m of text.matchAll(LINK_TOKEN_RE)) {
    const raw = trimLinkToken(m[0]);
    const value = raw.replace(/^\.+(?=[\p{L}\p{N}_])/u, ""),
      start = m.index! + raw.length - value.length;
    const url = externalUrl(raw),
      address = resolveAddress(value, source, live);
    if (url) out.push({ kind: "url", value: url, start: m.index!, end: m.index! + raw.length });
    else if (address)
      out.push({ kind: "address", value: address, start, end: start + value.length });
    else if (paths && LINK_PATH_RE.test(raw))
      out.push({ kind: "path", value: raw, start: m.index!, end: m.index! + raw.length });
  }
  return out;
}
/** xterm ranges use 1-based *cells*, not JS string indices. A wrapped URL,
 * a wide CJK character, an emoji or a combining mark may span many code units. */
export function logicalLine(buffer: IBuffer, lineNumber: number, cols: number) {
  let first = lineNumber - 1,
    last = first;
  while (first > 0 && buffer.getLine(first)?.isWrapped && last - first < 256) first--;
  while (last + 1 < buffer.length && buffer.getLine(last + 1)?.isWrapped && last - first < 256)
    last++;
  let text = "";
  const starts: { x: number; y: number }[] = [],
    ends: { x: number; y: number }[] = [];
  const reusable = buffer.getNullCell();
  for (let y = first; y <= last; y++) {
    const l = buffer.getLine(y);
    if (!l) break;
    for (let x = 0; x < Math.min(l.length, cols); x++) {
      const c = l.getCell(x, reusable),
        w = c?.getWidth();
      if (!c || !w) continue;
      const s = c.getChars() || " ";
      text += s;
      for (let i = 0; i < s.length; i++) {
        starts.push({ x: x + 1, y: y + 1 });
        ends.push({ x: x + w, y: y + 1 });
      }
    }
  }
  return { text, starts, ends };
}
/** SearchAddon normally commandeers the copy selection. Give it an isolated
 * virtual range while forwarding buffer, decorations and scroll to the real VT. */
export function searchView(term: Terminal): Terminal {
  let pos: ReturnType<Terminal["getSelectionPosition"]>;
  return new Proxy(term, {
    get(target, key) {
      if (key === "select")
        return (x: number, y: number, n: number) => {
          const end = x + n;
          pos = {
            start: { x, y },
            end: { x: end % target.cols, y: y + Math.floor(end / target.cols) },
          };
        };
      if (key === "clearSelection")
        return () => {
          pos = undefined;
        };
      if (key === "getSelectionPosition") return () => pos;
      if (key === "hasSelection") return () => !!pos;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
export interface CellPoint {
  row: number;
  col: number;
}
export function cellPoint(raw: unknown): raw is CellPoint {
  if (!raw || typeof raw !== "object") return false;
  const p = raw as CellPoint;
  return Number.isSafeInteger(p.row) && Number.isSafeInteger(p.col) && p.row >= 0 && p.col >= 0;
}
/** xterm records the user-input bit internally before onData (6.0.0). Its public
 * onData intentionally drops the bit. Never guess based on typed escape bytes. */
export function listenInput(term: Terminal, fn: (data: string, automatic: boolean) => void) {
  type Core = {
    _core?: { coreService?: { onUserInput?: (cb: () => void) => { dispose(): void } } };
  };
  const cs = (term as unknown as Core)._core?.coreService;
  if (!cs?.onUserInput) throw Error("Unsupported xterm input provenance API.");
  let user = false;
  const u = cs.onUserInput(() => {
    user = true;
  });
  const d = term.onData((data) => {
    const automatic = !user;
    user = false;
    fn(data, automatic);
  });
  return {
    dispose() {
      u.dispose();
      d.dispose();
    },
  };
}
export interface SelectionRequest {
  at?: unknown;
  to?: unknown;
  mode?: unknown;
}
/** Resolve terminal.select arguments against a buffer without touching the DOM;
 * rows are absolute buffer rows, counting retained history (0 = oldest line). */
export function selectionPoints(
  buf: { length: number; baseY: number; cursorY: number; cursorX: number },
  cols: number,
  args: SelectionRequest,
  line: (row: number) => { getCell(x: number): { getChars(): string } | undefined } | undefined,
) {
  const clamp = (p: CellPoint) => ({
    row: Math.max(0, Math.min(p.row, buf.length - 1)),
    col: Math.max(0, Math.min(p.col, cols - 1)),
  });
  if (args.at !== undefined && args.at !== "cursor" && !cellPoint(args.at))
    throw Error("Invalid selection anchor.");
  if (args.to !== undefined && !cellPoint(args.to)) throw Error("Invalid selection end.");
  if (args.mode !== undefined && !["cell", "word", "line"].includes(String(args.mode)))
    throw Error("Invalid selection mode.");
  let a = clamp(cellPoint(args.at) ? args.at : { row: buf.baseY + buf.cursorY, col: buf.cursorX }),
    b = clamp(cellPoint(args.to) ? args.to : a);
  if (args.mode === "line") {
    const reversed = a.row > b.row;
    a = { ...a, col: reversed ? cols - 1 : 0 };
    b = { ...b, col: reversed ? 0 : cols - 1 };
  }
  if (args.mode === "word" && args.to === undefined) {
    const row = line(b.row);
    const isWord = (x: number) => /[\p{L}\p{N}_]/u.test(row?.getCell(x)?.getChars() ?? "");
    if (isWord(a.col)) {
      while (a.col > 0 && isWord(a.col - 1)) a.col--;
      while (b.col < cols - 1 && isWord(b.col + 1)) b.col++;
    }
  }
  return { anchor: a, moving: b, follow: args.to !== undefined };
}
export function selectionController(term: Terminal) {
  let anchor: CellPoint | undefined, moving: CellPoint | undefined;
  const clamp = (p: CellPoint) => ({
    row: Math.max(0, Math.min(p.row, term.buffer.active.length - 1)),
    col: Math.max(0, Math.min(p.col, term.cols - 1)),
  });
  const apply = (a: CellPoint, b: CellPoint, follow: boolean) => {
    anchor = clamp(a);
    moving = clamp(b);
    const ai = anchor.row * term.cols + anchor.col,
      bi = moving.row * term.cols + moving.col,
      start = Math.min(ai, bi);
    term.select(start % term.cols, Math.floor(start / term.cols), Math.abs(ai - bi) + 1);
    if (follow) {
      const v = term.buffer.active.viewportY;
      if (moving.row < v) term.scrollToLine(moving.row);
      else if (moving.row >= v + term.rows) term.scrollToLine(moving.row - term.rows + 1);
    }
  };
  return (name: string, args: Record<string, unknown>) => {
    const buf = term.buffer.active;
    if (name === "terminal.clear_selection") {
      term.clearSelection();
      anchor = moving = undefined;
      return true;
    }
    if (name === "terminal.select_all") {
      term.selectAll();
      anchor = moving = undefined;
      return true;
    }
    if (name === "terminal.select") {
      const {
        anchor: a,
        moving: b,
        follow,
      } = selectionPoints(buf, term.cols, args, (row) => buf.getLine(row));
      apply(a, b, follow);
      return true;
    }
    if (name === "terminal.adjust_selection") {
      const range = term.getSelectionPosition();
      if (!range) throw Error("There is no selection.");
      const ai = anchor ? anchor.row * term.cols + anchor.col : -1,
        bi = moving ? moving.row * term.cols + moving.col : -1;
      if (
        Math.min(ai, bi) !== range.start.y * term.cols + range.start.x ||
        Math.max(ai, bi) + 1 !== range.end.y * term.cols + range.end.x
      ) {
        anchor = { row: range.start.y, col: range.start.x };
        const n = Math.max(0, range.end.y * term.cols + range.end.x - 1);
        moving = { row: Math.floor(n / term.cols), col: n % term.cols };
      }
      const p = { ...moving! };
      switch (args.direction) {
        case "up":
          p.row--;
          break;
        case "down":
          p.row++;
          break;
        case "page_up":
          p.row -= term.rows;
          break;
        case "page_down":
          p.row += term.rows;
          break;
        case "line_start":
          p.col = 0;
          break;
        case "line_end":
          p.col = term.cols - 1;
          break;
        case "home":
          p.row = p.col = 0;
          break;
        case "end":
          p.row = buf.length - 1;
          p.col = term.cols - 1;
          break;
        case "left":
          if (p.col > 0) p.col--;
          else if (p.row > 0) {
            p.row--;
            p.col = term.cols - 1;
          }
          break;
        case "right":
          if (p.col < term.cols - 1) p.col++;
          else if (p.row + 1 < buf.length) {
            p.row++;
            p.col = 0;
          }
          break;
        default:
          throw Error("Invalid selection direction.");
      }
      apply(anchor!, p, true);
      return true;
    }
    return false;
  };
}

function byteHex(n: number) {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0");
}

/** Parse CSS #hex, rgb()/rgba(), or CSS Color 4 color(srgb ...) into #rrggbb. */
export function hexOf(value: string | undefined, fallback: string): string {
  const s = (value ?? "").trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(s))
    return (
      "#" +
      [...s.slice(1)]
        .map((c) => c + c)
        .join("")
        .toLowerCase()
    );
  const rgb =
    /^rgba?\(\s*([\d.]+%?)[,\s]+([\d.]+%?)[,\s]+([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(s);
  if (rgb) {
    if (rgb[4] !== undefined && parseFloat(rgb[4]) === 0) return fallback;
    return (
      "#" +
      [rgb[1]!, rgb[2]!, rgb[3]!]
        .map((part) => (part.endsWith("%") ? (parseFloat(part) / 100) * 255 : parseFloat(part)))
        .map(byteHex)
        .join("")
    );
  }
  const srgb =
    /^color\(\s*srgb\s+([\d.eE+-]+%?)\s+([\d.eE+-]+%?)\s+([\d.eE+-]+%?)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i.exec(
      s,
    );
  if (srgb) {
    if (srgb[4] !== undefined && parseFloat(srgb[4]) === 0) return fallback;
    return (
      "#" +
      [srgb[1]!, srgb[2]!, srgb[3]!]
        .map((part) =>
          part.endsWith("%") ? (parseFloat(part) / 100) * 255 : parseFloat(part) * 255,
        )
        .map(byteHex)
        .join("")
    );
  }
  return fallback;
}

export function colorLuminance(hex: string): number {
  const v = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * v[0]! + 0.7152 * v[1]! + 0.0722 * v[2]!;
}
