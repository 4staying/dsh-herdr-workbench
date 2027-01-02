import { execFile, spawn } from "node:child_process";
import { mkdtemp, writeFile, unlink, rmdir, readFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { promisify } from "node:util";
import {
  Wire,
  CoreError,
  dimensions,
  numeric,
  object,
  untilAbort,
  type Attachment,
  type Fields,
  type WireProcess,
} from "./wire.ts";
import { EventState, type Snapshot } from "./events.ts";
import { agentProbe, launchArgv, winLaunch, winProbe, psWord } from "./launch.ts";
import {
  discover,
  discoverCandidates,
  shortenHome,
  sshCandidates,
  versionCompare,
  type CandidateDiscoveryResult,
  type CoreCandidate,
} from "./discovery.ts";
import { knownAgents, mergePrograms } from "./programs.ts";
export type { Attachment, Fields, WireProcess, StreamItem } from "./wire.ts";
export type { Snapshot } from "./events.ts";
export type {
  CandidateDiscoveryResult,
  CoreCandidate,
  CoreCandidateOrigin,
  CoreCandidateSource,
} from "./discovery.ts";
export { CoreError } from "./wire.ts";
export type { CoreCandidatesPayload } from "../protocol/types.ts";
import type { CoreCandidatesPayload } from "../protocol/types.ts";

export interface HostOptions {
  /** Host configuration only; never accept the program path via a browser operation. */
  hcPath?: string;
  connect?: () => WireProcess;
  cli?: (
    args: string[],
    signal: AbortSignal,
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
  timeoutMs?: number;
  /** Initial scrollback lines requested on terminal.attach (default 2000). */
  attachHistory?: number;
  /** How long to keep an idle `hc connect` child warm after its last viewer detaches. */
  idleMs?: number;
  latestRelease?: (signal: AbortSignal) => Promise<{ version: string; generation: number }>;
  discoverCandidates?: (
    configured: string | undefined,
    signal: AbortSignal,
  ) => Promise<CandidateDiscoveryResult>;
  sshHome?: string; // Host/test fixture only; not a Remote input.
  herdrHome?: string; // Where programs.json lives; Host/test fixture only.
}
export type Launch = {
  machine?: string;
  cwd?: string;
  argv?: string[];
  task?: string;
  space?: string;
  tab?: string;
  size?: { cols: number; rows: number };
  display?: Fields;
  follow?: boolean;
};
export type AttachOptions = { terminal: string; cols: number; rows: number; display?: Fields };
const exec = promisify(execFile);
const controls = /[\u0000-\u001f\u007f-\u009f]/u;
function name(s: unknown, what = "machine"): string {
  if (
    typeof s !== "string" ||
    !s.trim() ||
    s !== s.trim() ||
    s.startsWith("-") ||
    controls.test(s) ||
    s.length > 255 ||
    s.includes("/")
  )
    throw new Error(`Invalid ${what}`);
  return s;
}
function address(s: string) {
  const p = typeof s === "string" ? s.split("/") : [];
  if (p.length === 2) name(p[0]);
  const id = p.at(-1) ?? "";
  if (p.length > 2 || id.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))
    throw new Error("Invalid terminal address");
  return s;
}
function targetSpec(s: unknown, what = "SSH target"): string {
  if (
    typeof s !== "string" ||
    !s.trim() ||
    s !== s.trim() ||
    s.startsWith("-") ||
    controls.test(s) ||
    /\s/.test(s) ||
    s.length > 255
  )
    throw new Error(`Invalid ${what}`);
  return s;
}
function argument(s: unknown, max = 65536): string {
  if (typeof s !== "string" || s.includes("\0") || s.length > max)
    throw new Error("Invalid argument");
  return s;
}
function quoteHint(s: string) {
  return /^[\w@%+=:,.-]+$/.test(s)
    ? s
    : process.platform === "win32"
      ? psWord(s)
      : `'${s.replace(/'/g, "'\\''")}'`;
}
function documentReply(v: unknown) {
  if (!object(v) || !numeric(v.version) || !Object.hasOwn(v, "value"))
    throw new Error("Unreadable layout document version/value");
  return { version: v.version, value: v.value as unknown };
}
function parse(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}
function defaultConnect(exe: string): WireProcess {
  const child = spawn(exe, ["connect"], {
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    onError: (fn) => child.once("error", fn),
    stop: () => {
      child.stdin.end();
      if (child.exitCode === null && !child.killed) child.kill();
    },
  };
}
async function defaultCli(exe: string, args: string[], signal: AbortSignal) {
  try {
    const work = exec(exe, args, {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 8 * 1024 * 1024,
      signal,
    });
    work.child.stdin?.end();
    const { stdout, stderr } = await work;
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: unknown; stdout?: string; stderr?: string };
    if (typeof err.code !== "number") throw e;
    return { code: err.code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

/** Lazily shares exactly one hc connect child. No discovery, command or subscription runs on import/construction. */
export class HerdrHost {
  private options: HostOptions;
  private shutdown = new AbortController();
  private current?: Wire;
  private users = 0;
  private idle?: ReturnType<typeof setTimeout>;
  private knownMachines: Fields[] = [];
  private listingMachines?: Promise<{ machines: Fields[] }>;
  private probes = new Map<string, { at: number; commands: string; found: string[] }>();
  private probingAgents = new Map<string, Promise<string[]>>();
  constructor(options: HostOptions = {}) {
    this.options = options;
  }
  private binary?: Promise<string>;
  private selectedBinary?: string;
  private discoveredCandidates?: CoreCandidate[];
  private configuredCandidateError: string | null = null;
  private discoveredAt = 0;
  private discovering?: Promise<CandidateDiscoveryResult>;
  private born = new Map<string, number>();
  private diagnostics = new Map<string, Promise<string | null>>();
  private async decorate(frame: Snapshot, wire: Wire): Promise<Snapshot> {
    const now = Date.now();
    for (const [addr, at] of this.born)
      if (now - at > 30000) {
        this.born.delete(addr);
        this.diagnostics.delete(addr);
      }
    const errors: { terminal: string; message: string }[] = [];
    // This optional diagnostic must never block reconciliation when the address predates this client.
    for (const terminal of frame.exited ?? []) {
      if (!this.born.has(terminal)) continue;
      const pending =
        this.diagnostics.get(terminal) ?? this.launchFailure(terminal, wire).catch(() => null);
      this.diagnostics.set(terminal, pending);
      const message = await pending;
      if (message) errors.push({ terminal, message });
    }
    if (errors.length) frame.launchErrors = errors;
    return frame;
  }
  private async launchFailure(terminal: string, wire: Wire) {
    const r = await wire.call("terminal.get", { terminal }),
      elapsed = r?.finished_ms - r?.created_ms;
    if (
      !numeric(r?.created_ms) ||
      !numeric(r?.finished_ms) ||
      r.reason !== "exited" ||
      !Number.isSafeInteger(r.exit_code) ||
      r.exit_code === 0 ||
      elapsed < 0 ||
      elapsed > 2000
    )
      return null;
    const v = await wire.call("terminal.read", { terminal, lines: 5 }).catch(() => null);
    const tail =
      typeof v?.text === "string"
        ? v.text
            .split(/\r?\n/)
            .filter((s: string) => s.trim())
            .slice(-5)
            .join("\n")
            .slice(-4096)
        : "";
    return `Exit code ${r.exit_code}${tail ? "\n" + tail : ""}`;
  }
  private repairCache = new Map<string, Fields>();
  private repairs = new Set<string>();
  private executable() {
    if (this.selectedBinary) return Promise.resolve(this.selectedBinary);
    if (this.discoveredCandidates?.length)
      return (this.binary ??= Promise.resolve(this.discoveredCandidates[0]!.path));
    return (this.binary ??= discover(this.options.hcPath, this.shutdown.signal).catch((e) => {
      this.binary = undefined;
      throw e;
    }));
  }
  async coreCandidates(refresh = false): Promise<CoreCandidatesPayload> {
    this.shutdown.signal.throwIfAborted();
    const session = process.env.HC_SESSION?.trim() || null;
    const configuredPath = this.options.hcPath ? shortenHome(this.options.hcPath) : null;
    if (this.options.connect && !this.options.discoverCandidates) {
      return {
        candidates: [],
        selectedPath: null,
        session,
        configuredPath,
        configuredError: null,
        hostname: hostname(),
      };
    }
    const stale = !this.discoveredCandidates || Date.now() - this.discoveredAt > 300_000;
    if (refresh || stale) {
      const scan =
        !refresh && this.discovering
          ? this.discovering
          : (this.discovering = (
              this.options.discoverCandidates
                ? this.options.discoverCandidates(this.options.hcPath, this.shutdown.signal)
                : discoverCandidates(this.options.hcPath, this.shutdown.signal, refresh)
            ).finally(() => {
              if (this.discovering === scan) this.discovering = undefined;
            }));
      const result = await scan;
      this.discoveredCandidates = result.candidates;
      this.configuredCandidateError = result.configuredError;
      this.discoveredAt = Date.now();
      if (this.users === 0) {
        if (this.selectedBinary && !result.candidates.some((c) => c.path === this.selectedBinary)) {
          this.selectedBinary = undefined;
          this.binary = undefined;
        } else if (refresh && !this.selectedBinary) {
          this.binary = undefined;
        }
      }
    }
    const list = this.discoveredCandidates ?? [];
    const selectedPath =
      this.selectedBinary && list.some((c) => c.path === this.selectedBinary)
        ? this.selectedBinary
        : (list[0]?.path ?? null);
    return {
      candidates: list.map((c) => ({
        ...c,
        displayPath: shortenHome(c.path),
        resolvedDisplayPath: c.resolvedPath !== c.path ? shortenHome(c.resolvedPath) : null,
        selected: c.path === selectedPath,
      })),
      selectedPath,
      session,
      configuredPath,
      configuredError: this.configuredCandidateError,
      hostname: hostname(),
    };
  }
  async selectCore(path: string): Promise<CoreCandidatesPayload> {
    this.shutdown.signal.throwIfAborted();
    argument(path, 4096);
    if (this.users > 0)
      throw new Error("Disconnect from the active core before switching local binaries");
    clearTimeout(this.idle);
    this.current?.close();
    this.current = undefined;
    if (!this.discoveredCandidates) await this.coreCandidates(false);
    const match = this.discoveredCandidates?.find((c) => c.path === path);
    if (!match)
      throw new Error("Requested binary is not among verified local herdr-core candidates");
    this.selectedBinary = match.path;
    this.binary = Promise.resolve(match.path);
    return this.coreCandidates(false);
  }
  private async lease() {
    this.shutdown.signal.throwIfAborted();
    clearTimeout(this.idle);
    const exe = this.options.connect ? "" : await this.executable();
    this.shutdown.signal.throwIfAborted();
    if (!this.current || this.current.dead)
      this.current = new Wire(
        this.options.connect?.() ?? defaultConnect(exe),
        this.options.timeoutMs,
      );
    this.users++;
    let held = true;
    return {
      wire: this.current,
      release: () => {
        if (!held) return;
        held = false;
        if (--this.users === 0 && !this.shutdown.signal.aborted) {
          this.idle = setTimeout(() => {
            if (this.users === 0) {
              this.current?.close();
              this.current = undefined;
            }
          }, this.options.idleMs ?? 50);
          this.idle.unref?.();
        }
      },
    };
  }
  private async withWire<T>(fn: (wire: Wire) => Promise<T>): Promise<T> {
    const { wire, release } = await this.lease();
    try {
      await wire.ready;
      return await fn(wire);
    } finally {
      release();
    }
  }
  private rpc(method: string, params: Fields) {
    return this.withWire((w) => w.call(method, params));
  }
  hello() {
    return this.withWire((w) => w.ready);
  }
  async *watch(signal: AbortSignal): AsyncGenerator<Snapshot> {
    signal.throwIfAborted();
    const { wire, release } = await this.lease();
    signal.addEventListener("abort", release, { once: true });
    try {
      const hello = await untilAbort(wire.ready, signal);
      let resync = true;
      while (!signal.aborted) {
        const sub = await wire.stream("events.subscribe", {}, signal);
        try {
          const state = new EventState(sub.result);
          // A replacement baseline may follow a gap, so the machine list can
          // have moved even when this subscription carries no machine event.
          const baseline = state.snapshot(true, hello, this.knownMachines);
          if (resync) baseline.machines = true;
          resync = false;
          yield await untilAbort(this.decorate(baseline, wire), signal);
          let gap = false;
          for await (const item of sub.output) {
            if (signal.aborted) return;
            if (item.kind !== "data")
              throw new Error(
                item.kind === "lost" ? "Lost the core connection" : "Event subscription ended",
              );
            const pushed = state.push(item.bytes);
            if (pushed.gap) {
              gap = true;
              break;
            }
            if (pushed.changed)
              yield await untilAbort(
                this.decorate(state.snapshot(pushed.docs, hello, this.knownMachines), wire),
                signal,
              );
          }
          if (!gap) return;
          resync = true;
        } finally {
          sub.detach();
        }
      }
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  }
  async attach(options: AttachOptions, signal: AbortSignal): Promise<Attachment> {
    const { terminal, cols, rows, display = {} } = options;
    address(terminal);
    dimensions(cols, rows);
    signal.throwIfAborted();
    const { wire, release } = await this.lease();
    try {
      await untilAbort(wire.ready, signal);
      const viewer = await wire.stream(
        "terminal.attach",
        {
          terminal,
          cols,
          rows,
          history:
            Number.isInteger(this.options.attachHistory) && (this.options.attachHistory ?? 0) >= 0
              ? this.options.attachHistory!
              : 2000,
          display,
        },
        signal,
      );
      const detach = () => {
        try {
          viewer.detach();
        } finally {
          release();
          signal.removeEventListener("abort", detach);
        }
      };
      signal.addEventListener("abort", detach, { once: true });
      void viewer.ended.then(() => {
        release();
        signal.removeEventListener("abort", detach);
      });
      if (signal.aborted) {
        detach();
        throw signal.reason;
      }
      return {
        ...viewer,
        detach,
        output: (async function* () {
          try {
            for await (const item of viewer.output) {
              if (item.kind !== "data") release();
              yield item;
            }
          } finally {
            detach();
          }
        })(),
      };
    } catch (e) {
      release();
      throw e;
    }
  }
  async docGet(machine: string) {
    return documentReply(
      await this.rpc("doc.get", { name: "herdr-app", on: machine ? name(machine) : null }),
    );
  }
  async docSet(machine: string, version: number, value: unknown) {
    if (!numeric(version) || !object(value)) throw new Error("Invalid layout document/version");
    const on = machine ? name(machine) : null;
    try {
      const v = await this.rpc("doc.set", { name: "herdr-app", on, version, value });
      if (!numeric(v?.version)) throw new Error("Layout write returned no version");
      return { version: v.version, value, conflict: false };
    } catch (e) {
      if (e instanceof CoreError && e.kind === "conflict")
        return { ...(await this.docGet(machine)), conflict: true };
      throw e;
    }
  }
  label(terminal: string, labels: Record<string, string>) {
    if (
      !object(labels) ||
      !Object.keys(labels).length ||
      Object.entries(labels).some(
        ([k, v]) =>
          !/^herdr\.(space|tab|pinned|seen|right-click)$/.test(k) ||
          typeof v !== "string" ||
          controls.test(v) ||
          v.length > 512,
      )
    )
      throw new Error("Invalid Herdr label patch");
    return this.rpc("terminal.label", { terminal: address(terminal), labels });
  }
  getTerminal(terminal: string) {
    return this.rpc("terminal.get", { terminal: address(terminal) });
  }
  keep(terminal: string, keep: boolean) {
    if (typeof keep !== "boolean") throw new Error("Invalid keep state");
    return this.rpc("terminal.keep", { terminal: address(terminal), keep });
  }
  async kill(terminal: string, mode: "close" | "explicit" = "close", placed: string[] = []) {
    address(terminal);
    if (mode !== "close" && mode !== "explicit") throw new Error("Invalid kill scope");
    const hello = await this.hello(),
      which = (a: string) => (a.includes("/") ? a.split("/")[0] : "");
    // Use each terminal's own core's version, not the version of its forwarding core.
    const legacy = (v: unknown) => {
      const match = typeof v === "string" && /^(?:hc )?0\.1\.(\d+)(?:[-+].*)?$/.exec(v.trim());
      return !!match && Number(match[1]) < 13;
    };
    if (which(terminal) || mode === "explicit" || legacy(hello.version)) await this.machines();
    const walk = (a: string) => {
      if (mode === "explicit") return true;
      const m = which(a);
      return legacy(m ? this.knownMachines.find((k) => k.name === m)?.version : hello.version);
    };
    const targets = new Set([terminal]);
    if (walk(terminal)) {
      const cancel = new AbortController(),
        it = this.watch(cancel.signal);
      let live: Fields[];
      try {
        const first = await it.next();
        if (first.done) throw new Error("No terminal baseline for kill");
        live = first.value.terminals;
      } finally {
        cancel.abort();
        await it.return(undefined);
      }
      const protect = new Set(placed);
      for (const parent of targets) {
        for (const rec of live) {
          if (
            rec.parent === parent &&
            walk(rec.address) &&
            !protect.has(rec.address) &&
            !rec.labels?.["herdr.space"]
          )
            targets.add(address(rec.address));
        }
      }
    }
    const failures: Error[] = [];
    for (const target of targets) {
      try {
        await this.rpc("terminal.kill", { terminal: target });
      } catch (e) {
        if (
          (mode === "close" || target !== terminal) &&
          e instanceof CoreError &&
          (e.kind === "finished" || e.kind === "not_found")
        )
          continue;
        failures.push(new Error(`${target}: ${e instanceof Error ? e.message : String(e)}`));
      }
    }
    if (failures.length)
      throw new AggregateError(failures, failures.map((e) => e.message).join("; "));
    return { terminals: [...targets] };
  }
  async run(o: Launch): Promise<string> {
    const on = o.machine ? name(o.machine) : null;
    const words = (o.argv ?? []).map((s) => argument(s));
    if (words.length > 128 || words[0] === "") throw new Error("Invalid agent argv");
    const task = o.task === undefined ? "" : argument(o.task).trim();
    if (words.length && task) words.push(task);
    const argv = launchArgv(words, !!on),
      labels: Fields = { "herdr.seen": "0" };
    for (const key of ["space", "tab"] as const) {
      const id = o[key];
      if (id !== undefined) {
        argument(id, 512);
        labels[`herdr.${key}`] = on && id.startsWith(on + "/") ? id.slice(on.length + 1) : id;
      }
    }
    if (o.size) dimensions(o.size.cols, o.size.rows);
    const params = {
      argv,
      env: { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "herdr" },
      labels,
      on,
      keep: true,
      display: o.display ?? {},
      ...(o.size ? { size: o.size } : {}),
    };
    const start = async (cwd: string | null) => {
      try {
        return await this.rpc("terminal.run", { ...params, cwd });
      } catch (e) {
        if (on && argv[0] === "sh" && e instanceof CoreError && e.message.includes("not found"))
          return this.rpc("terminal.run", { ...params, cwd, argv: winLaunch(words, true) });
        throw e;
      }
    };
    let r: Fields;
    const cwd = o.cwd ? argument(o.cwd) : null;
    try {
      r = await start(cwd);
    } catch (e) {
      if (
        o.follow &&
        cwd &&
        e instanceof CoreError &&
        e.kind === "spawn_failed" &&
        !e.message.includes("the holder did not answer")
      )
        r = await start(on ? null : homedir());
      else throw e;
    }
    if (typeof r?.address !== "string") throw new Error("terminal.run returned no address");
    const addr = address(r.address);
    this.born.delete(addr);
    this.born.set(addr, Date.now());
    this.diagnostics.delete(addr);
    if (this.born.size > 512) {
      const oldest = this.born.keys().next().value!;
      this.born.delete(oldest);
      this.diagnostics.delete(oldest);
    }
    return addr;
  }
  private async cli(args: string[]): Promise<any> {
    this.shutdown.signal.throwIfAborted();
    const r = await (this.options.cli?.(args, this.shutdown.signal) ??
      defaultCli(await this.executable(), args, this.shutdown.signal));
    const v = parse(r.stdout) ?? parse(r.stderr);
    if (r.code || v?.error)
      throw new CoreError(
        "hc " + args.slice(0, args[0] === "machine" ? 2 : 1).join(" "),
        v?.error ?? { message: (r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 4096) },
      );
    return v ?? { message: r.stdout.trim() };
  }
  async machines(): Promise<{ machines: Fields[] }> {
    if (this.listingMachines) return this.listingMachines;
    const pending = (async () => {
      const v = await this.cli(["machine", "ls", "--json"]);
      if (!Array.isArray(v.machines)) throw new Error("Invalid hc machine list");
      this.knownMachines = v.machines.filter((m: unknown) => object(m) && !m.temporary);
      const rows = this.knownMachines.map((m) => ({
        ...m,
        ...(m.state === "needs_login" && typeof m.name === "string"
          ? { loginCommand: `hc machine login ${quoteHint(m.name)}` }
          : {}),
        canRepair: this.identityChanged(m),
      }));
      for (const [name, m] of this.repairCache)
        if (!this.knownMachines.some((v) => v.name === name)) rows.push({ ...m, canRepair: true });
      return { machines: rows };
    })();
    let tracked: Promise<{ machines: Fields[] }> | undefined;
    tracked = pending.finally(() => {
      if (this.listingMachines === tracked) this.listingMachines = undefined;
    });
    this.listingMachines = tracked;
    return tracked;
  }
  async machineAdd(target: string) {
    targetSpec(target, "SSH target");
    try {
      return await this.cli(["machine", "add", target, "--json"]);
    } catch (e) {
      if (
        e instanceof CoreError &&
        ([
          "hc_missing",
          "incompatible",
          "login_needed",
          "needs_login",
          "auth_failed",
          "host_key",
        ].includes(e.kind ?? "") ||
          /password|passphrase|host key|permission denied|login/i.test(e.message))
      )
        throw new CoreError("machine add", {
          kind: e.kind,
          message: e.message,
          hint: `Run hc machine add ${quoteHint(target)} in a terminal`,
        });
      throw e;
    }
  }
  machineRename(machine: string, newName: string) {
    return this.cli(["machine", "rename", name(machine), name(newName)]);
  }
  machineRemove(machine: string) {
    return this.cli(["machine", "rm", name(machine)]);
  }
  machineUpdate(machine: string) {
    return this.cli(["machine", "update", name(machine)]);
  }
  private identityChanged(m: Fields) {
    return (
      m.state === "unreachable" &&
      typeof m.why === "string" &&
      /^a different core answers there \("[^"\n]+"\)$/.test(m.why)
    );
  }
  async machineRepair(machine: string) {
    name(machine);
    if (this.repairs.has(machine)) throw new Error("Machine repair already in progress");
    this.repairs.add(machine);
    try {
      await this.machines();
      const existing = this.knownMachines.find((m) => m.name === machine),
        m = existing ?? this.repairCache.get(machine);
      if (!m || !this.identityChanged(m))
        throw new Error("Machine identity mismatch not confirmed");
      const args = [
        "machine",
        "add",
        ...(m.via ? ["--via"] : []),
        targetSpec(m.target, "saved target"),
        "--name",
        machine,
      ];
      if (m.session) args.push("--session", name(m.session, "session"));
      if (existing) {
        await this.cli(["machine", "rm", machine, "--json"]);
        this.repairCache.set(machine, m);
      }
      const r = await this.cli([...args, "--json"]);
      this.repairCache.delete(machine);
      return r;
    } finally {
      this.repairs.delete(machine);
    }
  }
  /** The launcher catalog: shipped programs.json merged with the person's
   * file at ~/.config/herdr-app. Read errors are reported, never fatal. */
  async programs() {
    this.shutdown.signal.throwIfAborted();
    const home =
      this.options.herdrHome ??
      process.env.HERDR_APP_HOME ??
      join(homedir(), ".config", "herdr-app");
    let raw: unknown,
      error: string | null = null;
    try {
      const text = await readFile(join(home, "programs.json"), "utf8");
      if (text.length > 1024 * 1024) throw new Error("programs.json is larger than 1 MiB");
      raw = JSON.parse(text);
    } catch (e) {
      if ((e as { code?: string })?.code !== "ENOENT")
        error = e instanceof Error ? e.message : String(e);
    }
    const table = mergePrograms(raw);
    return {
      agents: knownAgents(table),
      programs: table.programs,
      shells: table.shells,
      interpreters: table.interpreters,
      source: raw ? "user" : "shipped",
      error,
    };
  }
  sshHosts() {
    this.shutdown.signal.throwIfAborted();
    return sshCandidates(this.options.sshHome);
  }
  async coreStatus() {
    const s = await this.rpc("server.status", {});
    if (typeof s?.version !== "string") throw new Error("Missing core version in server.status");
    return {
      version: s.version.replace(/^hc /, ""),
      managed: typeof s.installed_by === "string" ? s.installed_by : null,
    };
  }
  async checkCoreUpdate() {
    const status = await this.coreStatus(),
      signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(10000)]);
    let release: unknown;
    if (this.options.latestRelease) release = await this.options.latestRelease(signal);
    else {
      const base = (process.env.HERDR_RELEASES_URL ?? "https://releases.herdr.dev").replace(
        /\/+$/,
        "",
      );
      if (!/^https?:\/\//i.test(base)) throw new Error("Invalid HERDR_RELEASES_URL");
      const r = await fetch(`${base}/core/latest.json`, { signal, redirect: "error" });
      if (!r.ok) throw new Error(`Core release check: HTTP ${r.status}`);
      release = await r.json();
    }
    if (!object(release) || typeof release.version !== "string" || !numeric(release.generation, 1))
      throw new Error("Invalid core release manifest");
    const newer = versionCompare(release.version, status.version) > 0;
    return {
      ...status,
      latest: release.version,
      ready: release.generation === 1 && newer ? release.version : null,
      checked: Date.now(),
    };
  }
  async coreUpdate() {
    const s = await this.coreStatus();
    if (s.managed)
      throw new Error(`Core is managed by ${s.managed}; use that package manager to update it`);
    return this.cli(["update", "--json"]);
  }
  // No public exec or RPC forwarder. The only exec scripts below are built-in, and all targets/arguments are separate argv entries.
  private async probe(machine: string, argv: string[]) {
    const args = [
      "exec",
      "--json",
      ...(machine ? ["--on", name(machine)] : []),
      "--timeout",
      "30",
      "--",
      ...argv,
    ];
    const r = await this.cli(args);
    if (r.timed_out) throw new Error("Herdr probe timed out");
    if (typeof r.stdout !== "string" || r.code !== 0)
      throw new Error(
        `Herdr probe failed (exit ${r.code}): ${Buffer.from(r.stderr ?? "", "base64")
          .toString()
          .slice(0, 2048)}`,
      );
    return Buffer.from(r.stdout, "base64").toString("utf8");
  }
  async installedAgents(machine: string, commands: string[]): Promise<string[]> {
    if (
      !Array.isArray(commands) ||
      commands.length > 128 ||
      commands.some(
        (s) =>
          typeof s !== "string" || !s || s.startsWith("-") || controls.test(s) || s.length > 1024,
      )
    )
      throw new Error("Invalid agent executable names");
    if (!commands.length) return [];
    const cache = this.probes.get(machine),
      key = JSON.stringify(commands);
    if (cache && cache.commands === key && Date.now() - cache.at < 60000) return [...cache.found];
    const inflightKey = `${machine}\0${key}`;
    const existing = this.probingAgents.get(inflightKey);
    if (existing) return existing.then((found) => [...found]);
    const pending = (async () => {
      let out: string;
      try {
        out = await this.probe(machine, agentProbe(commands, !!machine));
      } catch (e) {
        if (
          machine &&
          e instanceof CoreError &&
          /cannot start sh: program not found/i.test(e.message)
        )
          out = await this.probe(machine, winProbe(commands));
        else throw e;
      }
      const lines = out.split(/\r?\n/);
      if (!lines.includes("herdr-check-complete"))
        throw new Error("Installed-agent check did not complete");
      const found = commands.filter((c) => lines.some((l) => l.endsWith(`herdr-has:${c}`)));
      if (this.probes.size > 256) this.probes.clear();
      this.probes.set(machine, { at: Date.now(), commands: key, found });
      return found;
    })();
    let tracked: Promise<string[]> | undefined;
    tracked = pending.finally(() => {
      if (this.probingAgents.get(inflightKey) === tracked) this.probingAgents.delete(inflightKey);
    });
    this.probingAgents.set(inflightKey, tracked);
    return tracked.then((found) => [...found]);
  }
  /** Directory picker only: children of the requested launch directory, never file bytes. Empty and '~' denote home. */
  async folders(machine: string, path: string): Promise<string[]> {
    argument(path, 4096);
    if (controls.test(path)) throw new Error("Invalid folder");
    const script =
      'base=$1; case "$base" in ""|"~") base=$HOME;; "~/"*) base=$HOME/${base#??};; esac; cd -- "$base" || exit 1; n=0; for d in "$PWD"/*; do [ -d "$d" ] || continue; printf "%s\\0" "$d"; n=$((n+1)); [ "$n" -lt 512 ] || break; done; exit 0';
    const ps = () => [
      "powershell.exe",
      "-NoProfile",
      "-Command",
      `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $ErrorActionPreference='Stop'; $d=${psWord(path || "~")}; if($d -eq '~'){ $d=$HOME }; Get-ChildItem -LiteralPath $d -Directory | Select-Object -First 512 | ForEach-Object { [Console]::Write($_.FullName+[char]0) }`,
    ];
    let out: string;
    try {
      out = await this.probe(
        machine,
        !machine && process.platform === "win32" ? ps() : ["sh", "-c", script, "sh", path],
      );
    } catch (e) {
      if (
        machine &&
        e instanceof CoreError &&
        /cannot start sh: program not found/i.test(e.message)
      )
        out = await this.probe(machine, ps());
      else throw e;
    }
    return out
      .split("\0")
      .filter((p) => p && !controls.test(p))
      .slice(0, 512);
  }
  async pasteFile(terminal: string, fileName: string, bytes: Uint8Array): Promise<string> {
    address(terminal);
    this.shutdown.signal.throwIfAborted();
    if (
      typeof fileName !== "string" ||
      !fileName ||
      fileName === "." ||
      fileName === ".." ||
      fileName.length > 200 ||
      controls.test(fileName) ||
      /[\\/:]/.test(fileName) ||
      !(bytes instanceof Uint8Array) ||
      bytes.length > 32 * 1024 * 1024
    )
      throw new Error("Invalid pasted file");
    const dir = await mkdtemp(join(tmpdir(), "dsh-herdr-paste-"));
    const path = resolve(dir, fileName);
    if (dirname(path) !== resolve(dir)) throw new Error("Invalid paste path");
    let retain = false;
    try {
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      if (!terminal.includes("/")) {
        retain = true;
        return path;
      } // The local PTY may use it after the viewer closes.
      const r = await this.cli(["put", "--json", terminal, path]);
      if (typeof r.path !== "string" || !r.path || controls.test(r.path))
        throw new Error("hc put returned no safe path");
      return r.path;
    } finally {
      if (!retain) {
        try {
          await unlink(path);
        } catch {}
        try {
          await rmdir(dir);
        } catch {}
      }
    }
  }
  dispose() {
    this.shutdown.abort(new Error("Herdr host disposed"));
    clearTimeout(this.idle);
    this.current?.close();
    this.current = undefined;
    this.binary = undefined;
    this.selectedBinary = undefined;
    this.discoveredCandidates = undefined;
    this.discovering = undefined;
    this.listingMachines = undefined;
    this.probingAgents.clear();
    this.probes.clear();
    this.configuredCandidateError = null;
    this.discoveredAt = 0;
    this.knownMachines = [];
    this.born.clear();
    this.diagnostics.clear();
    this.repairCache.clear();
    this.repairs.clear();
  }
}
