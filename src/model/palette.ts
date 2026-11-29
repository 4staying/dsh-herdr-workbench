import { catalog } from "./keymap.ts";

/** Commands the palette never offers (Mods/skins are outside this workbench). */
const EXCLUDED = new Set(["app.theme", "mod.clone", "mod.open"]);
const GROUP_ORDER = ["App", "Space", "Tab", "Pane", "Terminal", "Agent", "Layout"] as const;
export type PaletteGroup = (typeof GROUP_ORDER)[number] | "Other";
export interface PaletteEntry {
  command: string;
  group: PaletteGroup;
  title: string;
  about: string;
  args: string[];
  required: string[];
  hint?: string;
}
export function paletteGroup(command: string): PaletteGroup {
  const prefix = command.split(".")[0];
  switch (prefix) {
    case "space":
      return "Space";
    case "tab":
      return "Tab";
    case "pane":
      return "Pane";
    case "terminal":
      return "Terminal";
    case "agent":
      return "Agent";
    case "layout":
      return "Layout";
    case "app":
    case "overlay":
    case "window":
      return "App";
    default:
      return "Other";
  }
}
/** Human title like the native palette: verb + object from the command id. */
export function paletteTitle(command: string): string {
  const word = command.slice(command.indexOf(".") + 1).replace(/_/g, " ");
  return word ? word[0]!.toUpperCase() + word.slice(1) : command;
}
type Bindings = Record<string, Record<string, string | { command: string }>>;
function keyHint(command: string, keys?: Bindings): string | undefined {
  for (const section of ["terminal", "global"]) {
    for (const [stroke, binding] of Object.entries(keys?.[section] ?? {})) {
      const name = typeof binding === "string" ? binding.split(":", 1)[0] : binding?.command;
      if (name === command) return stroke;
    }
  }
  return undefined;
}
export function paletteEntries(
  recent: readonly string[],
  query: string,
  keys?: Bindings,
): { recent: PaletteEntry[]; groups: { name: PaletteGroup; entries: PaletteEntry[] }[] } {
  const entries: PaletteEntry[] = Object.entries(catalog)
    .filter(([command]) => !EXCLUDED.has(command))
    .map(([command, spec]) => ({
      command,
      group: paletteGroup(command),
      title: paletteTitle(command),
      about: spec.description,
      args: [...spec.args],
      required: [...spec.required],
      ...(keyHint(command, keys) ? { hint: keyHint(command, keys) } : {}),
    }));
  const needle = query.trim().toLowerCase();
  const matched = needle
    ? entries.filter((e) =>
        [e.command, e.title, e.about, e.group].some((s) => s.toLowerCase().includes(needle)),
      )
    : entries;
  const byId = new Map(matched.map((e) => [e.command, e]));
  const recentList = [...new Set(recent)]
    .map((id) => byId.get(id))
    .filter((e): e is PaletteEntry => !!e)
    .slice(0, 5);
  const isRecent = new Set(recentList.map((e) => e.command));
  const groups: { name: PaletteGroup; entries: PaletteEntry[] }[] = GROUP_ORDER.map((name) => ({
    name: name as PaletteGroup,
    entries: matched.filter((e) => e.group === name && !isRecent.has(e.command)),
  })).filter((g) => g.entries.length > 0);
  const other = matched.filter((e) => e.group === "Other" && !isRecent.has(e.command));
  if (other.length) groups.push({ name: "Other", entries: other });
  return { recent: recentList, groups };
}
