/** Encode a single scripted key using the active cursor-key mode. Physical
 * keys and IME never come through this function: xterm handles those itself. */
export function sendKey(stroke: unknown, appCursor: boolean): string {
  if (typeof stroke !== "string" || !stroke || /\s/.test(stroke))
    throw Error("Expected a single keystroke.");
  let key = stroke;
  const mods = new Set<string>();
  for (;;) {
    const m = /^(ctrl|alt|shift|cmd|super)-(.+)$/i.exec(key);
    if (!m) break;
    mods.add(m[1].toLowerCase());
    key = m[2];
  }
  if (mods.has("cmd") || mods.has("super")) throw Error("This key has no terminal encoding.");
  const alt = mods.has("alt"),
    ctrl = mods.has("ctrl"),
    shift = mods.has("shift"),
    modifier = 1 + Number(shift) + 2 * Number(alt) + 4 * Number(ctrl);
  const named: Record<string, string> = {
    enter: "\r",
    return: "\r",
    space: " ",
    tab: "\t",
    escape: "\x1b",
    esc: "\x1b",
    backspace: "\x7f",
  };
  const namedKey = key.toLowerCase(),
    cursor: Record<string, string> = {
      up: "A",
      down: "B",
      right: "C",
      left: "D",
      end: "F",
      home: "H",
    };
  if (cursor[namedKey])
    return modifier > 1
      ? `\x1b[1;${modifier}${cursor[namedKey]}`
      : `\x1b${appCursor ? "O" : "["}${cursor[namedKey]}`;
  const codes: Record<string, number> = {
    insert: 2,
    delete: 3,
    pageup: 5,
    pagedown: 6,
    f5: 15,
    f6: 17,
    f7: 18,
    f8: 19,
    f9: 20,
    f10: 21,
    f11: 23,
    f12: 24,
  };
  if (codes[namedKey]) return `\x1b[${codes[namedKey]}${modifier > 1 ? ";" + modifier : ""}~`;
  if (/^f[1-4]$/.test(namedKey))
    return (modifier > 1 ? `\x1b[1;${modifier}` : "\x1bO") + "PQRS"[Number(namedKey[1]) - 1];
  if (namedKey === "tab" && shift && !ctrl) return (alt ? "\x1b" : "") + "\x1b[Z";
  let value = named[namedKey] || key;
  if ([...value].length !== 1) throw Error("Unknown terminal key: " + key);
  if (ctrl) {
    const n = value.toUpperCase().charCodeAt(0);
    if (value === " " || value === "2") value = "\x00";
    else if (n >= 64 && n <= 95) value = String.fromCharCode(n - 64);
    else if (value === "?") value = "\x7f";
    else if (namedKey === "backspace") value = "\x08";
    else if (!named[namedKey]) throw Error("No control encoding for " + key);
  } else if (shift) value = value.toUpperCase();
  return (alt ? "\x1b" : "") + value;
}
export function terminalShortcut(
  ev: Pick<KeyboardEvent, "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey">,
  mac: boolean,
) {
  const k = ev.key.toLowerCase();
  if (mac && ev.metaKey && !ev.ctrlKey && !ev.shiftKey && !ev.altKey)
    return (
      {
        f: "terminal.search",
        a: "terminal.select_all",
        c: "terminal.copy",
        v: "terminal.paste",
        arrowleft: "send:\x01",
        arrowright: "send:\x05",
        backspace: "send:\x15",
      } as Record<string, string>
    )[k];
  if (!ev.metaKey && !ev.altKey && ev.ctrlKey && !ev.shiftKey && k === "v")
    return "terminal.paste_image";
  if (mac && ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey)
    return (
      { arrowleft: "send:\x1bb", arrowright: "send:\x1bf", backspace: "send:\x17" } as Record<
        string,
        string
      >
    )[k];
  if (!mac && !ev.metaKey && !ev.altKey) {
    if (ev.ctrlKey && ev.shiftKey)
      return (
        { f: "terminal.search", c: "terminal.copy", v: "terminal.paste" } as Record<string, string>
      )[k];
    if (!ev.ctrlKey && ev.shiftKey && k === "insert") return "terminal.paste";
    if (ev.ctrlKey && !ev.shiftKey)
      return (
        {
          insert: "terminal.copy",
          arrowleft: "send:\x1bb",
          arrowright: "send:\x1bf",
          backspace: "send:\x17",
        } as Record<string, string>
      )[k];
  }
}
