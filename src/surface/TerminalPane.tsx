import * as React from "react";
import { Terminal, type IDisposable } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { IconClose, IconChevronUp, IconChevronDown, IconSearch } from "../ui/Icons.tsx";
import { useT } from "../i18n.ts";
import xtermCss from "@xterm/xterm/css/xterm.css";
import type {
  SurfaceDisplay,
  TerminalPaneProps,
  TerminalDispatch,
  TerminalSettings,
  WorkbenchTheme,
} from "./contracts";
import { Attachment } from "./attachment";
import {
  colorLuminance,
  externalUrl,
  hexOf,
  listenInput,
  logicalLine,
  searchView,
  selectionController,
  terminalLinks,
} from "./terminal-tools";
import { oscClipboard, terminalClipboard, transferredFiles } from "./clipboard";
import { sendKey, terminalShortcut } from "./keys";
import { kittyMode, kittyKey, kittyStroke } from "./kitty-keys";
import { graphicsLayer } from "./kitty-graphics";

const enc = new TextEncoder();
const decoration = {
  matchBackground: "#7f571c",
  matchOverviewRuler: "#c18a32",
  activeMatchBackground: "#aa5b09",
  activeMatchColorOverviewRuler: "#eaaa44",
};
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const finite = (n: number | undefined, fallback: number, min: number, max: number) =>
  Number.isFinite(n) ? Math.max(min, Math.min(max, n!)) : fallback;
function appearance(s?: TerminalSettings) {
  return {
    fontSize: finite(s?.fontSize, 14, 7, 60),
    fontFamily: s?.fontFamily || "ui-monospace, SFMono-Regular, Consolas, monospace",
    scrollback: Math.floor(finite(s?.scrollback, 10000, 0, 100000)),
    lineHeight: finite(s?.lineHeight, 1, 1, 2),
    minimumContrastRatio: finite(s?.minimumContrastRatio, 1, 1, 21),
    macOptionIsMeta: s?.macOptionIsMeta ?? false,
    fontWeight: finite(s?.fontWeight, 500, 100, 900),
    fontWeightBold: finite(s?.fontWeightBold, 700, 100, 900),
    scrollSensitivity: finite(s?.scrollSpeed, 1, 0.1, 5),
  };
}
const colour = (v: unknown, fallback: string) =>
  typeof v === "string" ? hexOf(v, fallback) : fallback;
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
  white: "#6c7078",
  brightBlack: "#5c6068",
  brightRed: "#cf3f37",
  brightGreen: "#1d6338",
  brightYellow: "#7d4a07",
  brightBlue: "#204c9e",
  brightMagenta: "#6136a1",
  brightCyan: "#135d61",
  brightWhite: "#2a2d32",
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
function terminalTheme(el: HTMLElement, preset?: WorkbenchTheme) {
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
// Device-pixel cell and actual colours of what is drawn, as the native client reports.
function displayOf(term: Terminal): SurfaceDisplay | undefined {
  const el = term.element,
    screen = el?.querySelector<HTMLElement>(".xterm-screen");
  if (!el || !screen || term.cols < 1 || term.rows < 1) return;
  const rect = screen.getBoundingClientRect();
  if (rect.width < term.cols || rect.height < term.rows) return;
  const ratio = window.devicePixelRatio || 1,
    theme = term.options.theme ?? {},
    style = getComputedStyle(screen),
    back = getComputedStyle(el);
  const fg = colour(theme.foreground, colour(style.color, "#e1e5eb")),
    bg = colour(theme.background, colour(back.backgroundColor, "#101318"));
  return {
    fg,
    bg,
    cursor: colour(theme.cursor, fg),
    cell: [
      Math.max(1, Math.round((rect.width / term.cols) * ratio)),
      Math.max(1, Math.round((rect.height / term.rows) * ratio)),
    ],
  };
}
// Chromium 123+ enables `text-spacing-trim: normal` by default, which collapses
// adjacent CJK fullwidth punctuation inside xterm's WidthCache (`char.repeat(32)`).
// That under-measures punctuation width and causes xterm's DOM renderer to add
// excess letter-spacing on every CJK punctuation mark, pushing lines past the
// right edge where `overflow: hidden` clips them.
export const XTERM_CSS =
  xtermCss +
  `\n[data-scrollbars="hidden"] .xterm-scrollable-element > .scrollbar { display:none !important; }` +
  `\n.xterm, .xterm .xterm-rows, .xterm .xterm-width-cache-measure-container { text-spacing-trim: space-all; text-autospace: no-autospace; font-variant-ligatures: none; font-feature-settings: "chws" 0, "halt" 0, "palt" 0, "vhal" 0, "vpal" 0, "kern" 0; }`;

let measureCanvas: HTMLCanvasElement | undefined;
function charWidth(fontWeight: number, fontSize: number, fontFamily: string) {
  measureCanvas ??= document.createElement("canvas");
  const g = measureCanvas.getContext("2d");
  if (!g) return 0;
  g.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
  return g.measureText("W").width;
}

function appearanceKey(s?: TerminalSettings) {
  const o = appearance(s);
  return `${o.fontSize}|${o.fontFamily}|${o.scrollback}|${o.lineHeight}|${o.minimumContrastRatio}|${o.macOptionIsMeta}|${o.fontWeight}|${o.fontWeightBold}|${o.scrollSensitivity}|${finite(s?.cellWidth, 1, 0.8, 2)}`;
}

// Search state is viewer-local, bounded and not written to core or storage.
const queries = new Map<string, string>();
function rememberQuery(address: string, query: string) {
  queries.delete(address);
  if (query) queries.set(address, query);
  if (queries.size > 128) queries.delete(queries.keys().next().value!);
}

function sameSettings(a?: TerminalSettings, b?: TerminalSettings) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.theme === b.theme &&
    a.paneScrollbars === b.paneScrollbars &&
    a.copyOnSelect === b.copyOnSelect &&
    a.clipboardWrite === b.clipboardWrite &&
    appearanceKey(a) === appearanceKey(b)
  );
}

export const TerminalPane = React.memo(
  function TerminalPane(props: TerminalPaneProps) {
    return <TerminalView key={props.address} {...props} />;
  },
  (prev, next) =>
    prev.address === next.address &&
    prev.focused === next.focused &&
    prev.visible === next.visible &&
    prev.rightClick === next.rightClick &&
    prev.attach === next.attach &&
    prev.pasteFiles === next.pasteFiles &&
    prev.liveAddresses === next.liveAddresses &&
    sameSettings(prev.settings, next.settings),
);
function TerminalView(props: TerminalPaneProps) {
  const t = useT();
  const { address } = props;
  const latest = React.useRef(props);
  latest.current = props;
  const host = React.useRef<HTMLDivElement>(null),
    searchField = React.useRef<HTMLInputElement>(null);
  const [attempt, retry] = React.useReducer((n) => n + 1, 0),
    [phase, setPhase] = React.useState<"connecting" | "ready" | "lost" | "exited">("connecting"),
    [endDetail, setEndDetail] = React.useState<{ message?: string; code?: number }>({});
  const [find, setFind] = React.useState(false),
    [query, setQuery] = React.useState(() => queries.get(address) || ""),
    [matchState, setMatchState] = React.useState<{ index: number; count: number } | null>(null);
  const [message, setMessage] = React.useState(""),
    [activity, setActivity] = React.useState("");
  const [menu, setMenu] = React.useState<{ x: number; y: number } | null>(null);
  const ref = React.useRef<{
    term: Terminal;
    find(query: string, previous: boolean): void;
    clear(): void;
    dispatch: TerminalDispatch;
    measure(): void;
    view(): void;
    applyTheme(): void;
  } | null>(null);
  const showSearch = () => {
    setFind(true);
    requestAnimationFrame(() => {
      searchField.current?.focus();
      searchField.current?.select();
    });
  };
  const closeSearch = () => {
    setFind(false);
    ref.current?.clear();
    ref.current?.term.focus();
  };
  React.useEffect(() => {
    const el = host.current;
    if (!el) return;
    const dom = new AbortController(),
      opts = { signal: dom.signal },
      subs: IDisposable[] = [];
    const mac = /mac|iphone|ipad/i.test(navigator.platform),
      windows = /win/i.test(navigator.platform);
    const active = (e: MouseEvent) => (mac ? e.metaKey : e.ctrlKey);
    const report = (e: unknown) => {
      if (!dom.signal.aborted) setMessage(errorText(e));
    };
    const doAsync = (promise: Promise<unknown>) => void promise.catch(report);
    function openLink(e: MouseEvent, kind: "url" | "path" | "address", text: string) {
      if (!active(e)) return;
      e.preventDefault();
      if (kind === "address") latest.current.onPeek?.(text);
      else if (kind === "path") {
        if (latest.current.onPathLink)
          doAsync(Promise.resolve().then(() => latest.current.onPathLink!(address, text)));
      } else {
        const url = externalUrl(text);
        if (url) window.open(url, "_blank", "noopener,noreferrer");
      }
    }
    const initialTheme = terminalTheme(el, latest.current.settings?.theme);
    let lastThemeKey = `${latest.current.settings?.theme ?? ""}|${initialTheme.background}|${initialTheme.foreground}|${initialTheme.cursor}`;
    const term = new Terminal({
      ...appearance(latest.current.settings),
      allowProposedApi: true,
      allowTransparency: false,
      cursorBlink: true,
      screenReaderMode: false,
      windowOptions: { getWinSizePixels: true, getCellSizePixels: true, getWinSizeChars: true },
      theme: initialTheme,
      logLevel: "off",
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (e, url) => {
          if (/^file:/i.test(url)) {
            openLink(e, "path", url);
            return;
          }
          openLink(e, "url", url);
        },
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    // DSH or user theme preferences can switch without remounting the plugin.
    const applyTheme = () => {
      if (dom.signal.aborted) return;
      const nextTheme = terminalTheme(el, latest.current.settings?.theme);
      const nextKey = `${latest.current.settings?.theme ?? ""}|${nextTheme.background}|${nextTheme.foreground}|${nextTheme.cursor}`;
      if (nextKey === lastThemeKey) return;
      lastThemeKey = nextKey;
      term.options.theme = nextTheme;
      session?.facts();
    };
    const themeObserver = new MutationObserver(applyTheme);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme", "data-appearance", "data-ds-dark-theme"],
    });
    themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme", "data-appearance", "data-ds-dark-theme"],
    });
    const media = matchMedia("(prefers-color-scheme: dark)"),
      onMedia = () => applyTheme();
    media.addEventListener?.("change", onMedia);
    let measureFrame = 0;
    function measure() {
      if (!dom.signal.aborted && el!.clientWidth >= 48 && el!.clientHeight >= 24) fit.fit();
    }
    function scheduleMeasure() {
      if (measureFrame || dom.signal.aborted) return;
      measureFrame = requestAnimationFrame(() => {
        measureFrame = 0;
        measure();
        view();
      });
    }
    measure();
    void document.fonts?.ready?.then(() => {
      if (!dom.signal.aborted) scheduleMeasure();
    });
    const session = new Attachment(term.cols, term.rows, () => displayOf(term));
    const search = new SearchAddon();
    search.activate(searchView(term));
    const cb = (q: string, previous: boolean) => {
      if (!q) {
        search.clearDecorations();
        setMatchState(null);
        return;
      }
      const ok = previous
        ? search.findPrevious(q, { decorations: decoration })
        : search.findNext(q, { decorations: decoration });
      if (!ok) setMatchState({ index: -1, count: 0 });
    };
    subs.push(
      search.onDidChangeResults(({ resultIndex, resultCount }) =>
        setMatchState({ index: resultIndex, count: resultCount }),
      ),
    );
    const clip = terminalClipboard(term, {
      address,
      windows,
      signal: session.signal,
      ready: () => session.ready,
      transfer: () => latest.current.pasteFiles,
      activity: setActivity,
    });
    const selection = selectionController(term);
    const input = (bytes: Uint8Array, automatic = false) => {
      try {
        for (let i = 0; i < bytes.length; i += 32768)
          if (!session.input(bytes.subarray(i, i + 32768), automatic)) return false;
        return true;
      } catch (e) {
        report(e);
        return false;
      }
    };
    const reply = (text: string) => {
      input(enc.encode(text), true);
    };
    const kitty = kittyMode(term, reply),
      graphics = graphicsLayer(term, reply);
    subs.push(kitty, graphics);
    const run = (name: string, args: Record<string, unknown> = {}): boolean | Promise<boolean> => {
      if (args.terminal !== undefined && args.terminal !== address) return false;
      {
        if (name === "terminal.search") {
          showSearch();
          return true;
        }
        if (name === "terminal.copy") {
          const writing = clip.copy();
          return writing ? writing.then(() => true) : false;
        }
        if (name === "terminal.scroll") {
          if (term.buffer.active.type === "alternate") return true;
          if (args.to === "top") term.scrollToTop();
          else if (args.to === "bottom") term.scrollToBottom();
          else if (typeof args.lines === "number" && Number.isFinite(args.lines))
            term.scrollLines(Math.trunc(args.lines));
          else if (typeof args.pages === "number" && Number.isFinite(args.pages))
            term.scrollLines(Math.round(args.pages * term.rows));
          else throw Error("Use lines, pages or to: top/bottom.");
          return true;
        }
        if (selection(name, args)) return true;
        if (
          ![
            "terminal.paste",
            "terminal.paste_image",
            "terminal.send_key",
            "terminal.send",
            "send",
          ].includes(name) &&
          !name.startsWith("send:")
        )
          return false;
        if (!session.ready) throw Error("Terminal is not attached. Input was not sent.");
        if (name === "terminal.paste" || name === "terminal.paste_image")
          return clip.paste(name === "terminal.paste_image").then(() => {
            if (!session.ready) throw Error("Viewer disconnected during paste.");
            return true;
          });
        let text: string;
        if (name === "terminal.send_key")
          text =
            kittyStroke(kitty.flags(), args.keys) ??
            sendKey(args.keys, term.modes.applicationCursorKeysMode);
        else if (name === "terminal.send" || name === "send") {
          if (typeof args.text !== "string") throw Error("Expected text.");
          text = args.text;
        } else text = name.slice(5);
        if (!input(enc.encode(text))) throw Error("Terminal input failed.");
        return true;
      }
    };
    const dispatch: TerminalDispatch = (name, args = {}) => {
      try {
        const result = run(name, args);
        if (typeof result === "boolean") return result;
        doAsync(result);
        return true;
      } catch (e) {
        report(e);
        return true;
      }
    };
    dispatch.execute = async (name, args) => run(name, args);
    let viewed = false,
      intersecting = !("IntersectionObserver" in window),
      drawn = false,
      viewFrame = 0;
    function view() {
      if (dom.signal.aborted) return;
      const p = latest.current;
      const showing =
        p.visible !== false &&
        !document.hidden &&
        document.hasFocus() &&
        el!.clientWidth > 0 &&
        el!.clientHeight > 0 &&
        intersecting;
      const looking = drawn && showing && session.ready;
      if (viewed !== looking) {
        viewed = looking;
        p.onViewed?.(address, looking);
      }
      session.focus(showing && p.focused !== false && document.activeElement === term.textarea);
    }
    function scheduleView() {
      cancelAnimationFrame(viewFrame);
      viewFrame = requestAnimationFrame(view);
    }
    ref.current = {
      term,
      find: cb,
      clear: () => search.clearDecorations(),
      dispatch,
      measure,
      view,
      applyTheme,
    };
    const resizeObserver = new ResizeObserver(scheduleMeasure);
    resizeObserver.observe(el);
    const io =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver((items) => {
            intersecting = items.some((i) => i.isIntersecting);
            view();
          })
        : undefined;
    io?.observe(el);
    window.addEventListener("focus", scheduleView, opts);
    window.addEventListener("blur", scheduleView, opts);
    document.addEventListener("visibilitychange", view, opts);
    el.addEventListener(
      "focusin",
      () => {
        latest.current.onFocus?.(address);
        view();
      },
      opts,
    );
    el.addEventListener("focusout", scheduleView, opts);
    subs.push(
      term.onRender(() => {
        if (!drawn) {
          drawn = true;
          scheduleView();
        }
      }),
    );
    subs.push(
      listenInput(term, (s, automatic) => {
        input(enc.encode(s), automatic);
      }),
    );
    // xterm's legacy mouse encodings contain non-UTF-8 octets. Do not TextEncode.
    subs.push(
      term.onBinary((s) => {
        input(Uint8Array.from(s, (c) => c.charCodeAt(0)));
      }),
    );
    subs.push(
      term.onResize(({ cols, rows }) => {
        session.facts();
        session.resize(cols, rows);
      }),
    );
    subs.push(
      term.parser.registerOscHandler(52, (data) => {
        if (latest.current.settings?.clipboardWrite !== false && navigator.clipboard?.writeText) {
          const text = oscClipboard(data);
          if (text !== undefined) doAsync(navigator.clipboard.writeText(text));
        }
        return true;
      }),
    );
    subs.push(
      term.registerLinkProvider({
        provideLinks(line, done) {
          const { text, starts, ends } = logicalLine(term.buffer.active, line, term.cols);
          done(
            terminalLinks(
              text,
              address,
              new Set(latest.current.liveAddresses),
              !!latest.current.onPathLink,
            ).map((l) => ({
              text: l.value,
              range: { start: starts[l.start], end: ends[l.end - 1] },
              activate: (e) => openLink(e, l.kind, l.value),
            })),
          );
        },
      }),
    );
    const consumed = new Set<string>(),
      encodedKeys = new Set<string>();
    term.attachCustomKeyEventHandler((e) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        ["Process", "Dead", "AltGraph"].includes(e.key) ||
        e.keyCode === 229 ||
        e.getModifierState("AltGraph")
      )
        return !e.defaultPrevented;
      if (latest.current.visible === false) return false;
      const id = e.code || e.key;
      const cancel = () => {
        e.preventDefault();
        e.stopPropagation();
        return false;
      };
      if (e.type === "keypress") return encodedKeys.has(id) ? cancel() : true;
      if (e.type === "keyup") {
        if (consumed.delete(id)) return cancel();
        encodedKeys.delete(id);
      } else if (e.type === "keydown") {
        const resolver = latest.current.onShortcut,
          route = resolver?.(e, dispatch);
        if (route === "handled") {
          consumed.add(id);
          return cancel();
        }
        const command = resolver ? undefined : terminalShortcut(e, mac);
        // Cmd-V is a browser event: it can carry files unavailable to readText().
        if (command === "terminal.paste" && mac) {
          consumed.add(id);
          return false;
        }
        if (command && dispatch(command)) {
          consumed.add(id);
          return cancel();
        }
      }
      const text = kittyKey(kitty.flags(), e);
      if (text !== undefined) {
        if (e.type === "keydown") encodedKeys.add(id);
        input(enc.encode(text));
        return cancel();
      }
      return true;
    });
    el.addEventListener(
      "paste",
      (e) => {
        const data = e.clipboardData;
        if (!data) return;
        const files = transferredFiles(data);
        // Let xterm handle text-only paste, bracketed mode and platform line endings.
        if (!files.length) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        doAsync(clip.files(files));
      },
      { ...opts, capture: true },
    );
    el.addEventListener(
      "dragover",
      (e) => {
        if (e.dataTransfer?.types.includes("Files")) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }
      },
      opts,
    );
    el.addEventListener(
      "drop",
      (e) => {
        if (!e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        e.stopPropagation();
        if (Array.from(e.dataTransfer.items).some((i) => i.webkitGetAsEntry?.()?.isDirectory)) {
          report("Folder uploads are not supported. Drop individual files instead.");
          return;
        }
        const files = transferredFiles(e.dataTransfer);
        if (files.length) doAsync(clip.files(files));
      },
      opts,
    );
    let selecting = false;
    const ownMenu = (e: MouseEvent) =>
      e.shiftKey ||
      latest.current.rightClick !== "program" ||
      term.modes.mouseTrackingMode === "none";
    el.addEventListener(
      "mousedown",
      (e) => {
        if (e.button === 2 && ownMenu(e)) {
          e.stopImmediatePropagation();
          return;
        }
        if (e.button === 0) selecting = true;
      },
      { ...opts, capture: true },
    );
    el.addEventListener(
      "mouseup",
      (e) => {
        if (e.button === 2 && ownMenu(e)) e.stopImmediatePropagation();
      },
      { ...opts, capture: true },
    );
    window.addEventListener(
      "mouseup",
      (e) => {
        if (!selecting || e.button !== 0) return;
        selecting = false;
        if (
          latest.current.settings?.copyOnSelect !== false &&
          term.hasSelection() &&
          navigator.clipboard?.writeText
        )
          doAsync(navigator.clipboard.writeText(term.getSelection()));
      },
      opts,
    );
    el.addEventListener(
      "contextmenu",
      (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!ownMenu(e)) return;
        if (latest.current.onContextMenu)
          latest.current.onContextMenu(address, e.clientX, e.clientY);
        else {
          const rect = el.getBoundingClientRect();
          setMenu({
            x: Math.max(0, Math.min(el.clientWidth - 100, e.clientX - rect.left)),
            y: Math.max(0, Math.min(el.clientHeight - 100, e.clientY - rect.top)),
          });
        }
      },
      { ...opts, capture: true },
    );
    const unregister = latest.current.registerCommands?.(address, dispatch);
    setPhase("connecting");
    setEndDetail({});
    setActivity("");
    setMessage("");
    const pendingWrites = new Set<() => void>();
    const write = (bytes: Uint8Array | string) =>
      new Promise<void>((resolve) => {
        if (dom.signal.aborted) {
          resolve();
          return;
        }
        const finish = () => {
          pendingWrites.delete(finish);
          resolve();
        };
        pendingWrites.add(finish);
        term.write(bytes, finish);
      });
    let replay = Promise.resolve();
    void session.open(address, latest.current.attach, {
      data: (bytes) => (replay = replay.then(() => graphics.write(bytes, write))),
      ready() {
        setPhase("ready");
        setEndDetail({});
        latest.current.onStatus?.(address, "ready");
        if (latest.current.focused && latest.current.visible !== false) term.focus();
        scheduleView();
      },
      end(event) {
        setPhase(event.kind);
        setEndDetail({ message: event.message, code: event.code });
        setActivity("");
        latest.current.onStatus?.(address, event.kind, event.message);
        view();
      },
    });
    return () => {
      dom.abort();
      themeObserver.disconnect();
      media.removeEventListener?.("change", onMedia);
      resizeObserver.disconnect();
      io?.disconnect();
      cancelAnimationFrame(measureFrame);
      cancelAnimationFrame(viewFrame);
      unregister?.();
      if (viewed) latest.current.onViewed?.(address, false);
      session.dispose();
      for (const done of pendingWrites) done();
      for (const sub of subs) sub.dispose();
      search.dispose();
      term.dispose();
      ref.current = null;
      el.replaceChildren();
    };
  }, [address, attempt]);
  React.useLayoutEffect(() => {
    ref.current?.view();
    if (props.focused && props.visible !== false) ref.current?.term.focus();
  }, [props.focused, props.visible]);
  const settingsKey = appearanceKey(props.settings);
  React.useEffect(() => {
    const r = ref.current;
    if (!r) return;
    const options = appearance(props.settings);
    Object.assign(r.term.options, options);
    const char = charWidth(options.fontWeight, options.fontSize, options.fontFamily);
    if (char) {
      r.term.options.letterSpacing = Math.round(
        char * (finite(props.settings?.cellWidth, 1, 0.8, 2) - 1),
      );
    }
    r.measure();
  }, [settingsKey, attempt]);
  React.useEffect(() => {
    ref.current?.applyTheme();
  }, [props.settings?.theme, attempt]);
  React.useEffect(() => {
    if (find) ref.current?.find(query, false);
  }, [find, query, attempt]);
  const statusText =
    phase === "connecting"
      ? t("termConnecting")
      : phase === "lost"
        ? endDetail.message || t("termDisconnected")
        : phase === "exited"
          ? endDetail.message ||
            (endDetail.code !== undefined
              ? t("termExitedCode", { code: endDetail.code })
              : t("termExited"))
          : "";
  const match = !matchState
    ? ""
    : !matchState.count
      ? t("termNoMatches")
      : `${matchState.index < 0 ? "–" : matchState.index + 1} / ${matchState.count}`;
  return (
    <section
      className="hd-term"
      aria-label={t("terminalAria", { address })}
      data-terminal={address}
      data-scrollbars={props.settings?.paneScrollbars === false ? "hidden" : undefined}
    >
      {find && (
        <div
          className="hd-term-find"
          role="search"
          aria-label={t("termSearchAria")}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              closeSearch();
            } else if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              ref.current?.find(query, e.shiftKey);
            }
          }}
        >
          <IconSearch size={13} className="hd-search-icon" />
          <input
            ref={searchField}
            type="search"
            aria-label={t("termFindAria")}
            placeholder={t("termFindPlaceholder")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              rememberQuery(address, e.target.value);
            }}
          />
          <small role="status">{match}</small>
          <button
            aria-label={t("termPrevMatch")}
            title={t("termPrevMatchHint")}
            onClick={() => ref.current?.find(query, true)}
          >
            <IconChevronUp size={13} />
          </button>
          <button
            aria-label={t("termNextMatch")}
            title={t("termNextMatchHint")}
            onClick={() => ref.current?.find(query, false)}
          >
            <IconChevronDown size={13} />
          </button>
          <button
            aria-label={t("termCloseFind")}
            title={t("termCloseFindHint")}
            onClick={closeSearch}
          >
            <IconClose size={13} />
          </button>
        </div>
      )}
      {(statusText || activity || message) && (
        <div
          className="hd-term-status"
          role={message || phase === "lost" || phase === "exited" ? "alert" : "status"}
        >
          <span>
            {statusText || activity} {message}
          </span>
          {phase === "lost" && <button onClick={retry}>{t("termReconnect")}</button>}
          {message && (
            <button aria-label={t("termDismissNotice")} onClick={() => setMessage("")}>
              <IconClose size={13} />
            </button>
          )}
        </div>
      )}
      <div className="hd-term-stage">
        <div ref={host} className="hd-term-host" />
      </div>
      {menu && (
        <div
          className="hd-term-menu"
          aria-label={t("termActionsAria")}
          style={{ left: menu.x, top: menu.y }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setMenu(null);
          }}
        >
          {(
            [
              ["search", t("termFind")],
              ["copy", t("termCopySelection")],
              ["paste", t("termPaste")],
              ["select_all", t("termSelectAll")],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              onClick={() => {
                ref.current?.dispatch("terminal." + k);
                setMenu(null);
              }}
            >
              {label}
            </button>
          ))}
          <button onClick={() => setMenu(null)}>{t("close")}</button>
        </div>
      )}
    </section>
  );
}
