import { Workspace, where } from "./workspace.ts";
import {
  paneForTerminal,
  paneById,
  panes,
  qualify,
  nearestPane,
  dividerFor,
  shiftTab,
  modelRects,
} from "../layout/index.ts";
import type { Rect, Direction } from "../layout/index.ts";
import { catalog, checkArgs } from "./keymap.ts";
import { scriptCommands, scriptStatus, scriptWorld, type ScriptScreen } from "./script-view.ts";
import type { TerminalDispatch } from "../surface/contracts.ts";
export type Args = Record<string, any>;
export interface Controls {
  ask(text: string, value?: string): Promise<string | null>;
  formatClosePrompt?(preview: {
    kind: "pane" | "tab" | "space";
    name: string;
    terminals: string[];
  }): string;
  dialog(name: string, args?: Args): void;
  modal(): string;
  dismiss(): void;
  term(addr: string): TerminalDispatch | undefined;
  focusAddr(): string | undefined;
  order(): string[];
  measure(): Map<string, Rect>;
  chrome(command: string, a: Args): unknown;
  zoom(delta: number | null): void;
  nonModelFocus?(): boolean;
  scriptScreen?(): ScriptScreen;
  reset(): void;
}
export const excluded = (c: string) => c === "app.theme" || c === "mod.clone" || c === "mod.open";
export async function act(
  w: Workspace,
  ui: Controls,
  c: string,
  args: Args = {},
  script = false,
): Promise<any> {
  checkArgs(c, args);
  const a = { ...args };
  let m = w.machine,
    boundMachine: string | undefined;
  for (const k of ["id", "pane", "space", "target"])
    if (typeof a[k] === "string" && a[k].includes("/") && !c.startsWith("layout.")) {
      const [machine, id] = where(a[k]);
      if (boundMachine !== undefined && boundMachine !== machine)
        throw Error("Targets must be on one machine");
      m = boundMachine = machine;
      a[k] = id;
    }
  const { s, t, p, v, d } = w.selected(m),
    addr =
      a.terminal ||
      ui.focusAddr() ||
      (p?.content?.terminal ? qualify(p.content.terminal, m) : undefined),
    pid = a.pane ?? p?.id,
    tid = a.id ?? t?.id,
    sid = a.id ?? s?.id;
  if (
    !a.pane &&
    ui.nonModelFocus?.() &&
    ([
      "pane.split",
      "pane.close",
      "pane.zoom",
      "pane.go",
      "pane.swap",
      "pane.resize",
      "terminal.show",
    ].includes(c) ||
      (["terminal.keep", "terminal.open"].includes(c) && ["right", "down"].includes(a.place)))
  )
    throw Error("This viewer is not a tab pane. Select a model pane or name it explicitly.");
  const need = (x: unknown, what: string) => {
    if (x == null || x === "") throw Error("Missing " + what);
    return x as string;
  };
  const view = (x: any) => {
    w.batch(() => {
      w.select(m);
      w.view(x, m);
    });
  };
  const focus = (address: string, peek = false) => {
    if (!w.terms.some((t) => t.address === address))
      throw Error("Terminal is not live: " + address);
    const [machine, local] = where(address);
    const pane = paneForTerminal(w.doc(machine), local);
    if (!peek && pane) {
      w.batch(() => {
        w.select(machine);
        if (w.screen(machine).peek !== null)
          w.view({ type: "terminal.peek", terminal: null }, machine);
        w.view({ type: "pane.focus", pane: pane.id }, machine);
      });
      return;
    }
    w.view({ type: "terminal.peek", terminal: address });
  };
  const selectedSpace = (by: number) => {
    const list = [...w.docs]
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([machine, d]) => d.spaces.map((s) => ({ machine, id: s.id })));
    if (!list.length) throw Error("No spaces");
    const idx = list.findIndex((x) => x.machine === m && x.id === v.active),
      x = a.index !== undefined ? list[a.index - 1] : list[(idx + by + list.length) % list.length];
    if (!x) throw Error("Space index out of range");
    w.batch(() => {
      w.select(x.machine);
      w.view({ type: "space.select", id: x.id }, x.machine);
    });
  };
  const geom = (swap: boolean) => {
    if (!["left", "right", "up", "down"].includes(a.direction))
      throw Error("Invalid pane direction");
    const paneId = need(pid, "pane");
    const measured = ui.measure();
    // A background tab has no boxes; the layout model still has a geometry.
    const rects = !measured.has(paneId) && t ? modelRects(t) : measured;
    const r = rects.get(paneId);
    if (!r || !t) throw Error("Pane is not visible");
    const validPanes = new Set<string>();
    for (const sp of d.spaces)
      for (const tb of sp.tabs) for (const pn of panes(tb.root)) validPanes.add(pn.id);
    const others = [...rects].filter(([id]) => id !== paneId && validPanes.has(id));
    const next = nearestPane(r, a.direction, others, swap ? [] : (v.tabs[t.id]?.before ?? []));
    if (!next) throw Error("No neighbour in that direction");
    return next;
  };
  switch (c) {
    case "commands":
      return scriptCommands();
    case "ls":
      return scriptWorld(w, ui.scriptScreen?.());
    case "status":
      return scriptStatus(w, ui.scriptScreen?.());
    case "space.new":
      return w.launch("space", a, a.machine ?? (script ? "" : m));
    case "tab.new":
      if (script && !s && !a.space) throw Error("No selected space");
      return w.launch("tab", a, m);
    case "pane.split":
      if (a.direction !== "down" && a.direction !== "right") throw Error("Expected right or down");
      return w.launch(a.direction, a, m);
    case "terminal.open": {
      const place = a.place ?? "tab";
      if (!["tab", "right", "down"].includes(place)) throw Error("Unknown placement");
      // Native terminal.open names the new tab from name, else the program's
      // basename, else "shell"; right/down splits take no name.
      const name =
        place === "tab"
          ? typeof a.name === "string" && a.name.trim()
            ? a.name.trim()
            : Array.isArray(a.argv) && typeof a.argv[0] === "string"
              ? a.argv[0].split(/[\\/]/).pop() || "shell"
              : "shell"
          : a.name;
      return w.launch(place, { ...a, name }, m);
    }
    case "space.close":
    case "tab.close":
    case "pane.close":
      return w.close(
        c,
        need(c === "space.close" ? sid : c === "tab.close" ? tid : pid, "target"),
        script && a.confirmed === true,
        async (q, preview) => {
          if (script) throw Error("Closing a pane, tab, or space requires confirmed:true");
          const prompt = preview && ui.formatClosePrompt ? ui.formatClosePrompt(preview) : q;
          return (await ui.ask(prompt)) !== null;
        },
        m,
      );
    case "space.rename":
    case "tab.rename":
    case "pane.rename": {
      const id = need(c[0] === "s" ? sid : c[0] === "t" ? tid : pid, "target");
      if (a.name == null && script) throw Error("Missing name");
      const name =
        a.name ??
        (await ui.ask(
          `Rename ${id}`,
          String(
            c === "space.rename"
              ? (d.spaces.find((s) => s.id === id)?.name ?? "")
              : c === "tab.rename"
                ? (d.spaces.flatMap((s) => s.tabs).find((t) => t.id === id)?.name ?? "")
                : (paneById(d, id).node.title ?? ""),
          ),
        ));
      if (name === null) return { cancelled: true };
      await w.commit({ type: c, id, name }, m);
      return { id, name };
    }
    case "space.move":
    case "tab.move": {
      const id = need(c === "tab.move" ? tid : a.id, "id");
      if (c === "tab.move" && a.by !== undefined && a.index === undefined)
        await w.commit(
          shiftTab(d, id, a.by, (id) => v.tabs[id]?.settled != null),
          m,
        );
      else if (Number.isInteger(a.index) && a.by === undefined)
        await w.commit(
          {
            type: c,
            id,
            index:
              c === "space.move"
                ? Math.max(
                    1,
                    a.index -
                      [...w.docs]
                        .filter(([k]) => k.localeCompare(m) < 0)
                        .reduce((n, [, d]) => n + d.spaces.length, 0),
                  )
                : a.index,
          },
          m,
        );
      else throw Error("Specify index or by");
      break;
    }
    case "space.select":
      if (a.id) view({ type: c, id: a.id });
      else if (a.index) selectedSpace(0);
      else throw Error("Specify id or index");
      break;
    case "space.next":
    case "space.prev":
      selectedSpace(c === "space.next" ? 1 : -1);
      break;
    case "tab.select":
      view({
        type: c,
        id: need(a.id ?? s?.tabs.filter((t) => !v.tabs[t.id]?.settled)[a.index - 1]?.id, "tab"),
      });
      break;
    case "tab.next":
    case "tab.prev":
      view({ type: c });
      break;
    case "tab.settle":
    case "tab.unsettle":
      view({ type: c, id: need(tid, "tab") });
      break;
    case "pane.focus":
      if (a.terminal) focus(a.terminal);
      else view({ type: c, pane: need(a.pane, "pane") });
      break;
    case "pane.zoom":
      view({ type: c, pane: need(pid, "pane") });
      break;
    case "pane.go":
      view({ type: "pane.focus", pane: geom(false) });
      break;
    case "pane.swap":
      if (Boolean(a.target) === Boolean(a.direction)) throw Error("Specify target or direction");
      await w.commit({ type: c, pane: need(pid, "pane"), target: a.target ?? geom(true) }, m);
      break;
    case "pane.resize": {
      if (!["left", "right", "up", "down"].includes(a.direction)) throw Error("Invalid direction");
      const target = paneById(d, need(pid, "pane"));
      if (v.tabs[target.tab.id]?.zoomed) break;
      const pair = dividerFor(target.tab, pid!, a.direction);
      if (!pair) break;
      const r = ui.measure(),
        axis = ["left", "right"].includes(a.direction) ? "width" : "height";
      let firstPx = r.get(pair.first)?.[axis],
        secondPx = r.get(pair.second)?.[axis];
      if (!Number.isFinite(firstPx) || !Number.isFinite(secondPx)) {
        // A script may resize a tab that is not laid out (another tab, another
        // screen). Layout sizes still describe the split; exact pixels need a view.
        const model = modelRects(paneById(d, need(pid, "pane")).tab);
        firstPx = firstPx ?? model.get(pair.first)?.[axis];
        secondPx = secondPx ?? model.get(pair.second)?.[axis];
        if (!Number.isFinite(firstPx) || !Number.isFinite(secondPx))
          throw Error("This divider has no size to resize; show the tab and retry");
      }
      await w.commit(
        {
          type: c,
          tab: target.tab.id,
          ...pair,
          firstPx: firstPx as number,
          secondPx: secondPx as number,
          deltaPx: (a.px ?? 40) * (["left", "up"].includes(a.direction) ? -1 : 1),
        },
        m,
      );
      break;
    }
    case "terminal.keep":
    case "terminal.park":
      if (a.place && !["tab", "right", "down"].includes(a.place)) throw Error("Invalid placement");
      await w.place(
        need(a.terminal, "terminal"),
        c === "terminal.park" ? "park" : (a.place ?? "tab"),
      );
      break;
    case "terminal.kill":
      await w.api.call("kill", {
        terminal: need(a.terminal, "terminal"),
        mode: "explicit",
        placed: w.terms.filter((t) => t.pane).map((t) => t.address),
      });
      break;
    case "terminal.peek":
      focus(need(a.terminal, "terminal"), true);
      break;
    case "terminal.show":
      if (a.terminal && !w.raw.some((r) => r.address === a.terminal))
        throw Error("No such terminal");
      view({ type: c, pane: need(pid, "pane"), terminal: a.terminal ?? null });
      break;
    case "terminal.pin":
      if (typeof a.pinned !== "boolean") throw Error("Specify pinned");
      await w.api.call("label", {
        terminal: need(a.terminal, "terminal"),
        labels: { "herdr.pinned": a.pinned ? "1" : "" },
      });
      break;
    case "terminal.right_click":
      if (!["menu", "program"].includes(a.to)) throw Error("Expected menu or program");
      await w.api.call("label", {
        terminal: need(addr, "terminal"),
        labels: { "herdr.right-click": a.to === "program" ? "program" : "" },
      });
      break;
    case "agent.focus":
      focus(need(a.terminal, "terminal"));
      break;
    case "agent.next":
    case "agent.prev":
    case "agent.select": {
      const all = [
        ...new Set([...ui.order(), ...w.terms.filter((t) => t.status).map((t) => t.address)]),
      ].filter((id) => w.terms.some((t) => t.address === id));
      if (!all.length) throw Error("No agents");
      const index = all.indexOf(addr ?? "");
      focus(
        need(
          c === "agent.select"
            ? all[a.index - 1]
            : all[(index + (c === "agent.next" ? 1 : -1) + all.length) % all.length],
          "agent",
        ),
      );
      break;
    }
    case "app.palette":
    case "app.help":
    case "app.welcome":
    case "app.feedback":
      if (ui.modal() === c) ui.dismiss();
      else ui.dialog(c, a);
      break;
    case "app.settings":
      if (ui.modal() === "app.settings") ui.dismiss();
      else if (a.section === "machines") ui.dialog("machines");
      else if (a.section === "updates") ui.dialog("updates", { auto: true });
      else ui.dialog("app.settings", a);
      break;
    case "app.zoom_in":
    case "app.zoom_out":
    case "app.zoom_reset":
      ui.zoom(c === "app.zoom_reset" ? null : c === "app.zoom_in" ? 0.1 : -0.1);
      break;
    case "overlay.close":
      ui.dismiss();
      break;
    case "app.reset":
      ui.reset();
      break;
    case "app.update_core":
      await w.api.call("coreUpdate", {});
      await w.refreshMachines();
      break;
    case "app.check_updates":
      ui.dialog("updates", { auto: true });
      break;
    case "app.update":
      // Downloading and restarting into a DSH update belongs to DSH itself;
      // open the same panel so the core update path is still reachable.
      ui.dialog("updates");
      break;
    case "mod.open":
      if (a.name === "picker") {
        ui.dialog("picker");
        break;
      }
      throw Error("Herdr Mods are not loaded");
    default:
      if (c.startsWith("layout.")) return ui.chrome(c, a);
      if (c === "send" || c.startsWith("terminal.")) {
        const dispatch = ui.term(need(addr, "attached terminal"));
        if (!dispatch || !(dispatch.execute ? await dispatch.execute(c, a) : dispatch(c, a)))
          throw Error(`Not handled by the active terminal: ${c}`);
        break;
      }
      if (
        c.startsWith("window.") ||
        ["app.quit", "app.hide", "app.hide_others", "app.show_all"].includes(c)
      )
        throw Error("This native window action is owned by DSH; use the system window controls.");
      throw Error("Unknown or excluded command: " + c);
  }
  return { ok: true };
}
