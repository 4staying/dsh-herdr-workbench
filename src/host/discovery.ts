import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { glob, readFile, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { versionCompare } from "../model/version.ts";
export { versionCompare };
import { promisify } from "node:util";
const exec = promisify(execFile);
interface Discovery {
  home: string;
  path: string;
  platform: NodeJS.Platform;
  configured?: string;
  version: (file: string) => Promise<string | null>;
  loginPath: () => Promise<string | null>;
  localAppData?: string;
}
/** Both probe functions are injectable. Never run login shells or real binaries in fixture tests. */
export async function selectBinary(d: Discovery): Promise<string> {
  const dir = (p: string) => (p.startsWith("~/") ? join(d.home, p.slice(2)) : p);
  const candidates = new Set<string>();
  const tryFile = async (p: string) => {
    if (!isAbsolute(p) || candidates.has(p)) return false;
    candidates.add(p);
    const v = await d.version(p);
    return typeof v === "string" && /^hc \d+\.\d+\.\d+(?:[-+].*)?$/.test(v.trim());
  };
  const win = d.platform === "win32",
    sep = win ? ";" : ":";
  const usual = win
    ? [
        join(d.localAppData ?? join(d.home, "AppData/Local"), "Programs/herdr-core"),
        join(d.home, ".cargo/bin"),
      ]
    : [
        join(d.home, ".local/bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        join(d.home, ".local/share/mise/shims"),
        join(d.home, ".nix-profile/bin"),
        "/run/current-system/sw/bin",
        join(d.home, ".cargo/bin"),
        ...(d.platform === "darwin"
          ? [
              join(d.home, ".local/share/herdr-core/current/Contents/MacOS"),
              join(d.home, ".local/share/herdr-core/Herdr Core.app/Contents/MacOS"),
            ]
          : []),
      ];
  if (d.configured && isAbsolute(dir(d.configured))) {
    const path = dir(d.configured);
    if (await tryFile(path)) return path;
    throw new Error("Configured herdr-core path is missing or does not report an hc version");
  }
  const names = d.configured
    ? [d.configured]
    : win
      ? ["herdr-core.exe", "hc.exe"]
      : ["herdr-core", "hc"];
  const search = async (places: string[]) => {
    for (const place of places) {
      if (!isAbsolute(place)) continue;
      for (const name of names) {
        const p = join(place, name);
        if (await tryFile(p)) return p;
      }
    }
  };
  const quick = await search([...d.path.split(sep), ...usual]);
  if (quick) return quick;
  const other = win ? undefined : await search(((await d.loginPath()) ?? "").split(sep));
  if (other) return other;
  throw new Error(
    "herdr-core not found: install it independently or configure hcPath in the workbench",
  );
}
export async function discover(configured: string | undefined, signal: AbortSignal) {
  const run = async (exe: string, args: string[]) => {
    const work = exec(exe, args, {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 65536,
      signal,
    });
    work.child.stdin?.end();
    return (await work).stdout;
  };
  return selectBinary({
    configured,
    home: homedir(),
    path: process.env.PATH ?? "",
    platform: process.platform,
    localAppData: process.env.LOCALAPPDATA,
    async version(p) {
      signal.throwIfAborted();
      try {
        if ((await stat(p)).isFile()) return await run(p, ["--version"]);
      } catch {}
      return null;
    },
    async loginPath() {
      signal.throwIfAborted();
      try {
        const v = await run(process.env.SHELL || "/bin/sh", [
          "-lc",
          `printf 'herdr-path[%s]herdr-path' "$PATH"`,
        ]);
        const path = /herdr-path\[([^\n]*)\]herdr-path/.exec(v)?.[1];
        return path && path !== "$PATH" && path.split(delimiter).some(isAbsolute) ? path : null;
      } catch {
        return null;
      }
    },
  });
}
export type SshHost = {
  alias: string;
  aliases: string[];
  hostname: string | null;
  user: string | null;
};
/** This function returns only display metadata; never runs Match exec, ProxyCommand, ssh or a host probe. */
export async function sshCandidates(home = homedir()): Promise<SshHost[]> {
  const base = join(home, ".ssh"),
    hosts: SshHost[] = [],
    names = new Set<string>(),
    visited = new Set<string>();
  async function parse(file: string, depth: number) {
    if (depth > 16 || visited.size >= 128 || visited.has(file)) return;
    visited.add(file);
    let text: string;
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > 1024 * 1024) return;
      text = await readFile(file, "utf8");
    } catch {
      return;
    }
    let current: SshHost | null = null;
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([^\s#=]+)\s*(?:=\s*)?(.+?)\s*$/.exec(line);
      if (!m) continue;
      const raw = m[2].match(/"(?:[^"\\]|\\.)*"|'[^']*'|#.*|[^\s#]+/g) ?? [];
      const words: string[] = [];
      for (const s of raw) {
        if (s.startsWith("#")) break;
        words.push(s.replace(/^"(.*)"$|^'(.*)'$/, (_m, a, b) => a ?? b));
      }
      const k = m[1].toLowerCase();
      if (k === "host" || k === "match") {
        const aliases =
          k === "host" ? words.filter((s) => /^[\w@.][\w@.:-]*$/.test(s) && !names.has(s)) : [];
        for (const s of aliases) names.add(s);
        current = aliases.length
          ? { alias: aliases[0], aliases: aliases.slice(1), hostname: null, user: null }
          : null;
        if (current) hosts.push(current);
      } else if (k === "include" && depth < 16) {
        for (const w of words) {
          const p = w.startsWith("~/") ? join(home, w.slice(2)) : resolve(base, w);
          if (!/[?*\[]/.test(p)) {
            await parse(p, depth + 1);
            continue;
          }
          // Do not recursively glob the whole filesystem on broad Include values.
          if (p.includes("**")) continue;
          try {
            let count = 0;
            for await (const match of glob(p)) {
              if (++count > 128) break;
              await parse(resolve(match), depth + 1);
            }
          } catch {}
        }
      } else if (current && words[0] && (k === "hostname" || k === "user")) current[k] = words[0];
    }
  }
  await parse(join(base, "config"), 0);
  return hosts;
}
