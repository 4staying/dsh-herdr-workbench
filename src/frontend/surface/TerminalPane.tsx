import * as React from "react";
import { Terminal, type IDisposable } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import {
  IconArrowDown,
  IconClose,
  IconChevronUp,
  IconChevronDown,
  IconSearch,
} from "../ui/Icons.tsx";
import { consumeTouchScrollPixels } from "../model/touch-input.ts";
import {
  AdaptivePtyScrollPacer,
  normalizeWheelDeltaY,
  stepInertia,
  TouchVelocityTracker,
  type InertiaMode,
} from "../model/touch-scroll.ts";
import { useT } from "../i18n.ts";
import xtermCss from "@xterm/xterm/css/xterm.css";
import type {
  SurfaceDisplay,
  TerminalPaneProps,
  TerminalDispatch,
  TerminalSettings,
  WorkbenchTheme,
} from "./contracts";
import { displayOf, deviceCell, terminalTheme, terminalColors } from "./terminal-colors";
import { Attachment } from "./attachment";
import { HiddenWriteCoalescer } from "./coalescer";
import {
  externalUrl,
  listenInput,
  logicalLine,
  searchView,
  selectionController,
  terminalLinks,
} from "./terminal-tools";
import { watchClipboard, terminalClipboard, transferredFiles } from "./clipboard";
import { sendKey, terminalShortcut } from "./keys";
import { kittyMode, kittyKey, kittyStroke } from "./kitty-keys";
import { pointerPosition, reportWheel } from "./mouse";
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
    macOptionIsMeta: s?.macOptionIsMeta ?? false,
    fontWeight: finite(s?.fontWeight, 500, 100, 900),
    fontWeightBold: finite(s?.fontWeightBold, 700, 100, 900),
    scrollSensitivity: finite(s?.scrollSpeed, 1, 0.1, 5),
  };
}
// Shared DSH theme observer: only active while at least one "follow-dsh" pane is mounted.
const themeListeners = new Set<() => void>();
let sharedThemeObserver: MutationObserver | undefined;
let sharedMediaQuery: MediaQueryList | undefined;
let themeNotifyFrame = 0;
function notifyThemeListeners() {
  if (themeNotifyFrame) return;
  themeNotifyFrame = requestAnimationFrame(() => {
    themeNotifyFrame = 0;
    for (const fn of themeListeners) fn();
  });
}
function subscribeThemeChange(fn: () => void): () => void {
  themeListeners.add(fn);
  if (themeListeners.size === 1 && typeof document !== "undefined") {
    sharedThemeObserver = new MutationObserver(notifyThemeListeners);
    const attrFilter = ["class", "style", "data-theme", "data-appearance", "data-ds-dark-theme"];
    sharedThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: attrFilter,
    });
    if (document.body) {
      sharedThemeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: attrFilter,
      });
    }
    sharedMediaQuery = matchMedia("(prefers-color-scheme: dark)");
    sharedMediaQuery.addEventListener?.("change", notifyThemeListeners);
  }
  return () => {
    themeListeners.delete(fn);
    if (themeListeners.size === 0) {
      if (themeNotifyFrame) {
        cancelAnimationFrame(themeNotifyFrame);
        themeNotifyFrame = 0;
      }
      sharedThemeObserver?.disconnect();
      sharedThemeObserver = undefined;
      sharedMediaQuery?.removeEventListener?.("change", notifyThemeListeners);
      sharedMediaQuery = undefined;
    }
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

function letterSpacingOf(o: ReturnType<typeof appearance>, cellWidth?: number) {
  const factor = finite(cellWidth, 1, 0.8, 2);
  if (factor === 1) return 0;
  const char = charWidth(o.fontWeight, o.fontSize, o.fontFamily);
  return char ? Math.round(char * (factor - 1)) : 0;
}

const mountedTerminals = new WeakMap<HTMLElement, Terminal>();

/** Before run, reuse a live cell measurement, but never inherit OSC colors
 * from the program already running. With an empty workspace only the font
 * is measurable. Let core choose a grid until the new pane is laid out. */
export function initialTerminalView(
  root: HTMLElement,
  settings: TerminalSettings,
  kind: "space" | "tab" | "right" | "down",
) {
  const active = root.querySelector<HTMLElement>(".hd-tab-layer-active") ?? root;
  const el =
    active.querySelector<HTMLElement>('.hd-leaf[data-active="true"] .hd-term-host') ??
    active.querySelector<HTMLElement>(".hd-term-host");
  const term = el && mountedTerminals.get(el);
  const measured = term && displayOf(term);
  const makeDisplay = (node: HTMLElement, cell: SurfaceDisplay["cell"]): SurfaceDisplay => {
    const { background: bg, foreground: fg, cursor } = terminalTheme(node, settings.theme);
    return { fg, bg, cursor, cell };
  };
  if (el && term && measured) {
    const display = makeDisplay(el, measured.cell);
    // Do not advertise one split's dimensions for a new full-size tab.
    if (kind === "right" || kind === "down" || active.querySelector(".hd-split"))
      return { display };
    return { display, size: { cols: term.cols, rows: term.rows } };
  }
  const sample = document.createElement("span");
  const font = appearance(settings);
  sample.textContent = "W";
  Object.assign(sample.style, {
    position: "absolute",
    visibility: "hidden",
    pointerEvents: "none",
    fontFamily: font.fontFamily,
    fontSize: font.fontSize + "px",
    fontWeight: String(font.fontWeight),
    lineHeight: "normal",
    letterSpacing: letterSpacingOf(font, settings.cellWidth) + "px",
    backgroundColor: "var(--bg-term)",
    color: "var(--text)",
  });
  (root.querySelector(".hd-composition") ?? root).append(sample);
  try {
    const { width, height } = sample.getBoundingClientRect();
    if (width < 1 || height < 1) return;
    return { display: makeDisplay(sample, deviceCell(width, height * font.lineHeight)) };
  } finally {
    sample.remove();
  }
}

function appearanceKey(s?: TerminalSettings) {
  const o = appearance(s);
  return `${o.fontSize}|${o.fontFamily}|${o.scrollback}|${o.lineHeight}|${s?.minimumContrastRatio ?? "auto"}|${!!s?.softenDarkBackgrounds}|${o.macOptionIsMeta}|${o.fontWeight}|${o.fontWeightBold}|${o.scrollSensitivity}|${finite(s?.cellWidth, 1, 0.8, 2)}`;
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
    prev.suppressAutoFocus === next.suppressAutoFocus &&
    prev.rightClick === next.rightClick &&
    prev.attach === next.attach &&
    prev.pasteFiles === next.pasteFiles &&
    prev.liveAddresses === next.liveAddresses &&
    prev.onFocus === next.onFocus &&
    prev.onContextMenu === next.onContextMenu &&
    prev.registerCommands === next.registerCommands &&
    prev.onViewed === next.onViewed &&
    prev.onShortcut === next.onShortcut &&
    prev.onPeek === next.onPeek &&
    prev.onPathLink === next.onPathLink &&
    prev.onStatus === next.onStatus &&
    prev.transformInput === next.transformInput &&
    sameSettings(prev.settings, next.settings),
);
function TerminalView(props: TerminalPaneProps) {
  const t = useT();
  const { address } = props;
  const latest = React.useRef(props);
  latest.current = props;
  const liveSetRef = React.useRef<{ src?: readonly string[]; set: Set<string> }>({
    src: undefined,
    set: new Set(),
  });
  const getLiveSet = () => {
    const src = latest.current.liveAddresses;
    if (liveSetRef.current.src !== src) {
      liveSetRef.current = { src, set: new Set(src) };
    }
    return liveSetRef.current.set;
  };
  const host = React.useRef<HTMLDivElement>(null),
    searchField = React.useRef<HTMLInputElement>(null);
  const [attempt, retry] = React.useReducer((n) => n + 1, 0),
    [phase, setPhase] = React.useState<"connecting" | "ready" | "lost" | "exited">("connecting"),
    [endDetail, setEndDetail] = React.useState<{ message?: string; code?: number }>({});
  const lastAutoResetAt = React.useRef(0);
  const pendingResetRef = React.useRef(false);
  const autoResetTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  React.useEffect(() => {
    return () => {
      if (autoResetTimer.current !== undefined) clearTimeout(autoResetTimer.current);
    };
  }, []);
  const [loaderMounted, setLoaderMounted] = React.useState(true);
  React.useEffect(() => {
    if (phase === "connecting") {
      setLoaderMounted(true);
      return;
    }
    const timer = setTimeout(() => setLoaderMounted(false), 260);
    return () => clearTimeout(timer);
  }, [phase]);
  const [find, setFind] = React.useState(false),
    [query, setQuery] = React.useState(() => queries.get(address) || ""),
    [matchState, setMatchState] = React.useState<{ index: number; count: number } | null>(null);
  const [message, setMessage] = React.useState(""),
    [activity, setActivity] = React.useState("");
  const [menu, setMenu] = React.useState<{ x: number; y: number } | null>(null);
  const [scrolledUp, setScrolledUp] = React.useState(false);
  const ref = React.useRef<{
    term: Terminal;
    find(query: string, previous: boolean): void;
    clear(): void;
    dispatch: TerminalDispatch;
    measure(force?: boolean): void;
    view(): void;
    applyTheme(): void;
    syncColors(): void;
    restoreScroll(): void;
    flushHidden(): Promise<void> | null;
    appliedSettingsKey: string;
    appliedTheme: WorkbenchTheme | undefined;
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
    if (latest.current.suppressAutoFocus) {
      searchField.current?.blur();
    } else {
      ref.current?.term.focus();
    }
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
    const initialOptions = appearance(latest.current.settings);
    const initialLetterSpacing = letterSpacingOf(
      initialOptions,
      latest.current.settings?.cellWidth,
    );
    const initialThemePreset = latest.current.settings?.theme;
    const initialTheme = terminalTheme(el, initialThemePreset);
    let lastThemeKey = `${initialThemePreset ?? ""}|${initialTheme.background}|${initialTheme.foreground}|${initialTheme.cursor}`;
    const term = new Terminal({
      ...initialOptions,
      letterSpacing: initialLetterSpacing,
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
    mountedTerminals.set(el, term);
    const screen = el.querySelector<HTMLElement>(".xterm-screen") ?? el;
    // On mobile/touch/narrow screens, keep the OS virtual keyboard closed unless the
    // user explicitly invokes terminal.focus (e.g. via the TouchDock keyboard button).
    let explicitSoftKeyboard = false;
    let lastTouchAt = 0;
    const lockSoftKeyboard = () => {
      explicitSoftKeyboard = false;
      if (latest.current.suppressAutoFocus && term.textarea) {
        term.textarea.setAttribute("inputmode", "none");
      }
    };
    const unlockSoftKeyboard = () => {
      const ta = term.textarea;
      if (ta && ta.getAttribute("inputmode") === "none" && document.activeElement === ta) {
        ta.blur();
      }
      explicitSoftKeyboard = true;
      ta?.removeAttribute("inputmode");
    };
    lockSoftKeyboard();
    // DSH or user theme preferences can switch without remounting the plugin.
    let unsubTheme: (() => void) | undefined;
    const syncThemeSubscription = (preset?: WorkbenchTheme) => {
      const needsDomTheme = !preset || preset === "follow-dsh";
      if (needsDomTheme && !unsubTheme) unsubTheme = subscribeThemeChange(applyTheme);
      else if (!needsDomTheme && unsubTheme) {
        unsubTheme();
        unsubTheme = undefined;
      }
    };
    const applyTheme = () => {
      if (dom.signal.aborted) return;
      const preset = latest.current.settings?.theme;
      syncThemeSubscription(preset);
      const nextTheme = terminalTheme(el, preset);
      const nextKey = `${preset ?? ""}|${nextTheme.background}|${nextTheme.foreground}|${nextTheme.cursor}`;
      if (nextKey === lastThemeKey) return;
      lastThemeKey = nextKey;
      term.options.theme = nextTheme;
      colors.sync();
    };
    syncThemeSubscription(initialThemePreset);
    const session = new Attachment(term.cols, term.rows, () => displayOf(term));
    let measureFrame = 0,
      started = false;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    let lastMeasuredW = 0,
      lastMeasuredH = 0;
    function fitVisible() {
      if (resizeTimer !== undefined) return;
      if (
        dom.signal.aborted ||
        latest.current.visible === false ||
        document.hidden ||
        el!.clientWidth < 48 ||
        el!.clientHeight < 24
      ) {
        lastMeasuredW = lastMeasuredH = 0;
        return;
      }
      fit.fit();
      session.endFit();
    }
    function resizeAfterWrites() {
      resizeTimer = undefined;
      // A buffered redraw contains cursor moves relative to the OLD width.
      // Finish parsing it before reflowing the grid.
      coalescer.fitAfterWrites(fitVisible);
    }
    function measure(force = false) {
      if (force) lastMeasuredW = lastMeasuredH = 0;
      if (dom.signal.aborted || latest.current.visible === false || document.hidden) return;
      const w = el!.clientWidth,
        h = el!.clientHeight;
      if (w < 48 || h < 24 || (w === lastMeasuredW && h === lastMeasuredH)) return;
      // The core paints the attach snapshot for the grid we requested. Keep
      // that grid until the handshake hands its pending output to the parser.
      if (started && !session.ready && !session.signal.aborted) return;
      // A visible wrapper can still have zero-sized font metrics on its first
      // frame. Wait for the screen observer instead of attaching at 80x24.
      if (!started && !fit.proposeDimensions()) return;
      lastMeasuredW = w;
      lastMeasuredH = h;
      if (!started) {
        started = true;
        fit.fit();
        void session.open(address, latest.current.attach, sink);
        return;
      }
      // Debounce the local fit and the remote resize together. Delaying just
      // the latter lets a shell and xterm wrap the same line differently.
      session.beginFit();
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(resizeAfterWrites, 60);
    }
    function scheduleMeasure() {
      if (measureFrame || dom.signal.aborted) return;
      measureFrame = requestAnimationFrame(() => {
        measureFrame = 0;
        measure();
        session.facts();
        view();
      });
    }
    if (document.fonts && document.fonts.status !== "loaded") {
      void document.fonts.ready.then(() => {
        if (!dom.signal.aborted) {
          lastMeasuredW = 0;
          lastMeasuredH = 0;
          scheduleMeasure();
        }
      });
    }
    const colors = terminalColors(term, () => latest.current.settings, scheduleMeasure);
    subs.push(colors);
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
        if (name === "terminal.focus") {
          unlockSoftKeyboard();
          term.focus();
          return true;
        }
        if (name === "terminal.blur") {
          lockSoftKeyboard();
          term.textarea?.blur();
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
            "terminal.paste_text",
            "terminal.paste_files",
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
        if (name === "terminal.paste_files") {
          const files = Array.isArray(args.files) ? (args.files as File[]) : [];
          if (!files.length) return true;
          return clip.files(files).then(() => {
            if (!session.ready) throw Error("Viewer disconnected during paste.");
            return true;
          });
        }
        if (name === "terminal.paste_text") {
          if (typeof args.text !== "string") throw Error("Expected text.");
          term.paste(args.text);
          return true;
        }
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
      session.visible(p.visible !== false && !document.hidden);
      session.focus(showing && p.focused !== false && document.activeElement === term.textarea);
    }
    function scheduleView() {
      cancelAnimationFrame(viewFrame);
      viewFrame = requestAnimationFrame(view);
    }
    let savedAtBottom = true,
      savedViewportY = 0,
      lastScrolledUp = false;
    const syncScrolledUp = () => {
      const buf = term.buffer.active;
      const dist = buf.type === "normal" ? buf.baseY - buf.viewportY : 0;
      const next = buf.type === "normal" && (lastScrolledUp ? dist > 1 : dist > 3);
      if (next !== lastScrolledUp) {
        lastScrolledUp = next;
        setScrolledUp(next);
      }
    };
    const captureScroll = () => {
      if (
        dom.signal.aborted ||
        latest.current.visible === false ||
        el!.clientWidth <= 0 ||
        el!.clientHeight <= 0
      )
        return;
      const buf = term.buffer.active;
      if (buf.type !== "normal") {
        syncScrolledUp();
        return;
      }
      savedViewportY = buf.viewportY;
      savedAtBottom = buf.viewportY >= buf.baseY;
      syncScrolledUp();
    };
    const restoreScroll = () => {
      if (dom.signal.aborted) return;
      if (latest.current.visible !== false && el!.clientWidth > 0 && el!.clientHeight > 0) {
        intersecting = true;
      }
      const buf = term.buffer.active;
      if (buf.type !== "normal") return;
      if (savedAtBottom) {
        if (buf.viewportY < buf.baseY) term.scrollToBottom();
      } else {
        const target = Math.min(savedViewportY, buf.baseY);
        if (buf.viewportY !== target) term.scrollToLine(target);
      }
    };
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
    const clipboardFocused = () =>
      session.ready &&
      latest.current.visible !== false &&
      latest.current.focused !== false &&
      !document.hidden &&
      document.hasFocus() &&
      document.activeElement === term.textarea &&
      intersecting;
    let writingBackground = false;
    const coalescer = new HiddenWriteCoalescer(
      async (bytes, background) => {
        writingBackground = background;
        try {
          await graphics.write(bytes, write);
        } finally {
          writingBackground = false;
        }
      },
      {
        pipelineForeground: true,
      },
    );
    const flushHidden = () => (coalescer.isBusy ? coalescer.flush() : null);
    ref.current = {
      term,
      find: cb,
      clear: () => search.clearDecorations(),
      dispatch,
      measure,
      view,
      applyTheme,
      syncColors: colors.sync,
      restoreScroll,
      flushHidden,
      appliedSettingsKey: appearanceKey(latest.current.settings),
      appliedTheme: initialThemePreset,
    };
    const resizeObserver = new ResizeObserver(scheduleMeasure);
    resizeObserver.observe(el);
    resizeObserver.observe(screen);
    window.addEventListener("resize", scheduleMeasure, opts);
    const io =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver((items) => {
            intersecting = items.some((i) => i.isIntersecting);
            if (intersecting && !started) scheduleMeasure();
            view();
          })
        : undefined;
    io?.observe(el);
    window.addEventListener("focus", scheduleMeasure, opts);
    window.addEventListener("blur", scheduleView, opts);
    document.addEventListener(
      "visibilitychange",
      () => {
        if (!document.hidden && latest.current.visible !== false && pendingResetRef.current) {
          pendingResetRef.current = false;
          lastAutoResetAt.current = Date.now();
          retry();
          return;
        }
        if (!document.hidden) {
          measure();
          session.facts();
        }
        if (!document.hidden && latest.current.visible !== false && coalescer.hasPending) {
          void coalescer.flush();
        }
        view();
      },
      opts,
    );
    el.addEventListener(
      "pointerdown",
      (e) => {
        if (e.pointerType === "touch") lastTouchAt = Date.now();
        if (e.button === 0 && document.activeElement === term.textarea) session.reclaimSize();
      },
      { ...opts, capture: true, passive: true },
    );
    el.addEventListener(
      "focusin",
      (e) => {
        latest.current.onFocus?.(address);
        if (
          latest.current.suppressAutoFocus &&
          !explicitSoftKeyboard &&
          e.target === term.textarea &&
          Date.now() - lastTouchAt < 1000
        ) {
          term.textarea?.setAttribute("inputmode", "none");
          term.textarea?.blur();
          scheduleView();
          return;
        }
        view();
      },
      opts,
    );
    el.addEventListener(
      "focusout",
      () => {
        lockSoftKeyboard();
        scheduleView();
      },
      opts,
    );
    const firstRenderSub = term.onRender(() => {
      if (!drawn) {
        drawn = true;
        firstRenderSub.dispose();
        scheduleView();
      }
    });
    subs.push(
      firstRenderSub,
      term.onScroll(captureScroll),
      term.buffer.onBufferChange(syncScrolledUp),
    );
    subs.push(
      listenInput(term, (s, automatic) => {
        const out =
          !automatic && latest.current.transformInput ? latest.current.transformInput(s) : s;
        input(enc.encode(out), automatic);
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
      watchClipboard(
        term,
        () =>
          !writingBackground &&
          clipboardFocused() &&
          el.clientWidth > 0 &&
          el.clientHeight > 0 &&
          latest.current.settings?.clipboardWrite !== false,
        (text) => {
          if (navigator.clipboard?.writeText) doAsync(navigator.clipboard.writeText(text));
        },
      ),
    );
    subs.push(
      term.registerLinkProvider({
        provideLinks(line, done) {
          const { text, starts, ends } = logicalLine(term.buffer.active, line, term.cols);
          done(
            terminalLinks(text, address, getLiveSet(), !!latest.current.onPathLink).map((l) => ({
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
    // Adaptive macOS trackpad + touchscreen scrolling with inertial coasting and
    // slow-network backpressure so remote/lagging TUIs never queue stale scroll floods.
    const ptyPacer = new AdaptivePtyScrollPacer(address.includes("/"));
    const touchVelocity = new TouchVelocityTracker();
    let inertiaFrame = 0;
    let ptyFlushFrame = 0;
    let ptyScrollTimer: ReturnType<typeof setTimeout> | undefined;
    let pointer = { col: 0, row: 0, x: 0, y: 0 };
    let localInertiaAccumPx = 0;

    const isLocalScrollback = () =>
      term.buffer.active.type === "normal" && term.modes.mouseTrackingMode === "none";
    const ptyWheelTarget = () => (term.modes.mouseTrackingMode !== "none" ? "mouse" : "keys");
    const rowHeightPx = () => Math.max(12, el.clientHeight / Math.max(1, term.rows));
    const scrollSpeedSetting = () => finite(latest.current.settings?.scrollSpeed, 1, 0.1, 5);
    const updatePointerCell = (clientX: number, clientY: number) => {
      pointer = pointerPosition(term, screen, clientX, clientY);
    };
    const stopInertia = () => {
      if (inertiaFrame) {
        cancelAnimationFrame(inertiaFrame);
        inertiaFrame = 0;
      }
      localInertiaAccumPx = 0;
    };
    const stopPtyScroll = () => {
      if (ptyFlushFrame) {
        cancelAnimationFrame(ptyFlushFrame);
        ptyFlushFrame = 0;
      }
      if (ptyScrollTimer !== undefined) {
        clearTimeout(ptyScrollTimer);
        ptyScrollTimer = undefined;
      }
      ptyPacer.cancel();
    };
    const stopAllScroll = () => {
      stopInertia();
      stopPtyScroll();
    };
    const emitPtyScroll = (lines: number) => {
      if (!session.ready || lines === 0) return;
      const steps = Math.abs(lines);
      const dir = lines < 0 ? "up" : "down";
      const mouseMode = term.modes.mouseTrackingMode;
      if (mouseMode !== "none") {
        reportWheel(term, lines, pointer);
      } else if (term.buffer.active.type === "alternate") {
        const seq = sendKey(dir, term.modes.applicationCursorKeysMode).repeat(steps);
        input(enc.encode(seq));
      }
    };
    const flushPtyScroll = () => {
      if (ptyFlushFrame) {
        cancelAnimationFrame(ptyFlushFrame);
        ptyFlushFrame = 0;
      }
      if (ptyScrollTimer !== undefined) {
        clearTimeout(ptyScrollTimer);
        ptyScrollTimer = undefined;
      }
      if (dom.signal.aborted || !session.ready || isLocalScrollback()) {
        ptyPacer.cancel();
        return;
      }
      const burst = ptyPacer.takeBurst(performance.now());
      if (!burst) return;
      if (burst.lines !== 0) emitPtyScroll(burst.lines);
      if (burst.waitMs > 0 || ptyPacer.backlog !== 0) {
        ptyScrollTimer = setTimeout(flushPtyScroll, Math.max(8, burst.waitMs || 16));
      }
    };
    // Coalesce sub-frame 120Hz trackpad wheel bursts into a single PTY write per animation frame.
    const schedulePtyFlush = () => {
      if (ptyFlushFrame || ptyScrollTimer !== undefined || dom.signal.aborted) return;
      ptyFlushFrame = requestAnimationFrame(() => {
        ptyFlushFrame = 0;
        flushPtyScroll();
      });
    };
    const startInertia = (initialVelocity: number, mode: InertiaMode) => {
      stopInertia();
      let vel = initialVelocity;
      let prevAt = performance.now();
      localInertiaAccumPx = 0;
      const tick = (now: number) => {
        inertiaFrame = 0;
        if (dom.signal.aborted) return;
        const dt = now - prevAt;
        prevAt = now;
        const step = stepInertia(vel, dt, mode);
        if (step.done) {
          localInertiaAccumPx = 0;
          return;
        }
        vel = step.nextVelocity;
        if (mode === "local") {
          if (!isLocalScrollback()) {
            localInertiaAccumPx = 0;
            return;
          }
          localInertiaAccumPx += step.deltaPx * scrollSpeedSetting();
          const { lines, remainderPx } = consumeTouchScrollPixels(
            localInertiaAccumPx,
            rowHeightPx(),
          );
          localInertiaAccumPx = remainderPx;
          if (lines !== 0) {
            const buf = term.buffer.active;
            if ((lines < 0 && buf.viewportY <= 0) || (lines > 0 && buf.viewportY >= buf.baseY)) {
              localInertiaAccumPx = 0;
              return;
            }
            term.scrollLines(lines);
            captureScroll();
          }
        } else {
          // Immediately abort PTY inertia if the network/TUI starts lagging or buffer changes.
          if (isLocalScrollback() || !session.ready || !ptyPacer.allowPtyInertia(now)) {
            return;
          }
          if (
            ptyPacer.pushPixels(step.deltaPx, rowHeightPx(), scrollSpeedSetting(), "touch", now, {
              target: ptyWheelTarget(),
            })
          ) {
            schedulePtyFlush();
          }
        }
        inertiaFrame = requestAnimationFrame(tick);
      };
      inertiaFrame = requestAnimationFrame(tick);
    };

    // Cancel any active inertia or queued scroll backlog the instant the user types, starts IME
    // composition, or switches buffers.
    let imeComposing = false;
    let shiftWheelAccumPx = 0;
    const clearComposing = () => {
      imeComposing = false;
    };
    subs.push(term.buffer.onBufferChange(stopAllScroll));
    el.addEventListener("keydown", stopAllScroll, { ...opts, capture: true });
    el.addEventListener(
      "compositionstart",
      () => {
        imeComposing = true;
        stopAllScroll();
      },
      { ...opts, capture: true },
    );
    el.addEventListener("compositionend", clearComposing, { ...opts, capture: true });
    el.addEventListener("compositioncancel", clearComposing, { ...opts, capture: true });
    el.addEventListener("focusout", clearComposing, opts);

    // macOS trackpad & mouse wheel pacing for PTY-forwarded TUIs (normal scrollback stays 100% native).
    el.addEventListener(
      "wheel",
      (e) => {
        if (e.ctrlKey || e.metaKey || e.defaultPrevented) return;
        if (isLocalScrollback()) return;
        // Shift+wheel bypasses program mouse reporting to scroll local scrollback (like iTerm2/Ghostty).
        if (e.shiftKey && term.buffer.active.type === "normal") {
          const rowH = rowHeightPx();
          const deltaPx = normalizeWheelDeltaY(e, rowH, term.rows);
          if (deltaPx === 0) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          stopAllScroll();
          shiftWheelAccumPx += deltaPx * scrollSpeedSetting();
          const { lines, remainderPx } = consumeTouchScrollPixels(shiftWheelAccumPx, rowH);
          shiftWheelAccumPx = remainderPx;
          if (lines !== 0) {
            term.scrollLines(lines);
            captureScroll();
          }
          return;
        }
        // Avoid sending synthetic arrow keys into an active IME composition if the palm brushes the trackpad.
        if (imeComposing && term.modes.mouseTrackingMode === "none") return;
        if (Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.4) return;
        const rowH = rowHeightPx();
        const deltaPx = normalizeWheelDeltaY(e, rowH, term.rows);
        if (deltaPx === 0) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        stopInertia();
        updatePointerCell(e.clientX, e.clientY);
        const extRtt = session.getRttMs?.();
        if (extRtt !== undefined) ptyPacer.setExternalRtt(extRtt);
        if (
          ptyPacer.pushPixels(deltaPx, rowH, scrollSpeedSetting(), "wheel", performance.now(), {
            deltaMode: e.deltaMode,
            target: ptyWheelTarget(),
          })
        ) {
          schedulePtyFlush();
        }
      },
      { ...opts, capture: true, passive: false },
    );

    // Touch vertical scroll with macOS/iOS-style inertial coasting on local scrollback and
    // network-aware pacing on mouse-tracking / alternate-screen TUIs.
    let touchId: number | null = null;
    let touchStartX = 0;
    let touchStartY = 0;
    let touchLastY = 0;
    let touchScrollLocked = false;
    let touchLocalAccumPx = 0;
    const findTouch = (list: TouchList) => {
      for (let i = 0; i < list.length; i++) {
        if (list[i]!.identifier === touchId) return list[i]!;
      }
      return null;
    };
    const resetTouch = () => {
      touchId = null;
      touchScrollLocked = false;
      touchLocalAccumPx = 0;
      touchVelocity.reset();
    };
    el.addEventListener(
      "touchstart",
      (e) => {
        lastTouchAt = Date.now();
        stopInertia();
        if (e.touches.length !== 1) {
          resetTouch();
          return;
        }
        const t0 = e.touches[0]!;
        touchId = t0.identifier;
        touchStartX = t0.clientX;
        touchStartY = t0.clientY;
        touchLastY = t0.clientY;
        touchScrollLocked = false;
        touchLocalAccumPx = 0;
        touchVelocity.reset();
      },
      { ...opts, passive: true },
    );
    el.addEventListener(
      "touchmove",
      (e) => {
        if (touchId === null || e.touches.length !== 1) {
          resetTouch();
          return;
        }
        const t0 = findTouch(e.touches);
        if (!t0) return;
        const totalDx = t0.clientX - touchStartX;
        const totalDy = t0.clientY - touchStartY;
        if (!touchScrollLocked) {
          if (Math.abs(totalDy) < 8 && Math.abs(totalDx) < 8) return;
          if (Math.abs(totalDy) < Math.abs(totalDx)) {
            resetTouch();
            return;
          }
          touchScrollLocked = true;
          touchLastY = t0.clientY;
        }
        e.preventDefault();
        const now = performance.now();
        const deltaY = touchLastY - t0.clientY;
        touchLastY = t0.clientY;
        touchVelocity.push(deltaY, now);
        updatePointerCell(t0.clientX, t0.clientY);
        const rowH = rowHeightPx();
        const speed = scrollSpeedSetting();
        if (isLocalScrollback()) {
          touchLocalAccumPx += deltaY * speed;
          const { lines, remainderPx } = consumeTouchScrollPixels(touchLocalAccumPx, rowH);
          touchLocalAccumPx = remainderPx;
          if (lines !== 0) {
            term.scrollLines(lines);
            captureScroll();
          }
        } else if (session.ready) {
          const extRtt = session.getRttMs?.();
          if (extRtt !== undefined) ptyPacer.setExternalRtt(extRtt);
          if (
            ptyPacer.pushPixels(deltaY, rowH, speed, "touch", now, {
              target: ptyWheelTarget(),
            })
          ) {
            schedulePtyFlush();
          }
        }
      },
      { ...opts, passive: false },
    );
    el.addEventListener(
      "touchend",
      () => {
        const now = performance.now();
        const releaseVelocity = touchScrollLocked ? touchVelocity.velocity(now) : 0;
        resetTouch();
        if (releaseVelocity === 0) return;
        if (isLocalScrollback()) {
          startInertia(releaseVelocity, "local");
        } else if (session.ready && ptyPacer.allowPtyInertia(now)) {
          startInertia(releaseVelocity, "pty");
        }
      },
      { ...opts, passive: true },
    );
    el.addEventListener("touchcancel", resetTouch, { ...opts, passive: true });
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
    const sink: Parameters<Attachment["open"]>[2] = {
      data: (bytes) => {
        ptyPacer.onOutput(performance.now());
        if (ptyPacer.backlog !== 0) {
          if (ptyScrollTimer !== undefined) {
            clearTimeout(ptyScrollTimer);
            ptyScrollTimer = undefined;
          }
          schedulePtyFlush();
        }
        return coalescer.push(
          bytes,
          latest.current.visible === false || document.hidden,
          !clipboardFocused() || latest.current.settings?.clipboardWrite === false,
        );
      },
      ready() {
        measure();
        setPhase("ready");
        setEndDetail({});
        latest.current.onStatus?.(address, "ready");
        if (
          !latest.current.suppressAutoFocus &&
          latest.current.focused &&
          latest.current.visible !== false &&
          !document.activeElement?.closest?.(".hd-touch-dock")
        )
          term.focus();
        scheduleView();
      },
      end(event) {
        scheduleMeasure();
        const applyEnd = () => {
          if (dom.signal.aborted) return;
          if (event.reset) {
            // Replay buffer rotated during a long disconnect/hidden window.
            // If this pane is currently hidden, defer re-attach until visible
            // so background tabs consume zero cross-border bandwidth.
            setPhase("connecting");
            setEndDetail({ message: event.message });
            setActivity("");
            if (latest.current.visible === false || document.hidden) {
              pendingResetRef.current = true;
              return;
            }
            const waitMs = Math.max(0, 1500 - (Date.now() - lastAutoResetAt.current));
            if (autoResetTimer.current !== undefined) clearTimeout(autoResetTimer.current);
            autoResetTimer.current = setTimeout(() => {
              autoResetTimer.current = undefined;
              if (!dom.signal.aborted) {
                lastAutoResetAt.current = Date.now();
                retry();
              }
            }, waitMs);
            return;
          }
          setPhase(event.kind);
          setEndDetail({ message: event.message, code: event.code });
          setActivity("");
          latest.current.onStatus?.(address, event.kind, event.message);
          view();
        };
        if (coalescer.isBusy) void coalescer.flush().finally(applyEnd);
        else applyEnd();
      },
    };
    measure(true);
    return () => {
      dom.abort();
      mountedTerminals.delete(el);
      unsubTheme?.();
      unsubTheme = undefined;
      resizeObserver.disconnect();
      io?.disconnect();
      cancelAnimationFrame(measureFrame);
      cancelAnimationFrame(viewFrame);
      if (resizeTimer !== undefined) {
        clearTimeout(resizeTimer);
        resizeTimer = undefined;
      }
      pendingResetRef.current = false;
      stopAllScroll();
      unregister?.();
      if (viewed) latest.current.onViewed?.(address, false);
      coalescer.dispose();
      session.dispose();
      const pending = [...pendingWrites];
      pendingWrites.clear();
      for (const done of pending) done();
      for (const sub of subs) sub.dispose();
      search.dispose();
      term.dispose();
      ref.current = null;
      el.replaceChildren();
    };
  }, [address, attempt]);
  const prevVisible = React.useRef(props.visible !== false);
  React.useLayoutEffect(() => {
    const r = ref.current;
    const isVisible = props.visible !== false;
    const becameVisible = isVisible && !prevVisible.current;
    prevVisible.current = isVisible;
    if (!r) return;
    if (becameVisible) {
      if (pendingResetRef.current) {
        pendingResetRef.current = false;
        lastAutoResetAt.current = Date.now();
        retry();
        return;
      }
      r.measure();
      r.syncColors();
      const flushed = r.flushHidden();
      r.restoreScroll();
      if (flushed) {
        void flushed.then(() => {
          if (latest.current.visible !== false) ref.current?.restoreScroll();
        });
      }
    }
    if (props.suppressAutoFocus) {
      if (!isVisible && document.activeElement === r.term.textarea) {
        r.term.textarea?.setAttribute("inputmode", "none");
        r.term.textarea?.blur();
      }
    } else if (props.focused && isVisible && !document.activeElement?.closest?.(".hd-touch-dock")) {
      r.term.focus();
    }
    r.view();
  }, [props.focused, props.visible, props.suppressAutoFocus]);
  React.useEffect(() => {
    const ta = ref.current?.term.textarea;
    if (!ta) return;
    if (props.suppressAutoFocus) {
      if (document.activeElement !== ta) ta.setAttribute("inputmode", "none");
    } else {
      ta.removeAttribute("inputmode");
    }
  }, [props.suppressAutoFocus, attempt]);
  const settingsKey = appearanceKey(props.settings);
  React.useEffect(() => {
    const r = ref.current;
    if (!r || r.appliedSettingsKey === settingsKey) return;
    r.appliedSettingsKey = settingsKey;
    const options = appearance(props.settings);
    const nextLetterSpacing = letterSpacingOf(options, props.settings?.cellWidth);
    const cur = r.term.options;
    let geometryChanged = false;
    for (const [k, v] of Object.entries(options) as Array<
      [keyof typeof options, (typeof options)[keyof typeof options]]
    >) {
      if (cur[k] !== v) {
        (cur as Record<string, unknown>)[k] = v;
        if (
          k === "fontSize" ||
          k === "fontFamily" ||
          k === "lineHeight" ||
          k === "fontWeight" ||
          k === "fontWeightBold"
        )
          geometryChanged = true;
      }
    }
    if (cur.letterSpacing !== nextLetterSpacing) {
      cur.letterSpacing = nextLetterSpacing;
      geometryChanged = true;
    }
    if (geometryChanged) r.measure(true);
    r.syncColors();
  }, [settingsKey, attempt]);
  React.useEffect(() => {
    const r = ref.current;
    if (!r || r.appliedTheme === props.settings?.theme) return;
    r.appliedTheme = props.settings?.theme;
    r.applyTheme();
  }, [props.settings?.theme, attempt]);
  React.useEffect(() => {
    if (find) ref.current?.find(query, false);
  }, [find, query, attempt]);
  const statusText =
    phase === "lost"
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
      data-phase={phase}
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
        {loaderMounted && (
          <div
            className="hd-term-loading"
            data-leaving={phase !== "connecting" ? "true" : undefined}
            role="status"
            aria-live="polite"
          >
            <div className="hd-term-skel" aria-hidden="true">
              <span style={{ width: "42%" }} />
              <span style={{ width: "74%" }} />
              <span style={{ width: "58%" }} />
              <span style={{ width: "66%" }} />
              <span style={{ width: "31%" }} />
            </div>
            <div className="hd-term-loading-pill">
              <span className="hd-loader-ring" aria-hidden="true" />
              <span className="hd-term-loading-text">{t("termConnecting")}</span>
              <code className="hd-term-loading-addr">{address}</code>
            </div>
          </div>
        )}
      </div>
      {scrolledUp && (
        <button
          type="button"
          className="hd-term-scroll-bottom"
          aria-label={t("touchScrollToBottom")}
          title={t("touchScrollToBottom")}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => {
            ref.current?.term.scrollToBottom();
            setScrolledUp(false);
          }}
        >
          <IconArrowDown size={14} />
        </button>
      )}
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
