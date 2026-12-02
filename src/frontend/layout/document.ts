// The shared document is machine-local. Never qualify ids inside the wire value
// (in particular not in opaque mod props, floating panels or extension fields).
export interface LayoutNode {
  [field: string]: unknown;
  id: string;
  type: string;
  content?: { [key: string]: unknown; terminal?: string; mod?: string };
  children?: LayoutNode[];
  size?: { [key: string]: unknown; weight?: number; px?: number } | null;
  title?: string | null;
  active?: string | null;
  hidden?: boolean;
  movable?: boolean | null;
  closable?: boolean | null;
  resizable?: boolean | null;
}
export interface LayoutTab {
  [field: string]: unknown;
  id: string;
  name: string;
  root: LayoutNode;
}
export interface LayoutSpace {
  [field: string]: unknown;
  id: string;
  name: string;
  folder: string;
  tabs: LayoutTab[];
}
export interface LayoutDocument {
  [field: string]: unknown;
  spaces: LayoutSpace[];
}
export type Edge = "left" | "right" | "top" | "bottom";
export type Direction = "left" | "right" | "up" | "down";
export class LayoutError extends Error {}
export function requireThat(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new LayoutError(reason);
}
export function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

// Input comes from doc.get. Don't allow a JSON.stringify round-trip to silently
// turn an unsafe integer into another client's lost data, NaN into null, etc.
function jsonSafe(v: unknown, path = "$", seen = new Set<object>()): void {
  if (v === null || typeof v === "string" || typeof v === "boolean") return;
  if (typeof v === "number") {
    requireThat(
      Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)),
      `Cannot round-trip number at ${path}`,
    );
    return;
  }
  requireThat(typeof v === "object" && !seen.has(v), `Not a JSON layout at ${path}`);
  requireThat(
    Array.isArray(v) || [null, Object.prototype].includes(Object.getPrototypeOf(v)),
    `Not a JSON object at ${path}`,
  );
  seen.add(v);
  for (const [k, item] of Object.entries(v)) jsonSafe(item, `${path}.${k}`, seen);
  seen.delete(v);
}

// Omitted serde-defaulted fields must be readable *and* survive a no-op
// round-trip as absent. Track defaults outside the JSON; don't use a magic
// property which could collide with a field owned by another client.
const defaults = new WeakMap<object, Map<string, string>>();
function defaultField(obj: Record<string, unknown>, key: string, fallback: unknown) {
  if (Object.hasOwn(obj, key)) return;
  obj[key] = structuredClone(fallback);
  if (!defaults.has(obj)) defaults.set(obj, new Map());
  defaults.get(obj)!.set(key, JSON.stringify(fallback));
}
function strings(obj: Record<string, unknown>, keys: string[], path: string) {
  for (const key of keys) {
    defaultField(obj, key, "");
    requireThat(typeof obj[key] === "string", `Invalid ${path}.${key}`);
  }
}
export const isContainer = (n: LayoutNode) =>
  n.type === "row" || n.type === "column" || n.type === "stack";
export const children = (n: LayoutNode): LayoutNode[] => (isContainer(n) ? n.children! : []);
export const isPane = (n: LayoutNode) =>
  n.type === "block" &&
  (typeof n.content?.terminal === "string" || typeof n.content?.mod === "string");
export const walk = (n: LayoutNode): LayoutNode[] => [n, ...children(n).flatMap(walk)];
export const panes = (root: LayoutNode): LayoutNode[] => walk(root).filter(isPane);
export const allTabs = (doc: LayoutDocument) => doc.spaces.flatMap((s) => s.tabs);
export const paneForTerminal = (doc: LayoutDocument, terminal: string) =>
  allTabs(doc)
    .flatMap((t) => panes(t.root))
    .find((p) => p.content?.terminal === terminal);
export const terminalPane = (id: string, terminal: string): LayoutNode => ({
  id,
  type: "block",
  content: { terminal },
});
export const newTab = (id: string, block: LayoutNode, name = ""): LayoutTab => ({
  id,
  name,
  root: { id, type: "row", children: [block] },
});
export const freshId = (prefix: string): string =>
  prefix + globalThis.crypto.randomUUID().replace(/-/g, "");
export function qualify(id: string, machine?: string | null) {
  return machine ? `${machine}/${id}` : id;
}
export function visibleNodes(n: LayoutNode): LayoutNode[] {
  if (n.hidden) return [];
  if (!isContainer(n)) return [n];
  const list = children(n).filter((c) => !c.hidden);
  if (n.type === "stack") {
    const child = list.find((c) => c.id === n.active) ?? list[0];
    return child ? visibleNodes(child) : [];
  }
  return list.flatMap(visibleNodes);
}
export function decodeDocument(value: unknown): LayoutDocument {
  jsonSafe(value);
  const doc: unknown = structuredClone(value === null ? { spaces: [] } : value);
  requireThat(object(doc), "Invalid layout document; refusing to write");
  defaultField(doc, "spaces", []);
  requireThat(Array.isArray(doc.spaces), "Invalid layout spaces");
  const ids = new Set<string>();
  function unique(id: unknown) {
    if (id === "") return;
    requireThat(typeof id === "string" && !ids.has(id), `Duplicate layout id ${id}`);
    ids.add(id);
  }
  function validateNode(n: unknown, tabId: unknown, root: boolean) {
    requireThat(object(n) && typeof n.type === "string", "Invalid layout node");
    strings(n, ["id"], "node");
    if (!root || n.id !== tabId) unique(n.id);
    if (n.size != null)
      requireThat(
        object(n.size) && (typeof n.size.weight === "number" || typeof n.size.px === "number"),
        `Unsupported size on ${n.id}`,
      );
    if (n.hidden != null) requireThat(typeof n.hidden === "boolean", "Invalid hidden flag");
    if (n.type === "block") {
      requireThat(object(n.content), "Invalid block content");
      for (const key of ["terminal", "mod"])
        if (key in n.content)
          requireThat(typeof n.content[key] === "string", `Invalid ${key} block`);
    } else if (n.type === "row" || n.type === "column" || n.type === "stack") {
      requireThat(Array.isArray(n.children), "Invalid container children");
      n.children.forEach((c) => validateNode(c, tabId, false));
    } // Future types remain opaque leaves; their own `children` are not ours.
  }
  for (const s of doc.spaces) {
    requireThat(object(s), "Invalid space");
    strings(s, ["id", "name", "folder"], "space");
    unique(s.id);
    defaultField(s, "tabs", []);
    requireThat(Array.isArray(s.tabs), "Invalid space tabs");
    for (const t of s.tabs) {
      requireThat(object(t), "Invalid tab");
      strings(t, ["id", "name"], "tab");
      unique(t.id);
      defaultField(t, "root", { id: "", type: "row", children: [] });
      validateNode(t.root, t.id, true);
    }
  }
  return doc as LayoutDocument;
}
// Encode for doc.set; the result is the actual wire object, not a view model.
export function encodeDocument(doc: LayoutDocument): LayoutDocument {
  function wire(obj: unknown): unknown {
    if (Array.isArray(obj)) return obj.map(wire);
    if (!object(obj)) return obj;
    const omitted = defaults.get(obj);
    return Object.fromEntries(
      Object.entries(obj)
        .filter(([k, v]) => !omitted?.has(k) || omitted.get(k) !== JSON.stringify(v))
        .map(([k, v]) => [k, wire(v)]),
    );
  }
  jsonSafe(doc);
  return wire(doc) as LayoutDocument;
}
export const cloneDocument = (doc: LayoutDocument) => decodeDocument(encodeDocument(doc));
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (!object(a) || !object(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]))
  );
}
export function spaceById(doc: LayoutDocument, id: string) {
  const s = id && doc.spaces.find((s) => s.id === id);
  requireThat(s, `No space ${id}`);
  return s;
}
export function tabById(doc: LayoutDocument, id: string) {
  const space = id && doc.spaces.find((s) => s.tabs.some((t) => t.id === id));
  requireThat(space, `No tab ${id}`);
  return { space, tab: space.tabs.find((t) => t.id === id)! };
}
export function findPath(node: LayoutNode, id: string): LayoutNode[] | undefined {
  if (node.id === id) return [node];
  for (const child of children(node)) {
    const path = findPath(child, id);
    if (path) return [node, ...path];
  }
}
export function paneById(doc: LayoutDocument, id: string) {
  requireThat(id, "Missing pane id");
  for (const space of doc.spaces)
    for (const tab of space.tabs) {
      const path = findPath(tab.root, id);
      const node = path?.at(-1);
      if (path && node && isPane(node)) return { space, tab, node, path };
    }
  throw new LayoutError(`No pane ${id}`);
}
