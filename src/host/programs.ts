import shipped from "../../_reference/herdr-app/defaults/programs.json" with { type: "json" };
export interface ProgramEntry {
  name?: string;
  icon?: string;
  run?: string[];
  match?: string[];
  tint?: boolean;
  tile?: string;
  color?: string;
}
export interface ProgramTable {
  programs: Record<string, ProgramEntry>;
  shells: string[];
  interpreters: string[];
}
export interface KnownAgentEntry {
  key: string;
  name: string;
  run: string[];
}
const words = (v: unknown, max = 64): v is string[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.length <= max &&
  v.every(
    (s) =>
      typeof s === "string" && s.length > 0 && s.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(s),
  );
const text = (v: unknown) =>
  typeof v === "string" && v.length > 0 && v.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(v);
/** Merge the person's programs.json field by field over the shipped table.
 * Unknown or malformed fields are ignored, never allowed to break the table. */
export function mergePrograms(raw: unknown): ProgramTable {
  const table: ProgramTable = {
    programs: structuredClone(shipped.programs) as Record<string, ProgramEntry>,
    shells: [...shipped.shells],
    interpreters: [...shipped.interpreters],
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return table;
  const user = raw as Record<string, unknown>;
  for (const key of ["shells", "interpreters"] as const)
    if (Array.isArray(user[key]))
      table[key] = [
        ...new Set([
          ...table[key],
          ...user[key].filter((s): s is string => typeof s === "string" && /^[\w.+-]+$/.test(s)),
        ]),
      ];
  if (!user.programs || typeof user.programs !== "object" || Array.isArray(user.programs))
    return table;
  for (const [key, value] of Object.entries(user.programs as Record<string, unknown>)) {
    if (!/^[\w.+-]+$/.test(key) || !value || typeof value !== "object" || Array.isArray(value))
      continue;
    const entry: ProgramEntry = { ...(table.programs[key] ?? {}) };
    for (const [field, v] of Object.entries(value as Record<string, unknown>)) {
      if (field === "name" || field === "icon" || field === "tile" || field === "color") {
        if (text(v)) (entry as any)[field] = v;
      } else if (field === "tint") {
        if (typeof v === "boolean") entry.tint = v;
      } else if (field === "run") {
        if (words(v)) entry.run = [...v];
      } else if (field === "match") {
        if (Array.isArray(v))
          entry.match = v.filter(
            (s): s is string => typeof s === "string" && s.length <= 1024 && s.length > 0,
          );
      }
    }
    table.programs[key] = entry;
  }
  return table;
}
/** Entries the new-terminal menu can start, in table order. */
export function knownAgents(table: ProgramTable): KnownAgentEntry[] {
  return Object.entries(table.programs)
    .filter(([, p]) => Array.isArray(p.run) && p.run.length > 0 && typeof p.run[0] === "string")
    .map(([key, p]) => ({
      key,
      name: typeof p.name === "string" && p.name ? p.name : key,
      run: p.run!.map(String),
    }));
}
