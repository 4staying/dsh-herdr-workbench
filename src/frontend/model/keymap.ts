import mac from "../../assets/herdr/keys.macos.json" with { type: "json" };
import pc from "../../assets/herdr/keys.json" with { type: "json" };
import commands from "../../generated/commands.json" with { type: "json" };

export type Binding = string | { command: string; args?: Record<string, unknown> };
export type Keymap = Record<string, Record<string, Binding>>;
// The workbench requires explicit confirmation for all three scripted closes.
// The upstream manifest only declares that argument on space.close and tab.close.
export const CLOSE_COMMANDS = new Set(["pane.close", "space.close", "tab.close"]);
export const catalog: Record<string, { description: string; args: string[]; required: string[] }> =
  {
    ...commands,
    "pane.close": {
      ...commands["pane.close"],
      args: [...new Set([...commands["pane.close"].args, "confirmed"])],
    },
  };
export const defaultKeys = (macOS: boolean): Keymap => structuredClone(macOS ? mac : pc);
export const escapeHatch = "ctrl-alt-shift-escape";
const dict = (o: unknown): o is Record<string, unknown> =>
  !!o && typeof o === "object" && !Array.isArray(o);
const specFor = (name: string) => (Object.hasOwn(catalog, name) ? catalog[name] : undefined);
const systemMac = () =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const splitAction = (s: string) => {
  const i = s.indexOf(":");
  return [i < 0 ? s : s.slice(0, i), i < 0 ? undefined : s.slice(i + 1)] as const;
};

/** Compatibility aliases from keys.rs::current; leave unrelated mod ids alone. */
function current(s: string) {
  if (s === "mod.open:start") return "tab.new";
  const renamed = s.replace(/^project\./, "space.").replace(/^context\./, "tab.");
  return specFor(splitAction(renamed)[0]) ? renamed : s;
}
const modCommand = (s: string) => /^[^.:]+\..+$/.test(s);
const modNames = ["ctrl", "alt", "shift", "cmd", "fn"];
function stroke(source: string, macOS: boolean) {
  if (!source || /\s/u.test(source)) throw Error(`Invalid keystroke: ${source}`);
  const parts =
    source === "-"
      ? ["-"]
      : source.endsWith("--")
        ? [...source.slice(0, -2).split("-"), "-"]
        : source.split("-");
  const mods = new Set<string>();
  let key = "";
  for (const [i, p] of parts.entries()) {
    let word = asciiLower(p);
    if (["win", "super"].includes(word)) word = "cmd";
    if (word === "secondary") word = macOS ? "cmd" : "ctrl";
    if (modNames.includes(word)) {
      mods.add(word);
      continue;
    }
    if (!p || i !== parts.length - 1) throw Error(`Invalid keystroke: ${source}`);
    key = word;
    if (/^[A-Z]$/.test(p)) mods.add("shift");
  }
  if (!key)
    for (const [mod, name] of [
      ["shift", "shift"],
      ["ctrl", "control"],
      ["alt", "alt"],
      ["cmd", "platform"],
      ["fn", "function"],
    ])
      if (mods.delete(mod)) {
        key = name;
        break;
      }
  if (!key) throw Error(`Invalid keystroke: ${source}`);
  return [...modNames.filter((m) => mods.has(m)), key].join("-");
}
/** A typo in a single stroke or section rejects the edit. Preserve malformed
 * object actions for an error *on press*: they must not fall through to the TUI. */
export function parseKeys(raw: string, macOS = systemMac()): Keymap {
  const x: unknown = JSON.parse(raw);
  if (!dict(x)) throw Error("Expected key sections");
  const result: Keymap = Object.create(null);
  for (const [section, items] of Object.entries(x)) {
    if (!/^(global|terminal|(?:layout|mod):.+)$/u.test(section) || !dict(items))
      throw Error(`Invalid key section: ${section}`);
    const out: Record<string, Binding> = Object.create(null);
    result[section] = out;
    for (const [keys, b] of Object.entries(items)) {
      const seq = keys
        .trim()
        .split(/\s+/u)
        .map((k) => stroke(k, macOS));
      // Desktop GPUI can replay buffered prefixes into the OS. The browser must
      // not silently swallow/reinject typed bytes: no prefix bindings are shipped.
      if (seq.length !== 1)
        throw Error(`Multi-stroke bindings are not available in this workbench: ${keys}`);
      if (seq[0] === escapeHatch) throw Error(`${escapeHatch} is reserved for resetting Herdr`);
      if (typeof b === "string") {
        const action = current(b),
          [c] = splitAction(action);
        if (!specFor(c) && !action.startsWith("send:") && action !== "terminal") {
          if (modCommand(c)) continue; // External Mod command not installed; no binding.
          throw Error(`${section}.${keys}: unknown action ${action}`);
        }
        out[keys] = action;
      } else if (dict(b)) out[keys] = b as Exclude<Binding, string>;
      else throw Error(`${section}.${keys}: expected a string or object binding`);
    }
  }
  return result;
}

/** GPUI's generic named argument check; required values belong to command
 * execution, not key installation (a key may deliberately open a prompt). */
function validateNamed(command: string, args: unknown) {
  const spec = specFor(command);
  if (!spec || args === null) return;
  const valid = spec.args.join(", ") || "none";
  if (!dict(args))
    throw Error(`${command}: arguments must be an object; valid arguments: ${valid}`);
  const unknown = Object.keys(args)
    .filter((k) => !spec.args.includes(k))
    .sort();
  if (unknown.length)
    throw Error(
      `${command}: unknown argument(s): ${unknown.join(", ")}; valid arguments: ${valid}`,
    );
  for (const key of ["id", "pane", "space", "terminal", "target"])
    if (args[key] != null && typeof args[key] !== "string")
      throw Error(`${command}: argument ${key} must be a string (or null to omit it)`);
}
export function expandBinding(b: Binding): { command: string; args: Record<string, unknown> } {
  if (typeof b !== "string") {
    if (!dict(b)) throw Error("Expected a binding object");
    const extra = Object.keys(b).find((k) => k !== "command" && k !== "args");
    if (extra) throw Error(`Unknown key binding field ${extra}; use command and args`);
    if (typeof b.command !== "string") throw Error("Key binding command must be a string");
    const c = current(b.command);
    if (!specFor(c)) throw Error(`Unknown key binding command ${c}`);
    const args = Object.hasOwn(b, "args") ? b.args : {};
    if (!dict(args)) throw Error(`${c}: key binding args must be an object`);
    validateNamed(c, args);
    return { command: c, args };
  }
  const [command, value] = splitAction(current(b)),
    spec = specFor(command);
  if (command === "send" && value !== undefined) return { command, args: { text: value } };
  if (!spec && command !== "terminal") throw Error(`Unknown key binding command ${command}`);
  if (value === undefined || !spec?.args.length) return { command, args: {} };
  // commands.rs::shorthand: an unsigned decimal fills index even if id is first.
  if (spec.args.includes("index") && /^\+?\d+$/.test(value)) {
    const n = Number(value);
    if (!Number.isSafeInteger(n))
      throw Error("Key binding index is outside the lossless integer range");
    return { command, args: { index: n } };
  }
  return { command, args: { [spec.args[0]]: value } };
}
/** Keep stronger web-side checks on operational inputs before target defaults. */
export function checkArgs(command: string, args: Record<string, unknown>) {
  validateNamed(command, args);
  if (!specFor(command) || !dict(args)) return;
  for (const [key, v] of Object.entries(args)) {
    if (v == null) continue;
    if (
      ["machine", "name", "folder", "direction", "place", "task"].includes(key) &&
      typeof v !== "string"
    )
      throw Error(`${key} must be a string`);
    if (["confirmed", "focus", "pinned"].includes(key) && typeof v !== "boolean")
      throw Error(`${key} must be boolean`);
  }
  if (
    args.argv != null &&
    (!Array.isArray(args.argv) || !args.argv.every((v) => typeof v === "string"))
  )
    throw Error("argv must be a list of strings");
  if (args.index != null && (!Number.isSafeInteger(args.index) || Number(args.index) < 1))
    throw Error("index starts at 1");
}

type KeyEvent = Pick<
  KeyboardEvent,
  | "metaKey"
  | "ctrlKey"
  | "altKey"
  | "shiftKey"
  | "key"
  | "code"
  | "isComposing"
  | "getModifierState"
>;
export interface KeyContext {
  macOS?: boolean;
  overlay?: boolean;
  mod?: string;
  /** Base character on the *active* keyboard layout, e.g. navigator.keyboard.getLayoutMap() */ unshiftedKey?: string;
}
const aliases: Record<string, string> = {
  arrowleft: "left",
  arrowright: "right",
  arrowup: "up",
  arrowdown: "down",
  " ": "space",
  meta: "platform",
  os: "platform",
  fn: "function",
  esc: "escape",
};
const physicalFallback: Record<string, [string, string]> = {
  BracketRight: ["}", "]"],
  BracketLeft: ["{", "["],
  Slash: ["?", "/"],
  Equal: ["+", "="],
  Minus: ["_", "-"],
};
const compiled = new WeakMap<Keymap, Map<boolean, Map<string, Map<string, Binding>>>>();
function mapping(map: Keymap, isMac: boolean) {
  let os = compiled.get(map);
  if (!os) compiled.set(map, (os = new Map()));
  let result = os.get(isMac);
  if (result) return result;
  result = new Map();
  os.set(isMac, result);
  for (const [section, items] of Object.entries(map)) {
    const group = new Map<string, Binding>();
    result.set(section, group);
    for (const keys of Object.keys(items).sort()) {
      // Fresh stored browser prefs might predate parseKeys, never run an invalid key.
      let key;
      try {
        key = stroke(keys.trim(), isMac);
      } catch {
        continue;
      }
      const b = items[keys];
      if (
        typeof b === "string" &&
        !specFor(splitAction(current(b))[0]) &&
        !b.startsWith("send:") &&
        b !== "terminal"
      )
        continue;
      group.set(key, b);
    }
  }
  return result;
}
export function resolveKey(
  e: KeyEvent,
  map: Keymap,
  inTerm: boolean,
  layout: string,
  ctx: KeyContext = {},
): Binding | undefined {
  if (
    e.isComposing ||
    ["Dead", "Process", "Unidentified"].includes(e.key) ||
    e.getModifierState("AltGraph")
  )
    return;
  const key = asciiLower(e.key),
    k = Object.hasOwn(aliases, key) ? aliases[key] : key;
  // A Shift on a letter/named key is significant. Never fall through from
  // Shift+Cmd+Q to Cmd+Q or from Ctrl+Shift+Tab to plain Ctrl+Tab.
  const mods = (shift: boolean) =>
    [
      e.ctrlKey && k !== "control" && "ctrl",
      e.altKey && k !== "alt" && "alt",
      shift && k !== "shift" && "shift",
      e.metaKey && k !== "platform" && "cmd",
      e.getModifierState("Fn") && k !== "function" && "fn",
    ].filter(Boolean);
  const n = (shift: boolean, k: string) => [...mods(shift), k].join("-");
  const names = [n(e.shiftKey, k)];
  if (names[0] === escapeHatch) return "app.reset";
  if (ctx.overlay && names[0] === "escape") return "overlay.close";
  const base =
    ctx.unshiftedKey ??
    (Object.hasOwn(physicalFallback, e.code) && physicalFallback[e.code][0] === e.key
      ? physicalFallback[e.code][1]
      : undefined);
  if (e.shiftKey && Array.from(e.key).length === 1) {
    if (base && e.key !== base) names.push(n(true, asciiLower(base)));
    if (
      e.key.toUpperCase() === e.key.toLowerCase() ||
      (/[^\x00-\x7F]/u.test(e.key) && e.key !== base && base !== undefined)
    )
      names.push(n(false, e.key));
  }
  const bindings = mapping(map, ctx.macOS ?? systemMac());
  for (const group of [
    ...(ctx.mod ? [`mod:${ctx.mod}`] : []),
    ...(inTerm ? ["terminal"] : []),
    `layout:${layout}`,
    "global",
  ])
    for (const name of names) {
      const found = bindings.get(group)?.get(name);
      if (found !== undefined)
        return group === "global" && found === "terminal" ? undefined : found;
    }
}
