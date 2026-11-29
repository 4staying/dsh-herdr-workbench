// Personal window composition, independent of each machine's herdr-app CAS doc.
// Selection/clicks overlay authored trees by id. File edits to a clicked field
// win over the old click; there is no dynamic Mod loading or code evaluation.
import {
  children,
  decodeDocument,
  deepEqual,
  findPath,
  freshId,
  isContainer,
  object,
  requireThat,
  walk,
} from "./document.ts";
import type { LayoutNode } from "./document.ts";
import { shipped } from "./shipped.ts";

interface Field {
  present: boolean;
  value?: unknown;
}
interface Click {
  node: string;
  float?: string;
  path: string[];
  base: Field;
  set: Field;
}
export interface ChromeState {
  name: string;
  files: Record<string, LayoutNode>;
  clicks: Record<string, Click[]>;
  backups: { name: string; file: LayoutNode }[];
}
export type ChromeAction =
  | { type: "layout.switch" | "layout.reset"; name?: string }
  | { type: "layout.clone"; name?: string; as?: string }
  | { type: "layout.set"; layout: unknown }
  | { type: "layout.toggle" | "layout.show" | "layout.hide"; id: string }
  | { type: "layout.resize"; id: string; px?: number; weight?: number }
  | { type: "layout.select"; stack: string; child: string };
export function createChrome(): ChromeState {
  return { name: "main", files: structuredClone(shipped), clicks: {}, backups: [] };
}
/** Accept a stored state from an older or damaged release without trusting it:
 * unknown layout files are dropped, a missing name falls back to main, and a
 * missing clicks/backups map never breaks a later command. */
export function normalizeChrome(value: unknown): ChromeState {
  const s = createChrome();
  if (!object(value)) return s;
  const candidate =
    object(value.files) &&
    typeof value.name === "string" &&
    validName(value.name) &&
    Object.hasOwn(value.files, value.name)
      ? value.name
      : "main";
  if (object(value.files))
    for (const [name, file] of Object.entries(value.files)) {
      if (!validName(name) || !object(file)) continue;
      try {
        put(s.files, name, validateTree(file));
      } catch {
        /* an unreadable personal file is not rendered */
      }
    }
  if (object(value.clicks))
    for (const [name, clicks] of Object.entries(value.clicks))
      if (Object.hasOwn(s.files, name) && Array.isArray(clicks))
        put(s.clicks, name, clicks as Click[]);
  if (Array.isArray(value.backups))
    s.backups = value.backups
      .filter(
        (b): b is { name: string; file: LayoutNode } =>
          object(b) && typeof b.name === "string" && object(b.file),
      )
      .map((b) => ({ name: b.name, file: b.file }));
  s.name = Object.hasOwn(s.files, candidate) ? candidate : "main";
  return s;
}
/** The escape hatch restores the shipped layouts and their clicks while
 * keeping personal layouts and keys; the replaced shipped files stay in
 * `backups`. */
export function resetShipped(s: ChromeState): ChromeState {
  const next = structuredClone(s);
  for (const name of Object.keys(shipped)) {
    if (!Object.hasOwn(next.files, name)) continue;
    next.backups.push({ name, file: structuredClone(next.files[name]) });
    put(next.files, name, structuredClone(shipped[name]));
    delete next.clicks[name];
  }
  next.name = Object.hasOwn(next.files, "main") ? "main" : (chromeNames(next)[0] ?? "main");
  return next;
}
export function chromeNames(s: ChromeState): string[] {
  return Object.keys(s.files).sort((a, b) =>
    a === "main" ? -1 : b === "main" ? 1 : a < b ? -1 : a > b ? 1 : 0,
  );
}
const validName = (s: string) => /^[a-zA-Z0-9_-]+$/.test(s);
function put<T>(dict: Record<string, T>, key: string, v: T) {
  Object.defineProperty(dict, key, {
    value: v,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
const isShipped = (name: string) => Object.hasOwn(shipped, name);
function field(o: Record<string, unknown>, p: string[]): Field {
  let cur: unknown = o;
  for (const k of p) {
    if (!object(cur) || !Object.hasOwn(cur, k)) return { present: false };
    cur = cur[k];
  }
  return { present: true, value: structuredClone(cur) };
}
function assign(o: Record<string, unknown>, path: string[], f: Field) {
  let cur: unknown = o;
  for (const k of path.slice(0, -1)) {
    if (!object(cur) || !object(cur[k])) return;
    cur = cur[k];
  }
  if (!object(cur)) return;
  const last = path.at(-1)!;
  if (f.present) cur[last] = structuredClone(f.value);
  else delete cur[last];
}
const simplePaths = [["size"], ["hidden"], ["background"], ["font_size"]];
const panePaths = [
  ["content", "pane", "header", "height"],
  ["content", "pane", "border"],
  ["content", "pane", "focus"],
];
const floatPaths = [["edge"], ["align"], ["hidden"]];
const floats = (n: LayoutNode): Record<string, unknown>[] =>
  Array.isArray(n.floating) ? n.floating.filter(object) : [];
function knownPaths(n: LayoutNode, isRoot: boolean): string[][] {
  return [
    ...simplePaths,
    ...(n.type === "stack" ? [["active"]] : []),
    ...(object(n.content?.pane) ? panePaths : []),
    ...(isRoot ? [["theme"]] : []),
  ];
}
function overlay(base: LayoutNode, clicks: Click[]): LayoutNode {
  const out = structuredClone(base);
  for (const c of clicks) {
    const node = findPath(out, c.node)?.at(-1);
    if (!node) continue;
    const target = c.float == null ? node : floats(node).find((f) => f.id === c.float);
    if (!target) continue;
    if (
      !(c.float == null ? knownPaths(node, node === out) : floatPaths).some((p) =>
        deepEqual(p, c.path),
      )
    )
      continue;
    if (deepEqual(field(target, c.path), c.base)) assign(target, c.path, c.set);
  }
  return out;
}
export function chromeTree(s: ChromeState): LayoutNode {
  requireThat(Object.hasOwn(s.files, s.name), "Unknown active layout");
  return overlay(s.files[s.name], Object.hasOwn(s.clicks, s.name) ? s.clicks[s.name] : []);
}
function differences(base: LayoutNode, now: LayoutNode): Click[] {
  const clicks: Click[] = [];
  function diff(
    id: string,
    fl: string | undefined,
    b: Record<string, unknown>,
    n: Record<string, unknown>,
    paths: string[][],
  ) {
    for (const path of paths) {
      const original = field(b, path),
        current = field(n, path);
      if (!deepEqual(original, current))
        clicks.push({
          node: id,
          ...(fl == null ? {} : { float: fl }),
          path,
          base: original,
          set: current,
        });
    }
  }
  for (const b of walk(base)) {
    const n = findPath(now, b.id)?.at(-1);
    if (!n) continue;
    diff(b.id, undefined, b, n, knownPaths(b, b === base));
    for (const f of floats(b)) {
      const other = floats(n).find((v) => v.id === f.id);
      if (other && typeof f.id === "string") diff(b.id, f.id, f, other, floatPaths);
    }
  }
  return clicks;
}
function validateTree(layout: unknown): LayoutNode {
  // Use the same lossless verifier as shared tab roots, but no surrounding
  // machine ids. Personal layout.set fills missing ids before clicks exist.
  const t = decodeDocument({ spaces: [{ tabs: [{ root: layout }] }] }).spaces[0].tabs[0].root;
  const ids = new Set(
    walk(t)
      .map((n) => n.id)
      .filter(Boolean),
  );
  for (const n of walk(t)) {
    if (!n.id) {
      do {
        n.id = freshId("n");
      } while (ids.has(n.id));
      ids.add(n.id);
    }
    requireThat(n.type === "block" || isContainer(n), "Unknown personal layout node kind");
    if (n.floating != null)
      requireThat(
        Array.isArray(n.floating) &&
          n.floating.every((f) => object(f) && typeof f.id === "string" && object(f.content)),
        "Invalid floating layout block",
      );
  }
  return t;
}
export function updateChrome(state: ChromeState, action: ChromeAction): ChromeState {
  const s = structuredClone(state),
    a = action;
  switch (a.type) {
    case "layout.switch": {
      const names = chromeNames(s),
        next = a.name ?? names[(names.indexOf(s.name) + 1) % names.length];
      requireThat(validName(next) && Object.hasOwn(s.files, next), `No layout ${next}`);
      s.name = next;
      return s;
    }
    case "layout.clone": {
      const source = a.name ?? s.name,
        to = a.as ?? source + "-copy";
      requireThat(validName(source) && validName(to), "Layout names use letters, digits, - or _");
      requireThat(Object.hasOwn(s.files, source), `No layout ${source}`);
      requireThat(!Object.hasOwn(s.files, to), `Layout ${to} already exists`);
      const copy = structuredClone(s.files[source]);
      copy.cloned_from = { name: source, version: "0.1.18" };
      put(s.files, to, copy);
      put(s.clicks, to, structuredClone(Object.hasOwn(s.clicks, source) ? s.clicks[source] : []));
      s.name = to;
      return s;
    }
    case "layout.reset": {
      const name = a.name ?? s.name;
      requireThat(isShipped(name), `Cannot reset a personal layout: ${name}`);
      if (Object.hasOwn(s.files, name))
        s.backups.push({ name, file: structuredClone(s.files[name]) });
      put(s.files, name, structuredClone(shipped[name]));
      delete s.clicks[name];
      return s;
    }
    case "layout.set": {
      const next = validateTree(a.layout);
      if (isShipped(s.name)) {
        const clicks = differences(s.files[s.name], next);
        requireThat(
          deepEqual(overlay(s.files[s.name], clicks), next),
          "Shipped layouts accept only click/look fields; clone before editing structure",
        );
        put(s.clicks, s.name, clicks);
      } else {
        put(s.files, s.name, next);
        delete s.clicks[s.name];
      }
      return s;
    }
    default: {
      const tree = chromeTree(s),
        id = a.type === "layout.select" ? a.stack : a.id,
        node = findPath(tree, id)?.at(-1);
      requireThat(node, `No node ${id} in the shown layout`);
      if (a.type === "layout.select") {
        requireThat(
          node.type === "stack" && children(node).some((c) => c.id === a.child),
          "No stack with that child",
        );
        node.active = a.child;
      } else if (a.type === "layout.resize") {
        if (a.px != null) {
          requireThat(Number.isFinite(a.px), "Invalid pixel size");
          node.size = { px: a.px };
        } else if (a.weight != null) {
          requireThat(Number.isFinite(a.weight), "Invalid weight");
          node.size = { weight: a.weight };
        }
      } else node.hidden = a.type === "layout.toggle" ? !node.hidden : a.type === "layout.hide";
      put(s.clicks, s.name, differences(s.files[s.name], tree));
      return s;
    }
  }
}
export interface ChromeRegion {
  id: string;
  kind:
    | "row"
    | "column"
    | "stack"
    | "spaces"
    | "agents"
    | "tabs"
    | "panes"
    | "terminal"
    | "agent"
    | "placeholder"
    | "chrome";
  node: LayoutNode;
  children: ChromeRegion[];
}
/** Data-only projection, with no URL resolution and no import/eval of a mod.
 * A renderer may safely show placeholder.content.mod as plain text. */
export function renderChrome(s: ChromeState): ChromeRegion | null {
  function render(n: LayoutNode): ChromeRegion | null {
    if (n.hidden) return null;
    const content = n.content,
      mod = content?.mod,
      role = object(content?.props) ? content.props.role : null;
    let kind: ChromeRegion["kind"] = "placeholder",
      list: LayoutNode[] = [];
    if (n.type === "row" || n.type === "column" || n.type === "stack") {
      kind = n.type;
      list = children(n).filter((c) => !c.hidden);
      if (kind === "stack") list = [list.find((c) => c.id === n.active) ?? list[0]].filter(Boolean);
    } else if (content?.tab != null || content?.context != null) kind = "panes";
    else if (content?.terminal != null) kind = "terminal";
    else if (content?.agent != null) kind = "agent";
    else if (mod === "spaces" || (mod === "win98" && role === "desktop")) kind = "spaces";
    else if (mod === "agents") kind = "agents";
    else if (mod === "tabs" || mod === "terminals-bar" || (mod === "win98" && role === "taskbar"))
      kind = "tabs";
    else if (mod === "workspace-chrome" || mod === "workspace-status") kind = "chrome";
    return {
      id: n.id,
      kind,
      node: n,
      children: list.map(render).filter((c): c is ChromeRegion => c !== null),
    };
  }
  return render(chromeTree(s));
}
