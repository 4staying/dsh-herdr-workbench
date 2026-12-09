import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "vitest";
import {
  createTranslator,
  en,
  machineStateLabel,
  statusLabel,
  zh,
  type MessageKey,
} from "../src/frontend/i18n.ts";
import { commandLabel, sectionLabel } from "../src/frontend/model/labels.ts";

function placeholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!))].sort();
}

function walkSource(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "assets" || entry.name === "generated") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkSource(full, out);
    else if (/\.(ts|tsx|js|css)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("en and zh dictionaries have matching keys and placeholders", () => {
  const enKeys = Object.keys(en).sort() as MessageKey[];
  const zhKeys = Object.keys(zh).sort() as MessageKey[];
  assert.deepEqual(zhKeys, enKeys);
  for (const key of enKeys) {
    assert.ok(en[key].length > 0, `empty en string for ${key}`);
    assert.ok(zh[key].length > 0, `empty zh string for ${key}`);
    assert.deepEqual(
      placeholders(zh[key]),
      placeholders(en[key]),
      `placeholder mismatch for key "${key}"`,
    );
  }
});

test("createTranslator supports fallback, interpolation, and locale switching", () => {
  const enT = createTranslator();
  assert.equal(enT("_lang"), "en");
  assert.equal(enT("statusCounts", { terms: 3, agents: 2 }), "3 terminals · 2 agents");
  assert.equal(statusLabel(enT, "blocked"), "Needs you");
  assert.equal(machineStateLabel(enT, "needs_login"), "Login required");
  assert.equal(commandLabel(enT, "space.new", "New Space"), "New Space");
  assert.equal(sectionLabel(enT, "layout"), "Layout");

  const zhT = createTranslator((key) => zh[key as MessageKey] ?? key);
  assert.equal(zhT("_lang"), "zh");
  assert.equal(zhT("statusCounts", { terms: 3, agents: 2 }), "3 终端 · 2 代理");
  assert.equal(statusLabel(zhT, "blocked"), "需要你");
  assert.equal(machineStateLabel(zhT, "needs_login"), "需要登录");
  assert.equal(commandLabel(zhT, "space.new", "New Space"), "新建空间");
  assert.equal(sectionLabel(zhT, "layout"), "布局");

  // Unknown key from host locale falls back to bundled English.
  const partialT = createTranslator((key) => (key === "name" ? "Custom" : key));
  assert.equal(partialT("name"), "Custom");
  assert.equal(partialT("connect"), en.connect);
});

test("no hardcoded CJK strings exist outside i18n dictionaries", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const allowed = new Set([
    path.join(root, "src/frontend/i18n.ts"),
    path.join(root, "src/frontend/model/labels.ts"),
  ]);
  const offenders: string[] = [];
  for (const dir of ["src", "scripts"]) {
    for (const file of walkSource(path.join(root, dir))) {
      if (allowed.has(file)) continue;
      const content = fs.readFileSync(file, "utf8");
      if (/[\u4e00-\u9fff]/.test(content)) {
        offenders.push(path.relative(root, file));
      }
    }
  }
  assert.deepEqual(offenders, []);
});
