/// <reference types="vitest/config" />
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { transform as transformCss } from "lightningcss";
import ts from "typescript";
import { defineConfig, type InlineConfig, type Plugin } from "vite";
import { exportProtocolSpec } from "./src/protocol/spec.ts";

const ROOT = resolve(import.meta.dirname);
const DIST_DIR = resolve(ROOT, "bundle/dist");
const WEB_DIST_DIR = resolve(ROOT, "dist-web");

const NODE_EXTERNALS: (string | RegExp)[] = [
  ...builtinModules,
  ...builtinModules.map((mod) => `node:${mod}`),
  /^node:/,
  /^@deepseek-ai\//,
];

const CLIENT_BANNER =
  "window.__ModuleLoader__.load({id:'dsh-herdr-workbench',factory(require){const module={exports:{}};const exports=module.exports;";
const CLIENT_FOOTER = "return module.exports;}});";

const CHROME_128_TARGETS = { chrome: 128 << 16 };

const TREESHAKE_MAX = {
  annotations: true,
  propertyReadSideEffects: false,
  unknownGlobalSideEffects: false,
} as const;

const OPTIMIZATION_MAX = {
  inlineConst: { mode: "all" as const, pass: 3 },
  pifeForModuleWrappers: true,
};

/**
 * Generates `src/generated/{commands,protocol-spec}.json` and copies third-party licenses.
 */
export async function generateBuildArtifacts(): Promise<void> {
  const docs = await readFile(resolve(ROOT, "src/assets/herdr/commands.md"), "utf8");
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

  await mkdir(resolve(ROOT, "src/generated"), { recursive: true });
  await writeFile(
    resolve(ROOT, "src/generated/commands.json"),
    JSON.stringify(commands, null, 2) + "\n",
  );
  await writeFile(
    resolve(ROOT, "src/generated/protocol-spec.json"),
    JSON.stringify(exportProtocolSpec(), null, 2) + "\n",
  );

  await mkdir(DIST_DIR, { recursive: true });
  await mkdir(resolve(ROOT, "bundle/licenses"), { recursive: true });
  for (const [src, dest] of [
    ["src/assets/herdr/LICENSE", "Herdr-Apache-2.0.txt"],
    ["node_modules/@xterm/xterm/LICENSE", "xterm.txt"],
    ["node_modules/zod/LICENSE", "Zod.txt"],
  ]) {
    await copyFile(
      resolve(ROOT, src),
      dest.startsWith("bundle/") ? resolve(ROOT, dest) : resolve(ROOT, "bundle/licenses", dest),
    );
  }
}

export async function cleanDistDir(): Promise<void> {
  await rm(DIST_DIR, { recursive: true, force: true });
  await mkdir(DIST_DIR, { recursive: true });
}

/**
 * Lowers TC39 Stage 3 standard decorators (e.g. `@Remote` in `src/dsh/service.ts`)
 * via TypeScript before Oxc/Rolldown optimizes and bundles the module.
 */
function stage3DecoratorsPlugin(): Plugin {
  return {
    name: "herdr-stage3-decorators",
    enforce: "pre",
    transform(code, id) {
      const cleanId = id.split("?")[0]!;
      if (!cleanId.endsWith(".ts") || cleanId.includes("node_modules")) return null;
      if (!/^\s*@[A-Za-z_$]/m.test(code)) return null;
      const out = ts.transpileModule(code, {
        fileName: cleanId,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          experimentalDecorators: false,
          sourceMap: false,
        },
      });
      return { code: out.outputText, map: null };
    },
  };
}

/**
 * Inlines CSS (minified via LightningCSS), MP3 audio (base64 data URL), and Markdown
 * imports directly into the single-file DSH client bundle.
 */
function inlineClientAssetsPlugin(): Plugin {
  const CSS_PREFIX = "\0herdr-inline-css:";
  const MP3_PREFIX = "\0herdr-inline-mp3:";
  const MD_PREFIX = "\0herdr-inline-md:";
  return {
    name: "herdr-inline-client-assets",
    enforce: "pre",
    async resolveId(source, importer, options) {
      const cleanSource = source.split("?")[0]!;
      const prefix = cleanSource.endsWith(".css")
        ? CSS_PREFIX
        : cleanSource.endsWith(".mp3")
          ? MP3_PREFIX
          : cleanSource.endsWith(".md")
            ? MD_PREFIX
            : null;
      if (!prefix) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      return `${prefix}${resolved.id.split("?")[0]}.js`;
    },
    async load(id) {
      if (id.startsWith(CSS_PREFIX)) {
        const filePath = id.slice(CSS_PREFIX.length, -3);
        const raw = await readFile(filePath);
        const result = transformCss({
          filename: filePath,
          code: raw,
          minify: true,
          targets: CHROME_128_TARGETS,
        });
        return {
          code: `export default ${JSON.stringify(result.code.toString())};`,
          map: null,
        };
      }
      if (id.startsWith(MP3_PREFIX)) {
        const filePath = id.slice(MP3_PREFIX.length, -3);
        const raw = await readFile(filePath);
        const dataUrl = `data:audio/mpeg;base64,${raw.toString("base64")}`;
        return {
          code: `export default ${JSON.stringify(dataUrl)};`,
          map: null,
        };
      }
      if (id.startsWith(MD_PREFIX)) {
        const filePath = id.slice(MD_PREFIX.length, -3);
        const text = await readFile(filePath, "utf8");
        return {
          code: `export default ${JSON.stringify(text)};`,
          map: null,
        };
      }
      return null;
    },
  };
}

/**
 * Wraps the minified single-file client CJS chunk in DSH's `__ModuleLoader__` factory.
 */
function dshClientWrapperPlugin(): Plugin {
  return {
    name: "herdr-dsh-client-wrapper",
    generateBundle(_options, bundle) {
      const client = bundle["client.js"];
      if (client?.type === "chunk") {
        client.code = `${CLIENT_BANNER}\n${client.code.trimEnd()}\n${CLIENT_FOOTER}\n`;
      }
    },
  };
}

/**
 * Preserves the executable shebang and chmod +x on `bundle/dist/herdr-cli.js`.
 */
function cliShebangPlugin(): Plugin {
  return {
    name: "herdr-cli-shebang",
    generateBundle(_options, bundle) {
      const cli = bundle["herdr-cli.js"];
      if (cli?.type === "chunk" && !cli.code.startsWith("#!/usr/bin/env node")) {
        cli.code = `#!/usr/bin/env node\n${cli.code}`;
      }
    },
    async writeBundle(options, bundle) {
      if (bundle["herdr-cli.js"] && options.dir) {
        await chmod(resolve(options.dir, "herdr-cli.js"), 0o755);
      }
    },
  };
}

export function createHostBuildConfig(): InlineConfig {
  return {
    root: ROOT,
    configFile: false,
    mode: "production",
    plugins: [stage3DecoratorsPlugin(), cliShebangPlugin()],
    oxc: {
      target: "node22",
    },
    build: {
      outDir: DIST_DIR,
      emptyOutDir: false,
      target: "node22",
      minify: "oxc",
      sourcemap: false,
      reportCompressedSize: true,
      rolldownOptions: {
        platform: "node",
        preserveEntrySignatures: "exports-only",
        input: {
          index: resolve(ROOT, "src/dsh/index.ts"),
          "herdr-cli": resolve(ROOT, "scripts/herdr.ts"),
          typert: resolve(ROOT, "src/dsh/typert.ts"),
          remote: resolve(ROOT, "src/dsh/typert.ts"),
        },
        external: NODE_EXTERNALS,
        optimization: OPTIMIZATION_MAX,
        treeshake: TREESHAKE_MAX,
        output: {
          format: "es",
          entryFileNames: "[name].js",
          chunkFileNames: "[name]-[hash].js",
          minifyInternalExports: true,
          comments: { legal: false, annotation: false, jsdoc: false },
          minify: {
            compress: {
              target: "node22",
              dropDebugger: true,
              unused: true,
              joinVars: true,
              sequences: true,
              treeshake: TREESHAKE_MAX,
            },
            mangle: {
              toplevel: true,
              keepNames: { function: false, class: true },
            },
            codegen: {
              removeWhitespace: true,
            },
          },
        },
      },
    },
  };
}

export function createClientBuildConfig(): InlineConfig {
  return {
    root: ROOT,
    configFile: false,
    mode: "production",
    define: {
      "process.env.NODE_ENV": '"production"',
    },
    plugins: [inlineClientAssetsPlugin(), dshClientWrapperPlugin()],
    oxc: {
      target: "chrome128",
      jsx: {
        runtime: "classic",
      },
    },
    build: {
      outDir: DIST_DIR,
      emptyOutDir: false,
      target: "chrome128",
      minify: "oxc",
      cssCodeSplit: false,
      assetsInlineLimit: 1024 * 1024,
      chunkSizeWarningLimit: 1024,
      sourcemap: false,
      reportCompressedSize: true,
      rolldownOptions: {
        platform: "browser",
        preserveEntrySignatures: "exports-only",
        input: resolve(ROOT, "src/dsh/client.tsx"),
        external: ["react"],
        optimization: OPTIMIZATION_MAX,
        treeshake: TREESHAKE_MAX,
        output: {
          format: "cjs",
          exports: "named",
          entryFileNames: "client.js",
          codeSplitting: false,
          minifyInternalExports: true,
          comments: { legal: true, annotation: false, jsdoc: false },
          minify: {
            compress: {
              target: "chrome128",
              dropDebugger: true,
              unused: true,
              joinVars: true,
              sequences: true,
              treeshake: TREESHAKE_MAX,
            },
            mangle: {
              toplevel: true,
              keepNames: false,
            },
            codegen: {
              removeWhitespace: true,
            },
          },
        },
      },
    },
  };
}

export function createWebClientBuildConfig(): InlineConfig {
  const bundlePkg = JSON.parse(readFileSync(resolve(ROOT, "bundle/package.json"), "utf8")) as {
    version: string;
  };
  return {
    root: resolve(ROOT, "src/web"),
    base: "./",
    configFile: false,
    mode: "production",
    define: {
      __HERDR_WEB_VERSION__: JSON.stringify(bundlePkg.version),
    },
    plugins: [inlineClientAssetsPlugin()],
    oxc: {
      target: "chrome128",
      jsx: {
        runtime: "classic",
      },
    },
    build: {
      outDir: WEB_DIST_DIR,
      emptyOutDir: true,
      target: "chrome128",
      minify: "oxc",
      cssCodeSplit: false,
      assetsInlineLimit: 1024 * 1024,
      chunkSizeWarningLimit: 1024,
      sourcemap: false,
      reportCompressedSize: true,
      rolldownOptions: {
        output: {
          entryFileNames: "assets/[name]-[hash].js",
          chunkFileNames: "assets/[name]-[hash].js",
          assetFileNames: "assets/[name]-[hash][extname]",
        },
      },
    },
    server: {
      port: 5173,
      proxy: {
        "/api": "http://127.0.0.1:8787",
        "/ws": {
          target: "ws://127.0.0.1:8787",
          ws: true,
        },
      },
    },
  };
}

export function createWebServerBuildConfig(): InlineConfig {
  return {
    root: ROOT,
    configFile: false,
    mode: "production",
    resolve: {
      conditions: ["node", "module", "import", "default"],
      mainFields: ["module", "main"],
    },
    plugins: [
      {
        name: "herdr-web-server-shebang",
        generateBundle(_options, bundle) {
          const cli = bundle["server.js"];
          if (cli?.type === "chunk" && !cli.code.startsWith("#!/usr/bin/env node")) {
            cli.code = `#!/usr/bin/env node\n${cli.code}`;
          }
        },
        async writeBundle(options, bundle) {
          if (bundle["server.js"] && options.dir) {
            await chmod(resolve(options.dir, "server.js"), 0o755);
          }
        },
      },
    ],
    oxc: {
      target: "node22",
    },
    build: {
      outDir: WEB_DIST_DIR,
      emptyOutDir: false,
      target: "node22",
      minify: "oxc",
      sourcemap: false,
      reportCompressedSize: true,
      rolldownOptions: {
        platform: "node",
        input: {
          server: resolve(ROOT, "src/web/cli.ts"),
        },
        external: [...NODE_EXTERNALS, "bufferutil", "utf-8-validate"],
        output: {
          format: "es",
          entryFileNames: "[name].js",
          chunkFileNames: "server-[name]-[hash].js",
        },
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  if (mode === "host") return createHostBuildConfig();
  if (mode === "client") return createClientBuildConfig();
  if (mode === "web-client") return createWebClientBuildConfig();
  if (mode === "web-server") return createWebServerBuildConfig();
  return {
    root: ROOT,
    plugins: [stage3DecoratorsPlugin()],
    oxc: {
      jsx: {
        runtime: "classic",
      },
    },
    test: {
      include: ["tests/**/*.test.ts"],
      environment: "node",
      restoreMocks: true,
    },
  };
});
