import { children, findPath, isContainer, isPane, requireThat } from "./document.ts";
import type { LayoutNode, LayoutTab, Edge, Direction } from "./document.ts";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export function dropZone(rect: Rect, x: number, y: number): Edge | null | undefined {
  const fx = (x - rect.x) / rect.width,
    fy = (y - rect.y) / rect.height;
  if (rect.width <= 0 || rect.height <= 0 || ![fx, fy].every((n) => n >= 0 && n <= 1))
    return undefined;
  const edges: [number, Edge][] = [
    [fx, "left"],
    [1 - fx, "right"],
    [fy, "top"],
    [1 - fy, "bottom"],
  ];
  const best = edges.reduce((a, b) => (a[0] <= b[0] ? a : b));
  return best[0] < 0.25 ? best[1] : null;
}
/** Layout-model geometry for panes that are not laid out in this screen (a
 * background tab, another view). Pixels come from node sizes; weights share
 * what fixed siblings leave. It approximates the native layout without a DOM
 * and never replaces a real measurement. */
export function modelRects(tab: LayoutTab, width = 1200, height = 800): Map<string, Rect> {
  const out = new Map<string, Rect>();
  const place = (node: LayoutNode, rect: Rect) => {
    if (!isPane(node) && !(node.type === "block")) {
      if (!isContainer(node)) return;
    }
    if (!isContainer(node)) {
      out.set(node.id, rect);
      return;
    }
    const list = children(node).filter((c) => !c.hidden);
    if (node.type === "stack") {
      const only = list.find((c) => c.id === node.active) ?? list[0];
      if (only) place(only, rect);
      return;
    }
    const vertical = node.type === "column",
      total = vertical ? rect.height : rect.width;
    let fixed = 0,
      weight = 0;
    for (const c of list) {
      if (typeof c.size?.px === "number") fixed += c.size.px;
      else weight += c.size?.weight ?? 1;
    }
    let offset = 0;
    for (const c of list) {
      const extent =
        typeof c.size?.px === "number"
          ? c.size.px
          : weight > 0
            ? (Math.max(0, total - fixed) * (c.size?.weight ?? 1)) / weight
            : 0;
      place(
        c,
        vertical
          ? { x: rect.x, y: rect.y + offset, width: rect.width, height: extent }
          : { x: rect.x + offset, y: rect.y, width: extent, height: rect.height },
      );
      offset += extent;
    }
  };
  place(tab.root, { x: 0, y: 0, width, height });
  return out;
}
export function nearestPane(
  cur: Rect,
  dir: Direction,
  rects: Iterable<[string, Rect]>,
  history: string[] = [],
): string | undefined {
  let best: { id: string; gap: number; recent: number; overlap: number } | undefined;
  const horizontal = dir === "left" || dir === "right";
  for (const [id, r] of rects) {
    const gap =
      dir === "left"
        ? cur.x - r.x - r.width
        : dir === "right"
          ? r.x - cur.x - cur.width
          : dir === "up"
            ? cur.y - r.y - r.height
            : r.y - cur.y - cur.height;
    const overlap = horizontal
      ? Math.min(cur.y + cur.height, r.y + r.height) - Math.max(cur.y, r.y)
      : Math.min(cur.x + cur.width, r.x + r.width) - Math.max(cur.x, r.x);
    const recent = history.lastIndexOf(id);
    if (gap <= -2 || overlap <= 0) continue;
    if (
      !best ||
      (Math.abs(gap - best.gap) >= 1
        ? gap < best.gap
        : recent !== best.recent
          ? recent > best.recent
          : overlap >= best.overlap + 1)
    )
      best = { id, gap, recent, overlap };
  }
  return best?.id;
}
function weight(n: LayoutNode): number | null {
  return n.size?.px != null ? null : (n.size?.weight ?? 1);
}
function sizeOf(n: LayoutNode, from: LayoutNode) {
  if (Object.hasOwn(from, "size")) n.size = from.size;
  else delete n.size;
}
function replace(tab: LayoutTab, path: LayoutNode[], node: LayoutNode) {
  const parent = path.at(-2);
  if (!parent) tab.root = node;
  else children(parent)[children(parent).indexOf(path.at(-1)!)] = node;
}
export function splitNode(
  tab: LayoutTab,
  target: string,
  axis: "row" | "column",
  block: LayoutNode,
  container: string,
) {
  const path = findPath(tab.root, target);
  const node = path?.at(-1),
    parent = path?.at(-2);
  requireThat(path && node && isPane(node), `No split target ${target}`);
  if (parent?.type === axis) {
    const share = (weight(node) ?? 1) / 2;
    if (node.size?.px == null) node.size = { ...node.size, weight: share };
    block.size = { ...block.size, weight: share };
    children(parent).splice(children(parent).indexOf(node) + 1, 0, block);
  } else {
    const wrapper: LayoutNode = { id: container, type: axis, children: [node, block] };
    sizeOf(wrapper, node);
    delete node.size;
    replace(tab, path, wrapper);
  }
}
// Do not collapse an authored/newer container with metadata we would discard.
// Keep its single child inside. A plain split wrapper can be simplified exactly
// as in layout.rs::collapse (root and stack levels themselves are never folded).
const plainWrapper = (n: LayoutNode) =>
  Object.keys(n).every((k) => ["id", "type", "children", "size"].includes(k));
function collapse(n: LayoutNode) {
  if (!isContainer(n)) return;
  for (const c of children(n)) collapse(c);
  if (n.type === "stack") return;
  for (let i = children(n).length - 1; i >= 0; i--) {
    const c = children(n)[i];
    if ((c.type !== "row" && c.type !== "column") || !plainWrapper(c)) continue;
    if (children(c).length === 0) children(n).splice(i, 1);
    else if (children(c).length === 1) {
      const only = children(c)[0];
      if (only.size && Object.keys(only.size).some((k) => k !== "px" && k !== "weight")) continue;
      sizeOf(only, c);
      children(n)[i] = only;
    }
  }
}
export function removeNode(tab: LayoutTab, id: string): LayoutNode {
  const path = findPath(tab.root, id),
    node = path?.at(-1),
    parent = path?.at(-2);
  requireThat(node && isPane(node), "Missing pane to remove");
  if (!parent) {
    tab.root = { id: tab.id, type: "row", children: [] };
    return node;
  }
  const list = children(parent),
    index = list.indexOf(node);
  list.splice(index, 1);
  const next = list[Math.max(0, index - 1)];
  if (parent.type !== "stack" && next && weight(node) != null && weight(next) != null)
    next.size = { ...next.size, weight: weight(node)! + weight(next)! };
  else if (parent.type === "stack" && parent.active === id) {
    const active = list[index] ?? list.at(-1);
    if (active) parent.active = active.id;
    else delete parent.active;
  }
  collapse(tab.root);
  return node;
}
function swap(tab: LayoutTab, source: string, target: string) {
  const pa = findPath(tab.root, source)!,
    pb = findPath(tab.root, target)!,
    a = pa.at(-1)!,
    b = pb.at(-1)!;
  const la = children(pa.at(-2)!),
    lb = children(pb.at(-2)!),
    ia = la.indexOf(a),
    ib = lb.indexOf(b);
  const old: LayoutNode = { id: "", type: "" };
  sizeOf(old, a);
  sizeOf(a, b);
  sizeOf(b, old);
  la[ia] = b;
  lb[ib] = a;
}
export function rearrange(
  tab: LayoutTab,
  source: string,
  target: string,
  edge: Edge | null | undefined,
  container: string,
  drag: boolean,
) {
  const path = findPath(tab.root, source),
    dest = findPath(tab.root, target)?.at(-1);
  requireThat(
    path && isPane(path.at(-1)!) && dest && isPane(dest) && source !== target,
    "Panes must be different and in the same tab",
  );
  if (drag)
    requireThat(
      [...path].reverse().find((n) => typeof n.movable === "boolean")?.movable !== false,
      "Pane cannot be moved",
    );
  if (!edge) return swap(tab, source, target);
  const sourceSize = path.at(-1)!.size;
  requireThat(
    !sourceSize || Object.keys(sourceSize).every((k) => k === "px" || k === "weight"),
    "Cannot discard extension fields of a moved pane size",
  );
  const moved = removeNode(tab, source);
  delete moved.size;
  splitNode(tab, target, edge === "left" || edge === "right" ? "row" : "column", moved, container);
  if (edge === "left" || edge === "top") swap(tab, source, target);
}
export interface ResizePair {
  container: string;
  first: string;
  second: string;
  firstPx: number;
  secondPx: number;
  deltaPx: number;
}
/** UI supplies measured, unzoomed sibling lengths; never store pixel sizes in a weighted slot. */
export function resizePair(tab: LayoutTab, pair: ResizePair) {
  const parent = findPath(tab.root, pair.container)?.at(-1);
  requireThat(
    parent && (parent.type === "row" || parent.type === "column") && parent.resizable !== false,
    "No resizable divider",
  );
  const shown = children(parent).filter((c) => !c.hidden),
    i = shown.findIndex((c) => c.id === pair.first),
    a = shown[i],
    b = shown[i + 1];
  requireThat(i >= 0 && b?.id === pair.second, "Divider no longer separates these siblings");
  const { firstPx, secondPx, deltaPx } = pair;
  requireThat(
    [firstPx, secondPx, deltaPx].every(Number.isFinite) && firstPx >= 0 && secondPx >= 0,
    "Invalid divider measurement",
  );
  const total = firstPx + secondPx;
  if (total <= 48) return;
  const px = Math.min(
    total - 24,
    Math.min(
      typeof a.max === "number" ? a.max : Infinity,
      Math.max(
        typeof a.min === "number" ? a.min : -Infinity,
        Math.max(24, Math.min(total - 24, firstPx + deltaPx)),
      ),
    ),
  );
  if (a.size?.px != null) a.size = { ...a.size, px: Math.round(px) };
  else if (b.size?.px != null) b.size = { ...b.size, px: Math.round(total - px) };
  else {
    const sum = weight(a)! + weight(b)!;
    a.size = { ...a.size, weight: (sum * px) / total };
    b.size = { ...b.size, weight: (sum * (total - px)) / total };
  }
}
export function dividerFor(tab: LayoutTab, pane: string, dir: Direction) {
  const path = findPath(tab.root, pane) ?? [],
    axis = dir === "left" || dir === "right" ? "row" : "column";
  for (let j = path.length - 2; j >= 0; j--) {
    const p = path[j];
    if (p.type !== axis || p.resizable === false) continue;
    const shown = children(p).filter((c) => !c.hidden),
      index = shown.indexOf(path[j + 1]);
    if (index < 0 || shown.length < 2) continue;
    const i =
      dir === "left" || dir === "up" ? Math.max(0, index - 1) : Math.min(shown.length - 2, index);
    return { container: p.id, first: shown[i].id, second: shown[i + 1].id };
  }
}
