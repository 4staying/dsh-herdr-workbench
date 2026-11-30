import { freshId, newTab, object, paneForTerminal, requireThat, terminalPane } from "./document.ts";
import { applyLayout } from "./actions.ts";
import { activeSpace, activeTab, updateScreen } from "./screen.ts";
import type { ScreenState } from "./screen.ts";
import type { LayoutStore } from "./store.ts";

// Terminal identifiers and label values here are machine LOCAL. The caller's
// bound transport adds its own machine prefix for terminal RPCs, never labels.
export interface TerminalPlacementIO {
  get(terminal: string): Promise<unknown>;
  keep(terminal: string, keep: boolean): Promise<unknown>;
  label(terminal: string, labels: Record<string, string>): Promise<unknown>;
  current?(): boolean; // same core/connection generation, view still mounted
}
const changes = new WeakMap<LayoutStore, Set<string>>();
async function changing<T>(
  store: LayoutStore,
  terminal: string,
  run: () => Promise<T>,
): Promise<T> {
  requireThat(
    terminal.length > 0 && !terminal.includes("/"),
    "Terminal must belong to this machine",
  );
  const pending = changes.get(store) ?? new Set();
  changes.set(store, pending);
  requireThat(!pending.has(terminal), "This terminal already has a pane change in progress");
  pending.add(terminal);
  try {
    return await run();
  } finally {
    pending.delete(terminal);
  }
}
function guard(io: Pick<TerminalPlacementIO, "current">) {
  requireThat(!io.current || io.current(), "Connection changed; stale terminal change ignored");
}
function layout(store: LayoutStore) {
  requireThat(store.current, "Read this machine’s layout before changing terminal placement");
  return store.current.document;
}
function labels(record: unknown) {
  if (!object(record) || !object(record.labels)) return null;
  const space = record.labels["herdr.space"],
    tab = record.labels["herdr.tab"];
  return typeof space === "string" && space
    ? { space, tab: typeof tab === "string" && tab ? tab : undefined }
    : null;
}
function cwd(record: Record<string, unknown>) {
  return object(record.foreground) && typeof record.foreground.cwd === "string"
    ? record.foreground.cwd
    : typeof record.cwd === "string"
      ? record.cwd
      : "";
}
export async function adoptLabeled(
  store: LayoutStore,
  terminal: string,
  observed: unknown,
  io: Pick<TerminalPlacementIO, "get" | "keep" | "current">,
  after?: string | null,
  fallbackFolder = "",
) {
  const wanted = labels(observed);
  if (!wanted || paneForTerminal(layout(store), terminal) || changes.get(store)?.has(terminal))
    return null;
  return changing(store, terminal, async () => {
    guard(io);
    const record = await io.get(terminal),
      actual = labels(record);
    guard(io);
    if (
      !object(record) ||
      record.state !== "live" ||
      !actual ||
      actual.space !== wanted.space ||
      actual.tab !== wanted.tab
    )
      return null;
    if (record.keep !== true) {
      await io.keep(terminal, true);
      guard(io);
    }
    return store.commit(
      {
        type: "terminal.adopt",
        terminal,
        space: wanted.space,
        tab: wanted.tab ?? freshId("tb"),
        pane: freshId("p"),
        folder: cwd(record) || fallbackFolder,
        after,
      },
      io.current,
    );
  });
}
export async function keepTerminal(
  store: LayoutStore,
  screen: ScreenState,
  terminal: string,
  place: "tab" | "right" | "down",
  io: TerminalPlacementIO,
) {
  return changing(store, terminal, async () => {
    guard(io);
    const doc = layout(store),
      existing = paneForTerminal(doc, terminal);
    if (existing)
      return {
        document: doc,
        pane: existing.id,
        screen: updateScreen(screen, doc, { type: "pane.focus", pane: existing.id }),
      };
    const sp = activeSpace(screen, doc);
    const oldTab = sp ? activeTab(screen, doc) : undefined,
      target =
        !sp || place === "tab"
          ? undefined
          : (oldTab && screen.tabs[oldTab.id]?.focused) || undefined;
    const spaceId = sp ? sp.id : freshId("s"),
      tab = target ? oldTab!.id : freshId("tb"),
      pane = freshId("p");
    const record = await io.get(terminal);
    guard(io);
    requireThat(object(record) && record.state === "live", `No running terminal ${terminal}`);
    await io.label(terminal, { "herdr.space": spaceId, "herdr.tab": tab });
    guard(io);
    await io.keep(terminal, true);
    guard(io);
    const name =
      typeof record.name === "string" && record.name
        ? record.name
        : object(record.report) && typeof record.report.app === "string"
          ? record.report.app
          : terminal;
    let result;
    try {
      result = await store.commit(
        sp
          ? {
              type: "terminal.keep",
              terminal,
              space: spaceId,
              tab,
              pane,
              target,
              direction: place === "right" ? "right" : "down",
              name,
              after: oldTab?.id,
            }
          : {
              type: "space.new",
              id: spaceId,
              name: "",
              folder: cwd(record),
              tab: newTab(tab, terminalPane(pane, terminal), name),
            },
        io.current,
      );
    } catch (e) {
      // Only undo a placement into a positively closed space; never infer this
      // from a network error. Ambiguous writes must not be followed by kills.
      if (
        (io.current?.() ?? true) &&
        store.current &&
        !store.current.document.spaces.some((s) => s.id === spaceId) &&
        !paneForTerminal(store.current.document, terminal)
      ) {
        await io.label(terminal, { "herdr.space": "", "herdr.tab": "" });
        guard(io);
        await io.keep(terminal, false);
      }
      throw e;
    }
    const kept = paneForTerminal(result.document, terminal)!;
    return {
      ...result,
      pane: kept.id,
      screen: updateScreen(screen, result.document, { type: "pane.focus", pane: kept.id }),
    };
  });
}
export async function parkTerminal(
  store: LayoutStore,
  terminal: string,
  io: Pick<TerminalPlacementIO, "label" | "keep" | "current">,
) {
  return changing(store, terminal, async () => {
    guard(io);
    const op = { type: "terminal.park" as const, terminal };
    // Preflight lossless removal before changing labels or lifetime in core.
    applyLayout(layout(store), op);
    await io.label(terminal, { "herdr.space": "", "herdr.tab": "" });
    guard(io);
    await io.keep(terminal, false);
    guard(io);
    return store.commit(op, io.current);
  });
}
export type ExitEvidence =
  | { source: "stream"; reason: string }
  | { source: "record"; reason?: string }
  | { source: "lookup-error"; kind: string };
/** A missing listing, broken stream, lost/restarting record or failed lookup
 * isn't an exit. Positive evidence must also be for this pane/address pair. */
export async function pruneExited(
  store: LayoutStore,
  pane: string,
  terminal: string,
  e: ExitEvidence,
  stillCurrent?: () => boolean,
) {
  const ended =
    e.source === "stream"
      ? ["exited", "killed", "finished"].includes(e.reason)
      : e.source === "record"
        ? ["exited", "killed"].includes(e.reason ?? "")
        : e.kind === "not_found";
  if (!ended || !store.current || paneForTerminal(store.current.document, terminal)?.id !== pane)
    return null;
  return store.commit({ type: "terminal.exited", pane, terminal }, stillCurrent);
}
