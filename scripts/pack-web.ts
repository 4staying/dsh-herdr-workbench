import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, join } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const WEB_DIST = resolve(ROOT, "dist-web");
const OUT_DIR = resolve(ROOT, "release-assets");

function run(cmd: string, args: string[], cwd: string) {
  const res = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed with exit code ${res.status ?? "unknown"}`);
  }
}

async function sha256File(path: string): Promise<string> {
  const data = await readFile(path);
  return createHash("sha256").update(data).digest("hex");
}

if (!existsSync(join(WEB_DIST, "server.js")) || !existsSync(join(WEB_DIST, "index.html"))) {
  throw new Error("dist-web/ is missing built files. Run `npm run build:web` first.");
}

const bundlePkg = JSON.parse(await readFile(resolve(ROOT, "bundle/package.json"), "utf8"));
const version = process.env.WEB_RELEASE_VERSION?.replace(/^v/, "") || bundlePkg.version;
const pkgName = `dsh-herdr-workbench-web-v${version}`;
const stageRoot = resolve(ROOT, ".cache/web-package");
const stageDir = join(stageRoot, pkgName);

await rm(stageRoot, { recursive: true, force: true });
await mkdir(stageDir, { recursive: true });
await mkdir(OUT_DIR, { recursive: true });

// Copy built SPA + self-contained server bundle.
await cp(WEB_DIST, stageDir, { recursive: true });
await cp(resolve(ROOT, "src/web/README.md"), join(stageDir, "README.md"));
await cp(resolve(ROOT, "LICENSE"), join(stageDir, "LICENSE"));

const licensesDir = join(stageDir, "licenses");
await mkdir(licensesDir, { recursive: true });
for (const [src, dest] of [
  ["src/assets/herdr/LICENSE", "Herdr-Apache-2.0.txt"],
  ["node_modules/@xterm/xterm/LICENSE", "xterm.txt"],
  ["node_modules/zod/LICENSE", "Zod.txt"],
  ["node_modules/ws/LICENSE", "ws.txt"],
]) {
  await cp(resolve(ROOT, src), join(licensesDir, dest));
}

const webPkg = {
  name: "dsh-herdr-workbench-web",
  private: true,
  version,
  description:
    "Standalone zero-install web build of Herdr Workbench (optimized for high-latency bastion tunnels).",
  license: "MIT",
  type: "module",
  engines: {
    node: ">=22",
  },
  scripts: {
    start: "node server.js",
  },
  bin: {
    "herdr-workbench-web": "./server.js",
  },
};
await writeFile(join(stageDir, "package.json"), JSON.stringify(webPkg, null, 2) + "\n");

const tarPath = join(OUT_DIR, `${pkgName}.tar.gz`);
const zipPath = join(OUT_DIR, `${pkgName}.zip`);
await rm(tarPath, { force: true });
await rm(zipPath, { force: true });

run("tar", ["-czf", tarPath, pkgName], stageRoot);
run("zip", ["-rq", zipPath, pkgName], stageRoot);

const tarHash = await sha256File(tarPath);
const zipHash = await sha256File(zipPath);
await writeFile(
  join(OUT_DIR, `${pkgName}.SHA256SUMS.txt`),
  `${tarHash}  ${pkgName}.tar.gz\n${zipHash}  ${pkgName}.zip\n`,
);

console.log(`Packaged standalone web release:\n  ${tarPath}\n  ${zipPath}`);
