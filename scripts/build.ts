import { build } from "esbuild";
import { mkdir, copyFile, writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
const docs = await readFile("_reference/herdr-app/docs/commands.md", "utf8");
const commands = Object.fromEntries(
  [...docs.matchAll(/^## `([^`]+)`\n\n([^\n]+)([\s\S]*?)(?=^## |(?![\s\S]))/gm)].map((m) => [
    m[1],
    {
      description: m[2],
      args: [...m[3].matchAll(/^\| `([^`]+)` \| (yes|no) \|/gm)].map((a) => a[1]),
      required: [...m[3].matchAll(/^\| `([^`]+)` \| yes \|/gm)].map((a) => a[1]),
    },
  ]),
);
await mkdir("src/generated", { recursive: true });
await writeFile("src/generated/commands.json", JSON.stringify(commands, null, 2) + "\n");
await mkdir("bundle/dist", { recursive: true });
await mkdir("bundle/licenses", { recursive: true });
for (const [a, b] of [
  ["_reference/herdr-app/LICENSE", "Herdr-Apache-2.0.txt"],
  ["node_modules/@xterm/xterm/LICENSE", "xterm.txt"],
  ["node_modules/zod/LICENSE", "Zod.txt"],
])
  await copyFile(a, b.startsWith("bundle/") ? b : "bundle/licenses/" + b);
await Promise.all([
  build({
    entryPoints: {
      index: "src/service.ts",
      "herdr-cli": "scripts/herdr.ts",
      typert: "src/contract.ts",
      remote: "src/contract.ts",
    },
    bundle: true,
    outdir: "bundle/dist",
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "info",
  }),
  build({
    entryPoints: ["src/client.tsx"],
    bundle: true,
    format: "cjs",
    platform: "browser",
    target: "chrome128",
    loader: { ".css": "text", ".md": "text", ".mp3": "dataurl" },
    external: ["react"],
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true,
    legalComments: "eof",
    outfile: resolve("bundle/dist/client.js"),
    banner: {
      js: `window.__ModuleLoader__.load({id:'@local/dsh-herdr-workbench',factory(require){const module={exports:{}};const exports=module.exports;`,
    },
    footer: { js: "return module.exports;}});" },
    logLevel: "info",
  }),
]);
