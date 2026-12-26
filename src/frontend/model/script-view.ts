// Read-only projections for `commands`, `ls`, `status` (window.rs::world/control).
// Never enumerate a machine or query a process on behalf of a script read.
import type { Workspace } from "./workspace.ts";
import { panes, qualify } from "../layout/document.ts";
import { catalog, CLOSE_COMMANDS } from "./keymap.ts";
import { statusOf } from "../surface/agents.ts";

type View = Pick<
  Workspace,
  "docs" | "machine" | "screen" | "selection" | "raw" | "terms" | "failures"
>;
export interface ScriptScreen {
  zoom?: number;
  /** Base pixel sizes, before zoom. */ fontSize?: number;
  uiFontSize?: number;
  layout?: string;
  focusedPane?: string | null;
  agent?: string | null;
  agentOrder?: readonly string[];
  overlays?: readonly (string | null)[];
  floats?: Readonly<Record<string, unknown>>;
  errors?: readonly string[];
  home?: string;
  windows?: boolean;
  statusOf?: (address: string) => string | null | undefined;
  /** Optional screen-wide history when maintained by the caller. */ recent?: readonly {
    name: string;
    folder: string;
  }[];
}
export const scriptCommands = () =>
  Object.entries(catalog).map(([name, s]) => ({
    name,
    args: s.args.map((k) => ({
      name: k,
      required: s.required.includes(k) || (k === "confirmed" && CLOSE_COMMANDS.has(name)),
    })),
    about: s.description,
  }));
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export function folderDisplay(path: string, home?: string, windows = false): string {
  const clean = (v: string) => v.replace(/[\\/]+$/u, "");
  const p = clean(path),
    h = home === undefined ? undefined : clean(home);
  if (!path || (h !== undefined && (windows ? p.toLowerCase() === h.toLowerCase() : p === h)))
    return "~";
  return p.split(/[\\/]/u).at(-1) || path[0];
}
export function scriptWorld(w: View, screen: ScriptScreen = {}) {
  const raw = new Map(w.raw.map((r) => [r.address, r])),
    terms = new Map(w.terms.map((t) => [t.address, t]));
  const children = new Map<string, string[]>();
  for (const [id, r] of raw)
    if (typeof r.parent === "string") {
      const list = children.get(r.parent) ?? [];
      list.push(id);
      children.set(r.parent, list);
    }
  for (const list of children.values()) list.sort(compare);
  const terminal = (machine: string, pane: string, local: string) => {
    const terminal = qualify(local, machine),
      r = raw.get(terminal),
      t = terms.get(terminal),
      app = r?.status?.app ?? r?.report?.app;
    return {
      terminal,
      pane: qualify(pane, machine),
      status: (screen.statusOf ? screen.statusOf(terminal) : t && statusOf(t)) ?? null,
      app: typeof app === "string" && app.length ? app : null,
      name: r?.name ?? null,
      sub_agents: [...(children.get(terminal) ?? [])],
    };
  };
  const groups = [...w.docs.keys()].sort(compare);
  const spaces = groups.flatMap((machine) => {
    const view = w.screen(machine);
    return w.docs.get(machine)!.spaces.map((sp) => {
      const tabs = sp.tabs.map((t, i) => ({
        id: qualify(t.id, machine),
        name: t.name || String(i + 1),
        active: view.spaces[sp.id] === t.id,
        settled: view.tabs[t.id]?.settled != null,
        terminals: panes(t.root).flatMap((p) =>
          p.content?.terminal ? [terminal(machine, p.id, p.content.terminal)] : [],
        ),
      }));
      const first = tabs.flatMap((t) => t.terminals)[0],
        r = first && raw.get(first.terminal);
      const folder = r?.foreground?.cwd || r?.cwd || sp.folder;
      return {
        id: qualify(sp.id, machine),
        name: sp.name || folderDisplay(folder, screen.home, screen.windows),
        folder: sp.folder,
        machine: machine || null,
        active: w.machine === machine && view.active === sp.id,
        tabs,
      };
    });
  });
  // Native recent is global, whereas older Workbench session state kept one
  // history per machine. Prefer the selected screen when merging legacy data.
  const history =
    screen.recent ?? [...new Set([w.machine, ...groups])].flatMap((m) => w.screen(m).recent);
  const names = new Set<string>();
  const recent = history
    .filter((r) => {
      if (names.has(r.name)) return false;
      names.add(r.name);
      return true;
    })
    .slice(0, 20)
    .map(({ name, folder }) => ({ name, folder }));
  return { spaces, recent };
}
export function scriptStatus(w: View, screen: ScriptScreen = {}) {
  const { s, t, p } = w.selection,
    round = (n: number) => Math.round(n * 100) / 100;
  const paneAddr = p?.content?.terminal ? qualify(p.content.terminal, w.machine) : null;
  const agents = w.terms.filter((x) => x.status),
    chosen = screen.agent && w.terms.some((x) => x.address === screen.agent) ? screen.agent : null;
  const order = screen.agentOrder ?? [],
    zoom = screen.zoom ?? 1;
  return {
    zoom: round(zoom),
    font_size: round((screen.fontSize ?? 14) * zoom),
    ui_font_size: round((screen.uiFontSize ?? 13) * zoom),
    space: s ? qualify(s.id, w.machine) : null,
    tab: t ? qualify(t.id, w.machine) : null,
    focused_pane:
      screen.focusedPane === undefined ? (p ? qualify(p.id, w.machine) : null) : screen.focusedPane,
    layout: screen.layout ?? "default",
    agent:
      chosen ??
      (agents.some((a) => a.address === paneAddr) ? paneAddr : null) ??
      order.find((a) => w.terms.some((t) => t.address === a)) ??
      agents[0]?.address ??
      null,
    floats: { ...screen.floats },
    overlays: [...(screen.overlays ?? [])],
    errors: [
      ...(screen.errors ?? []),
      ...[...w.failures].map(([m, e]) => `layout ${m || "local"}: ${e}`),
    ],
  };
}
