import { catalog } from "./keymap.ts";

type Bindings = Record<
  string,
  Record<string, string | { command: string; args?: Record<string, unknown> }>
>;
export interface HelpRow {
  section: string;
  stroke: string;
  command: string;
  payload?: string;
  args?: Record<string, unknown>;
  about: string;
}
/** Every binding as rows, filtered by keystroke or command/description words.
 * Sections keep the key map's own order (global, terminal, layout:…). */
export function helpRows(keys: Bindings, query = ""): { section: string; rows: HelpRow[] }[] {
  const needle = query.trim().toLowerCase();
  const sections: { section: string; rows: HelpRow[] }[] = [];
  for (const [section, defs] of Object.entries(keys)) {
    const rows: HelpRow[] = [];
    for (const [stroke, binding] of Object.entries(defs)) {
      const source = typeof binding === "string" ? binding : binding.command;
      const colon = source.indexOf(":");
      const command = colon < 0 ? source : source.slice(0, colon);
      const row: HelpRow = {
        section,
        stroke,
        command,
        ...(colon >= 0 ? { payload: source.slice(colon + 1) } : {}),
        ...(typeof binding === "object" && binding.args ? { args: binding.args } : {}),
        about: catalog[command]?.description ?? "",
      };
      if (
        needle &&
        ![row.stroke, row.command, row.about, row.payload ?? ""].some((s) =>
          s.toLowerCase().includes(needle),
        )
      )
        continue;
      rows.push(row);
    }
    if (rows.length) sections.push({ section, rows });
  }
  return sections;
}
