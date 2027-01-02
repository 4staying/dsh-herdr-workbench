import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { exportProtocolSpec } from "../src/protocol/spec.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC = path.join(ROOT, "src");

function walkTs(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function extractSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s+["']([^"']+)["']/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of source.matchAll(re)) {
      if (match[1]) specs.push(match[1]);
    }
  }
  return specs;
}

function classifyImport(filePath: string, specifier: string): string {
  if (specifier.startsWith("node:")) return "node";
  if (specifier.startsWith("@deepseek-ai/")) return "dsh-pkg";
  if (specifier === "react" || specifier.startsWith("react/")) return "react";
  if (specifier.startsWith("@xterm/")) return "xterm";
  if (specifier === "zod" || specifier.startsWith("zod/")) return "zod";
  if (!specifier.startsWith(".")) return `pkg:${specifier}`;

  const resolved = path.resolve(path.dirname(filePath), specifier);
  const rel = path.relative(ROOT, resolved).replace(/\\/g, "/");
  if (rel.startsWith("bundle/")) return "bundle";
  if (rel.startsWith("src/")) {
    const layer = rel.split("/")[1]!;
    return `src/${layer}`;
  }
  return `other:${rel}`;
}

function checkLayer(layer: string, allowed: Set<string>): string[] {
  const violations: string[] = [];
  for (const file of walkTs(path.join(SRC, layer))) {
    const relFile = path.relative(ROOT, file).replace(/\\/g, "/");
    const source = fs.readFileSync(file, "utf8");
    for (const spec of extractSpecifiers(source)) {
      const target = classifyImport(file, spec);
      if (!allowed.has(target)) {
        violations.push(`${relFile} -> "${spec}" (${target})`);
      }
    }
  }
  return violations;
}

test("[3] src/protocol is pure, language-agnostic, and imports only zod", () => {
  const violations = checkLayer("protocol", new Set(["src/protocol", "zod"]));
  assert.deepEqual(violations, []);
});

test("[2] src/backend is standalone and never imports dsh, frontend, adapters, react, or bundle", () => {
  const violations = checkLayer(
    "backend",
    new Set(["src/backend", "src/protocol", "src/assets", "node"]),
  );
  assert.deepEqual(violations, []);
});

test("[5] src/adapters depends only on src/protocol and stays runtime-portable", () => {
  const violations = checkLayer("adapters", new Set(["src/adapters", "src/protocol"]));
  assert.deepEqual(violations, []);
});

test("[4] src/frontend never imports dsh, backend, adapters, node, or bundle", () => {
  const violations = checkLayer(
    "frontend",
    new Set(["src/frontend", "src/protocol", "src/assets", "src/generated", "react", "xterm"]),
  );
  assert.deepEqual(violations, []);
});

test("[1] src/dsh is the sole compatibility layer permitted to touch DSH/Cordis/bundle", () => {
  const dshFiles = walkTs(path.join(SRC, "dsh"));
  assert.ok(dshFiles.length >= 5, "src/dsh must contain host, client, typert, transport, host-env");
  // Ensure no top-level legacy entrypoints remain directly under src/.
  for (const legacy of ["api.ts", "client.tsx", "contract.ts", "service.ts", "i18n.ts"]) {
    assert.equal(
      fs.existsSync(path.join(SRC, legacy)),
      false,
      `legacy monolithic file src/${legacy} should stay removed`,
    );
  }
});

test("generated protocol-spec.json matches exportProtocolSpec() from src/protocol", () => {
  const generatedPath = path.join(SRC, "generated/protocol-spec.json");
  assert.ok(fs.existsSync(generatedPath), "src/generated/protocol-spec.json must be built");
  const onDisk = JSON.parse(fs.readFileSync(generatedPath, "utf8"));
  assert.deepEqual(onDisk, exportProtocolSpec());
});

test("src/web standalone web layer stays isolated from src/dsh and bundle", () => {
  const violations = checkLayer(
    "web",
    new Set([
      "src/web",
      "src/protocol",
      "src/backend",
      "src/adapters",
      "src/frontend",
      "node",
      "react",
      "pkg:react-dom/client",
      "pkg:ws",
    ]),
  );
  assert.deepEqual(violations, []);
});
