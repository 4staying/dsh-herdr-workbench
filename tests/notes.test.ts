import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseNotes, unseenNotes } from "../src/model/notes.ts";

const sample = `# Herdr changelog

## [0.1.18] - 2026-11-24

### New
- **Shift+click extends a selection,** like other terminals. (#1)
- Plain item without a headline.
  - A nested detail that stays with the parent.
### Fixed
- **Closing a tab no longer ends agents.**

## [0.1.17] - 2026-11-22
<!-- spotlight macos linux -->

### New
- **Resize panes from the keyboard.** (#2)
`;

test("changelog sections, bold headlines, nested bullets and spotlight markers parse", () => {
  const notes = parseNotes(sample);
  assert.deepEqual(
    notes.map((n) => [n.version, n.date, n.spotlight, n.spotlightPlatforms]),
    [
      ["0.1.18", "2026-11-24", false, []],
      ["0.1.17", "2026-11-22", true, ["macos", "linux"]],
    ],
  );
  const first = notes[0]!;
  assert.deepEqual(
    first.sections.map((s) => s.name),
    ["New", "Fixed"],
  );
  assert.deepEqual(first.sections[0]!.bullets, [
    { headline: "Shift+click extends a selection", text: "like other terminals. (#1)" },
    { text: "Plain item without a headline." },
    { text: "A nested detail that stays with the parent." },
  ]);
  assert.deepEqual(first.sections[1]!.bullets, [
    { headline: "Closing a tab no longer ends agents", text: "" },
  ]);
  assert.deepEqual(parseNotes("no versions here"), []);
});

test("unseen versions use the shared version order and tolerate unknown stored values", () => {
  const notes = parseNotes(sample);
  assert.deepEqual(
    unseenNotes(notes, undefined).map((n) => n.version),
    ["0.1.18", "0.1.17"],
  );
  assert.deepEqual(
    unseenNotes(notes, "0.1.17").map((n) => n.version),
    ["0.1.18"],
  );
  assert.deepEqual(unseenNotes(notes, "0.1.18"), []);
  assert.deepEqual(unseenNotes(notes, "0.1.19"), []);
  assert.deepEqual(
    unseenNotes(notes, "unknown").map((n) => n.version),
    ["0.1.18", "0.1.17"],
  );
  assert.deepEqual(unseenNotes([], "0.1.18"), []);
});

test("the bundled changelog parses with the newest release first and spotlight entries", async () => {
  const markdown = await readFile(
    new URL("../_reference/herdr-app/CHANGELOG.md", import.meta.url),
    "utf8",
  );
  const notes = parseNotes(markdown);
  assert.ok(notes.length >= 2);
  assert.match(notes[0]!.version, /^\d+\.\d+\.\d+/);
  assert.ok(notes.some((n) => n.spotlight));
  assert.ok(notes[0]!.sections.some((s) => s.bullets.length > 0));
});
