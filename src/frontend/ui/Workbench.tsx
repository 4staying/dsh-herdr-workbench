import * as React from "react";
import doneSound from "../../assets/herdr/sounds/done.mp3";
import requestSound from "../../assets/herdr/sounds/request.mp3";
import bundledPrograms from "../../assets/herdr/programs.json" with { type: "json" };
import type {
  CoreCandidateOrigin,
  CoreCandidatesPayload,
  HostEnvironment,
  WorkbenchClient,
} from "../../protocol/index.ts";
import { HostEnvContext, resolveHostEnv } from "../host-env.ts";
import {
  createTranslator,
  I18nContext,
  machineStateLabel,
  statusLabel,
  type MessageKey,
  type Translator,
} from "../i18n.ts";
import {
  children,
  chromeNames,
  isContainer,
  normalizeChrome,
  panes,
  qualify,
  renderChrome,
  resetShipped,
  updateChrome,
  visibleNodes,
  wakeTabForTerminal,
  type ChromeRegion,
  type LayoutNode,
  type LayoutTab,
  type ScreenState,
} from "../layout/index.ts";
import { act, type Args, type Controls } from "../model/actions.ts";
import { CLOSE_COMMANDS, expandBinding, resolveKey } from "../model/keymap.ts";
import { cleanPrefs, defaults, WORKBENCH_THEMES, type Prefs } from "../model/prefs.ts";
import {
  applyStickyToTypedText,
  consumeOneShotModifiers,
  hasActiveSticky,
  INITIAL_STICKY_MODIFIERS,
  shouldShowTouchDock,
  shouldSuppressAutoKeyboard,
  shouldUseMobileFloatingChrome,
  type StickyModifiers,
} from "../model/touch-input.ts";
import {
  dismissToast,
  enqueueToast,
  pruneToasts,
  TOAST_TTL_MS,
  type Toast,
} from "../model/toast.ts";
import { Workspace, where } from "../model/workspace.ts";
import { clearActivePaneDrag, setActivePaneDrag } from "../model/pane-drag.ts";
import {
  applyOptimisticOrder,
  computeReorderState,
  type ReorderSlot,
} from "../model/list-reorder.ts";
import { WarmTabPool } from "../model/warm-pool.ts";
import {
  AgentList,
  PeekBar,
  TerminalPane,
  XTERM_CSS,
  initialTerminalView,
  backgroundTerminals,
  priority,
  statusOf,
  terminalTitle,
  useAgentActivity,
  type AgentAction,
  type TerminalDispatch,
} from "../surface/index.ts";
import { quotePaths } from "../surface/terminal-tools.ts";
import { Feedback, KeyHelp, Picker, Welcome } from "./Extras.tsx";
import {
  IconAlert,
  IconChevronDown,
  IconChevronRight,
  IconChevronsLeft,
  IconClose,
  IconCommand,
  IconFolder,
  IconGear,
  IconGrip,
  IconKeyboard,
  IconLayers,
  IconMaximize,
  IconMinimize,
  IconMoon,
  IconMore,
  IconPanelLeft,
  IconPlus,
  IconPower,
  IconRefresh,
  IconSearch,
  IconServer,
  IconSpinner,
  IconSplitDown,
  IconSplitRight,
  IconSun,
  IconTerminal,
  IconWorkbench,
} from "./Icons.tsx";
import { Modal, Prompt } from "./Modal.tsx";
import {
  MobileFloatHub,
  type MobileFloatPaneInfo,
  type MobileFloatTabItem,
} from "./MobileFloatHub.tsx";
import { NodeView } from "./PaneTree.tsx";
import { Launcher, Machines, Palette, Settings, Updates } from "./Panels.tsx";
import { TouchDock } from "./TouchDock.tsx";
import css from "./workbench.css";

const pendingLocalSaves = new Map<string, unknown>();
let localSaveTimer: ReturnType<typeof setTimeout> | undefined;

function flushPersisted() {
  if (typeof window !== "undefined") window.removeEventListener("pagehide", flushPersisted);
  if (localSaveTimer !== undefined) {
    clearTimeout(localSaveTimer);
    localSaveTimer = undefined;
  }
  if (!pendingLocalSaves.size) return;
  for (const [k, v] of pendingLocalSaves) {
    try {
      localStorage.setItem("herdr." + k, JSON.stringify(v));
    } catch {}
  }
  pendingLocalSaves.clear();
}

function stored<T>(k: string, f: T): T {
  if (pendingLocalSaves.has(k)) return pendingLocalSaves.get(k) as T;
  try {
    return JSON.parse(localStorage.getItem("herdr." + k) ?? "null") ?? f;
  } catch {
    return f;
  }
}

function persist(k: string, v: unknown) {
  pendingLocalSaves.set(k, v);
  if (localSaveTimer === undefined && typeof window !== "undefined") {
    window.addEventListener("pagehide", flushPersisted);
  }
  if (localSaveTimer === undefined) {
    localSaveTimer = setTimeout(flushPersisted, 100);
    (localSaveTimer as unknown as { unref?: () => void }).unref?.();
  }
}

const txt = (e: unknown) => (e instanceof Error ? e.message : String(e));

type CoreOriginKey = CoreCandidateOrigin;
type CoreCandidatesInfo = CoreCandidatesPayload;

const CORE_ORIGINS = new Set<CoreOriginKey>([
  "configured",
  "homebrew",
  "app-bundle",
  "local-bin",
  "cargo",
  "mise",
  "nix",
  "system",
  "custom",
]);

function coreOriginLabel(t: Translator, origin: string): string {
  return CORE_ORIGINS.has(origin as CoreOriginKey)
    ? t(`coreOrigin.${origin as CoreOriginKey}` as MessageKey)
    : t("coreOrigin.custom");
}

const EMPTY_VIEWED: readonly string[] = [];
const MAX_WARM_TABS = 8;
const MAX_WARM_PANES = 12;
const WARM_TAB_IDLE_MS = 5 * 60 * 1000;

const soundPool = new Map<string, HTMLAudioElement>();
function playSound(src: string) {
  let audio = soundPool.get(src);
  if (!audio) {
    audio = new Audio(src);
    soundPool.set(src, audio);
  } else {
    audio.currentTime = 0;
  }
  void audio.play().catch(() => {});
}

function firstTerminalPane(node: LayoutNode): LayoutNode | undefined {
  if (!isContainer(node)) return node.content?.terminal ? node : undefined;
  for (const c of children(node)) {
    const found = firstTerminalPane(c);
    if (found) return found;
  }
  return undefined;
}

function hasRegion(r: ChromeRegion | null, id: string): boolean {
  if (!r) return false;
  if (r.id === id) return true;
  return r.children.some((c) => hasRegion(c, id));
}

function hasRegionKind(r: ChromeRegion | null, kind: string): boolean {
  if (!r) return false;
  if (r.kind === kind) return true;
  return r.children.some((c) => hasRegionKind(c, kind));
}

const WORKBENCH_STYLE_TEXT = css + "\n" + XTERM_CSS;
const warmSnapshots = new WeakMap<WorkbenchClient, ReturnType<Workspace["exportWarmSnapshot"]>>();

const WorkbenchStyles = React.memo(function WorkbenchStyles() {
  React.useLayoutEffect(() => {
    if (typeof document === "undefined" || !document.head) return;
    // Own the actual node. An old activation must not remove a newer
    // workbench's CSS, even if both were mounted in the same document.
    const el = document.createElement("style");
    el.dataset.herdrWorkbench = "";
    el.textContent = WORKBENCH_STYLE_TEXT;
    document.head.appendChild(el);
    return () => el.remove();
  }, []);
  if (typeof document !== "undefined" && document.head) return null;
  return <style>{WORKBENCH_STYLE_TEXT}</style>;
});

interface BoundTerminalProps {
  address: string;
  paneId?: string;
  machine: string;
  viewer: string;
  tabActive: boolean;
  paneHidden: boolean;
  focused: boolean;
  visible: boolean;
  suppressAutoFocus: boolean;
  live: readonly string[];
  prefs: Prefs;
  rightClick: "menu" | "program";
  api: WorkbenchClient;
  w: Workspace;
  onViewed: (address: string, on: boolean) => void;
  onShortcut: (
    ev: KeyboardEvent,
    dispatch?: TerminalDispatch,
  ) => "handled" | "terminal" | undefined;
  onPeek: (address: string) => void;
  onPathLink: (address: string, path: string) => Promise<void>;
  transformInput?: (text: string) => string;
  register: (address: string, dispatch: TerminalDispatch) => () => void;
  viewerCommands: React.RefObject<Map<string, TerminalDispatch>>;
  focusAddr: React.RefObject<string | undefined>;
  focusViewer: React.RefObject<{ key: string; address: string; model: boolean } | null>;
  popupRef: React.RefObject<(name: string, args?: Args) => void>;
}

const BoundTerminal = React.memo(function BoundTerminal({
  address,
  paneId,
  machine,
  viewer,
  tabActive,
  paneHidden,
  focused,
  visible,
  suppressAutoFocus,
  live,
  prefs,
  rightClick,
  api,
  w,
  onViewed,
  onShortcut,
  onPeek,
  onPathLink,
  transformInput,
  register,
  viewerCommands,
  focusAddr,
  focusViewer,
  popupRef,
}: BoundTerminalProps) {
  const registerCommands = React.useCallback(
    (a: string, f: TerminalDispatch) => {
      const remove = register(a, f);
      viewerCommands.current.set(viewer, f);
      return () => {
        remove();
        if (viewerCommands.current.get(viewer) === f) viewerCommands.current.delete(viewer);
      };
    },
    [register, viewerCommands, viewer],
  );
  const onFocus = React.useCallback(() => {
    if (!tabActive || paneHidden) return;
    focusAddr.current = address;
    focusViewer.current = { address, key: viewer, model: !!paneId };
    if (paneId && w.selected(machine).p?.id !== paneId)
      w.view({ type: "pane.focus", pane: paneId }, machine);
  }, [tabActive, paneHidden, address, viewer, paneId, machine, w, focusAddr, focusViewer]);
  const onContextMenu = React.useCallback(
    (a: string) => popupRef.current("menu", { address: a, viewer, pane: paneId, machine }),
    [popupRef, viewer, paneId, machine],
  );
  return (
    <TerminalPane
      key={address}
      address={address}
      attach={api.attach}
      pasteFiles={api.pasteFiles}
      focused={focused}
      visible={visible}
      suppressAutoFocus={suppressAutoFocus}
      liveAddresses={live}
      onViewed={onViewed}
      registerCommands={registerCommands}
      onShortcut={onShortcut}
      settings={prefs}
      onPeek={onPeek}
      onPathLink={onPathLink}
      transformInput={transformInput}
      rightClick={rightClick}
      onFocus={onFocus}
      onContextMenu={onContextMenu}
    />
  );
});

interface TabLayerProps {
  active: boolean;
  tab: LayoutTab;
  machine: string;
  w: Workspace;
  zoom: string | null;
  activePane?: string;
  live: readonly string[];
  prefs: Prefs;
  shown: Record<string, string>;
  renderLeaf: (n: LayoutNode, hiddenByZoom: boolean) => React.ReactNode;
}

const TabLayer = React.memo(
  function TabLayer({ active, tab, machine, w, zoom, activePane, renderLeaf }: TabLayerProps) {
    const singlePane = !!zoom || visibleNodes(tab.root).length <= 1;
    return (
      <div
        className={active ? "hd-tab-layer hd-tab-layer-active" : "hd-tab-layer"}
        data-active-tab={active ? "true" : undefined}
        data-single-pane={singlePane ? "true" : undefined}
        aria-hidden={!active || undefined}
      >
        <NodeView
          node={tab.root}
          w={w}
          tab={tab.id}
          machine={machine}
          leaf={renderLeaf}
          zoomedPane={zoom}
          activePane={activePane}
        />
      </div>
    );
  },
  (prev, next) => {
    if (prev.active || next.active) return false;
    return (
      prev.tab === next.tab &&
      prev.machine === next.machine &&
      prev.zoom === next.zoom &&
      prev.live === next.live &&
      prev.prefs === next.prefs &&
      prev.shown === next.shown
    );
  },
);

export function Workbench({
  api,
  t: rawT,
  host,
}: {
  api: WorkbenchClient;
  t?: ((s: string, params?: Record<string, unknown>) => string) | Translator;
  host?: Partial<HostEnvironment>;
}) {
  const hostEnv = React.useMemo(() => resolveHostEnv(host), [host]);
  const t = React.useMemo(
    () =>
      createTranslator(
        rawT as ((key: string, params?: Record<string, unknown>) => string) | undefined,
      ),
    [rawT],
  );
  const tRef = React.useRef(t);
  tRef.current = t;
  const w = React.useMemo(() => {
    const inst = new Workspace(api);
    const shouldResume =
      typeof sessionStorage !== "undefined" && sessionStorage.getItem("herdr.connected") === "true";
    const cached = warmSnapshots.get(api);
    if (cached) {
      inst.hydrateWarmSnapshot(cached);
    }
    if (shouldResume) {
      inst.phase = "connecting";
    }
    return inst;
  }, [api]);
  React.useSyncExternalStore(w.subscribe, w.snapshot);
  const [id] = React.useState(() => crypto.randomUUID());
  const root = React.useRef<HTMLElement>(null);
  const [modal, M] = React.useState(""),
    [detail, D] = React.useState<Args>({}),
    [question, Q] = React.useState<{
      text: string;
      value?: string;
      answer: (value: string | null) => void;
    } | null>(null);
  const [prefs, F] = React.useState<Prefs>(() => cleanPrefs(stored("preferences", null))),
    [chrome, C] = React.useState(() => normalizeChrome(stored("chrome", null as unknown))),
    [msg, Msg] = React.useState(""),
    [toasts, setToasts] = React.useState<Toast[]>([]),
    [viewed, V] = React.useState<string[]>([]);
  React.useLayoutEffect(() => {
    w.launchView = (kind) =>
      root.current ? initialTerminalView(root.current, prefs, kind) : undefined;
    return () => {
      w.launchView = undefined;
    };
  }, [w, prefs]);
  const [coreInfo, setCoreInfo] = React.useState<CoreCandidatesInfo | null>(() => {
    try {
      const raw = JSON.parse(sessionStorage.getItem("herdr.coreInfo") ?? "null");
      return raw && Array.isArray(raw.candidates) ? (raw as CoreCandidatesInfo) : null;
    } catch {
      return null;
    }
  });
  const [coreLoading, setCoreLoading] = React.useState(false);
  const [coreSwitching, setCoreSwitching] = React.useState(false);
  const [coreError, setCoreError] = React.useState("");
  const coreSeq = React.useRef(0);
  const coreMounted = React.useRef(true);
  const coreInFlight = React.useRef<Promise<void> | null>(null);
  React.useEffect(() => {
    coreMounted.current = true;
    return () => {
      coreMounted.current = false;
    };
  }, []);
  const saveCoreInfo = (info: CoreCandidatesInfo) => {
    setCoreInfo(info);
    try {
      sessionStorage.setItem("herdr.coreInfo", JSON.stringify(info));
    } catch {}
  };
  const loadCoreCandidates = React.useCallback(
    async (refresh = false) => {
      if (!refresh && coreInFlight.current) return coreInFlight.current;
      const seq = ++coreSeq.current;
      setCoreLoading(true);
      setCoreError("");
      const runTask = (async () => {
        try {
          const result = (await api.call("coreCandidates", { refresh })) as CoreCandidatesInfo;
          if (!coreMounted.current || seq !== coreSeq.current) return;
          saveCoreInfo(result);
        } catch (e) {
          if (!coreMounted.current || seq !== coreSeq.current) return;
          setCoreError(txt(e));
        } finally {
          if (coreMounted.current && seq === coreSeq.current) setCoreLoading(false);
        }
      })();
      let tracked: Promise<void> | undefined;
      tracked = runTask.finally(() => {
        if (coreInFlight.current === tracked) coreInFlight.current = null;
      });
      coreInFlight.current = tracked;
      return tracked;
    },
    [api],
  );
  const loadCoreCached = React.useCallback(() => {
    void loadCoreCandidates(false);
  }, [loadCoreCandidates]);
  const refreshCoreNow = React.useCallback(() => {
    void loadCoreCandidates(true);
  }, [loadCoreCandidates]);
  const pickCoreCandidate = React.useCallback(
    async (path: string) => {
      const seq = ++coreSeq.current;
      setCoreSwitching(true);
      setCoreError("");
      try {
        const result = (await api.call("selectCore", { path })) as CoreCandidatesInfo;
        if (!coreMounted.current || seq !== coreSeq.current) return;
        saveCoreInfo(result);
      } catch (e) {
        if (!coreMounted.current || seq !== coreSeq.current) return;
        setCoreError(tRef.current("coreSwitchFailed", { error: txt(e) }));
      } finally {
        if (coreMounted.current && seq === coreSeq.current) setCoreSwitching(false);
      }
    },
    [api],
  );
  React.useEffect(() => {
    if (w.phase !== "off") return;
    if (sessionStorage.getItem("herdr.connected") === "true") return;
    void loadCoreCandidates(false);
  }, [w.phase, loadCoreCandidates]);
  const [viewportSize, setViewportSize] = React.useState<{ width: number; height: number }>(() => ({
    width: typeof window !== "undefined" ? window.innerWidth : 1024,
    height: typeof window !== "undefined" ? window.innerHeight : 768,
  }));
  const isNarrow = viewportSize.width <= 768;
  const [kbInset, setKbInset] = React.useState(0);
  const [mobileFloatOpen, setMobileFloatOpen] = React.useState(false);
  const [touchEnv, setTouchEnv] = React.useState(() => ({
    coarsePointer:
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(pointer: coarse)").matches
        : false,
    hoverNone:
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(hover: none)").matches
        : false,
  }));
  const suppressAutoKeyboard = shouldSuppressAutoKeyboard({
    width: viewportSize.width,
    coarsePointer: touchEnv.coarsePointer,
    hoverNone: touchEnv.hoverNone,
  });
  const isNarrowRef = React.useRef(isNarrow);
  isNarrowRef.current = isNarrow;
  const [sidebarMode, setSidebarModeState] = React.useState<"open" | "hidden">(() => {
    if (typeof window !== "undefined" && window.innerWidth <= 768) return "hidden";
    const saved = stored<string>("sidebar.mode", "open");
    return saved === "hidden" ? "hidden" : "open";
  });
  const [sidebarWidth, setSidebarWidthState] = React.useState<number>(() => {
    const saved = stored<number>("sidebar.width", 238);
    return typeof saved === "number" && Number.isFinite(saved)
      ? Math.max(180, Math.min(380, saved))
      : 238;
  });
  const sidebarEl = React.useRef<HTMLDivElement>(null);
  const [foldedMachines, setFoldedMachines] = React.useState<Set<string>>(() => new Set());
  const [spacesFolded, setSpacesFolded] = React.useState(false);
  const [stickyMods, setStickyMods] = React.useState<StickyModifiers>(INITIAL_STICKY_MODIFIERS);
  const stickyModsRef = React.useRef(stickyMods);
  stickyModsRef.current = stickyMods;
  const composerEnterTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  React.useEffect(() => {
    return () => {
      if (composerEnterTimer.current !== undefined) clearTimeout(composerEnterTimer.current);
    };
  }, []);
  React.useEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const sync = () => {
      raf = 0;
      const wPx = el.clientWidth;
      const hPx = el.clientHeight;
      if (wPx > 0 || hPx > 0) {
        setViewportSize((prev) =>
          prev.width === wPx && prev.height === hPx ? prev : { width: wPx, height: hPx },
        );
      }
    };
    sync();
    const ro = new ResizeObserver(() => {
      if (!raf) raf = requestAnimationFrame(sync);
    });
    ro.observe(el);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);
  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const coarse = window.matchMedia("(pointer: coarse)");
    const hover = window.matchMedia("(hover: none)");
    const sync = () => setTouchEnv({ coarsePointer: coarse.matches, hoverNone: hover.matches });
    sync();
    coarse.addEventListener?.("change", sync);
    hover.addEventListener?.("change", sync);
    return () => {
      coarse.removeEventListener?.("change", sync);
      hover.removeEventListener?.("change", sync);
    };
  }, []);
  // Keep bottom touch dock above mobile/tablet virtual keyboards using VisualViewport.
  React.useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return;
    const vv = window.visualViewport;
    const syncInset = () => {
      const el = root.current;
      if (!el) return;
      const inset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      el.style.setProperty("--hd-kb-inset", `${inset}px`);
      setKbInset((prev) => (prev === inset ? prev : inset));
    };
    syncInset();
    vv.addEventListener("resize", syncInset);
    vv.addEventListener("scroll", syncInset);
    return () => {
      vv.removeEventListener("resize", syncInset);
      vv.removeEventListener("scroll", syncInset);
      root.current?.style.removeProperty("--hd-kb-inset");
    };
  }, []);
  const setSidebarMode = React.useCallback((mode: "open" | "hidden") => {
    if (!isNarrowRef.current) persist("sidebar.mode", mode);
    setSidebarModeState(mode);
  }, []);
  const prevNarrowRef = React.useRef(isNarrow);
  React.useEffect(() => {
    if (isNarrow && !prevNarrowRef.current) {
      setSidebarModeState("hidden");
    }
    prevNarrowRef.current = isNarrow;
  }, [isNarrow]);
  const setSidebarWidth = React.useCallback((width: number) => {
    const clamped = Math.max(180, Math.min(380, Math.round(width)));
    persist("sidebar.width", clamped);
    setSidebarWidthState(clamped);
  }, []);
  const toggleSidebarVisibility = React.useCallback(() => {
    setSidebarMode(sidebarMode === "hidden" ? "open" : "hidden");
  }, [sidebarMode, setSidebarMode]);
  const toggleMachineFold = (machine: string) =>
    setFoldedMachines((prev) => {
      const next = new Set(prev);
      if (next.has(machine)) next.delete(machine);
      else next.add(machine);
      return next;
    });
  const commands = React.useRef(new Map<string, TerminalDispatch[]>()),
    order = React.useRef<string[]>([]),
    focusAddr = React.useRef<string | undefined>(undefined),
    askPending = React.useRef<((v: string | null) => void) | null>(null),
    runner = React.useRef<(c: string, a: Args, script?: boolean) => Promise<any>>(async () => null);
  const { s, t: tab, p, v, d } = w.selection,
    m = w.machine;
  const online = w.phase === "online",
    allowed = online && w.docs.has(m) && !w.failures.has(m);
  const tracked = useAgentActivity({
    terminals: w.terms,
    viewed: modal || question ? EMPTY_VIEWED : viewed,
    disabled: !online,
    onError: (e) => w.report(e),
    onSeen: (address, turn) =>
      api.call("label", {
        terminal: address,
        labels: { "herdr.seen": String(turn) },
      }),
    onNotice: (n) => {
      const [machine, local] = where(n.address);
      w.setScreen(machine, wakeTabForTerminal(w.screen(machine), w.doc(machine), local));
      w.changed();
      if (n.toast)
        setToasts((prev) =>
          enqueueToast(prev, {
            id: crypto.randomUUID(),
            address: n.address,
            kind: n.kind,
            at: Date.now(),
          }),
        );
      if (prefs.sounds) {
        playSound(n.kind === "blocked" ? requestSound : doneSound);
      }
      if (
        n.toast &&
        prefs.alerts &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      ) {
        const alert = new Notification(`Herdr · ${statusLabel(tRef.current, n.kind)}`, {
          body: n.address,
        });
        alert.onclick = () => {
          window.focus();
          void runner.current("agent.focus", { terminal: n.address }).catch(() => {});
          alert.close();
        };
      }
    },
  });
  const termIndex = React.useMemo(() => {
    const byAddress = new Map<string, (typeof w.terms)[number]>();
    const statusByAddress = new Map<string, string>();
    const tabRank = new Map<string, number>();
    const tabBest = new Map<string, string>();
    const spaceRank = new Map<string, number>();
    const spaceBest = new Map<string, string>();
    const live: string[] = [];
    let agents = 0;
    let blocked = 0;
    let working = 0;
    let urgentAddress: string | undefined;
    for (const term of w.terms) {
      live.push(term.address);
      byAddress.set(term.address, term);
      const resolved = statusOf(term, tracked.get(term.address)?.seen);
      if (!resolved) continue;
      statusByAddress.set(term.address, resolved);
      agents++;
      if (resolved === "blocked") {
        blocked++;
        urgentAddress ??= term.address;
      } else if (resolved === "working") {
        working++;
      }
      const value = priority[resolved] ?? 0;
      if (term.tab && value > (tabRank.get(term.tab) ?? 0)) {
        tabRank.set(term.tab, value);
        tabBest.set(term.tab, resolved);
      }
      if (term.space && value > (spaceRank.get(term.space) ?? 0)) {
        spaceRank.set(term.space, value);
        spaceBest.set(term.space, resolved);
      }
    }
    return {
      live,
      byAddress,
      statusByAddress,
      tabBest,
      spaceBest,
      agents,
      blocked,
      working,
      urgentAddress,
    };
  }, [w.terms, tracked]);
  const liveRef = React.useRef<string[]>([]);
  const live = React.useMemo(() => {
    const next = termIndex.live;
    const prev = liveRef.current;
    if (prev.length === next.length && prev.every((a, i) => a === next[i])) return prev;
    liveRef.current = next;
    return next;
  }, [termIndex.live]);
  const rawByAddress = w.rawByAddress;
  const peek = v.peek ? termIndex.byAddress.get(v.peek) : undefined;
  const popup = (name: string, args: Args = {}) => {
    M(name);
    D(args);
  };
  const popupRef = React.useRef(popup);
  popupRef.current = popup;
  // Auto-prune expired agent attention toasts with a single timer (zero polling when empty).
  React.useEffect(() => {
    if (!toasts.length) return;
    const now = Date.now();
    let soonest = Infinity;
    for (const item of toasts) {
      const rem = item.at + TOAST_TTL_MS - now;
      if (rem < soonest) soonest = rem;
    }
    const timer = setTimeout(
      () => setToasts((prev) => pruneToasts(prev, Date.now())),
      Math.max(50, soonest + 25),
    );
    return () => clearTimeout(timer);
  }, [toasts]);
  const setPrefs = (p: Prefs) => {
    persist("preferences", p);
    F(p);
  };
  const ask = (text: string, value?: string) =>
    new Promise<string | null>((resolve) => {
      if (askPending.current) askPending.current(null);
      const answer = (v: string | null) => {
        askPending.current = null;
        Q(null);
        resolve(v);
      };
      askPending.current = answer;
      Q({ text, value, answer });
    });
  function dismiss() {
    if (question) question.answer(null);
    else if (modal) M("");
    else if (peek) w.view({ type: "terminal.peek", terminal: null });
  }
  function measure() {
    const scope = root.current?.querySelector(".hd-tab-layer-active") ?? root.current;
    return new Map(
      Array.from(scope?.querySelectorAll<HTMLElement>("[data-hd-node]") ?? [], (el) => [
        el.dataset.hdNode!,
        el.getBoundingClientRect(),
      ]),
    );
  }
  function runChrome(command: string, a: Args) {
    const next = updateChrome(chrome, { type: command, ...a } as any);
    persist("chrome", next);
    C(next);
    return { layouts: chromeNames(next) };
  }
  const ui: Controls = {
    ask,
    formatClosePrompt: (preview) =>
      t(preview.terminals.length ? "confirmClose" : "confirmCloseEmpty", {
        kind: t(`kind.${preview.kind}` as MessageKey),
        name: preview.name,
        targets: preview.terminals.join(t("_lang") === "zh" ? "、" : ", "),
      }),
    dialog: popup,
    modal: () => modal,
    dismiss,
    term: (a) =>
      (focusViewer.current?.address === a && viewerCommands.current.get(focusViewer.current.key)) ||
      commands.current.get(a)?.at(-1),
    nonModelFocus: () =>
      !!peek ||
      !!(
        focusViewer.current &&
        !focusViewer.current.model &&
        viewerCommands.current.has(focusViewer.current.key)
      ),
    scriptScreen: () => ({
      zoom: prefs.zoom,
      fontSize: prefs.fontSize ?? 14,
      uiFontSize: 13,
      layout: chrome.name,
      focusedPane: p ? qualify(p.id, m) : null,
      agent: composedAgent ?? null,
      agentOrder: order.current,
      overlays: modal ? [modal] : [],
      floats: {},
      errors: w.error ? [w.error] : [],
    }),
    focusAddr: () =>
      peek
        ? peek.address
        : focusAddr.current && commands.current.has(focusAddr.current)
          ? focusAddr.current
          : undefined,
    order: () => order.current,
    measure,
    chrome: runChrome,
    zoom: (delta) =>
      setPrefs({
        ...prefs,
        zoom:
          delta === null
            ? 1
            : Math.min(3, Math.max(0.5, Math.round((prefs.zoom + delta) * 10) / 10)),
      }),
    reset: () => {
      persist("preferences.backup", prefs);
      persist("chrome.backup", chrome);
      setPrefs({ ...prefs, keys: defaults().keys });
      const c = resetShipped(chrome);
      persist("chrome", c);
      C(c);
      M("");
      Msg(t("resetDone"));
    },
  };
  const run = async (c: string, a: Args = {}, script = false) => {
    try {
      return await act(w, ui, c, a, script);
    } catch (e) {
      w.report(e);
      throw e;
    }
  };
  runner.current = run;
  const fire = (c: string, a: Args = {}) => {
    void run(c, a).catch(() => {});
  };

  React.useEffect(() => {
    let active = true;
    const shouldResume = sessionStorage.getItem("herdr.connected") === "true";
    if (shouldResume) void w.connect();
    // Display names for agents/pane headers: skip redundant Host RPC when already hydrated
    // from a warm panel snapshot; otherwise load in background without blocking connect.
    if (!w.programLookup.size) {
      void (async () => {
        try {
          const value = await api.call("programs", {});
          if (!active) return;
          if (value?.programs) w.setPrograms(value.programs, value.agents);
          else w.setPrograms(bundledPrograms.programs);
        } catch {
          if (active) w.setPrograms(bundledPrograms.programs);
        }
      })();
    }
    return () => {
      active = false;
      flushPersisted();
      askPending.current?.(null);
      if (sessionStorage.getItem("herdr.connected") === "true" && w.docs.size > 0) {
        warmSnapshots.set(api, w.exportWarmSnapshot());
      }
      w.disconnect();
    };
  }, [w, api]);
  React.useEffect(() => {
    const life = new AbortController();
    const serve = async () => {
      try {
        const stream = await api.stream("screen", { id }, life.signal);
        try {
          for await (const r of stream) {
            if (life.signal.aborted) break;
            if (!("ticket" in r)) continue;
            let ok = true,
              value: any;
            try {
              value = (await runner.current(r.command, r.args, true)) ?? null;
            } catch (e) {
              ok = false;
              value = txt(e);
            }
            if (!life.signal.aborted)
              await api.call("reply", {
                id,
                ticket: r.ticket,
                ok,
                value: JSON.parse(JSON.stringify(value)),
              });
          }
        } finally {
          stream.dispose();
        }
      } catch (e) {
        if (!life.signal.aborted) Msg(tRef.current("scriptChannelUnavailable", { error: txt(e) }));
      }
    };
    void serve();
    return () => life.abort();
  }, [api, id]);
  const register = React.useCallback((a: string, f: TerminalDispatch) => {
    commands.current.set(a, [...(commands.current.get(a) ?? []), f]);
    return () => {
      const l = commands.current.get(a)?.filter((x) => x !== f) ?? [];
      if (l.length) commands.current.set(a, l);
      else commands.current.delete(a);
    };
  }, []);
  const viewCounts = React.useRef(new Map<string, number>());
  const focusViewer = React.useRef<{ key: string; address: string; model: boolean } | null>(null);
  const viewerCommands = React.useRef(new Map<string, TerminalDispatch>());
  const onViewed = React.useCallback((a: string, on: boolean) => {
    const map = viewCounts.current,
      n = map.get(a) ?? 0;
    if (on) map.set(a, n + 1);
    else if (n > 1) map.set(a, n - 1);
    else map.delete(a);
    if ((on && !n) || (!on && n === 1)) V([...map.keys()]);
  }, []);
  const shortcut = (
    ev: KeyboardEvent,
    dispatch?: TerminalDispatch,
  ): "handled" | "terminal" | undefined => {
    if (question || modal) return;
    const bind = resolveKey(ev, prefs.keys, !!dispatch, chrome.name);
    if (!bind) return;
    if (bind === "terminal") return "terminal";
    let expanded;
    try {
      expanded = expandBinding(bind);
    } catch (e) {
      w.report(e);
      return "handled";
    }
    const { command, args } = expanded;
    if (
      command.startsWith("window.") ||
      command.startsWith("layout.") ||
      [
        "app.quit",
        "app.hide",
        "app.hide_others",
        "app.show_all",
        "app.update",
        "app.feedback",
      ].includes(command)
    )
      return "terminal";
    if (dispatch && (command.startsWith("terminal.") || command === "send")) {
      if (dispatch(command, args)) return "handled";
      if (command === "terminal.copy" || command === "terminal.paste_image") return "terminal";
    }
    fire(command, args);
    return "handled";
  };
  const shortcutRef = React.useRef(shortcut);
  shortcutRef.current = shortcut;
  const stableShortcut = React.useCallback(
    (ev: KeyboardEvent, dispatch?: TerminalDispatch) => shortcutRef.current(ev, dispatch),
    [],
  );
  const fireRef = React.useRef(fire);
  fireRef.current = fire;
  const stablePeek = React.useCallback(
    (a: string) => fireRef.current("terminal.peek", { terminal: a }),
    [],
  );
  const stablePathLink = React.useCallback(
    async (a: string, path: string) => {
      if (a.includes("/")) {
        Msg(tRef.current("remotePathNotOpened", { address: a, path }));
        return;
      }
      const result = await api.call("revealLocalLink", { terminal: a, path });
      Msg(tRef.current("revealedInFileManager", { path: result.path }));
    },
    [api],
  );
  const transformTerminalInput = React.useCallback((text: string) => {
    const cur = stickyModsRef.current;
    if (!hasActiveSticky(cur)) return text;
    const { output, nextMods } = applyStickyToTypedText(text, cur);
    if (nextMods !== cur) setStickyMods(nextMods);
    return output;
  }, []);
  const action = React.useCallback(
    async (kind: AgentAction, address: string) => {
      const term = w.terms.find((r) => r.address === address);
      if (!term) throw Error("Terminal closed");
      if (kind === "focus" || kind === "peek") {
        await runner.current(kind === "focus" ? "agent.focus" : "terminal.peek", {
          terminal: address,
        });
        if (isNarrowRef.current) setSidebarModeState("hidden");
      } else if (kind === "pin" || kind === "unpin")
        await runner.current("terminal.pin", { terminal: address, pinned: kind === "pin" });
      else if (kind === "unread") {
        if (term.turn)
          await api.call("label", {
            terminal: address,
            labels: { "herdr.seen": String(term.turn - 1) },
          });
      } else
        await runner.current(kind === "park" ? "terminal.park" : "terminal.keep", {
          terminal: address,
          ...(kind === "park"
            ? {}
            : {
                place: kind === "keep" ? "tab" : kind === "keep-right" ? "right" : "down",
              }),
        });
    },
    [w, api],
  );
  const start = () => {
    sessionStorage.setItem("herdr.connected", "true");
    void w.connect();
  };
  const stop = () => {
    sessionStorage.removeItem("herdr.connected");
    warmSnapshots.delete(api);
    w.disconnect();
  };
  const viewerKey = (paneId: string, machine = m) =>
    "pane:" + (machine ? machine + "/" : "") + paneId;
  const addressOf = (n: LayoutNode, machine = m, screen: ScreenState = v) =>
    screen.shown[n.id] || (n.content?.terminal ? qualify(n.content.terminal, machine) : "");
  const terminal = (
    address: string,
    pane?: LayoutNode,
    overlay = false,
    viewer = overlay ? "peek" : pane ? viewerKey(pane.id, m) : "block:" + address,
    ctx?: { machine: string; tabActive: boolean; paneHidden: boolean; activePaneId?: string },
  ) => {
    const machine = ctx?.machine ?? m;
    const tabActive = ctx ? ctx.tabActive : true;
    const paneHidden = ctx ? ctx.paneHidden : false;
    const isVisible =
      !modal &&
      !question &&
      (overlay || (!peek && (ctx ? ctx.tabActive && !ctx.paneHidden : true)));
    const isFocused =
      isVisible &&
      (overlay ||
        (!peek &&
          (ctx
            ? ctx.tabActive && !ctx.paneHidden && ctx.activePaneId === pane?.id
            : p?.id === pane?.id)));
    return (
      <BoundTerminal
        key={address}
        address={address}
        paneId={pane?.id}
        machine={machine}
        viewer={viewer}
        tabActive={tabActive}
        paneHidden={paneHidden}
        focused={isFocused}
        visible={isVisible}
        suppressAutoFocus={suppressAutoKeyboard}
        live={live}
        prefs={prefs}
        rightClick={
          rawByAddress.get(address)?.labels?.["herdr.right-click"] === "program"
            ? "program"
            : "menu"
        }
        api={api}
        w={w}
        onViewed={onViewed}
        onShortcut={stableShortcut}
        onPeek={stablePeek}
        onPathLink={stablePathLink}
        transformInput={transformTerminalInput}
        register={register}
        viewerCommands={viewerCommands}
        focusAddr={focusAddr}
        focusViewer={focusViewer}
        popupRef={popupRef}
      />
    );
  };

  function makeLeaf(
    machine: string,
    tabId: string,
    screen: ScreenState,
    tabActive: boolean,
    activePaneId: string | undefined,
    tabZoomId: string | null,
  ) {
    return function leaf(n: LayoutNode, hiddenByZoom: boolean) {
      const address = addressOf(n, machine, screen);
      const record = address ? termIndex.byAddress.get(address) : undefined;
      const label =
        n.title || (record ? terminalTitle(record) : "") || address || n.content?.mod || n.type;
      const cwd = address ? w.cwd(address) : undefined;
      const status = address ? termIndex.statusByAddress.get(address) : undefined;
      const isZoomed = tabZoomId === n.id;
      const canDrag = !tabZoomId && n.movable !== false;
      const paneViewer = viewerKey(n.id, machine);
      return (
        <>
          <header
            className="hd-pane-head"
            data-draggable={canDrag ? "true" : undefined}
            draggable={canDrag}
            onPointerDown={(e) => {
              const targetEl = e.target instanceof HTMLElement ? e.target : null;
              if (targetEl?.closest(".hd-pane-tools")) e.currentTarget.dataset.blockDrag = "1";
              else delete e.currentTarget.dataset.blockDrag;
            }}
            onDragStart={(e) => {
              if (!canDrag || e.currentTarget.dataset.blockDrag === "1") {
                delete e.currentTarget.dataset.blockDrag;
                e.preventDefault();
                return;
              }
              const payload = { paneId: n.id, tabId, machine };
              setActivePaneDrag(payload);
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("herdr/pane", n.id);
              e.dataTransfer.setData("application/x-herdr-pane", JSON.stringify(payload));
              e.currentTarget.dataset.dragging = "true";
            }}
            onDragEnd={(e) => {
              delete e.currentTarget.dataset.blockDrag;
              delete e.currentTarget.dataset.dragging;
              clearActivePaneDrag();
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              popup("menu", { address, viewer: paneViewer, pane: n.id, machine });
            }}
          >
            {canDrag && (
              <span className="hd-grip" title={t("dragToSwapOrSplit")} aria-hidden="true">
                <IconGrip size={13} />
              </span>
            )}
            <span className="hd-pane-icon" aria-hidden="true">
              {address ? <IconTerminal size={13} /> : <IconLayers size={13} />}
            </span>
            <button
              className="hd-name"
              onClick={() => w.view({ type: "pane.focus", pane: n.id }, machine)}
              onDoubleClick={() => fire("pane.rename", { pane: qualify(n.id, machine) })}
            >
              {label}
            </button>
            {status === "working" && (
              <span className="hd-agent-badge-working" title={t("status.working")}>
                <IconSpinner size={12} />
              </span>
            )}
            {status === "blocked" && (
              <span className="hd-status-pill hd-status-blocked">{t("status.blocked")}</span>
            )}
            {status === "done" && (
              <span className="hd-tab-dot" data-status="done" title={t("status.done")} />
            )}
            {(cwd || address) && (
              <small className="hd-pane-meta" title={cwd ? `${cwd} (${address})` : address}>
                {cwd || address}
              </small>
            )}
            <span className="hd-spacer" />
            <div className="hd-pane-tools">
              {address && (
                <>
                  <button
                    className="hd-pane-split-btn"
                    title={t("splitRight")}
                    aria-label={t("splitRight")}
                    onClick={() =>
                      fire("pane.split", { pane: qualify(n.id, machine), direction: "right" })
                    }
                  >
                    <IconSplitRight size={13} />
                  </button>
                  <button
                    className="hd-pane-split-btn"
                    title={t("splitDown")}
                    aria-label={t("splitDown")}
                    onClick={() =>
                      fire("pane.split", { pane: qualify(n.id, machine), direction: "down" })
                    }
                  >
                    <IconSplitDown size={13} />
                  </button>
                </>
              )}
              <button
                title={isZoomed ? t("restorePane") : t("zoomPane")}
                aria-label={isZoomed ? t("restorePane") : t("zoomPane")}
                onClick={() => fire("pane.zoom", { pane: qualify(n.id, machine) })}
              >
                {isZoomed ? <IconMinimize size={13} /> : <IconMaximize size={13} />}
              </button>
              <button
                title={t("paneActions")}
                aria-label={t("paneActions")}
                onClick={() => popup("menu", { address, viewer: paneViewer, pane: n.id, machine })}
              >
                <IconMore size={13} />
              </button>
            </div>
          </header>
          {!address ? (
            <div className="hd-empty hd-empty-compact">
              <div className="hd-emblem hd-emblem-sm">
                <IconLayers size={20} />
              </div>
              <strong>{n.content?.mod || n.type}</strong>
              <p>{t("modRetained")}</p>
            </div>
          ) : !online ? (
            w.phase === "connecting" ? (
              <div className="hd-term hd-term-placeholder" data-phase="connecting">
                <div className="hd-term-stage">
                  <div className="hd-term-loading" role="status" aria-live="polite">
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
                </div>
              </div>
            ) : (
              <div className="hd-empty hd-empty-compact">
                <p>{t("connectionInterrupted")}</p>
              </div>
            )
          ) : (
            terminal(address, n, false, paneViewer, {
              machine,
              tabActive,
              paneHidden: hiddenByZoom,
              activePaneId,
            })
          )}
        </>
      );
    };
  }

  // Bounded LRU + pane-budget + idle-TTL warm tab pool: keeps recently visited
  // tabs mounted (hidden) for instant switching while bounding total xterm
  // instances and releasing stale background tabs automatically.
  const warmPoolRef = React.useRef<WarmTabPool | null>(null);
  if (!warmPoolRef.current) {
    warmPoolRef.current = new WarmTabPool({
      maxTabs: MAX_WARM_TABS,
      maxPanes: MAX_WARM_PANES,
      idleMs: WARM_TAB_IDLE_MS,
    });
  }
  const [warmTick, bumpWarmTick] = React.useReducer((n: number) => n + 1, 0);
  const canShowTabs = online || ((w.phase === "connecting" || w.phase === "lost") && !!tab);
  const activeTabKey = canShowTabs && tab ? `${m}\0${tab.id}` : null;
  const warmEntries = React.useMemo(() => {
    const pool = warmPoolRef.current!;
    if (!canShowTabs) {
      if (w.phase === "off") pool.clear();
      return [];
    }

    // Index all live tabs and their pane counts across connected machines.
    const liveTabs = new Map<string, { machine: string; tab: LayoutTab }>();
    const livePaneCounts = new Map<string, number>();
    for (const [machine, doc] of w.docs) {
      for (const sp of doc.spaces) {
        for (const tb of sp.tabs) {
          const key = `${machine}\0${tb.id}`;
          liveTabs.set(key, { machine, tab: tb });
          livePaneCounts.set(key, Math.max(1, panes(tb.root).length));
        }
      }
    }
    const keptKeys = pool.sync(livePaneCounts, activeTabKey, Date.now());

    const entries: Array<{
      key: string;
      machine: string;
      tab: LayoutTab;
      screen: ScreenState;
      active: boolean;
      zoom: string | null;
      activePane: string | undefined;
    }> = [];
    for (const key of keptKeys) {
      const resolved = liveTabs.get(key);
      if (!resolved) continue;
      const screen = w.screen(resolved.machine);
      const tabView = screen.tabs[resolved.tab.id];
      const active = key === activeTabKey;
      entries.push({
        key,
        machine: resolved.machine,
        tab: resolved.tab,
        screen,
        active,
        zoom: tabView?.zoomed ?? null,
        activePane: active ? p?.id : (tabView?.focused ?? undefined),
      });
    }
    return entries;
  }, [canShowTabs, w.phase, activeTabKey, p?.id, w.layoutRevision, warmTick]);

  // Schedule a single timer only when at least one inactive warm tab exists so
  // idle tabs are evicted after WARM_TAB_IDLE_MS without polling.
  React.useEffect(() => {
    if (!online) return;
    const pool = warmPoolRef.current;
    if (!pool) return;
    const nextMs = pool.nextExpiryMs(activeTabKey, Date.now());
    if (nextMs === null) return;
    const timer = setTimeout(bumpWarmTick, Math.max(1000, nextMs + 50));
    return () => clearTimeout(timer);
  }, [online, activeTabKey, warmEntries.length, warmTick]);

  function tile() {
    if (w.phase === "connecting" && !tab && warmEntries.length === 0)
      return (
        <div
          className="hd-empty hd-empty-canvas hd-canvas-loading"
          role="status"
          aria-live="polite"
        >
          <div className="hd-term-loading hd-term-loading-canvas">
            <div className="hd-term-skel" aria-hidden="true">
              <span style={{ width: "36%" }} />
              <span style={{ width: "68%" }} />
              <span style={{ width: "52%" }} />
              <span style={{ width: "61%" }} />
              <span style={{ width: "28%" }} />
            </div>
            <div className="hd-term-loading-pill">
              <span className="hd-loader-ring" aria-hidden="true" />
              <span className="hd-term-loading-text">{t("connecting")}</span>
            </div>
          </div>
        </div>
      );
    if (!tab && warmEntries.length === 0)
      return (
        <div className="hd-empty hd-empty-canvas">
          <div className="hd-emblem">
            <IconLayers size={24} />
          </div>
          <h2>{t("noSpace")}</h2>
          <p>{w.failures.get(m) || t("spaceHint")}</p>
          <div className="hd-empty-actions">
            <button
              disabled={!allowed}
              className="hd-primary"
              onClick={() => popup("launch", { kind: "space" })}
            >
              <IconPlus size={14} />
              <span>{t("newSpace")}</span>
            </button>
          </div>
        </div>
      );
    return (
      <div className="hd-tab-layers">
        {!tab && (
          <div className="hd-tab-layer hd-tab-layer-active" data-active-tab="true">
            <div className="hd-empty hd-empty-canvas">
              <div className="hd-emblem">
                <IconLayers size={24} />
              </div>
              <h2>{t("noSpace")}</h2>
              <p>{w.failures.get(m) || t("spaceHint")}</p>
              <div className="hd-empty-actions">
                <button
                  disabled={!allowed}
                  className="hd-primary"
                  onClick={() => popup("launch", { kind: "space" })}
                >
                  <IconPlus size={14} />
                  <span>{t("newSpace")}</span>
                </button>
              </div>
            </div>
          </div>
        )}
        {warmEntries.map((entry) => (
          <TabLayer
            key={entry.key}
            active={entry.active}
            tab={entry.tab}
            machine={entry.machine}
            w={w}
            zoom={entry.zoom}
            activePane={entry.activePane}
            live={live}
            prefs={prefs}
            shown={entry.screen.shown}
            renderLeaf={makeLeaf(
              entry.machine,
              entry.tab.id,
              entry.screen,
              entry.active,
              entry.activePane,
              entry.zoom,
            )}
          />
        ))}
      </div>
    );
  }

  const spaceName = (sp: any, machine = m) => w.spaceDisplayName(sp, machine);

  const machineList = React.useMemo(() => {
    const names = ["", ...w.machines.map((r) => r.name).sort()];
    const byName = new Map<string, any>();
    for (const r of w.machines) byName.set(r.name, r);
    return { names, byName };
  }, [w.machines]);

  function spaces() {
    const allMachines = machineList.names;
    const multiMachine = allMachines.length > 1;
    const totalSpaces = allMachines.reduce((n, machine) => n + w.doc(machine).spaces.length, 0);
    return (
      <section className={`hd-spaces${spacesFolded ? " hd-section-collapsed" : ""}`}>
        <header>
          <button
            type="button"
            className="hd-section-toggle"
            aria-expanded={!spacesFolded}
            onClick={() => setSpacesFolded((v) => !v)}
          >
            {spacesFolded ? <IconChevronRight size={11} /> : <IconChevronDown size={11} />}
            <b>{t("spaces")}</b>
            {totalSpaces > 0 && <small className="hd-section-count">{totalSpaces}</small>}
          </button>
          <button
            className="hd-mini-icon-btn"
            title={t("newSpace")}
            aria-label={t("newSpace")}
            disabled={!allowed}
            onClick={() => popup("launch", { kind: "space" })}
          >
            <IconPlus size={13} />
          </button>
          <button
            className="hd-mini-icon-btn"
            title={t("hideSidebarFull")}
            aria-label={t("hideSidebar")}
            onClick={() => setSidebarMode("hidden")}
          >
            <IconChevronsLeft size={13} />
          </button>
        </header>
        {!spacesFolded && (
          <div className="hd-spaces-list">
            {allMachines.map((machine) => {
              const info = machine ? machineList.byName.get(machine) : undefined;
              const state = machine ? info?.state : online ? "connected" : "offline";
              const machineDoc = w.doc(machine);
              const spaceScopeKey = `space:${machine}`;
              const rawSpaces = machineDoc.spaces.map((sp, i) => ({ sp, index: i }));
              const displaySpaces =
                optimisticOrder?.kind === "space" &&
                optimisticOrder.scopeKey === spaceScopeKey &&
                optimisticOrder.baseDoc === machineDoc
                  ? applyOptimisticOrder(rawSpaces, (row) => row.sp.id, optimisticOrder.ids)
                  : rawSpaces;
              const isSpaceReordering =
                reorderDrag?.kind === "space" && reorderDrag.scopeKey === spaceScopeKey;
              const isFolded = foldedMachines.has(machine);
              return (
                <div
                  key={machine}
                  className="hd-machine"
                  data-reorder-active={isSpaceReordering ? "true" : undefined}
                >
                  {(multiMachine || info) && (
                    <button
                      className="hd-machine-name"
                      aria-expanded={!isFolded}
                      aria-pressed={m === machine}
                      onClick={() => {
                        w.select(machine);
                        toggleMachineFold(machine);
                      }}
                    >
                      {isFolded ? (
                        <IconChevronRight size={10} className="hd-machine-chev" />
                      ) : (
                        <IconChevronDown size={10} className="hd-machine-chev" />
                      )}
                      <span
                        className="hd-machine-dot"
                        data-state={state ?? "offline"}
                        aria-hidden="true"
                      />
                      <span className="hd-machine-label">{machine || t("local")}</span>
                      {machine && info?.state !== "connected" && (
                        <small>{machineStateLabel(t, info?.state)}</small>
                      )}
                      {isFolded && rawSpaces.length > 0 && (
                        <small className="hd-section-count">{rawSpaces.length}</small>
                      )}
                      {machine && info?.keeps_running_after_logout === false && (
                        <span
                          className="hd-machine-warn"
                          title={t("machine.lingerWarn")}
                          aria-label={t("machine.lingerAria")}
                        >
                          <IconAlert size={11} />
                        </span>
                      )}
                    </button>
                  )}
                  {!isFolded &&
                    displaySpaces.map(({ sp, index: realIndex }) => {
                      const name = spaceName(sp, machine);
                      const active = m === machine && s?.id === sp.id;
                      const status = spaceStatus(machine, sp.id);
                      const isDraggingSelf = isSpaceReordering && reorderDrag?.dragId === sp.id;
                      return (
                        <div
                          key={sp.id}
                          className="hd-space-row"
                          data-active={active ? "true" : undefined}
                          data-reorder-id={sp.id}
                          data-reorder-index={realIndex}
                          data-reordering={isDraggingSelf ? "true" : undefined}
                          onPointerDown={(e) => {
                            if (displaySpaces.length <= 1) return;
                            startListReorder({
                              event: e,
                              kind: "space",
                              axis: "y",
                              scopeKey: spaceScopeKey,
                              machine,
                              dragId: sp.id,
                              itemSelector: ":scope > .hd-space-row[data-reorder-id]",
                              onCommit: (id, idx) =>
                                w.commit({ type: "space.move", id, index: idx }, machine),
                            });
                          }}
                        >
                          <span className="hd-space-icon" aria-hidden="true">
                            <IconFolder size={15} />
                          </span>
                          <button
                            className="hd-name"
                            title={name}
                            aria-pressed={active}
                            onClick={() => {
                              w.batch(() => {
                                w.select(machine);
                                w.view({ type: "space.select", id: sp.id }, machine);
                              });
                              if (isNarrowRef.current) setSidebarModeState("hidden");
                            }}
                            onDoubleClick={() => {
                              w.select(machine);
                              fire("space.rename", { id: sp.id });
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              w.select(machine);
                              popup("space-menu", { id: sp.id, machine });
                            }}
                          >
                            {name}
                          </button>
                          {sp.tabs.length > 1 && (
                            <small className="hd-count">{sp.tabs.length}</small>
                          )}
                          {(status === "blocked" || status === "done") && (
                            <span
                              className="hd-tab-dot"
                              data-status={status}
                              title={statusLabel(t, status)}
                              aria-label={t("spaceHasAgent", { status: statusLabel(t, status) })}
                            />
                          )}
                        </div>
                      );
                    })}
                  {info?.state === "needs_login" && (
                    <button className="hd-login-pill" onClick={() => popup("machines")}>
                      <IconAlert size={12} />
                      <span>{t("machine.needsLoginGuide")}</span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    );
  }

  const tabStatus = (id: string, machine = m): string | null =>
    termIndex.tabBest.get(qualify(id, machine)) ?? null;
  const tabDisplayTitle = (x: LayoutTab, index: number, machine = m): string => {
    if (x.name) return x.name;
    const firstPane = firstTerminalPane(x.root);
    if (firstPane?.content?.terminal) {
      const rec = termIndex.byAddress.get(qualify(firstPane.content.terminal, machine));
      const title = firstPane.title || (rec ? terminalTitle(rec) : "");
      if (title) return title;
    }
    return String(index + 1);
  };
  const [reorderDrag, setReorderDrag] = React.useState<{
    kind: "tab" | "space";
    scopeKey: string;
    dragId: string;
  } | null>(null);
  const [optimisticOrder, setOptimisticOrder] = React.useState<{
    kind: "tab" | "space";
    scopeKey: string;
    machine: string;
    baseDoc: unknown;
    ids: string[];
    token: number;
  } | null>(null);
  const reorderTokenRef = React.useRef(0);
  const sidebarCleanupRef = React.useRef<(() => void) | null>(null);
  const reorderCleanupRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => {
    return () => {
      sidebarCleanupRef.current?.();
      reorderCleanupRef.current?.();
      reorderCleanupRef.current = null;
    };
  }, []);

  function startListReorder(opts: {
    event: React.PointerEvent<HTMLElement>;
    kind: "tab" | "space";
    axis: "x" | "y";
    scopeKey: string;
    machine: string;
    dragId: string;
    itemSelector: string;
    onCommit: (dragId: string, oneBasedIndex: number) => Promise<unknown>;
  }) {
    const { event, kind, axis, scopeKey, machine, dragId, itemSelector, onCommit } = opts;
    if (event.button !== 0 || event.pointerType === "touch") return;
    // Wait for an in-flight reorder commit in the same list so real indices stay authoritative.
    if (optimisticOrder?.kind === kind && optimisticOrder.scopeKey === scopeKey) return;
    const itemEl = event.currentTarget;
    const containerEl = itemEl.parentElement;
    if (!containerEl) return;

    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const baseDoc = w.doc(machine);
    let started = false;
    let settled = false;
    let latestDelta = 0;
    let frame = 0;
    let slots: ReorderSlot[] = [];
    let elements = new Map<string, HTMLElement>();
    let fromIndex = -1;

    const clearTransforms = () => {
      for (const el of elements.values()) el.style.transform = "";
    };

    const setGlobalLock = (on: boolean) => {
      if (typeof document === "undefined") return;
      if (on) document.documentElement.dataset.hdReordering = "true";
      else delete document.documentElement.dataset.hdReordering;
    };

    const applyFrame = () => {
      frame = 0;
      if (!started || fromIndex < 0) return;
      const res = computeReorderState(slots, fromIndex, latestDelta);
      for (const [id, el] of elements) {
        const shift = res.shifts.get(id) ?? 0;
        el.style.transform = shift
          ? axis === "x"
            ? `translate3d(${shift}px, 0, 0)`
            : `translate3d(0, ${shift}px, 0)`
          : "";
      }
    };

    const suppressNextClick = () => {
      const release = () => {
        clearTimeout(timer);
        window.removeEventListener("click", stopClick, true);
        if (reorderCleanupRef.current === release) reorderCleanupRef.current = null;
      };
      const stopClick = (ev: MouseEvent) => {
        release();
        ev.preventDefault();
        ev.stopPropagation();
      };
      const timer = setTimeout(release, 60);
      reorderCleanupRef.current = release;
      window.addEventListener("click", stopClick, { capture: true, once: true });
    };

    const cleanup = () => {
      settled = true;
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      try {
        if (itemEl.hasPointerCapture(pointerId)) itemEl.releasePointerCapture(pointerId);
      } catch {}
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      window.removeEventListener("keydown", onKeyDown, true);
      itemEl.removeEventListener("lostpointercapture", onLostCapture);
      if (started) {
        clearTransforms();
        setGlobalLock(false);
        setReorderDrag(null);
      }
      if (reorderCleanupRef.current === cleanup) reorderCleanupRef.current = null;
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onCancel();
      }
    };

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!started) {
        if (Math.hypot(dx, dy) < 5) return;
        const nodes = Array.from(containerEl.querySelectorAll<HTMLElement>(itemSelector));
        const measured: ReorderSlot[] = [];
        const map = new Map<string, HTMLElement>();
        for (const node of nodes) {
          const id = node.dataset.reorderId;
          const realIndex = Number(node.dataset.reorderIndex);
          if (!id || !Number.isInteger(realIndex)) continue;
          const rect = node.getBoundingClientRect();
          measured.push({
            id,
            realIndex,
            start: axis === "x" ? rect.left : rect.top,
            end: axis === "x" ? rect.right : rect.bottom,
          });
          map.set(id, node);
        }
        const idx = measured.findIndex((slot) => slot.id === dragId);
        if (measured.length <= 1 || idx < 0) {
          settled = true;
          cleanup();
          return;
        }
        slots = measured;
        elements = map;
        fromIndex = idx;
        started = true;
        try {
          itemEl.setPointerCapture(pointerId);
        } catch {}
        itemEl.addEventListener("lostpointercapture", onLostCapture);
        window.addEventListener("blur", onCancel);
        window.addEventListener("keydown", onKeyDown, true);
        setGlobalLock(true);
        setReorderDrag({ kind, scopeKey, dragId });
        latestDelta = axis === "x" ? dx : dy;
        applyFrame();
        return;
      }
      latestDelta = axis === "x" ? dx : dy;
      if (!frame) frame = requestAnimationFrame(applyFrame);
    };

    const commitDrop = (finalDelta: number) => {
      const wasStarted = started;
      const res =
        wasStarted && fromIndex >= 0 ? computeReorderState(slots, fromIndex, finalDelta) : null;
      cleanup();
      if (!wasStarted) return;
      suppressNextClick();
      if (!res || !res.moved) return;
      const nextIds = slots.map((slot) => slot.id);
      const [movedId] = nextIds.splice(res.fromIndex, 1);
      nextIds.splice(res.toIndex, 0, movedId!);
      const token = ++reorderTokenRef.current;
      setOptimisticOrder({
        kind,
        scopeKey,
        machine,
        baseDoc,
        ids: nextIds,
        token,
      });
      void onCommit(dragId, res.targetOneBasedIndex)
        .catch((err) => w.report(err))
        .finally(() => {
          setOptimisticOrder((cur) => (cur?.token === token ? null : cur));
        });
    };

    const onCancel = () => {
      if (settled) return;
      settled = true;
      cleanup();
    };

    const onLostCapture = () => {
      if (settled) return;
      settled = true;
      commitDrop(latestDelta);
    };

    const onUp = (ev: PointerEvent) => {
      if (settled) return;
      settled = true;
      commitDrop(axis === "x" ? ev.clientX - startX : ev.clientY - startY);
    };

    reorderCleanupRef.current?.();
    reorderCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }

  const spaceStatus = (machine: string, id: string): string | null =>
    termIndex.spaceBest.get(qualify(id, machine)) ?? null;

  function tabs() {
    const visibleTabs: Array<{ tab: LayoutTab; index: number }> = [];
    let settledCount = 0;
    if (s) {
      for (let i = 0; i < s.tabs.length; i++) {
        const item = s.tabs[i]!;
        if (v.tabs[item.id]?.settled) settledCount++;
        else visibleTabs.push({ tab: item, index: i });
      }
    }
    const tabScopeKey = `tab:${m}:${s?.id ?? ""}`;
    const currentDoc = w.doc(m);
    const displayTabs =
      optimisticOrder?.kind === "tab" &&
      optimisticOrder.scopeKey === tabScopeKey &&
      optimisticOrder.baseDoc === currentDoc
        ? applyOptimisticOrder(visibleTabs, (row) => row.tab.id, optimisticOrder.ids)
        : visibleTabs;
    const isTabReordering = reorderDrag?.kind === "tab" && reorderDrag.scopeKey === tabScopeKey;
    return (
      <nav
        className="hd-tabs"
        aria-label={t("tabsAria")}
        data-reorder-active={isTabReordering ? "true" : undefined}
      >
        {displayTabs.map(({ tab: x, index }) => {
          const active = x.id === tab?.id;
          const status = tabStatus(x.id);
          const isDraggingSelf = isTabReordering && reorderDrag?.dragId === x.id;
          return (
            <div
              key={x.id}
              className="hd-tab"
              data-active={active ? "true" : undefined}
              data-reorder-id={x.id}
              data-reorder-index={index}
              data-reordering={isDraggingSelf ? "true" : undefined}
              onPointerDown={(e) => {
                if (displayTabs.length <= 1) return;
                const targetEl = e.target instanceof HTMLElement ? e.target : null;
                if (targetEl?.closest(".hd-tab-close")) return;
                startListReorder({
                  event: e,
                  kind: "tab",
                  axis: "x",
                  scopeKey: tabScopeKey,
                  machine: m,
                  dragId: x.id,
                  itemSelector: ":scope > .hd-tab[data-reorder-id]",
                  onCommit: (id, idx) => w.commit({ type: "tab.move", id, index: idx }, m),
                });
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                popup("tab-menu", { id: x.id, machine: m });
              }}
            >
              <button
                className="hd-tab-trigger"
                aria-pressed={active}
                onClick={() => w.view({ type: "tab.select", id: x.id })}
                onDoubleClick={() => fire("tab.rename", { id: x.id })}
              >
                <span className="hd-tab-label">{tabDisplayTitle(x, index)}</span>
                {status === "working" ? (
                  <span className="hd-agent-badge-working" title={t("status.working")}>
                    <IconSpinner size={11} />
                  </span>
                ) : status && (status === "blocked" || status === "done") ? (
                  <span
                    className="hd-tab-dot"
                    data-status={status}
                    title={statusLabel(t, status)}
                    aria-label={t("tabHasAgent", { status: statusLabel(t, status) })}
                  />
                ) : null}
              </button>
              <button
                className="hd-tab-close"
                aria-label={t("closeTab")}
                title={t("closeTab")}
                onClick={(e) => {
                  e.stopPropagation();
                  fire("tab.close", { id: x.id });
                }}
              >
                <IconClose size={11} />
              </button>
            </div>
          );
        })}
        <button
          className="hd-tab-add"
          disabled={!allowed}
          aria-label={t("newTab")}
          title={t("newTab")}
          onClick={() => popup("launch", { kind: "tab" })}
        >
          <IconPlus size={14} />
        </button>
        {settledCount > 0 && (
          <button className="hd-tab-settled" onClick={() => popup("picker")}>
            {t("settledCount", { count: settledCount })}
          </button>
        )}
      </nav>
    );
  }

  const onAgentOrder = React.useCallback((x: string[]) => {
    order.current = x;
  }, []);

  function agents() {
    return (
      <AgentList
        terminals={w.terms}
        tracked={tracked}
        focused={peek ? peek.address : p ? addressOf(p) : null}
        onOrder={onAgentOrder}
        onAction={action}
      />
    );
  }

  const statusBarContent = (
    <>
      <span className="hd-status-crumb">
        <span>{m || t("local")}</span>
        <span className="hd-sep">/</span>
        <span>{s ? spaceName(s) : "—"}</span>
        <span className="hd-sep">/</span>
        <span className="hd-status-tab">{tab?.name || p?.content?.terminal || "—"}</span>
      </span>
      <span className="hd-status-counts">
        {t("statusCounts", { terms: w.terms.length, agents: termIndex.agents })}
      </span>
      <span className="hd-spacer" />
      <button
        onClick={() => void w.refreshMachines(w.live?.signal).catch((e) => w.report(e))}
        title={t("refresh")}
      >
        <IconRefresh size={12} />
        <span>{t("refresh")}</span>
      </button>
      <button onClick={stop} title={t("disconnect")}>
        <IconPower size={12} />
        <span>{t("disconnect")}</span>
      </button>
    </>
  );

  const composition = React.useMemo(() => renderChrome(chrome), [chrome]);
  const inlineStatus = React.useMemo(() => hasRegion(composition, "status"), [composition]);
  const hasAgentRegion = React.useMemo(() => hasRegionKind(composition, "agent"), [composition]);

  const composedAgent = React.useMemo(() => {
    if (!hasAgentRegion) return undefined;
    const candidates = [
      focusAddr.current,
      p?.content?.terminal && qualify(p.content.terminal, m),
      ...order.current,
      ...live,
    ];
    return candidates.find((a) => a && termIndex.byAddress.get(a)?.status);
  }, [hasAgentRegion, p?.content?.terminal, m, live, termIndex.byAddress]);

  function region(r: ChromeRegion): React.ReactNode {
    if (r.id === "sidebar") {
      if (sidebarMode === "hidden") return null;
      const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
        e.preventDefault();
        const el = sidebarEl.current;
        if (!el) return;
        sidebarCleanupRef.current?.();
        const startX = e.clientX;
        const startWidth = el.getBoundingClientRect().width;
        e.currentTarget.setPointerCapture(e.pointerId);
        el.dataset.resizing = "true";
        let latest = startWidth;
        let dragFrame = 0;
        const applyPreview = () => {
          dragFrame = 0;
          if (latest < 120) {
            el.dataset.snapRail = "true";
            el.style.flexBasis = "180px";
          } else {
            delete el.dataset.snapRail;
            el.style.flexBasis = `${Math.max(180, Math.min(380, latest))}px`;
          }
        };
        const onMove = (ev: PointerEvent) => {
          latest = startWidth + (ev.clientX - startX);
          if (!dragFrame) dragFrame = requestAnimationFrame(applyPreview);
        };
        const cleanup = () => {
          sidebarCleanupRef.current = null;
          if (dragFrame) {
            cancelAnimationFrame(dragFrame);
            dragFrame = 0;
          }
          delete el.dataset.resizing;
          delete el.dataset.snapRail;
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
        };
        sidebarCleanupRef.current = cleanup;
        const onUp = () => {
          cleanup();
          if (latest < 120) setSidebarMode("hidden");
          else setSidebarWidth(latest);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      };
      return (
        <React.Fragment key={r.id}>
          {isNarrow && (
            <div
              className="hd-sidebar-scrim"
              role="button"
              tabIndex={-1}
              aria-label={t("touchSidebarDismiss")}
              onClick={() => setSidebarMode("hidden")}
            />
          )}
          <div
            ref={sidebarEl}
            data-region="sidebar"
            data-sidebar-mode="open"
            className="hd-region hd-kind-column hd-rail"
            style={{ flex: `0 0 ${sidebarWidth}px` }}
          >
            {r.children.filter((c) => c.id !== "brand" && c.id !== "sidebar-footer").map(region)}
            <div
              className="hd-sidebar-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label={t("resizeSidebar")}
              title={t("resizeSidebarHint")}
              onPointerDown={startResize}
              onDoubleClick={() => setSidebarWidth(238)}
            />
          </div>
        </React.Fragment>
      );
    }
    const inner =
      r.kind === "panes" ? (
        tile()
      ) : r.kind === "tabs" ? (
        tabs()
      ) : r.kind === "spaces" ? (
        spaces()
      ) : r.kind === "agents" ? (
        agents()
      ) : r.kind === "terminal" ? (
        online && terminal(String(r.node.content?.terminal), undefined, false, "region:" + r.id)
      ) : r.kind === "agent" ? (
        online && composedAgent ? (
          terminal(composedAgent, undefined, false, "region:" + r.id)
        ) : null
      ) : r.kind === "chrome" ? (
        <div className="hd-status hd-status-inline">{statusBarContent}</div>
      ) : r.kind === "placeholder" ? (
        <div className="hd-placeholder">
          <small>
            {r.node.content?.mod || r.id} · {t("retainedLayout")}
          </small>
        </div>
      ) : (
        r.children.map(region)
      );
    const side = r.kind === "spaces" || r.kind === "agents";
    const flexStyle =
      r.kind === "spaces"
        ? spacesFolded
          ? "0 0 auto"
          : "0 1 auto"
        : r.kind === "agents"
          ? "1 1 0"
          : r.node.size?.px !== undefined
            ? `0 0 ${r.node.size.px}px`
            : `${r.node.size?.weight ?? 1} 1 0`;
    return (
      <div
        key={r.id}
        data-region={r.id}
        className={`hd-region hd-kind-${r.kind}${side ? " hd-rail" : ""}`}
        style={{
          flex: flexStyle,
          ...(r.kind === "row" ? { flexDirection: "row" } : {}),
        }}
      >
        {inner}
      </div>
    );
  }

  const picker =
    modal === "picker"
      ? [
          ...[...w.docs].flatMap(([machine, doc]: any) =>
            doc.spaces.flatMap((space: any) =>
              space.tabs.map((item: any, index: number) => {
                const addrs = panes(item.root)
                  .map((n) => n.content?.terminal)
                  .filter(Boolean) as string[];
                const extra = [
                  addrs.length > 1 ? t("pickerPanesCount", { count: addrs.length }) : addrs[0],
                  space.tabs.length > 1 ? `#${index + 1}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ");
                return {
                  id: qualify(item.id, machine),
                  label: tabDisplayTitle(item, index, machine),
                  hint: `${machine || t("local")} / ${spaceName(space, machine)}${extra ? ` · ${extra}` : ""}`,
                  status: tabStatus(item.id, machine),
                  active: machine === m && space.id === s?.id && item.id === tab?.id,
                  run: () => {
                    w.batch(() => {
                      w.select(machine);
                      w.view({ type: "tab.select", id: item.id }, machine);
                    });
                    M("");
                  },
                };
              }),
            ),
          ),
          ...backgroundTerminals(w.terms, tracked).flatMap((root) =>
            [root, ...root.children].map((n) => {
              const [machine] = where(n.term.address);
              return {
                id: `bg:${n.term.address}`,
                label: terminalTitle(n.term),
                hint: `${t("pickerBackgroundHint", { machine: machine || t("local") })} · ${n.term.address}`,
                status: n.status ?? null,
                active: peek?.address === n.term.address,
                run: () => {
                  fire("terminal.peek", { terminal: n.term.address });
                  M("");
                },
              };
            }),
          ),
        ]
      : [];

  const options = (pairs: [string, string, Args?][]) => {
    const filtered = pairs.filter(
      ([, c]) =>
        modal !== "menu" ||
        ((!c.startsWith("pane.") || detail.pane) && (!c.startsWith("terminal.") || detail.address)),
    );
    const list = filtered.map(([label, c, args], index) => {
      const danger = CLOSE_COMMANDS.has(c);
      const prevDanger = index > 0 && CLOSE_COMMANDS.has(filtered[index - 1]![1]);
      return (
        <React.Fragment key={label}>
          {danger && !prevDanger && index > 0 && <hr className="hd-menu-sep" />}
          <button
            className={`hd-list-item${danger ? " hd-danger-item" : ""}`}
            autoFocus={index === 0}
            onClick={() => {
              M("");
              // A script may switch machines while the context menu is open.
              // Never reinterpret a stale local ID against a different layout.
              if (danger && detail.machine !== w.machine) return;
              if (modal === "menu" && c === "terminal.search") {
                if (!viewerCommands.current.get(detail.viewer)?.(c)) fire(c);
                return;
              }
              if (modal === "menu" && (c === "terminal.copy" || c === "terminal.paste")) {
                if (!viewerCommands.current.get(detail.viewer)?.(c)) Msg(t("noClipboardAction"));
                return;
              }
              fire(c, args);
            }}
          >
            {label}
          </button>
        </React.Fragment>
      );
    });
    return (
      <div
        className="hd-menu"
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          const buttons = [...e.currentTarget.querySelectorAll("button")];
          if (!buttons.length) return;
          const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            buttons[(at + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length];
          next?.focus();
        }}
      >
        {list}
      </div>
    );
  };

  const touchDockVisible =
    online &&
    shouldShowTouchDock(prefs.touchBar, {
      width: viewportSize.width,
      coarsePointer: touchEnv.coarsePointer,
      hoverNone: touchEnv.hoverNone,
    });

  const mobileFloatingActive =
    online &&
    shouldUseMobileFloatingChrome(prefs.mobileChrome, {
      width: viewportSize.width,
      height: viewportSize.height,
      coarsePointer: touchEnv.coarsePointer,
      hoverNone: touchEnv.hoverNone,
    });

  React.useEffect(() => {
    if (!mobileFloatingActive || modal || (isNarrow && sidebarMode === "open")) {
      setMobileFloatOpen(false);
    }
  }, [mobileFloatingActive, modal, isNarrow, sidebarMode]);

  const activePaneAddr = mobileFloatingActive && p ? addressOf(p, m) : undefined;
  const activePaneCwd = activePaneAddr ? w.cwd(activePaneAddr) : undefined;

  const mobileFloatData = React.useMemo<{
    tabs: MobileFloatTabItem[];
    settledCount: number;
    pane: MobileFloatPaneInfo | null;
  }>(() => {
    if (!mobileFloatingActive) return { tabs: [], settledCount: 0, pane: null };
    const list: MobileFloatTabItem[] = [];
    let settledCount = 0;
    if (s) {
      for (let i = 0; i < s.tabs.length; i++) {
        const item = s.tabs[i]!;
        if (v.tabs[item.id]?.settled) {
          settledCount++;
          continue;
        }
        const st = tabStatus(item.id);
        list.push({
          id: item.id,
          title: tabDisplayTitle(item, i),
          active: item.id === tab?.id,
          status: st === "working" || st === "blocked" || st === "done" ? st : undefined,
        });
      }
    }
    let pane: MobileFloatPaneInfo | null = null;
    if (p && tab) {
      const record = activePaneAddr ? termIndex.byAddress.get(activePaneAddr) : undefined;
      const st = activePaneAddr ? termIndex.statusByAddress.get(activePaneAddr) : undefined;
      const tabZoomId = v.tabs[tab.id]?.zoomed ?? null;
      pane = {
        id: p.id,
        title:
          p.title ||
          (record ? terminalTitle(record) : "") ||
          activePaneAddr ||
          p.content?.mod ||
          p.type,
        cwd: activePaneCwd,
        address: activePaneAddr,
        status: st === "working" || st === "blocked" || st === "done" ? st : undefined,
        isZoomed: tabZoomId === p.id,
        isMultiPane: visibleNodes(tab.root).length > 1,
      };
    }
    return { tabs: list, settledCount, pane };
  }, [mobileFloatingActive, s, v, tab, p, m, termIndex, activePaneAddr, activePaneCwd]);

  const activeTerminalAddr =
    peek?.address || (p ? addressOf(p) : "") || ui.focusAddr() || composedAgent || "";

  // Release one-shot sticky modifiers when switching target terminals so an armed
  // ctrl/alt from one terminal never fires accidentally on another.
  React.useEffect(() => {
    setStickyMods((prev) => consumeOneShotModifiers(prev));
  }, [activeTerminalAddr]);

  // Keep the active tab scrolled into view only when the tab strip is visible and clipped.
  React.useEffect(() => {
    if (mobileFloatingActive || !tab?.id || !root.current) return;
    const nav = root.current.querySelector<HTMLElement>(".hd-tabs");
    if (!nav || nav.scrollWidth <= nav.clientWidth + 1) return;
    const activeTabEl = nav.querySelector<HTMLElement>('.hd-tab[data-active="true"]');
    if (!activeTabEl) return;
    const navRect = nav.getBoundingClientRect();
    const tabRect = activeTabEl.getBoundingClientRect();
    if (tabRect.left < navRect.left || tabRect.right > navRect.right) {
      activeTabEl.scrollIntoView?.({ inline: "nearest", block: "nearest", behavior: "smooth" });
    }
  }, [tab?.id, mobileFloatingActive]);

  const activeDispatchRef = React.useRef<() => TerminalDispatch | undefined>(() => undefined);
  activeDispatchRef.current = () => {
    if (peek) return viewerCommands.current.get("peek") ?? ui.term(peek.address);
    if (p) {
      const paneKey = viewerKey(p.id, m);
      const byViewer = viewerCommands.current.get(paneKey);
      if (byViewer) return byViewer;
    }
    return activeTerminalAddr ? ui.term(activeTerminalAddr) : undefined;
  };
  const activeAddrRef = React.useRef(activeTerminalAddr);
  activeAddrRef.current = activeTerminalAddr;

  const onTouchSendKey = React.useCallback((stroke: string) => {
    activeDispatchRef.current()?.("terminal.send_key", { keys: stroke });
  }, []);
  const onTouchSendText = React.useCallback((text: string) => {
    activeDispatchRef.current()?.("terminal.send", { text });
  }, []);
  const onTouchSubmitComposer = React.useCallback((text: string) => {
    const dispatch = activeDispatchRef.current();
    if (!dispatch) return;
    dispatch("terminal.paste_text", { text });
    if (composerEnterTimer.current !== undefined) clearTimeout(composerEnterTimer.current);
    composerEnterTimer.current = setTimeout(() => {
      composerEnterTimer.current = undefined;
      activeDispatchRef.current()?.("terminal.send_key", { keys: "enter" });
    }, 25);
  }, []);
  const onTouchPasteClipboard = React.useCallback(async () => {
    const dispatch = activeDispatchRef.current();
    if (!dispatch) return;
    if (dispatch.execute) await dispatch.execute("terminal.paste");
    else dispatch("terminal.paste");
  }, []);
  const onTouchAttachFiles = React.useCallback(
    async (files: readonly File[]) => {
      const addr = activeAddrRef.current;
      if (!addr) return null;
      const ac = new AbortController();
      const paths = await api.pasteFiles(addr, files, ac.signal);
      if (!paths.length) return null;
      const windows = typeof navigator !== "undefined" && /win/i.test(navigator.platform);
      return quotePaths(paths, addr, windows);
    },
    [api],
  );
  const onTouchFocusTerminal = React.useCallback(() => {
    activeDispatchRef.current()?.("terminal.focus");
  }, []);
  const onTouchBlurTerminal = React.useCallback(() => {
    activeDispatchRef.current()?.("terminal.blur");
  }, []);

  const modalSize =
    modal === "menu" || modal === "space-menu" || modal === "tab-menu"
      ? "sm"
      : modal === "app.settings" || modal === "machines" || modal === "app.help"
        ? "lg"
        : "md";

  return (
    <HostEnvContext.Provider value={hostEnv}>
      <I18nContext.Provider value={t}>
        <section
          className="hd-work"
          data-theme={prefs.theme}
          data-narrow={isNarrow ? "true" : undefined}
          data-touch-dock={touchDockVisible ? "true" : undefined}
          data-mobile-floating={mobileFloatingActive ? "true" : undefined}
          ref={root}
          aria-label={t("name")}
          onKeyDown={(e) => {
            if (
              e.defaultPrevented ||
              e.nativeEvent.isComposing ||
              modal ||
              question ||
              e.target instanceof HTMLInputElement ||
              e.target instanceof HTMLTextAreaElement ||
              e.target instanceof HTMLSelectElement
            )
              return;
            if (
              e.key === "Escape" &&
              (mobileFloatOpen || peek || (isNarrow && sidebarMode === "open"))
            ) {
              e.preventDefault();
              if (mobileFloatOpen) setMobileFloatOpen(false);
              else if (peek) dismiss();
              else setSidebarMode("hidden");
              return;
            }
            if (shortcut(e.nativeEvent) === "handled") {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
        >
          <WorkbenchStyles />
          <header
            className="hd-top"
            data-has-space={online && sidebarMode !== "open" && !!s ? "true" : "false"}
          >
            <div
              className="hd-brand"
              data-has-space={online && sidebarMode !== "open" && !!s ? "true" : "false"}
            >
              {online && (
                <button
                  className="hd-icon-button hd-sidebar-toggle"
                  aria-label={sidebarMode === "hidden" ? t("expandSidebar") : t("hideSidebar")}
                  title={sidebarMode === "hidden" ? t("expandSidebar") : t("hideSidebarFull")}
                  aria-pressed={sidebarMode !== "hidden"}
                  onClick={toggleSidebarVisibility}
                >
                  <IconPanelLeft size={16} />
                </button>
              )}
              <strong className="hd-brand-title">{t("name")}</strong>
              <span
                className={"hd-state-pill hd-state-" + w.phase}
                title={t(w.phase)}
                aria-label={t(w.phase)}
              >
                <span className="hd-state-label">{t(w.phase)}</span>
              </span>
              {online && sidebarMode !== "open" && s && (
                <button
                  className="hd-top-space-pill"
                  title={t("switchSpaceOrTab")}
                  onClick={() => popup("picker")}
                >
                  <IconFolder size={14} className="hd-space-folder" />
                  <span className="hd-space-label">{spaceName(s)}</span>
                  <IconChevronDown size={12} className="hd-space-chev" />
                </button>
              )}
              {online &&
                sidebarMode === "hidden" &&
                (termIndex.blocked > 0 || termIndex.working > 0) && (
                  <button
                    className={`hd-top-agent-pill${termIndex.blocked ? " hd-urgent" : ""}`}
                    title={
                      termIndex.blocked > 0
                        ? t("urgentBlockedCount", { count: termIndex.blocked })
                        : t("urgentWorkingCount", { count: termIndex.working })
                    }
                    onClick={() => {
                      if (termIndex.urgentAddress)
                        fire("agent.focus", { terminal: termIndex.urgentAddress });
                      else setSidebarMode("open");
                    }}
                  >
                    {termIndex.blocked > 0 ? (
                      <>
                        <span className="hd-pill-full">
                          {t("urgentBlockedCount", { count: termIndex.blocked })}
                        </span>
                        <span className="hd-pill-compact">
                          <span className="hd-tab-dot" data-status="blocked" aria-hidden="true" />
                          {termIndex.blocked}
                        </span>
                      </>
                    ) : (
                      <>
                        <IconSpinner size={11} />
                        <span className="hd-pill-full">
                          {t("urgentWorkingCount", { count: termIndex.working })}
                        </span>
                        <span className="hd-pill-compact">{termIndex.working}</span>
                      </>
                    )}
                  </button>
                )}
            </div>
            <div className="hd-actions">
              {online && isNarrow && !mobileFloatingActive && (
                <button
                  className="hd-icon-button"
                  aria-label={t("mobileFloatUseFloating")}
                  title={t("mobileFloatUseFloating")}
                  onClick={() => setPrefs({ ...prefs, mobileChrome: "floating" })}
                >
                  <IconLayers size={15} />
                </button>
              )}
              {online && (
                <button
                  className="hd-icon-button"
                  data-active={touchDockVisible ? "true" : undefined}
                  aria-pressed={touchDockVisible}
                  aria-label={t("toggleTouchBar")}
                  title={t("toggleTouchBar")}
                  onClick={() => setPrefs({ ...prefs, touchBar: touchDockVisible ? "off" : "on" })}
                >
                  <IconKeyboard size={15} />
                </button>
              )}
              {online && (
                <button
                  className="hd-icon-button hd-action-picker"
                  aria-label={t("jumpSpaceOrTab")}
                  title={t("jumpSpaceOrTab")}
                  onClick={() => popup("picker")}
                >
                  <IconSearch size={15} />
                </button>
              )}
              <button
                className="hd-icon-button"
                aria-label={t("commands")}
                title={t("commands")}
                onClick={() => popup("app.palette")}
              >
                <IconCommand size={15} />
              </button>
              <button
                className="hd-icon-button hd-action-machines"
                aria-label={t("machines")}
                title={t("machines")}
                disabled={!online}
                onClick={() => popup("machines")}
              >
                <IconServer size={15} />
              </button>
              <button
                className="hd-icon-button hd-action-theme"
                aria-label={t("switchThemeHint", {
                  current: t(`theme.${prefs.theme}` as MessageKey),
                })}
                title={t("switchThemeHint", {
                  current: t(`theme.${prefs.theme}` as MessageKey),
                })}
                onClick={() => {
                  const idx = WORKBENCH_THEMES.indexOf(prefs.theme);
                  const next = WORKBENCH_THEMES[(idx + 1) % WORKBENCH_THEMES.length]!;
                  setPrefs({ ...prefs, theme: next });
                }}
              >
                {prefs.theme === "soft-dark" || prefs.theme === "warm-dark" ? (
                  <IconMoon size={15} />
                ) : (
                  <IconSun size={15} />
                )}
              </button>
              <button
                className="hd-icon-button"
                aria-label={t("settings")}
                title={t("settings")}
                onClick={() => popup("app.settings")}
              >
                <IconGear size={15} />
              </button>
            </div>
          </header>
          {w.error && (
            <div className="hd-error" role="alert">
              <IconAlert size={15} className="hd-error-icon" />
              <span>
                {w.phase === "off" ? t("connectIncomplete") : ""}
                {w.error}
              </span>
              {w.phase === "off" && (
                <button className="hd-error-retry" onClick={start}>
                  {t("retryConnect")}
                </button>
              )}
              <button
                className="hd-icon-btn"
                aria-label={t("dismissError")}
                onClick={() => {
                  w.error = "";
                  w.changed();
                }}
              >
                <IconClose size={13} />
              </button>
            </div>
          )}
          {msg && (
            <div className="hd-message" role="status">
              <span>{msg}</span>
              <span className="hd-spacer" />
              <button
                className="hd-icon-btn"
                aria-label={t("dismissMessage")}
                onClick={() => Msg("")}
              >
                <IconClose size={13} />
              </button>
            </div>
          )}
          {w.phase === "off" ? (
            <div className="hd-welcome-stage">
              <div className="hd-empty hd-welcome">
                <div className="hd-emblem hd-emblem-hero">
                  <IconWorkbench size={26} />
                </div>
                <h2>{t("connectTitle")}</h2>
                <p>{t("connectHint")}</p>
                <section className="hd-core-picker" aria-label={t("coreCandidatesTitle")}>
                  <div className="hd-core-picker-head">
                    <div className="hd-core-picker-title">
                      <strong>{t("coreCandidatesTitle")}</strong>
                      {coreInfo && <small className="hd-count">{coreInfo.candidates.length}</small>}
                    </div>
                    <div className="hd-core-picker-meta">
                      {coreInfo && (
                        <span className="hd-core-meta-text" title={coreInfo.hostname}>
                          {coreInfo.hostname ? `${coreInfo.hostname} · ` : ""}
                          {coreInfo.session
                            ? t("coreSessionNamed", { session: coreInfo.session })
                            : t("coreSessionDefault")}
                        </span>
                      )}
                      <button
                        type="button"
                        className="hd-icon-btn hd-core-refresh"
                        aria-label={t("coreCandidatesRescan")}
                        title={t("coreCandidatesRescan")}
                        disabled={coreLoading || coreSwitching}
                        onClick={() => void loadCoreCandidates(true)}
                      >
                        <IconRefresh size={13} className={coreLoading ? "hd-spin" : undefined} />
                      </button>
                    </div>
                  </div>
                  {coreInfo?.configuredError && coreInfo.configuredPath && (
                    <div className="hd-core-warn" role="status">
                      <IconAlert size={13} />
                      <span>{t("coreConfiguredMissing", { path: coreInfo.configuredPath })}</span>
                    </div>
                  )}
                  {coreLoading && !coreInfo ? (
                    <div className="hd-core-state">
                      <IconSpinner size={13} />
                      <span>{t("coreCandidatesScanning")}</span>
                    </div>
                  ) : coreError && !coreInfo ? (
                    <div
                      className={`hd-core-state${/404|not found|not mounted/i.test(coreError) ? " hd-core-state-hint" : " hd-core-state-error"}`}
                      role="status"
                    >
                      <IconAlert size={14} />
                      <span>
                        {/404|not found/i.test(coreError)
                          ? t("coreHostRestartNeeded")
                          : t("coreCandidatesError", { error: coreError })}
                      </span>
                    </div>
                  ) : coreInfo && coreInfo.candidates.length > 0 ? (
                    <>
                      <div
                        className="hd-core-list"
                        role="radiogroup"
                        aria-label={t("coreCandidatesTitle")}
                      >
                        {coreInfo.candidates.map((c) => {
                          const metaParts: string[] = [];
                          if (c.resolvedDisplayPath && c.resolvedDisplayPath !== c.displayPath)
                            metaParts.push(`→ ${c.resolvedDisplayPath}`);
                          if (c.aliases.length > 0)
                            metaParts.push(t("coreAliasesCount", { count: c.aliases.length }));
                          return (
                            <button
                              key={c.path}
                              type="button"
                              role="radio"
                              aria-checked={c.selected}
                              className="hd-core-option"
                              data-selected={c.selected ? "true" : undefined}
                              disabled={coreSwitching}
                              title={c.path}
                              onClick={() => {
                                if (!c.selected) void pickCoreCandidate(c.path);
                              }}
                            >
                              <span className="hd-core-radio" aria-hidden="true" />
                              <span className="hd-core-main">
                                <code className="hd-core-path">{c.displayPath}</code>
                                {metaParts.length > 0 && (
                                  <span className="hd-core-sub" title={c.resolvedPath}>
                                    {metaParts.join(" · ")}
                                  </span>
                                )}
                              </span>
                              <span className="hd-core-tags">
                                <span className="hd-core-ver">hc {c.version}</span>
                                <span className="hd-core-origin">
                                  {coreOriginLabel(t, c.origin)}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                      {coreError && (
                        <div className="hd-core-warn" role="status">
                          <IconAlert size={13} />
                          <span>{coreError}</span>
                        </div>
                      )}
                      <div className="hd-core-foot">{t("coreCandidatesHint")}</div>
                    </>
                  ) : (
                    <div className="hd-core-empty">
                      <strong>{t("coreCandidatesEmpty")}</strong>
                      <span>{t("coreCandidatesEmptyHint")}</span>
                    </div>
                  )}
                </section>
                <div className="hd-empty-actions">
                  <button
                    className="hd-primary hd-btn-lg"
                    disabled={
                      coreSwitching ||
                      (!coreLoading &&
                        !coreError &&
                        coreInfo !== null &&
                        !coreInfo.candidates.length)
                    }
                    onClick={start}
                  >
                    {t("connect")}
                  </button>
                  <button className="hd-outline hd-btn-lg" onClick={() => popup("app.welcome")}>
                    {t("quickStart")}
                  </button>
                </div>
                <div className="hd-welcome-facts">
                  <div>
                    <strong>{t("welcomeFact1Title")}</strong>
                    <span>{t("welcomeFact1Desc")}</span>
                  </div>
                  <div>
                    <strong>{t("welcomeFact2Title")}</strong>
                    <span>{t("welcomeFact2Desc")}</span>
                  </div>
                  <div>
                    <strong>{t("welcomeFact3Title")}</strong>
                    <span>{t("welcomeFact3Desc")}</span>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <>
              <main className="hd-composition" style={{ zoom: prefs.zoom }}>
                {composition && region(composition)}
              </main>
              {mobileFloatingActive && (
                <MobileFloatHub
                  open={mobileFloatOpen}
                  onOpenChange={setMobileFloatOpen}
                  containerRef={root}
                  viewportHeight={Math.max(160, viewportSize.height - kbInset)}
                  touchDockVisible={touchDockVisible}
                  phase={w.phase}
                  spaceLabel={s ? spaceName(s) : ""}
                  tabs={mobileFloatData.tabs}
                  settledCount={mobileFloatData.settledCount}
                  canCreateTab={allowed}
                  activePane={mobileFloatData.pane}
                  urgentBlocked={termIndex.blocked}
                  urgentWorking={termIndex.working}
                  theme={prefs.theme}
                  onOpenSidebar={toggleSidebarVisibility}
                  onOpenPicker={() => popup("picker")}
                  onSelectTab={(id) => w.view({ type: "tab.select", id })}
                  onCloseTab={(id) => fire("tab.close", { id })}
                  onNewTab={() => popup("launch", { kind: "tab" })}
                  onFocusUrgent={() => {
                    if (termIndex.urgentAddress)
                      fire("agent.focus", { terminal: termIndex.urgentAddress });
                    else setSidebarMode("open");
                  }}
                  onPaneZoom={() => {
                    if (p) fire("pane.zoom", { pane: qualify(p.id, m) });
                  }}
                  onPaneSplitDown={() => {
                    if (p) fire("pane.split", { pane: qualify(p.id, m), direction: "down" });
                  }}
                  onPaneFind={() => {
                    activeDispatchRef.current()?.("terminal.search");
                  }}
                  onPaneMenu={() => {
                    if (p) {
                      popup("menu", {
                        address: addressOf(p, m),
                        viewer: viewerKey(p.id, m),
                        pane: p.id,
                        machine: m,
                      });
                    }
                  }}
                  onToggleTouchBar={() =>
                    setPrefs({ ...prefs, touchBar: touchDockVisible ? "off" : "on" })
                  }
                  onOpenCommands={() => popup("app.palette")}
                  onOpenMachines={() => popup("machines")}
                  onCycleTheme={() => {
                    const idx = WORKBENCH_THEMES.indexOf(prefs.theme);
                    const next = WORKBENCH_THEMES[(idx + 1) % WORKBENCH_THEMES.length]!;
                    setPrefs({ ...prefs, theme: next });
                  }}
                  onOpenSettings={() => popup("app.settings")}
                  onSwitchClassic={() => setPrefs({ ...prefs, mobileChrome: "classic" })}
                />
              )}
              {touchDockVisible && (
                <TouchDock
                  terminalKey={activeTerminalAddr}
                  isTouchPrimary={touchEnv.coarsePointer || touchEnv.hoverNone}
                  disabled={!activeTerminalAddr}
                  sticky={stickyMods}
                  onStickyChange={setStickyMods}
                  onSendKey={onTouchSendKey}
                  onSendText={onTouchSendText}
                  onSubmitComposer={onTouchSubmitComposer}
                  onPasteClipboard={onTouchPasteClipboard}
                  onAttachFiles={onTouchAttachFiles}
                  onFocusTerminal={onTouchFocusTerminal}
                  onBlurTerminal={onTouchBlurTerminal}
                  onNotice={Msg}
                />
              )}
              {!inlineStatus && <footer className="hd-status">{statusBarContent}</footer>}
            </>
          )}
          {peek && online && (
            <>
              <div
                className="hd-peek-scrim"
                onClick={() => w.view({ type: "terminal.peek", terminal: null })}
              />
              <div className="hd-peek" role="region" aria-label={t("terminalPreview")}>
                <PeekBar
                  terminal={peek}
                  onAction={action}
                  onClose={() => w.view({ type: "terminal.peek", terminal: null })}
                  canKeep={
                    w.docs.has(where(peek.address)[0]) && !w.failures.has(where(peek.address)[0])
                  }
                />
                {terminal(peek.address, undefined, true)}
              </div>
            </>
          )}
          {toasts.length > 0 && (
            <div className="hd-toasts" aria-label={t("notifications")}>
              {toasts.map((toast) => (
                <div className="hd-toast" role="status" key={toast.id}>
                  <span className="hd-tab-dot" data-status={toast.kind} aria-hidden="true" />
                  <button
                    className="hd-toast-main"
                    onClick={() => {
                      fire("agent.focus", { terminal: toast.address });
                      setToasts((prev) => dismissToast(prev, toast.id));
                    }}
                  >
                    <strong>{toast.address}</strong>
                    <span>{statusLabel(t, toast.kind)}</span>
                  </button>
                  <button
                    className="hd-toast-close"
                    aria-label={t("dismissNotice")}
                    onClick={() => setToasts((prev) => dismissToast(prev, toast.id))}
                  >
                    <IconClose size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {modal && (
            <Modal
              size={modalSize}
              title={
                {
                  "app.settings": t("settings"),
                  "app.palette": t("commands"),
                  launch: t("newTerminal"),
                  machines: t("machines"),
                  picker: t("modal.picker"),
                  menu: t("modal.pane", { target: String(detail.address || detail.pane) }),
                  "app.welcome": t("modal.welcome"),
                  "app.help": t("modal.help"),
                  "app.feedback": t("modal.feedback"),
                  updates: t("modal.updates"),
                  "space-menu": t("modal.space", { id: String(detail.id) }),
                  "tab-menu": t("modal.tab", { id: String(detail.id) }),
                }[modal] ?? modal
              }
              close={() => M("")}
            >
              {modal === "launch" ? (
                <Launcher w={w} kind={detail.kind} close={() => M("")} />
              ) : modal === "machines" ? (
                <Machines w={w} ask={ask} />
              ) : modal === "app.settings" ? (
                <>
                  <Settings
                    prefs={prefs}
                    set={setPrefs}
                    section={detail.section}
                    w={w}
                    coreInfo={coreInfo}
                    coreLoading={coreLoading}
                    coreError={coreError}
                    onLoadCore={loadCoreCached}
                    onRefreshCore={refreshCoreNow}
                  />
                  <footer className="hd-settings-footer">
                    {online && (
                      <button className="hd-ghost" onClick={() => popup("machines")}>
                        {t("machines")}
                      </button>
                    )}
                    <button className="hd-ghost" onClick={() => popup("updates")}>
                      {t("checkUpdates")}
                    </button>
                    <button className="hd-ghost" onClick={() => popup("app.help")}>
                      {t("shortcuts")}
                    </button>
                  </footer>
                </>
              ) : modal === "updates" ? (
                <Updates w={w} auto={detail.auto} />
              ) : modal === "app.palette" ? (
                <Palette
                  keys={prefs.keys}
                  autoFocus={!suppressAutoKeyboard}
                  run={async (c, a) => {
                    await run(c, a);
                    M("");
                  }}
                />
              ) : modal === "picker" ? (
                <Picker items={picker} autoFocus={!suppressAutoKeyboard} />
              ) : modal === "menu" ? (
                options([
                  [t("termFind"), "terminal.search"],
                  [t("termCopySelection"), "terminal.copy"],
                  [t("termPaste"), "terminal.paste"],
                  [t("termSelectAll"), "terminal.select_all", { terminal: detail.address }],
                  [
                    t("termClearSelection"),
                    "terminal.clear_selection",
                    { terminal: detail.address },
                  ],
                  [t("splitRight"), "pane.split", { pane: detail.pane, direction: "right" }],
                  [t("splitDown"), "pane.split", { pane: detail.pane, direction: "down" }],
                  [t("zoomOrRestore"), "pane.zoom", { pane: detail.pane }],
                  [t("rename"), "pane.rename", { pane: detail.pane }],
                  ...(detail.address && termIndex.byAddress.get(detail.address)?.parent
                    ? ([[t("parkKeepRunning"), "terminal.park", { terminal: detail.address }]] as [
                        string,
                        string,
                        Args?,
                      ][])
                    : []),
                  [t("closeAndKill"), "pane.close", { pane: detail.pane }],
                ])
              ) : modal === "space-menu" || modal === "tab-menu" ? (
                options([
                  [
                    t("rename"),
                    modal === "space-menu" ? "space.rename" : "tab.rename",
                    { id: detail.id },
                  ],
                  ...(modal === "tab-menu"
                    ? [
                        [t("newTab"), "tab.new", { space: s?.id }] as [string, string, Args],
                        [t("settleKeepRunning"), "tab.settle", { id: detail.id }] as [
                          string,
                          string,
                          Args,
                        ],
                      ]
                    : []),
                  [
                    t("closeAndKill"),
                    modal === "space-menu" ? "space.close" : "tab.close",
                    { id: detail.id },
                  ],
                ])
              ) : modal === "app.help" ? (
                <KeyHelp keys={prefs.keys} autoFocus={!suppressAutoKeyboard} />
              ) : modal === "app.feedback" ? (
                <Feedback
                  message={detail.message}
                  from={detail.from}
                  layout={chrome.name}
                  core={w.hello?.version}
                  autoFocus={!suppressAutoKeyboard}
                />
              ) : (
                <Welcome
                  connected={online}
                  connect={() => {
                    M("");
                    start();
                  }}
                  launch={() => popup("launch", { kind: "space" })}
                  machines={() => popup("machines")}
                />
              )}
            </Modal>
          )}
          {question && (
            <Prompt
              key={question.text}
              text={question.text}
              initial={question.value}
              answer={question.answer}
              autoFocus={!suppressAutoKeyboard}
            />
          )}
        </section>
      </I18nContext.Provider>
    </HostEnvContext.Provider>
  );
}
