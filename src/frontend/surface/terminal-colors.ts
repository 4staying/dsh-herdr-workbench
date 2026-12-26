import type { Terminal, IDisposable } from "@xterm/xterm";
import type { SurfaceDisplay, TerminalSettings, WorkbenchTheme } from "./contracts";
import { colorLuminance, hexOf } from "./terminal-tools.ts";

function rgba(hex: string, alpha: number) {
  const n = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgba(${n[0]}, ${n[1]}, ${n[2]}, ${alpha})`;
}
const ANSI_DARK = {
  black: "#2b303b",
  red: "#e06c75",
  green: "#7bc275",
  yellow: "#e0af68",
  blue: "#7aa2f7",
  magenta: "#bb9af7",
  cyan: "#6ec6d4",
  white: "#cfd6e3",
  brightBlack: "#636d83",
  brightRed: "#f08a92",
  brightGreen: "#9ad694",
  brightYellow: "#ecc688",
  brightBlue: "#9bb9fa",
  brightMagenta: "#d0b7fa",
  brightCyan: "#8fd8e3",
  brightWhite: "#e6edf3",
};
const ANSI_WARM_DARK = {
  black: "#322e29",
  red: "#ea6962",
  green: "#a9b665",
  yellow: "#d8a657",
  blue: "#7daea3",
  magenta: "#d3869b",
  cyan: "#89b482",
  white: "#d4c8b4",
  brightBlack: "#7c7265",
  brightRed: "#f2857f",
  brightGreen: "#beca7e",
  brightYellow: "#e5bc77",
  brightBlue: "#9bc4bb",
  brightMagenta: "#e2a2b4",
  brightCyan: "#a3c99c",
  brightWhite: "#efe7d6",
};
const ANSI_LIGHT = {
  black: "#2a2d32",
  red: "#b8322a",
  green: "#257845",
  yellow: "#945a0c",
  blue: "#2c5db5",
  magenta: "#7646b8",
  cyan: "#197074",
  white: "#c2c6cc",
  brightBlack: "#5c6068",
  brightRed: "#cf3f37",
  brightGreen: "#1d6338",
  brightYellow: "#7d4a07",
  brightBlue: "#204c9e",
  brightMagenta: "#6136a1",
  brightCyan: "#135d61",
  brightWhite: "#faf9f5",
};
const PRESET_THEMES = {
  "soft-dark": {
    background: "#181b21",
    foreground: "#e2e8f0",
    cursor: "#7aa2f7",
    cursorAccent: "#181b21",
    selectionBackground: "rgba(122, 162, 247, 0.28)",
    ...ANSI_DARK,
  },
  "warm-dark": {
    background: "#1f1d1a",
    foreground: "#ece4d4",
    cursor: "#d8a657",
    cursorAccent: "#1f1d1a",
    selectionBackground: "rgba(216, 166, 87, 0.28)",
    ...ANSI_WARM_DARK,
  },
  "paper-light": {
    background: "#eceae3",
    foreground: "#1f2328",
    cursor: "#3664c2",
    cursorAccent: "#eceae3",
    selectionBackground: "rgba(54, 100, 194, 0.2)",
    ...ANSI_LIGHT,
  },
} as const;
/** Terminal colours use the selected eye-comfort preset, or follow DSH's theme
 * when set to "follow-dsh". */
export function terminalTheme(el: HTMLElement, preset?: WorkbenchTheme) {
  if (preset && preset !== "follow-dsh" && preset in PRESET_THEMES)
    return { ...PRESET_THEMES[preset] };
  const surface = (el.closest?.(".hd-term") as HTMLElement | null) ?? el;
  const style = getComputedStyle(surface),
    background = hexOf(style.backgroundColor, "#181b21"),
    rawForeground = hexOf(style.color, "#d8dee9"),
    accent = hexOf(
      style.getPropertyValue("--accent") ||
        style.getPropertyValue("--dsw-alias-state-business-primary") ||
        style.getPropertyValue("--dsw-alias-brand-primary"),
      "#4176e6",
    ),
    bgLum = colorLuminance(background),
    light = bgLum > 0.5,
    foreground =
      Math.abs(bgLum - colorLuminance(rawForeground)) < 0.25
        ? light
          ? "#24292f"
          : "#d8dee9"
        : rawForeground;
  return {
    background,
    foreground,
    cursor: accent,
    cursorAccent: background,
    selectionBackground: rgba(accent, light ? 0.22 : 0.3),
    ...(light ? ANSI_LIGHT : ANSI_DARK),
  };
}

// OSC 4/10/11/12 and their resets change xterm's live colors, not options.theme.
interface Color {
  css: string;
}
interface ThemeService {
  colors: {
    foreground: Color;
    background: Color;
    cursor: Color;
    ansi: Color[];
    contrastCache: { clear(): void };
    halfContrastCache: { clear(): void };
  };
  onChangeColors(listener: () => void): IDisposable;
}
export function themeService(term: Terminal) {
  return (term as unknown as { _core?: { _themeService?: ThemeService } })._core?._themeService;
}
function effectiveColors(term: Terminal) {
  const colors = themeService(term)?.colors;
  const theme = term.options.theme;
  const fg = hexOf(colors?.foreground.css ?? theme?.foreground, "#e1e5eb");
  return {
    fg,
    bg: hexOf(colors?.background.css ?? theme?.background, "#101318"),
    cursor: hexOf(colors?.cursor.css ?? theme?.cursor, fg),
  };
}
export function deviceCell(width: number, height: number): SurfaceDisplay["cell"] {
  const pixel = (v: number) =>
    Math.max(1, Math.min(512, Math.round(v * (window.devicePixelRatio || 1))));
  return [pixel(width), pixel(height)];
}
export function displayOf(term: Terminal): SurfaceDisplay | undefined {
  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!screen || term.cols < 1 || term.rows < 1) return;
  const rect = screen.getBoundingClientRect();
  if (rect.width < term.cols || rect.height < term.rows) return;
  return {
    ...effectiveColors(term),
    cell: deviceCell(rect.width / term.cols, rect.height / term.rows),
  };
}

export function contrastRatio(light: boolean, requested?: number) {
  if (requested !== undefined && Number.isFinite(requested))
    return Math.min(21, Math.max(1, requested));
  return light ? 4.5 : 1;
}

/** Only opt-in, muted truecolor fills. Preserve intentional black, saturated
 * accents, box drawing, blocks, braille, icons and Unicode image placeholders. */
export function softenFill(bg: number, surface: number, code: number) {
  if (
    (code >= 0x2500 && code <= 0x259f) ||
    (code >= 0x2800 && code <= 0x28ff) ||
    (code >= 0xe000 && code <= 0xf8ff) ||
    (code >= 0x1f000 && code <= 0x1ffff) ||
    code >= 0xf0000
  )
    return bg;
  const r = bg >> 16,
    g = (bg >> 8) & 255,
    b = bg & 255;
  const low = Math.min(r, g, b),
    high = Math.max(r, g, b);
  if (high < 12 || high > 100 || high - low > 48) return bg;
  // Translate the muted band by a constant per channel. Unlike a blend,
  // adjacent shades in that band remain distinct even after RGB rounding.
  const tint = (channel: number, shift: number) =>
    channel + Math.max(0, ((surface >> shift) & 255) - 108);
  return (tint(r, 16) << 16) | (tint(g, 8) << 8) | tint(b, 0);
}

interface RenderCell {
  bg: number;
  isInverse(): number;
  isBgRGB(): boolean;
  getChars(): string;
}
interface Line {
  loadCell(x: number, dest: RenderCell): RenderCell;
}
interface RowFactory {
  createRow(line: Line, ...args: unknown[]): HTMLElement[];
}

/** xterm 6's DOM renderer loads a private scratch cell before applying
 * decorations, selection and native contrast. Change only that copy. There
 * is no stream parser, second scrollback or persistent change to VT data. */
function softenRows(term: Terminal, surface: number) {
  const core = (
    term as unknown as {
      _core?: { _renderService?: { _renderer?: { value?: { _rowFactory?: RowFactory } } } };
    }
  )._core;
  const factory = core?._renderService?._renderer?.value?._rowFactory;
  if (!factory?.createRow) return;
  const create = factory.createRow;
  const paint: RowFactory["createRow"] = (line, ...args) => {
    const view: Line = Object.create(line);
    view.loadCell = (x, dest) => {
      const cell = line.loadCell(x, dest);
      if (cell.isBgRGB() && !cell.isInverse()) {
        const rgb = softenFill(cell.bg & 0xffffff, surface, cell.getChars().codePointAt(0) ?? 0);
        cell.bg = (cell.bg & ~0xffffff) | rgb;
      }
      return cell;
    };
    return create.call(factory, view, ...args);
  };
  factory.createRow = paint;
  return () => {
    if (factory.createRow === paint) factory.createRow = create;
  };
}

export function terminalColors(
  term: Terminal,
  settings: () => TerminalSettings | undefined,
  changed: () => void,
) {
  const service = themeService(term);
  let painted = 0,
    current: number | undefined,
    restore: (() => void) | undefined;
  function clearCache() {
    painted = 0;
    service?.colors.contrastCache?.clear();
    service?.colors.halfContrastCache?.clear();
  }
  function sync() {
    const prefs = settings(),
      { bg } = effectiveColors(term);
    const light = colorLuminance(bg) > 0.5;
    const ratio = contrastRatio(light, prefs?.minimumContrastRatio);
    const fill =
      light && ratio > 1 && prefs?.softenDarkBackgrounds ? parseInt(bg.slice(1), 16) : undefined;
    const host = term.element;
    if (host && host.style.getPropertyValue("--hd-terminal-bg") !== bg)
      host.style.setProperty("--hd-terminal-bg", bg);
    if (term.options.minimumContrastRatio !== ratio || fill !== current) {
      if (fill !== current) {
        restore?.();
        current = fill;
        restore = fill === undefined ? undefined : softenRows(term, fill);
      }
      clearCache();
      term.options.minimumContrastRatio = ratio;
      term.refresh(0, term.rows - 1);
    }
    changed();
  }
  const listener = service?.onChangeColors(sync);
  // xterm's contrast maps otherwise retain every distinct RGB pair for the
  // lifetime of the pane. Bound cache lifetime by work, including partial redraws.
  const render = term.onRender(({ start, end }) => {
    if ((term.options.minimumContrastRatio ?? 1) <= 1) return;
    painted += (end - start + 1) * term.cols;
    if (painted >= 32768) clearCache();
  });
  sync();
  return {
    sync,
    dispose() {
      listener?.dispose();
      render.dispose();
      restore?.();
      term.element?.style.removeProperty("--hd-terminal-bg");
    },
  };
}
