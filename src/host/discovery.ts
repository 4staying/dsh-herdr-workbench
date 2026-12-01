import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { glob, readFile, realpath, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { versionCompare } from "../model/version.ts";
export { versionCompare };
import { promisify } from "node:util";
const exec = promisify(execFile);
const HC_VERSION_RE = /^hc (\d+\.\d+\.\d+(?:[-+].*)?)$/;
export type CoreCandidateSource = "configured" | "path" | "usual" | "login";
export type CoreCandidateOrigin =
  | "configured"
  | "homebrew"
  | "app-bundle"
  | "local-bin"
  | "cargo"
  | "mise"
  | "nix"
  | "system"
  | "custom";
export interface CoreCandidate {
  path: string;
  resolvedPath: string;
  version: string;
  source: CoreCandidateSource;
  origin: CoreCandidateOrigin;
  aliases: string[];
}
export interface CandidateDiscoveryResult {
  candidates: CoreCandidate[];
  configuredError: string | null;
}
interface Discovery {
  home: string;
  path: string;
  platform: NodeJS.Platform;
  configured?: string;
  version: (file: string) => Promise<string | null>;
  loginPath: () => Promise<string | null>;
  realpath?: (file: string) => Promise<string>;
  localAppData?: string;
}
function usualDirs(d: Pick<Discovery, "home" | "platform" | "localAppData">): string[] {
  return d.platform === "win32"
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
}
function inferOrigin(
  p: string,
  resolved: string,
  source: CoreCandidateSource,
  home: string,
): CoreCandidateOrigin {
  if (source === "configured") return "configured";
  const norm = (s: string) => s.replace(/\\/g, "/");
  const a = norm(resolved),
    b = norm(p),
    h = norm(home).replace(/\/+$/, "");
  if (
    a.includes("/Cellar/") ||
    a.includes("/opt/homebrew/") ||
    b.startsWith("/opt/homebrew/") ||
    a.includes("/homebrew/")
  )
    return "homebrew";
  if (
    a.includes("/Contents/MacOS/herdr-core") ||
    a.includes("Herdr Core.app/") ||
    a.includes("/.local/share/herdr-core/") ||
    b.includes("/.local/share/herdr-core/")
  )
    return "app-bundle";
  if (a.includes("/.cargo/bin/") || b.includes("/.cargo/bin/")) return "cargo";
  if (a.includes("/mise/") || b.includes("/mise/")) return "mise";
  if (
    a.includes("/nix/store/") ||
    a.includes("/.nix-profile/") ||
    b.includes("/.nix-profile/") ||
    b.startsWith("/run/current-system/")
  )
    return "nix";
  if (
    (h && (b.startsWith(h + "/.local/bin/") || a.startsWith(h + "/.local/bin/"))) ||
    a.includes("/Programs/herdr-core/") ||
    b.includes("/Programs/herdr-core/")
  )
    return "local-bin";
  if (b.startsWith("/usr/local/bin/") || b.startsWith("/usr/bin/")) return "system";
  return "custom";
}
export function shortenHome(p: string, home = homedir()): string {
  const cleanHome = home.replace(/[/\\]+$/, "");
  if (!cleanHome) return p;
  if (p === cleanHome) return "~";
  if (p.startsWith(cleanHome + "/") || p.startsWith(cleanHome + "\\"))
    return "~" + p.slice(cleanHome.length);
  return p;
}
/** Both probe functions are injectable. Never run login shells or real binaries in fixture tests. */
export async function listBinaries(d: Discovery): Promise<CandidateDiscoveryResult> {
  const dir = (p: string) => (p.startsWith("~/") ? join(d.home, p.slice(2)) : p);
  const visitedPaths = new Set<string>();
  const resolvedOutcomes = new Map<string, CoreCandidate | null>();
  const found: CoreCandidate[] = [];
  let configuredError: string | null = null;
  const resolveReal = async (p: string) => {
    try {
      return d.realpath ? await d.realpath(p) : p;
    } catch {
      return p;
    }
  };
  const scanBatch = async (
    items: Array<{ path: string; source: CoreCandidateSource }>,
  ): Promise<boolean[]> => {
    const unique: Array<{ path: string; source: CoreCandidateSource }> = [];
    for (const item of items) {
      if (!isAbsolute(item.path) || visitedPaths.has(item.path)) continue;
      visitedPaths.add(item.path);
      unique.push(item);
    }
    if (!unique.length) return [];
    const resolvedList = await Promise.all(unique.map((u) => resolveReal(u.path)));
    const pendingByResolved = new Map<
      string,
      { path: string; resolved: string; source: CoreCandidateSource; aliases: string[] }
    >();
    const toProbe: Array<{
      path: string;
      resolved: string;
      source: CoreCandidateSource;
      aliases: string[];
    }> = [];
    for (let i = 0; i < unique.length; i++) {
      const item = unique[i]!;
      const resolved = resolvedList[i]!;
      if (resolvedOutcomes.has(resolved)) {
        const existing = resolvedOutcomes.get(resolved);
        if (existing && item.path !== existing.path && !existing.aliases.includes(item.path))
          existing.aliases.push(item.path);
        continue;
      }
      const queued = pendingByResolved.get(resolved);
      if (queued) {
        if (item.path !== queued.path && !queued.aliases.includes(item.path))
          queued.aliases.push(item.path);
        continue;
      }
      const entry = { path: item.path, resolved, source: item.source, aliases: [] };
      pendingByResolved.set(resolved, entry);
      toProbe.push(entry);
    }
    const rawVersions = await Promise.all(toProbe.map((entry) => d.version(entry.path)));
    const matched: boolean[] = [];
    for (let i = 0; i < toProbe.length; i++) {
      const entry = toProbe[i]!;
      const raw = rawVersions[i];
      const match = typeof raw === "string" ? HC_VERSION_RE.exec(raw.trim()) : null;
      if (!match) {
        resolvedOutcomes.set(entry.resolved, null);
        matched.push(false);
        continue;
      }
      const candidate: CoreCandidate = {
        path: entry.path,
        resolvedPath: entry.resolved,
        version: match[1]!,
        source: entry.source,
        origin: inferOrigin(entry.path, entry.resolved, entry.source, d.home),
        aliases: entry.aliases,
      };
      resolvedOutcomes.set(entry.resolved, candidate);
      found.push(candidate);
      matched.push(true);
    }
    return matched;
  };
  const win = d.platform === "win32",
    sep = win ? ";" : ":";
  const usual = usualDirs(d);
  const defaultNames = win ? ["herdr-core.exe", "hc.exe"] : ["herdr-core", "hc"];
  const configuredAbsolute = Boolean(d.configured && isAbsolute(dir(d.configured)));
  const loginPromise = win ? Promise.resolve<string | null>(null) : d.loginPath();
  if (configuredAbsolute && d.configured) {
    const p = dir(d.configured);
    const [ok] = await scanBatch([{ path: p, source: "configured" }]);
    if (!ok)
      configuredError = "Configured herdr-core path is missing or does not report an hc version";
  }
  const names =
    d.configured && !configuredAbsolute
      ? [d.configured, ...defaultNames.filter((n) => n !== d.configured)]
      : defaultNames;
  const collect = (places: string[], source: CoreCandidateSource) => {
    const out: Array<{ path: string; source: CoreCandidateSource }> = [];
    for (const place of places) {
      if (!isAbsolute(place)) continue;
      for (const name of names) {
        const p = join(place, name);
        const effSource =
          d.configured && !configuredAbsolute && name === d.configured ? "configured" : source;
        out.push({ path: p, source: effSource });
      }
    }
    return out;
  };
  await scanBatch([...collect(d.path.split(sep), "path"), ...collect(usual, "usual")]);
  if (!win) {
    const login = (await loginPromise) ?? "";
    if (login) await scanBatch(collect(login.split(sep), "login"));
  }
  return { candidates: found, configuredError };
}
/** Both probe functions are injectable. Never run login shells or real binaries in fixture tests. */
export async function selectBinary(d: Discovery): Promise<string> {
  const dir = (p: string) => (p.startsWith("~/") ? join(d.home, p.slice(2)) : p);
  const candidates = new Set<string>();
  const tryFile = async (p: string) => {
    if (!isAbsolute(p) || candidates.has(p)) return false;
    candidates.add(p);
    const v = await d.version(p);
    return typeof v === "string" && HC_VERSION_RE.test(v.trim());
  };
  const win = d.platform === "win32",
    sep = win ? ";" : ":";
  const usual = usualDirs(d);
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
const LOGIN_PATH_TTL_MS = 300_000;
const LOGIN_PATH_MISS_TTL_MS = 30_000;
let cachedLoginPath: { value: string | null; at: number } | null = null;
let loginPathInFlight: Promise<string | null> | null = null;

function liveDiscovery(
  configured: string | undefined,
  signal: AbortSignal,
  refresh = false,
): Discovery {
  const run = async (exe: string, args: string[], timeout = 3000) => {
    const work = exec(exe, args, {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 65536,
      signal,
    });
    work.child.stdin?.end();
    return (await work).stdout;
  };
  return {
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
    async realpath(p) {
      signal.throwIfAborted();
      return realpath(p);
    },
    async loginPath() {
      signal.throwIfAborted();
      if (
        !refresh &&
        cachedLoginPath &&
        Date.now() - cachedLoginPath.at <
          (cachedLoginPath.value ? LOGIN_PATH_TTL_MS : LOGIN_PATH_MISS_TTL_MS)
      )
        return cachedLoginPath.value;
      if (!refresh && loginPathInFlight) return loginPathInFlight;
      const pending = (async () => {
        try {
          const v = await run(
            process.env.SHELL || "/bin/sh",
            ["-lc", `printf 'herdr-path[%s]herdr-path' "$PATH"`],
            2000,
          );
          const path = /herdr-path\[([^\n]*)\]herdr-path/.exec(v)?.[1];
          const value =
            path && path !== "$PATH" && path.split(delimiter).some(isAbsolute) ? path : null;
          cachedLoginPath = { value, at: Date.now() };
          return value;
        } catch {
          return cachedLoginPath?.value ?? null;
        }
      })();
      let tracked: Promise<string | null> | undefined;
      tracked = pending.finally(() => {
        if (loginPathInFlight === tracked) loginPathInFlight = null;
      });
      loginPathInFlight = tracked;
      return tracked;
    },
  };
}
export async function discover(configured: string | undefined, signal: AbortSignal) {
  return selectBinary(liveDiscovery(configured, signal));
}
export async function discoverCandidates(
  configured: string | undefined,
  signal: AbortSignal,
  refresh = false,
) {
  return listBinaries(liveDiscovery(configured, signal, refresh));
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
