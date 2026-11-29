import { versionCompare } from "./version.ts";

export interface NoteBullet {
  headline?: string;
  text: string;
}
export interface NoteSection {
  name: string;
  bullets: NoteBullet[];
}
export interface NoteVersion {
  version: string;
  date?: string;
  spotlight: boolean;
  spotlightPlatforms: string[];
  sections: NoteSection[];
}
const heading = /^##\s+\[([^\]]+)\](?:\s+-\s+(\S+))?\s*$/;
const section = /^###\s+(.+?)\s*$/;
const bullet = /^\s*-\s+(.*)$/;
const marker = /^<!--\s*spotlight(?:\s+([\w\s-]+?))?\s*-->\s*$/;
function parseBullet(line: string): NoteBullet {
  const bold = /^\*\*(.+?)\*\*(.*)$/.exec(line);
  if (!bold) return { text: line.trim() };
  const headline = bold[1]!.replace(/[.,;:]+$/, "").trim();
  return { headline, text: bold[2]!.trim() };
}
/** Parse the bundled CHANGELOG.md into versions/sections/bullets. Nested
 * bullets stay with their parent's text (the native notes show the same
 * summary), and unknown lines are ignored rather than guessed. */
export function parseNotes(markdown: string): NoteVersion[] {
  const versions: NoteVersion[] = [];
  let current: NoteVersion | undefined;
  let active: NoteSection | undefined;
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const head = heading.exec(line);
    if (head) {
      current = {
        version: head[1]!,
        date: head[2],
        spotlight: false,
        spotlightPlatforms: [],
        sections: [],
      };
      versions.push(current);
      active = undefined;
      continue;
    }
    if (!current) continue;
    const spot = marker.exec(line);
    if (spot) {
      current.spotlight = true;
      current.spotlightPlatforms = (spot[1] ?? "").split(/\s+/).filter(Boolean);
      continue;
    }
    const sec = section.exec(line);
    if (sec) {
      active = { name: sec[1]!, bullets: [] };
      current.sections.push(active);
      continue;
    }
    if (!active) continue;
    const b = bullet.exec(line);
    if (b) active.bullets.push(parseBullet(b[1]!));
  }
  return versions;
}
/** Versions newer than the one the person already read, newest first. An
 * unknown or malformed stored version counts as unread for the latest entry. */
export function unseenNotes(
  versions: readonly NoteVersion[],
  seen: string | undefined,
): NoteVersion[] {
  if (!versions.length) return [];
  if (!seen) return [...versions];
  return versions.filter((v) => {
    try {
      return versionCompare(v.version, seen) > 0;
    } catch {
      return v.version !== seen;
    }
  });
}
