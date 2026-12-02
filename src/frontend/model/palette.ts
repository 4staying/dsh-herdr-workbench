import { catalog } from "./keymap.ts";

/**
 * Commands excluded from the DSH workbench Command Palette:
 * - Native OS / window controls owned by DSH (throw in act())
 * - Standalone Herdr Desktop features (themes, Mods, self-updater, dead feedback)
 * - Self-referential modal commands (overlay.close, app.palette)
 * - Raw Herdr chrome layout-JSON commands incompatible with DSH chrome
 * - Keybinding/CLI-only commands that require mutually exclusive args not promptable from palette
 */
export const EXCLUDED = new Set([
  "app.theme",
  "mod.clone",
  "mod.open",
  "app.quit",
  "app.hide",
  "app.hide_others",
  "app.show_all",
  "window.close",
  "window.minimize",
  "window.maximize",
  "app.update",
  "app.whats_new",
  "app.feedback",
  "overlay.close",
  "app.palette",
  "layout.switch",
  "layout.clone",
  "layout.set",
  "layout.toggle",
  "layout.show",
  "layout.hide",
  "layout.resize",
  "layout.select",
  "layout.reset",
  "space.select",
  "tab.select",
  "tab.move",
  "pane.focus",
  "pane.swap",
  "terminal.scroll",
]);

/** Default host shortcuts reserved by typical desktop/browser shells. */
export const DEFAULT_RESERVED_STROKES = new Set([
  "cmd-q",
  "cmd-h",
  "cmd-alt-h",
  "cmd-m",
  "cmd-t",
  "cmd-w",
  "cmd-n",
  "cmd-p",
  "cmd-,",
  "cmd-/",
  "cmd-b",
  "cmd-r",
  "ctrl-t",
  "ctrl-w",
  "ctrl-n",
  "ctrl-p",
  "ctrl-,",
  "ctrl-/",
  "ctrl-b",
  "ctrl-r",
]);

/** Backward-compatible alias for the default reserved shortcut set. */
export const DSH_RESERVED_STROKES = DEFAULT_RESERVED_STROKES;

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
function keyHint(
  command: string,
  keys?: Bindings,
  reservedStrokes: ReadonlySet<string> = DEFAULT_RESERVED_STROKES,
): string | undefined {
  for (const section of ["terminal", "global"]) {
    for (const [stroke, binding] of Object.entries(keys?.[section] ?? {})) {
      if (reservedStrokes.has(stroke.toLowerCase())) continue;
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
  reservedStrokes: ReadonlySet<string> = DEFAULT_RESERVED_STROKES,
): { recent: PaletteEntry[]; groups: { name: PaletteGroup; entries: PaletteEntry[] }[] } {
  const entries: PaletteEntry[] = Object.entries(catalog)
    .filter(([command]) => !EXCLUDED.has(command))
    .map(([command, spec]) => {
      const hint = keyHint(command, keys, reservedStrokes);
      return {
        command,
        group: paletteGroup(command),
        title: paletteTitle(command),
        about: spec.description,
        args: [...spec.args],
        required: [...spec.required],
        ...(hint ? { hint } : {}),
      };
    });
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
