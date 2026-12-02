import type { Terminal } from "@xterm/xterm";
// Progressive enhancements: https://sw.kovidgoyal.net/kitty/keyboard-protocol/
export function kittyMode(term: Terminal, reply: (s: string) => void) {
  const stacks = { normal: [0], alternate: [0] };
  const stack = () => stacks[term.buffer.active.type];
  const flags = () => stack().at(-1) ?? 0;
  const subs = [">", "<", "=", "?"].map((prefix) =>
    term.parser.registerCsiHandler({ prefix, final: "u" }, (p) => {
      const s = stack(),
        n = Number(p[0]) || 0;
      if (prefix === "?") reply(`\x1b[?${flags()}u`);
      else if (prefix === ">") {
        if (s.length >= 32) s.shift();
        s.push(n & 31);
      } else if (prefix === "<") {
        s.splice(Math.max(0, s.length - Math.max(n, 1)));
        if (!s.length) s.push(0);
      } else {
        const mode = Number(p[1]) || 1;
        if (mode === 1) s[s.length - 1] = n & 31;
        else if (mode === 2) s[s.length - 1] = flags() | (n & 31);
        else if (mode === 3) s[s.length - 1] = flags() & ~n;
      }
      return true;
    }),
  );
  subs.push(
    term.parser.registerEscHandler({ final: "c" }, () => {
      stacks.normal = [0];
      stacks.alternate = [0];
      return false;
    }),
  );
  return {
    flags,
    dispose() {
      subs.forEach((s) => s.dispose());
    },
  };
}
export interface KittyEvent {
  key: string;
  code?: string;
  type?: string;
  repeat?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  location?: number;
  getModifierState?(m: string): boolean;
}
const special: Record<string, number> = {
  Escape: 27,
  Enter: 13,
  Tab: 9,
  Backspace: 127,
  CapsLock: 57358,
  ScrollLock: 57359,
  NumLock: 57360,
  PrintScreen: 57361,
  Pause: 57362,
  ContextMenu: 57363,
  Shift: 57441,
  Control: 57442,
  Alt: 57443,
  Meta: 57444,
};
const symbol: Record<string, string> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
  Home: "H",
  End: "F",
  F1: "P",
  F2: "Q",
  F4: "S",
};
const tilde: Record<string, number> = {
  Insert: 2,
  Delete: 3,
  PageUp: 5,
  PageDown: 6,
  F3: 13,
  F5: 15,
  F6: 17,
  F7: 18,
  F8: 19,
  F9: 20,
  F10: 21,
  F11: 23,
  F12: 24,
};
const physical: Record<string, string> = {
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
};
const shifted = '~!@#$%^&*()_+{}|:"<>?',
  unshifted = "`1234567890-=[]\\;',./";
/** undefined: leave this event to xterm/IME. A release is never reported
 * for a shortcut consumed by the containing workbench. */
export function kittyKey(flags: number, e: KittyEvent): string | undefined {
  if (!flags || (e.type && e.type !== "keydown" && e.type !== "keyup")) return;
  const up = e.type === "keyup",
    all = !!(flags & 8),
    events = !!(flags & 2);
  if (up && !events) return;
  const mods =
    Number(!!e.shiftKey) +
    2 * Number(!!e.altKey) +
    4 * Number(!!e.ctrlKey) +
    8 * Number(!!e.metaKey);
  const locks =
    64 * Number(!!e.getModifierState?.("CapsLock")) +
    128 * Number(!!e.getModifierState?.("NumLock"));
  const event = events ? (up ? 3 : e.repeat ? 2 : 1) : 1;
  const modField =
    mods || locks || event > 1 ? String(1 + mods + locks) + (event > 1 ? ":" + event : "") : "";
  const code = e.code ?? "",
    suffix = symbol[e.key];
  let id = special[e.key];
  if (!all && /^(Shift|Control|Alt|Meta)$/.test(e.key)) return;
  if (id >= 57441 && e.location === 2) id += 6;
  if (/^F(?:1[3-9]|2[0-9]|3[0-5])$/.test(e.key)) id = 57363 + Number(e.key.slice(1));
  if (/^(Enter|Tab|Backspace)$/.test(e.key) && !all && !mods) return;
  if (/^Numpad\d$/.test(code)) id = 57399 + Number(code.at(-1));
  else if (code.startsWith("Numpad")) {
    const n = [
      "Decimal",
      "Divide",
      "Multiply",
      "Subtract",
      "Add",
      "Enter",
      "Equal",
      "Comma",
    ].indexOf(code.slice(6));
    if (n >= 0) id = 57409 + n;
  }
  if (id === undefined && suffix) return "\x1b[" + (modField ? "1;" + modField : "") + suffix;
  if (id === undefined && tilde[e.key])
    return "\x1b[" + tilde[e.key] + (modField ? ";" + modField : "") + "~";
  const printable = [...e.key].length === 1;
  if (!all && printable && !(mods & 14) && id === undefined) return;
  if (flags === 4 || flags === 16) return;
  let base = e.key.toLowerCase();
  const layout = /^Key[A-Z]$/.test(code)
    ? code.slice(3).toLowerCase()
    : /^Digit\d$/.test(code)
      ? code.slice(5)
      : physical[code];
  const shiftedIndex = shifted.indexOf(e.key);
  if (e.shiftKey && shiftedIndex >= 0 && layout === unshifted[shiftedIndex]) base = layout;
  if (id === undefined) {
    if (!printable) return;
    id = base.codePointAt(0)!;
  }
  let identifier = String(id);
  if (printable && flags & 4) {
    const alt = e.shiftKey && id !== e.key.codePointAt(0) ? e.key.codePointAt(0) : undefined;
    const bc = layout?.codePointAt(0);
    if (alt || (bc && bc !== id))
      identifier += ":" + (alt ?? "") + (bc && bc !== id ? ":" + bc : "");
  }
  const text =
    all && flags & 16 && printable && !up && !(mods & 14) ? String(e.key.codePointAt(0)) : "";
  return `\x1b[${identifier}${modField || text ? ";" + modField : ""}${text ? ";" + text : ""}u`;
}
export function kittyStroke(flags: number, stroke: unknown) {
  if (!flags || typeof stroke !== "string") return;
  let key = stroke;
  const e: KittyEvent = { key: "" };
  let m: RegExpExecArray | null;
  while ((m = /^(ctrl|alt|shift|cmd|super)-(.+)$/i.exec(key))) {
    const k = m[1].toLowerCase();
    if (k === "ctrl") e.ctrlKey = true;
    else if (k === "alt") e.altKey = true;
    else if (k === "shift") e.shiftKey = true;
    else e.metaKey = true;
    key = m[2];
  }
  const names: Record<string, string> = {
    left: "ArrowLeft",
    right: "ArrowRight",
    up: "ArrowUp",
    down: "ArrowDown",
    esc: "Escape",
    return: "Enter",
    space: " ",
  };
  e.key =
    names[key.toLowerCase()] ??
    [...Object.keys(special), ...Object.keys(symbol), ...Object.keys(tilde)].find(
      (k) => k.toLowerCase() === key.toLowerCase(),
    ) ??
    key;
  if (e.shiftKey && e.key.length === 1) e.key = e.key.toUpperCase();
  return kittyKey(flags, e);
}
