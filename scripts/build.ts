import { build, transform, type Plugin } from "esbuild";
import { mkdir, copyFile, writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { exportProtocolSpec } from "../src/protocol/spec.ts";
const minifyCssText: Plugin = {
  name: "minify-css-text",
  setup(b) {
    b.onLoad({ filter: /\.css$/ }, async (args) => {
      const source = await readFile(args.path, "utf8");
      const out = await transform(source, {
        loader: "css",
        minify: true,
        target: "chrome128",
      });
      return { contents: out.code, loader: "text" };
    });
  },
};
const docs = await readFile("src/assets/herdr/commands.md", "utf8");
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
await writeFile(
  "src/generated/protocol-spec.json",
  JSON.stringify(exportProtocolSpec(), null, 2) + "\n",
);
await mkdir("bundle/dist", { recursive: true });
await mkdir("bundle/licenses", { recursive: true });
for (const [a, b] of [
  ["src/assets/herdr/LICENSE", "Herdr-Apache-2.0.txt"],
  ["node_modules/@xterm/xterm/LICENSE", "xterm.txt"],
  ["node_modules/zod/LICENSE", "Zod.txt"],
])
  await copyFile(a, b.startsWith("bundle/") ? b : "bundle/licenses/" + b);
await Promise.all([
  build({
    entryPoints: {
      index: "src/dsh/index.ts",
      "herdr-cli": "scripts/herdr.ts",
      typert: "src/dsh/typert.ts",
      remote: "src/dsh/typert.ts",
    },
    bundle: true,
    outdir: "bundle/dist",
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "info",
  }),
  build({
    entryPoints: ["src/dsh/client.tsx"],
    bundle: true,
    format: "cjs",
    platform: "browser",
    target: "chrome128",
    loader: { ".md": "text", ".mp3": "dataurl" },
    plugins: [minifyCssText],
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
