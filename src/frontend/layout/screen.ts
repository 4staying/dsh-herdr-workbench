import { allTabs, paneById, panes, spaceById, tabById } from "./document.ts";
import type { LayoutDocument, LayoutSpace, LayoutTab } from "./document.ts";

// One screen state PER machine PER browser window, never sent to doc.set.
export interface TabView {
  focused: string | null;
  before: string[];
  zoomed: string | null;
  settled: number | null;
}
export interface ScreenState {
  active: string | null;
  spaces: Record<string, string | null>;
  tabs: Record<string, TabView>;
  peek: string | null;
  shown: Record<string, string>;
  collapsed: string[];
  recent: { name: string; folder: string }[];
}
export type ScreenAction =
  | { type: "space.select" | "tab.select" | "space.collapse"; id: string }
  | { type: "space.next" | "space.prev" | "tab.next" | "tab.prev" }
  | { type: "pane.focus" | "pane.zoom"; pane: string }
  | { type: "tab.settle" | "tab.unsettle"; id: string; now?: number }
  | { type: "terminal.peek"; terminal: string | null }
  | { type: "terminal.show"; pane: string; terminal: string | null };
const dictionary = <T>(): Record<string, T> => Object.create(null);
export function createScreen(): ScreenState {
  return {
    active: null,
    spaces: dictionary(),
    tabs: dictionary(),
    peek: null,
    shown: dictionary(),
    collapsed: [],
    recent: [],
  };
}
const tabDefault = (): TabView => ({ focused: null, before: [], zoomed: null, settled: null });
function nextSlot<T extends { id: string }>(
  list: T[],
  id: string | null | undefined,
  before?: T[],
): string | null {
  if (list.some((x) => x.id === id)) return id!;
  const i = before?.findIndex((x) => x.id === id) ?? -1;
  return (list[Math.max(0, i)] ?? list.at(-1))?.id ?? null;
}
export function reconcileScreen(
  screen: ScreenState,
  doc: LayoutDocument,
  previousDoc?: LayoutDocument,
): ScreenState {
  const s = createScreen(),
    ids = new Set<string>(),
    spaces = screen?.spaces && typeof screen.spaces === "object" ? screen.spaces : {},
    tabs = screen?.tabs && typeof screen.tabs === "object" ? screen.tabs : {},
    shown = screen?.shown && typeof screen.shown === "object" ? screen.shown : {},
    collapsed = Array.isArray(screen?.collapsed) ? screen.collapsed : [];
  s.active = nextSlot(doc.spaces, screen?.active ?? null, previousDoc?.spaces);
  s.peek = typeof screen?.peek === "string" ? screen.peek : null;
  s.recent = Array.isArray(screen?.recent) ? screen.recent.map((v) => ({ ...v })) : [];
  s.collapsed = collapsed.filter((id) => doc.spaces.some((sp) => sp.id === id));
  for (const sp of doc.spaces) {
    s.spaces[sp.id] = nextSlot(
      sp.tabs,
      Object.hasOwn(spaces, sp.id) ? spaces[sp.id] : null,
      previousDoc?.spaces.find((x) => x.id === sp.id)?.tabs,
    );
    for (const tab of sp.tabs) {
      const old = Object.hasOwn(tabs, tab.id) && tabs[tab.id] ? tabs[tab.id] : tabDefault(),
        view = { ...tabDefault(), ...old },
        list = panes(tab.root).map((n) => n.id);
      for (const id of list) ids.add(id);
      view.before = (Array.isArray(old.before) ? old.before : []).filter((p) => list.includes(p));
      if (!old.focused || !list.includes(old.focused))
        view.focused = view.before.pop() ?? list[0] ?? null;
      if (list.length < 2 || !view.zoomed || !list.includes(view.zoomed)) view.zoomed = null;
      s.tabs[tab.id] = view;
    }
  }
  for (const [p, t] of Object.entries(shown))
    if (ids.has(p) && typeof t === "string") s.shown[p] = t;
  return s;
}
export const activeSpace = (screen: ScreenState, doc: LayoutDocument): LayoutSpace | undefined =>
  doc.spaces.find((s) => s.id === screen.active);
export function activeTab(screen: ScreenState, doc: LayoutDocument): LayoutTab | undefined {
  const sp = activeSpace(screen, doc);
  return sp?.tabs.find((t) => t.id === screen.spaces[sp.id]);
}
export function updateScreen(
  screen: ScreenState,
  doc: LayoutDocument,
  a: ScreenAction,
): ScreenState {
  const s = reconcileScreen(screen, doc);
  function select(id: string) {
    const { space } = tabById(doc, id);
    s.active = space.id;
    s.spaces[space.id] = id;
    s.tabs[id].settled = null;
  }
  function focus(id: string, v: TabView) {
    if (v.zoomed) v.zoomed = id;
    if (v.focused && v.focused !== id)
      v.before = [...v.before.filter((p) => p !== v.focused && p !== id), v.focused].slice(-32);
    v.focused = id;
  }
  switch (a.type) {
    case "space.select":
      s.active = spaceById(doc, a.id).id;
      break;
    case "space.next":
    case "space.prev": {
      const n = doc.spaces.length,
        i = doc.spaces.findIndex((sp) => sp.id === s.active);
      if (i >= 0) s.active = doc.spaces[(i + (a.type === "space.next" ? 1 : n - 1)) % n].id;
      break;
    }
    case "tab.select":
      select(a.id);
      break;
    case "tab.next":
    case "tab.prev": {
      const sp = activeSpace(s, doc);
      if (!sp) break;
      const i = sp.tabs.findIndex((t) => t.id === s.spaces[sp.id]),
        n = sp.tabs.length;
      for (let k = 1; k < n; k++) {
        const t = sp.tabs[(i + (a.type === "tab.next" ? k : n - k)) % n];
        if (s.tabs[t.id].settled == null) {
          select(t.id);
          break;
        }
      }
      break;
    }
    case "tab.settle":
    case "tab.unsettle": {
      const { space, tab } = tabById(doc, a.id),
        settle = a.type === "tab.settle";
      s.tabs[tab.id].settled = settle ? (a.now ?? Date.now()) : null;
      if (settle && s.spaces[space.id] === tab.id) {
        const n = space.tabs.length,
          i = space.tabs.indexOf(tab);
        for (let k = 1; k < n; k++) {
          const id = space.tabs[(i + k) % n].id;
          if (s.tabs[id].settled == null) {
            s.spaces[space.id] = id;
            break;
          }
        }
      }
      break;
    }
    case "pane.focus": {
      const { tab } = paneById(doc, a.pane);
      focus(a.pane, s.tabs[tab.id]);
      select(tab.id);
      break;
    }
    case "pane.zoom": {
      const { tab } = paneById(doc, a.pane),
        v = s.tabs[tab.id];
      if (panes(tab.root).length < 2) break;
      if (v.zoomed === a.pane) v.zoomed = null;
      else {
        v.zoomed = a.pane;
        focus(a.pane, v);
      }
      break;
    }
    case "terminal.peek":
      s.peek = a.terminal;
      break;
    case "terminal.show":
      paneById(doc, a.pane);
      if (a.terminal === null) delete s.shown[a.pane];
      else s.shown[a.pane] = a.terminal;
      break;
    case "space.collapse":
      spaceById(doc, a.id);
      s.collapsed = s.collapsed.includes(a.id)
        ? s.collapsed.filter((id) => id !== a.id)
        : [...s.collapsed, a.id];
      break;
  }
  return s;
}
/** Local focus effects after a successful user edit. A refresh from another
 * client calls reconcileScreen, NOT this function; it must never steal focus. */
export function afterLayout(
  screen: ScreenState,
  old: LayoutDocument,
  doc: LayoutDocument,
  op: import("./actions.ts").LayoutOp,
  show = true,
): ScreenState {
  let s = reconcileScreen(screen, doc, old);
  for (const sp of old.spaces.filter((v) => !doc.spaces.some((n) => n.id === v.id)))
    s.recent = [
      { name: sp.name, folder: sp.folder },
      ...s.recent.filter((r) => r.name !== sp.name),
    ].slice(0, 20);
  if (op.type === "space.new") {
    s.recent = s.recent.filter((r) => r.name !== (op.name ?? ""));
    if (show) s = updateScreen(s, doc, { type: "space.select", id: op.id });
  }
  if (op.type === "tab.new" && show)
    s = updateScreen(s, doc, { type: "tab.select", id: op.tab.id });
  if (op.type === "pane.split" || op.type === "pane.drag") {
    const id = op.type === "pane.split" ? op.block.id : op.pane,
      { tab } = paneById(doc, id),
      v = s.tabs[tab.id];
    if (op.type === "pane.split") v.zoomed = null;
    if (v.focused && v.focused !== id)
      v.before = [...v.before.filter((x) => x !== v.focused && x !== id), v.focused].slice(-32);
    v.focused = id;
    if (v.zoomed) v.zoomed = id;
  }
  return s;
}
export function wakeTabForTerminal(
  s: ScreenState,
  doc: LayoutDocument,
  terminal: string,
): ScreenState {
  const tab = allTabs(doc).find((t) => panes(t.root).some((n) => n.content?.terminal === terminal));
  return tab ? updateScreen(s, doc, { type: "tab.unsettle", id: tab.id }) : s;
}
/** Folder defaults come from the focused terminal (including its live cwd),
 * not the host process or a stale cwd of an unrelated machine. */
export function newTabFolder(
  screen: ScreenState,
  doc: LayoutDocument,
  space: string,
  cwd: (terminal: string) => string | undefined,
): string {
  const sp = spaceById(doc, space),
    tab = sp.tabs.find((t) => t.id === screen.spaces[sp.id]);
  if (!tab) return sp.folder;
  const addr = panes(tab.root).find((p) => p.id === screen.tabs[tab.id]?.focused)?.content
    ?.terminal;
  return (addr ? cwd(addr) : undefined) || sp.folder;
}
