import {
  allTabs,
  children,
  cloneDocument,
  decodeDocument,
  encodeDocument,
  deepEqual,
  findPath,
  freshId,
  isContainer,
  isPane,
  paneById,
  paneForTerminal,
  panes,
  requireThat,
  spaceById,
  tabById,
  terminalPane,
  newTab,
  walk,
} from "./document.ts";
import type { LayoutDocument, LayoutNode, LayoutSpace, LayoutTab, Edge } from "./document.ts";
import { rearrange, removeNode, resizePair, splitNode } from "./tree.ts";
import type { ResizePair } from "./tree.ts";

export type CloseOp = {
  type: "space.close" | "tab.close" | "pane.close";
  id: string;
  confirmed?: boolean;
  expected?: ClosePreview;
};
export type LayoutOp =
  | { type: "space.new"; id: string; folder?: string; name?: string; tab: LayoutTab }
  | { type: "tab.new"; space: string; tab: LayoutTab; after?: string | null }
  | {
      type: "pane.split";
      pane: string;
      direction: "right" | "down";
      block: LayoutNode;
      container?: string;
    }
  | { type: "space.rename" | "tab.rename" | "pane.rename"; id: string; name: string }
  | { type: "space.move" | "tab.move"; id: string; index: number }
  | {
      type: "pane.drag" | "pane.swap";
      pane: string;
      target: string;
      edge?: Edge | null;
      container?: string;
    }
  | ({ type: "pane.resize"; tab: string } & ResizePair)
  | CloseOp
  | {
      type: "terminal.keep";
      terminal: string;
      space: string;
      tab: string;
      pane: string;
      name: string;
      target?: string;
      direction?: "right" | "down";
      container?: string;
      after?: string | null;
    }
  | { type: "terminal.park"; terminal: string }
  | { type: "terminal.exited"; pane: string; terminal: string }
  | {
      type: "terminal.adopt";
      terminal: string;
      space: string;
      tab: string;
      pane: string;
      folder: string;
      container?: string;
      after?: string | null;
    };
export interface ClosePreview {
  kind: "pane" | "tab" | "space";
  id: string;
  name: string;
  terminals: string[];
  requiresConfirmation: boolean;
  disabled: boolean;
  token: string;
}
export interface Change {
  document: LayoutDocument;
  terminals: string[];
}

function stable(v: unknown): string {
  return JSON.stringify(v, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}
// Only terminate a terminal when this close removes its last placement.
// Include this decision in the confirmation snapshot so a concurrent edit
// elsewhere cannot silently add targets during a version retry.
function endingTerminals(doc: LayoutDocument, removed: LayoutNode[]) {
  const closing = new Set(removed);
  const targets = new Set(
    removed.flatMap((p) => (p.content?.terminal ? [p.content.terminal] : [])),
  );
  for (const tab of allTabs(doc))
    for (const pane of panes(tab.root)) {
      if (!closing.has(pane) && pane.content?.terminal) targets.delete(pane.content.terminal);
    }
  return [...targets];
}
// A future pane or a floating terminal cannot be safely counted for a close
// confirmation. Keep/rename/reorder around it are still lossless operations.
function unknownContents(t: LayoutTab): boolean {
  return (
    (t.floating != null && (!Array.isArray(t.floating) || t.floating.length > 0)) ||
    walk(t.root).some(
      (n) =>
        (!isContainer(n) && !isPane(n)) ||
        (n.floating != null && (!Array.isArray(n.floating) || n.floating.length > 0)),
    )
  );
}
function dropSpace(doc: LayoutDocument, space: LayoutSpace) {
  doc.spaces.splice(doc.spaces.indexOf(space), 1);
}
function dropTab(doc: LayoutDocument, space: LayoutSpace, tab: LayoutTab) {
  space.tabs.splice(space.tabs.indexOf(tab), 1);
  if (!space.tabs.length) dropSpace(doc, space);
}
function dropPane(doc: LayoutDocument, id: string) {
  const { space, tab, node } = paneById(doc, id);
  requireThat(
    node.floating == null || (Array.isArray(node.floating) && node.floating.length === 0),
    "Cannot remove a pane owning floating content",
  );
  removeNode(tab, id);
  if (!panes(tab.root).length && !unknownContents(tab)) dropTab(doc, space, tab);
}
export function closePreview(doc: LayoutDocument, op: CloseOp): ClosePreview {
  let kind: "space" | "tab" | "pane",
    id: string,
    name: string,
    removed: LayoutNode[],
    target: unknown,
    disabled = false;
  if (op.type === "space.close") {
    const space = spaceById(doc, op.id);
    kind = "space";
    id = space.id;
    name = space.name || space.folder || space.id;
    removed = space.tabs.flatMap((t) => panes(t.root));
    target = space;
    requireThat(
      !space.tabs.some(unknownContents),
      "Cannot close this space: it contains layout content whose terminal ownership is unknown",
    );
  } else if (op.type === "tab.close") {
    const { space, tab } = tabById(doc, op.id);
    if (space.tabs.length === 1) return closePreview(doc, { type: "space.close", id: space.id });
    requireThat(
      !unknownContents(tab),
      "Cannot close this tab: it contains layout content whose terminal ownership is unknown",
    );
    kind = "tab";
    id = tab.id;
    name = tab.name || String(space.tabs.indexOf(tab) + 1);
    removed = panes(tab.root);
    target = tab;
  } else {
    const { tab, node } = paneById(doc, op.id);
    disabled = node.closable === false;
    if (!disabled && panes(tab.root).length === 1 && !unknownContents(tab))
      return closePreview(doc, { type: "tab.close", id: tab.id });
    requireThat(
      !Array.isArray(node.floating) || node.floating.length === 0,
      "Cannot close a pane with floating content",
    );
    kind = "pane";
    id = node.id;
    name = node.title || node.content?.terminal || node.content?.mod || node.id;
    removed = [node];
    target = node;
  }
  return {
    kind,
    id,
    name,
    terminals: endingTerminals(doc, removed),
    requiresConfirmation: true,
    disabled,
    token: stable(target),
  };
}
function reorder<T extends { id: string }>(list: T[], id: string, index: number) {
  requireThat(Number.isSafeInteger(index) && index >= 0, "Expected a 1-based position");
  const from = list.findIndex((x) => x.id === id);
  requireThat(from >= 0, `No item ${id}`);
  const [item] = list.splice(from, 1);
  list.splice(Math.min(list.length, Math.max(0, index - 1)), 0, item);
}
function insert(space: LayoutSpace, tab: LayoutTab, after?: string | null) {
  const pos = after == null ? space.tabs.length : space.tabs.findIndex((t) => t.id === after) + 1;
  requireThat(after == null || pos > 0, `Tab insertion anchor ${after} is gone`);
  space.tabs.splice(pos, 0, tab);
}
export function stableOp(input: LayoutOp): LayoutOp {
  const op = structuredClone(input);
  if (
    op.type === "pane.split" ||
    op.type === "pane.drag" ||
    op.type === "terminal.adopt" ||
    op.type === "terminal.keep"
  )
    op.container ??= freshId("s");
  return op;
}
export function applyLayout(input: LayoutDocument, action: LayoutOp): Change {
  const op = stableOp(action),
    doc = cloneDocument(input);
  let terminals: string[] = [];
  switch (op.type) {
    case "space.new":
      doc.spaces.push({ id: op.id, name: op.name ?? "", folder: op.folder ?? "", tabs: [op.tab] });
      break;
    case "tab.new":
      insert(spaceById(doc, op.space), op.tab, op.after);
      break;
    case "space.rename":
      spaceById(doc, op.id).name = op.name.trim();
      break;
    case "tab.rename":
      tabById(doc, op.id).tab.name = op.name.trim();
      break;
    case "pane.rename": {
      const { node } = paneById(doc, op.id);
      if (op.name.trim()) node.title = op.name.trim();
      else delete node.title;
      break;
    }
    case "space.move":
      reorder(doc.spaces, op.id, op.index);
      break;
    case "tab.move":
      reorder(tabById(doc, op.id).space.tabs, op.id, op.index);
      break;
    case "pane.split": {
      requireThat(
        op.direction === "right" || op.direction === "down",
        "Split direction is right or down",
      );
      requireThat(isPane(op.block), "Split needs a terminal or mod pane");
      splitNode(
        paneById(doc, op.pane).tab,
        op.pane,
        op.direction === "right" ? "row" : "column",
        op.block,
        op.container!,
      );
      break;
    }
    case "pane.drag":
    case "pane.swap": {
      const edge = op.type === "pane.swap" ? null : op.edge;
      requireThat(
        edge == null || ["left", "right", "top", "bottom"].includes(edge),
        "Invalid drop edge",
      );
      rearrange(
        paneById(doc, op.pane).tab,
        op.pane,
        op.target,
        edge,
        op.container ?? "",
        op.type === "pane.drag",
      );
      break;
    }
    case "pane.resize":
      resizePair(tabById(doc, op.tab).tab, op);
      break;
    case "pane.close":
    case "tab.close":
    case "space.close": {
      const preview = closePreview(doc, op);
      if (preview.disabled) break;
      if (op.expected)
        requireThat(
          deepEqual(op.expected, preview),
          "Close targets changed; inspect and confirm again",
        );
      requireThat(op.confirmed === true, "Closing a pane, tab or space: confirmation required");
      if (preview.kind === "space") dropSpace(doc, spaceById(doc, preview.id));
      else if (preview.kind === "tab") {
        const { space, tab } = tabById(doc, preview.id);
        dropTab(doc, space, tab);
      } else dropPane(doc, preview.id);
      terminals = preview.terminals.filter((address) => !paneForTerminal(doc, address));
      break;
    }
    case "terminal.exited": {
      const pane = paneForTerminal(doc, op.terminal);
      if (pane?.id === op.pane) dropPane(doc, pane.id);
      break;
    }
    case "terminal.park": {
      const pane = paneForTerminal(doc, op.terminal);
      if (pane) dropPane(doc, pane.id);
      break;
    }
    case "terminal.keep": {
      if (paneForTerminal(doc, op.terminal)) break;
      const space = spaceById(doc, op.space),
        tab = space.tabs.find((t) => t.id === op.tab),
        block = terminalPane(op.pane, op.terminal);
      if (tab && op.target) {
        const dest = panes(tab.root).find((p) => p.id === op.target) ?? panes(tab.root)[0];
        requireThat(dest, "No remaining pane to split");
        splitNode(tab, dest.id, op.direction === "right" ? "row" : "column", block, op.container!);
      } else
        insert(
          space,
          newTab(op.tab, block, op.name),
          space.tabs.some((t) => t.id === op.after) ? op.after : undefined,
        );
      break;
    }
    case "terminal.adopt": {
      if (paneForTerminal(doc, op.terminal)) break;
      const space = doc.spaces.find((s) => s.id === op.space),
        tab = space?.tabs.find((t) => t.id === op.tab),
        block = terminalPane(op.pane, op.terminal);
      if (!space)
        doc.spaces.push({
          id: op.space,
          name: "",
          folder: op.folder,
          tabs: [newTab(op.tab, block)],
        });
      else if (!tab) insert(space, newTab(op.tab, block), op.after);
      else {
        const last = panes(tab.root).at(-1);
        if (last) splitNode(tab, last.id, "row", block, op.container!);
        else {
          requireThat(isContainer(tab.root), "Cannot place into opaque tab root");
          children(tab.root).push(block);
        }
      }
      break;
    }
    default:
      throw new Error("Unknown shared layout action");
  }
  // Validate again before doc.set: caller-supplied ids must not collide across
  // clients. This also ensures an unsafe generated/composed JSON value never writes.
  return { document: decodeDocument(encodeDocument(doc)), terminals };
}

// What the gesture/confirmation actually targeted. Unrelated edits can rebase;
// the same field, an expanded destructive scope, or stale geometry cannot.
export function intentGuard(doc: LayoutDocument, op: LayoutOp): unknown {
  switch (op.type) {
    case "space.close":
    case "tab.close":
    case "pane.close":
      return closePreview(doc, op);
    case "space.rename":
      return spaceById(doc, op.id).name;
    case "tab.rename":
      return tabById(doc, op.id).tab.name;
    case "pane.rename":
      return paneById(doc, op.id).node.title;
    case "terminal.park": {
      const n = paneForTerminal(doc, op.terminal);
      return n ? [n.id, paneById(doc, n.id).tab.id] : null;
    }
    case "pane.drag":
    case "pane.swap":
      return [
        paneById(doc, op.pane).tab.id,
        paneById(doc, op.target).tab.id,
        paneById(doc, op.pane).node.content,
        paneById(doc, op.target).node.content,
      ];
    case "pane.resize":
      return findPath(tabById(doc, op.tab).tab.root, op.container)?.at(-1);
    case "pane.split":
      return [paneById(doc, op.pane).tab.id, paneById(doc, op.pane).node.content];
    case "space.move":
      return null;
    case "tab.move":
      return tabById(doc, op.id).space.id;
    default:
      return null;
  }
}
/** A position supplied by the UI means the slot next to the observed item,
 * not a numeric index in a different client's reordered or extended list. */
export function rebasePosition(
  base: LayoutDocument,
  latest: LayoutDocument,
  op: LayoutOp,
): LayoutOp {
  if (op.type !== "space.move" && op.type !== "tab.move") return op;
  const list = (d: LayoutDocument) =>
    op.type === "space.move" ? d.spaces : tabById(d, op.id).space.tabs;
  const then = list(base),
    now = list(latest),
    old = then.findIndex((x) => x.id === op.id),
    at = Math.max(0, Math.min(then.length - 1, op.index - 1)),
    anchor = then[at];
  const from = now.findIndex((x) => x.id === op.id),
    to = now.findIndex((x) => x.id === anchor.id);
  requireThat(from >= 0 && to >= 0, "Reorder target changed; retry");
  if (old === at) return { ...op, index: from + 1 };
  const without = now.filter((x) => x.id !== op.id);
  return { ...op, index: without.findIndex((x) => x.id === anchor.id) + 1 + (old < at ? 1 : 0) };
}
export function shiftTab(
  doc: LayoutDocument,
  id: string,
  by: number,
  settled: (tab: string) => boolean,
): LayoutOp {
  requireThat(Number.isSafeInteger(by), "Invalid tab shift");
  const { space } = tabById(doc, id),
    shown = space.tabs.filter((t) => t.id === id || !settled(t.id)),
    from = shown.findIndex((t) => t.id === id);
  const target =
    shown[(((from + (by % shown.length)) % shown.length) + shown.length) % shown.length];
  return { type: "tab.move", id, index: space.tabs.indexOf(target) + 1 };
}
