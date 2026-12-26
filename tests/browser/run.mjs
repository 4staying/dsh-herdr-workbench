// npm ci --prefix tests/browser && node tests/browser/run.mjs
// Uses an isolated Chrome session, synthetic bytes and a loopback-only test page.
import assert from "node:assert/strict";
import { build } from "vite";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { resolve, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const { createClientBuildConfig } = await import(pathToFileURL(resolve(repo, "vite.config.ts")));
const config = createClientBuildConfig();
const product = await build({
  root: here,
  base: "./",
  logLevel: "error",
  configFile: false,
  plugins: [config.plugins[0]],
  oxc: config.oxc,
  resolve: {
    alias: { "@probe": resolve(repo, "src/frontend"), react: resolve(here, "node_modules/react") },
  },
  build: { write: false, target: "chrome128", minify: false },
});
const report = Promise.withResolvers();
const server = createServer(async (req, res) => {
  if (req.url === "/result" && req.method === "POST") {
    try {
      let json = "";
      for await (const chunk of req) json += chunk;
      report.resolve(JSON.parse(json));
      res.writeHead(204).end();
    } catch (e) {
      report.reject(e);
      res.writeHead(400).end();
    }
    return;
  }
  const name = req.url === "/" ? "index.html" : req.url.slice(1);
  const asset = product.output.find((a) => a.fileName === name);
  if (!asset) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader(
    "Content-Type",
    name.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8",
  );
  res.end(asset.type === "chunk" ? asset.code : asset.source);
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const work = resolve(repo, ".cache/output/playwright");
await mkdir(work, { recursive: true });
const cli = async (...args) =>
  (
    await promisify(execFile)(
      resolve(here, "node_modules/.bin/playwright-cli"),
      ["-s=herdr-review-" + process.pid, ...args],
      { cwd: work, timeout: 25000 },
    )
  ).stdout;
let timer;
try {
  await cli("open", "http://127.0.0.1:" + server.address().port + "/", "--browser", "chrome");
  timer = setTimeout(() => report.reject(Error("Browser regression timed out")), 30000);
  const r = await report.promise;
  assert.ok(!r.error, r.trace?.join(" "));
  assert.equal(r.keptSibling, true);
  assert.equal(r.commits, 1);
  assert.equal(r.launchRequests.length, 1);
  const [launch] = r.launchRequests;
  assert.equal(launch.machine, "");
  assert.equal(launch.cwd, "/fixture/project");
  assert.equal(launch.follow, false);
  assert.ok(launch.display.cell.every((n) => n > 0));
  assert.ok(!("size" in launch) && !("argv" in launch));
  if (process.env.DSH_NODE_EXECUTABLE && process.env.DSH_INSTALL_DIR) {
    const { stdout } = await promisify(execFile)(
      process.env.DSH_NODE_EXECUTABLE,
      ["--expose-internals", "scripts/test-desktop.ts"],
      {
        cwd: repo,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          HERDR_TEST_LAUNCH: JSON.stringify(launch),
        },
        timeout: 20000,
      },
    );
    console.log(stdout.trim());
  }
  assert.deepEqual(r.grid, {
    deferred: true,
    measured: true,
    handshake: true,
    attachSizes: 1,
    synced: true,
    hidden: true,
    restoreSizes: 1,
    refocus: true,
    reclaim: true,
    coalesced: true,
    multiline: true,
    arrowKeys: true,
    history: true,
  });
  assert.deepEqual(r.settings, [true, false, "1", true, true]);
  assert.equal(r.emptyLaunch.display.bg, "#eceae3");
  assert.ok(r.emptyLaunch.display.cell.every((v) => v > 0));
  assert.deepEqual(r.attach, { initial: "#181b21", now: "#eceae3", updates: ["#eceae3"] });
  assert.deepEqual(r.hiddenUpdates, ["#181b21"]);
  assert.equal(r.launchDuringOsc.display.bg, "#eceae3");
  assert.ok(r.launchDuringOsc.size.cols > 0 && r.launchDuringOsc.size.rows > 0);
  assert.equal(r.osc11.sent, "#111111");
  assert.equal(r.osc11.viewport, r.osc11.surface);
  assert.equal(r.osc11.ratio, 1);
  assert.equal(r.queryReportsOscBg, true);
  assert.deepEqual(r.oscResize.facts, ["#111111", "resize"]);
  assert.equal(r.reset, "#eceae3");
  assert.deepEqual(r.oscForeground, ["#234567", "#345678"]);
  assert.deepEqual(r.resetForeground, ["#1f2328", "#3664c2"]);
  assert.equal(r.fontRestored, true);
  assert.deepEqual([r.autoLight, r.autoDark, r.explicitOne, r.explicitOther], [4.5, 1, 1, 2.2]);
  assert.deepEqual(r.followRatios, [4.5, 1, 4.5]);
  assert.equal(r.raw, 0x323232);
  assert.notEqual(r.light.bg, "#323232");
  assert.ok(r.light.ratio >= 4.5);
  for (const row of [...r.dark, r.darkAgain, r.manualOne, r.onlyContrast.white, r.colonBg]) {
    assert.equal(row.bg, "#323232");
    assert.equal(row.fg, "#f8f8f2");
  }
  assert.deepEqual(r.returnLight, [r.light, r.light]);
  assert.deepEqual(
    r.shades.map((s) => s.bg),
    ["#141414", "#525252"],
  );
  assert.ok(r.softened[0].bg < r.softened[1].bg);
  assert.deepEqual(r.softened.slice(2), [r.block, r.inverse]);
  for (const row of [...Object.values(r.onlyContrast), r.ansiOpposite, ...r.softened])
    assert.ok(row.ratio >= 4.5, "low contrast " + JSON.stringify(row));
  assert.equal(r.kittyAfterReset, 0x050607);
  assert.deepEqual(r.red, ["#b8322a", "#223344", "#b8322a"]);
  for (const wheel of r.wheel.slice(1)) assert.deepEqual(wheel.packetSizes, [6]);
  const [point, pixels] = r.pixelWheel;
  assert.deepEqual(pixels, [[point.x, point.y]]);
  for (const key of [
    "hiddenClipboard",
    "clipboardWithOptOut",
    "unfocusedClipboard",
    "delayedClipboard",
    "splitClipboard",
    "modalClipboard",
    "disabledClipboard",
  ])
    assert.equal(r[key], 0, key);
  assert.equal(r.focusedClipboard, 1);
  assert.deepEqual(r.closeAnswers, [null, null, ""]);
  assert.equal(r.renameFocused, true);
  assert.deepEqual(r.closeDialogs, [
    [true, true],
    [true, true],
    [true, true],
  ]);
  assert.ok(Math.max(...r.pairs) > 0 && Math.max(...r.pairs) < 35000);
  assert.ok(r.pairs.some((n, i) => i > 0 && n < r.pairs[i - 1]));
  assert.equal(r.afterTheme, 0);
  assert.ok(r.historyLength > 0);
  assert.equal(r.historyPosition, 0);
  assert.equal(r.historyRaw, 0x323232);
  assert.deepEqual(r.historyDark, r.dark[0]);
  assert.deepEqual(r.historyLight, r.light);
  console.log(
    "Chrome passed. Verified grid and history redraws, launch, live colors, scrollback, graphics, input, dialogs, clipboard and contrast cache.",
  );
} finally {
  clearTimeout(timer);
  await cli("close").catch(() => {});
  server.close();
}
