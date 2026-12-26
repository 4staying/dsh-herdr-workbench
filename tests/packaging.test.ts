import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, readdir, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const root = "bundle";
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));

test("bundle manifest exports every runtime file the DSH loader requests", async () => {
  assert.equal(manifest.name, "dsh-herdr-workbench");
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.publishConfig?.access, "public");
  assert.equal(manifest.license, "MIT");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.engines?.dsh, ">=0.2.2-rc.5");
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(manifest.dsh.client.platform, "web");
  for (const target of [".", "./client", "./typert", "./remote", "./icon", "./package.json"]) {
    const file = manifest.exports[target];
    assert.equal(typeof file, "string", `missing export ${target}`);
    assert.ok(existsSync(join(root, file)), `export ${target} -> ${file} is not packaged`);
  }
  for (const file of [
    "dist/index.js",
    "dist/client.js",
    "dist/typert.js",
    "dist/remote.js",
    "dist/herdr-cli.js",
  ])
    assert.ok(existsSync(join(root, file)), `missing ${file}`);
  const patch = await readFile(join(root, manifest.dsh.bundle.patch), "utf8");
  assert.match(patch, /^\s*name:\s*["']?dsh-herdr-workbench["']?\s*$/m);
  assert.match(patch, /^\s*-\s+id:\s*herdr-workbench\s*$/m);
});

test("client bundle is a self-contained lazy CJS factory exporting the plugin", async () => {
  const source = await readFile(join(root, "dist/client.js"), "utf8");
  assert.match(source, /__ModuleLoader__\.load\(\{id:'dsh-herdr-workbench',factory\(require\)/);
  assert.match(source, /return module\.exports;\}\}\);\s*$/);
  // The loader supplies React; everything else is bundled, so no bare ESM import survives.
  assert.ok(!/^\s*import\s+[^("]/m.test(source), "bundle still contains static imports");
  assert.match(
    source,
    /["'`]slots["'`],\s*["'`]locale["'`],\s*["'`]remote["'`]/,
    "inject list is not the expected one",
  );
  assert.ok(
    source.includes("remote.herdrWorkbench") || source.includes('"remote."'),
    "namespace injection is absent",
  );
  assert.ok(!source.includes("uiProbe"), "removed probe method is still referenced");
  assert.match(
    source,
    /text-spacing-trim:\s*space-all/,
    "client bundle must disable Chromium CJK punctuation trimming inside xterm",
  );
});

test("display metadata, icon and licenses are present and valid", async () => {
  for (const locale of ["en", "zh"]) {
    const json = JSON.parse(await readFile(join(root, "locale", locale + ".json"), "utf8"));
    assert.ok(json.meta?.title?.length, `${locale} title`);
    assert.ok(json.meta?.description?.length, `${locale} description`);
    assert.equal(json.meta?.detail, "README.md", `${locale} detail`);
    assert.ok(existsSync(join(root, json.meta.detail)), `${locale} detail file is packaged`);
  }
  const icon = await readFile(join(root, "icon.svg"), "utf8");
  assert.match(icon.trimStart(), /^<svg[\s>]/);
  assert.ok((await stat(join(root, "icon.svg"))).size <= 256 * 1024);
  for (const file of ["Herdr-Apache-2.0.txt", "xterm.txt", "Zod.txt"])
    assert.ok(existsSync(join(root, "licenses", file)), `missing license ${file}`);
  assert.ok(existsSync(join(root, "LICENSE")), "missing bundle MIT LICENSE");
  const cli = await readFile(join(root, "dist/herdr-cli.js"), "utf8");
  assert.match(cli.split("\n")[0], /^#!\/usr\/bin\/env node/);
  assert.equal(manifest.bin["herdr-workbench"], "dist/herdr-cli.js");
  assert.ok(
    (await readdir(join(root, "dist"))).every(
      (f: string) => f.endsWith(".js") || f.endsWith(".map"),
    ),
  );
});

test("herdr-workbench CLI runs when invoked through an npm-style bin symlink", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-cli-bin-"));
  try {
    const link = join(dir, "herdr-workbench");
    await symlink(join(process.cwd(), "bundle/dist/herdr-cli.js"), link);
    const out = spawnSync(process.execPath, [link, "--help"], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /DSH Herdr workbench CLI/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runtime code never embeds credentials, development paths, or test hooks", async () => {
  const home = homedir();
  const distFiles = (await readdir(join(root, "dist"))).filter((f) => f.endsWith(".js"));
  assert.ok(distFiles.length >= 5, "expected built JS files in bundle/dist");
  for (const name of distFiles) {
    const file = join("dist", name);
    const source = await readFile(join(root, file), "utf8");
    assert.ok(!source.includes(home), `${file} leaks a local absolute path`);
    assert.ok(!source.includes("__herdrProbe"), `${file} contains the removed probe`);
    assert.ok(!/HERDR_DSH_TOKEN\s*[:=]\s*['"][^'"]+['"]/.test(source), `${file} embeds a token`);
  }
});

test("host bundle imports cleanly without DSH_INSTALL_DIR using structural Cordis/Typert fallback", async () => {
  const mod = await import(new URL("../bundle/dist/index.js", import.meta.url).href);
  assert.equal(typeof mod.default, "function");
  assert.equal(typeof mod.bridge, "function");
  const provided = new Map<string, unknown>();
  const effects: (() => void)[] = [];
  const rootProps: Record<string, unknown> = {};
  const ctx: any = {
    reflect: {
      provide(key: string, value: unknown) {
        provided.set(key, value);
      },
    },
    root: {
      reflect: { props: rootProps },
      accessor(key: string, desc: unknown) {
        rootProps[key] = desc;
      },
    },
    effect(fn: () => () => void) {
      effects.push(fn());
    },
  };
  const service = new mod.default(ctx, { hcPath: "/fixture/no-hc" });
  assert.equal(provided.get("herdrWorkbench"), service);
  assert.deepEqual(service.typertRemote, {
    service,
    serviceKey: "herdrWorkbench",
    namespace: "herdrWorkbench",
  });
  const proto = Object.getPrototypeOf(service);
  const desc = Object.getOwnPropertyDescriptor(
    proto,
    "@deepseek-ai/dsh-typert-protocol/remote-methods",
  )?.value;
  assert.equal(desc?.version, 1);
  assert.ok(desc.methods.some((m: any) => m.method === "screens" && !m.mode));
  assert.ok(desc.methods.some((m: any) => m.method === "attach" && m.mode === "stream"));
  for (const dispose of effects) dispose();
  assert.deepEqual(rootProps, {}, "the fallback must not install permanent root properties");
});
