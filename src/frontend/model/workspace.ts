import type { MethodInput, WorkbenchClient } from "../../protocol/index.ts";
import {
  LayoutStore,
  createScreen,
  reconcileScreen,
  updateScreen,
  terminalPane,
  newTab,
  freshId,
  panes,
  paneById,
  paneForTerminal,
  tabById,
  closePreview,
  adoptLabeled,
  pruneExited,
  keepTerminal,
  parkTerminal,
  afterLayout,
  qualify,
} from "../layout/index.ts";
import type { LayoutDocument, LayoutOp, ScreenState, ScreenAction } from "../layout/index.ts";
import type { SurfaceTerminal } from "../surface/contracts.ts";
export const where = (address: string): [string, string] => {
  const i = address.indexOf("/");
  return i < 0 ? ["", address] : [address.slice(0, i), address.slice(i + 1)];
};
const empty: LayoutDocument = { spaces: [] };
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
export function folderBasename(path?: string | null) {
  if (!path) return "";
  const clean = path.replace(/[/\\]+$/, "");
  if (!clean) return "/";
  return clean.split(/[/\\]/).at(-1) || clean;
}
const pendingSaves = new Map<string, unknown>();
let flushHandle: ReturnType<typeof setTimeout> | undefined;
let flushHooked = false;
function flushSaves() {
  if (flushHandle !== undefined) {
    clearTimeout(flushHandle);
    flushHandle = undefined;
  }
  if (!pendingSaves.size) return;
  for (const [key, value] of pendingSaves) {
    try {
      sessionStorage.setItem("herdr.view." + key, JSON.stringify(value));
    } catch {}
  }
  pendingSaves.clear();
}
function load<T>(key: string, fallback: T) {
  if (pendingSaves.has(key)) return pendingSaves.get(key) as T;
  try {
    return JSON.parse(sessionStorage.getItem("herdr.view." + key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, value: unknown) {
  pendingSaves.set(key, value);
  if (!flushHooked && typeof window !== "undefined") {
    flushHooked = true;
    window.addEventListener("pagehide", flushSaves);
  }
  if (flushHandle === undefined) {
    flushHandle = setTimeout(flushSaves, 0);
    (flushHandle as unknown as { unref?: () => void }).unref?.();
  }
}
export class Workspace {
  api: WorkbenchClient;
  /** Sample the launching window at dispatch time, including the first empty tab. */
  launchView?: (
    kind: "space" | "tab" | "right" | "down",
  ) => Pick<MethodInput<"run">, "display" | "size"> | undefined;
  machine = load("machine", "");
  machines: any[] = [];
  hello: any = null;
  raw: any[] = [];
  terms: SurfaceTerminal[] = [];
  watching = false;
  phase: "off" | "connecting" | "online" | "lost" = "off";
  error = "";
  message = "";
  programLookup = new Map<string, string>();
  cachedAgents: { key: string; name: string; run: string[] }[] | null = null;
  cwdByAddress = new Map<string, string>();
  rawByAddress = new Map<string, any>();
  ownerByAddress = new Map<
    string,
    { pane: string; space: string; tab: string; spaceName: string }
  >();
  spaceNames = new Map<string, string>();
  stores = new Map<string, LayoutStore>();
  docs = new Map<string, LayoutDocument>();
  failures = new Map<string, string>();
  screens = new Map<string, ScreenState>();
  live?: AbortController;
  revision = 0;
  /** Incremented only when layout documents, screen state, active machine, or phase change. */
  layoutRevision = 0;
  private docsVersion = 0;
  private ownersDocsVersion = -1;
  listeners = new Set<() => void>();
  busy = new Set<string>();
  private batchDepth = 0;
  private batchDirty = false;
  constructor(api: WorkbenchClient) {
    this.api = api;
  }
  subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => {
      this.listeners.delete(f);
    };
  };
  snapshot = () => this.revision;
  changed() {
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      return;
    }
    this.revision++;
    for (const f of this.listeners) f();
  }
  batch<T>(fn: () => T): T {
    this.batchDepth++;
    try {
      return fn();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        this.changed();
      }
    }
  }
  report(e: unknown) {
    this.error = reason(e);
    this.changed();
  }
  store(m = this.machine) {
    let s = this.stores.get(m);
    if (!s) {
      s = new LayoutStore({
        get: () => this.api.call("docGet", { machine: m }),
        set: (version, value) =>
          this.api.call("docSet", { machine: m, version, value: value as any }),
      });
      this.stores.set(m, s);
    }
    return s;
  }
  doc(m = this.machine) {
    return this.docs.get(m) ?? empty;
  }
  screen(m = this.machine) {
    let s = this.screens.get(m);
    if (!s) {
      s = reconcileScreen(load("screen." + m, createScreen()), this.doc(m));
      this.screens.set(m, s);
    }
    return s;
  }
  setScreen(m: string, s: ScreenState) {
    this.screens.set(m, s);
    this.layoutRevision++;
    save("screen." + m, s);
  }
  select(m: string) {
    if (this.machine === m) return;
    this.machine = m;
    this.layoutRevision++;
    save("machine", m);
    this.changed();
  }
  view(action: ScreenAction, m = this.machine) {
    const cur = this.screen(m);
    if (action.type === "terminal.peek" && cur.peek === action.terminal) return;
    const doc = this.doc(m);
    if (action.type === "space.select" && cur.active === action.id) {
      if (doc.spaces.some((sp) => sp.id === action.id)) return;
    } else if (action.type === "tab.select") {
      const sp = doc.spaces.find((x) => x.id === cur.active);
      if (
        sp &&
        cur.spaces[sp.id] === action.id &&
        cur.tabs[action.id]?.settled == null &&
        sp.tabs.some((t) => t.id === action.id)
      )
        return;
    } else if (action.type === "pane.focus") {
      const sp = doc.spaces.find((x) => x.id === cur.active);
      const tabId = sp ? cur.spaces[sp.id] : null;
      const tv = tabId ? cur.tabs[tabId] : undefined;
      if (sp && tabId && tv && tv.focused === action.pane && tv.settled == null) {
        const tab = sp.tabs.find((t) => t.id === tabId);
        if (tab && panes(tab.root).some((n) => n.id === action.pane)) return;
      }
    }
    this.setScreen(m, updateScreen(cur, doc, action));
    this.changed();
  }
  accept(m: string, d: LayoutDocument, notify = true) {
    const before = this.docs.get(m);
    this.docs.set(m, d);
    this.docsVersion++;
    this.failures.delete(m);
    this.setScreen(
      m,
      reconcileScreen(before ? this.screen(m) : load("screen." + m, createScreen()), d, before),
    );
    if (notify) {
      this.derive();
      this.changed();
    }
  }
  get selection() {
    return this.selected(this.machine);
  }
  selected(m: string) {
    const d = this.doc(m),
      v = this.screen(m),
      s = d.spaces.find((s) => s.id === v.active),
      t = s?.tabs.find((t) => t.id === v.spaces[s.id]),
      p = t && panes(t.root).find((p) => p.id === v.tabs[t.id]?.focused);
    return { s, t, p, v, d };
  }
  /** Display names from the merged programs table (key and `match` aliases). */
  setPrograms(
    programs: Record<string, { name?: string; match?: string[] }>,
    agents?: { key: string; name: string; run: string[] }[],
  ) {
    const lookup = new Map<string, string>();
    for (const [key, entry] of Object.entries(programs ?? {})) {
      if (!entry || typeof entry !== "object") continue;
      const name = typeof entry.name === "string" && entry.name ? entry.name : key;
      lookup.set(key, name);
      for (const alias of entry.match ?? [])
        if (typeof alias === "string" && alias && !lookup.has(alias)) lookup.set(alias, name);
    }
    this.programLookup = lookup;
    if (Array.isArray(agents) && agents.length) this.cachedAgents = agents;
    this.derive();
    this.changed();
  }
  /** Unified display name for a space: explicit name, else first live terminal cwd basename, else saved folder basename. */
  spaceDisplayName(
    s: { id: string; name?: string; folder?: string; tabs: { root: any }[] },
    m = this.machine,
  ) {
    if (s.name) return s.name;
    const cached = this.spaceNames.get(`${m}\0${s.id}`);
    if (cached !== undefined) return cached;
    return this.computeSpaceDisplayName(s, m);
  }
  private computeSpaceDisplayName(
    s: { id: string; name?: string; folder?: string; tabs: { root: any }[] },
    m: string,
  ) {
    if (s.name) return s.name;
    for (const t of s.tabs) {
      for (const p of panes(t.root)) {
        if (!p.content?.terminal) continue;
        const liveCwd = this.cwd(qualify(p.content.terminal, m));
        if (liveCwd) return folderBasename(liveCwd);
      }
    }
    return folderBasename(s.folder) || "~";
  }
  derive() {
    const cwds = new Map<string, string>();
    const rawMap = new Map<string, any>();
    for (const r of this.raw) {
      rawMap.set(r.address, r);
      const c = r?.foreground?.cwd || r?.reported?.cwd || r?.cwd;
      if (typeof c === "string" && c) cwds.set(r.address, c);
    }
    let cwdsChanged = cwds.size !== this.cwdByAddress.size;
    if (!cwdsChanged) {
      for (const [k, v] of cwds) {
        if (this.cwdByAddress.get(k) !== v) {
          cwdsChanged = true;
          break;
        }
      }
    }
    this.cwdByAddress = cwds;
    this.rawByAddress = rawMap;
    let owners = this.ownerByAddress;
    if (this.ownersDocsVersion !== this.docsVersion || cwdsChanged) {
      owners = new Map<string, { pane: string; space: string; tab: string; spaceName: string }>();
      const spaceNames = new Map<string, string>();
      for (const [m, doc] of this.docs)
        for (const s of doc.spaces) {
          const displayName = this.computeSpaceDisplayName(s, m);
          spaceNames.set(`${m}\0${s.id}`, displayName);
          for (const t of s.tabs)
            for (const p of panes(t.root))
              if (p.content?.terminal)
                owners.set(qualify(p.content.terminal, m), {
                  pane: p.id,
                  space: qualify(s.id, m),
                  tab: qualify(t.id, m),
                  spaceName: displayName,
                });
        }
      this.ownerByAddress = owners;
      this.spaceNames = spaceNames;
      this.ownersDocsVersion = this.docsVersion;
    }
    this.terms = this.raw.map((r) => ({
      ...r,
      status: typeof r.status === "string" ? r.status : r.status?.state,
      title: r.title ?? r.reported?.title,
      program:
        r.program ??
        (() => {
          const key = r.status?.app ?? r.foreground?.process ?? r.report?.app;
          const base = typeof key === "string" ? key.split(/[\\/]/).pop() : undefined;
          return {
            kind: key,
            name:
              (base && this.programLookup.get(base)) ||
              (key && this.programLookup.get(String(key))) ||
              key,
          };
        })(),
      ...owners.get(r.address),
    }));
  }
  generation = 0;
  private machinesLoaded = false;
  private machinesPending = false;
  exportWarmSnapshot() {
    return {
      hello: this.hello,
      machines: this.machines,
      raw: this.raw,
      docs: new Map(this.docs),
      programLookup: new Map(this.programLookup),
      cachedAgents: this.cachedAgents,
    };
  }
  hydrateWarmSnapshot(snap: {
    hello: any;
    machines: any[];
    raw: any[];
    docs: Map<string, LayoutDocument>;
    programLookup: Map<string, string>;
    cachedAgents: { key: string; name: string; run: string[] }[] | null;
  }) {
    this.hello = snap.hello;
    this.machines = snap.machines;
    this.raw = snap.raw;
    this.programLookup = new Map(snap.programLookup);
    this.cachedAgents = snap.cachedAgents;
    for (const [m, doc] of snap.docs) {
      this.accept(m, doc, false);
    }
    this.derive();
  }
  disconnect() {
    flushSaves();
    this.generation++;
    this.machinesLoaded = false;
    this.machinesPending = false;
    this.pendingExits.clear();
    this.failures.clear();
    this.live?.abort();
    this.live = undefined;
    this.phase = "off";
    this.watching = false;
    this.layoutRevision++;
    this.changed();
  }
  private onlineMachines() {
    return [
      "",
      ...this.machines.filter((m) => ["online", "connected"].includes(m.state)).map((m) => m.name),
    ];
  }
  /** Re-read shared layouts after a document event without re-running the
   * machine CLI list; `hc machine ls` is spawned only when that list can move. */
  async refreshDocs(signal = this.live?.signal, notify = true, skipLocal = false) {
    const online = this.onlineMachines();
    for (const m of this.docs.keys()) {
      if (!online.includes(m)) {
        this.docs.delete(m);
        this.docsVersion++;
        this.layoutRevision++;
      }
    }
    const targets = skipLocal ? online.filter((m) => m !== "") : online;
    await Promise.all(
      targets.map(async (m) => {
        try {
          const s = await this.store(m).refresh();
          signal?.throwIfAborted();
          this.accept(m, s.document, false);
        } catch (e) {
          if (signal?.aborted) return;
          this.failures.set(m, reason(e));
        }
      }),
    );
    if (notify) {
      this.derive();
      this.changed();
    }
  }
  async refreshMachines(signal = this.live?.signal, notify = true) {
    // Start refreshing the local layout in parallel with `hc machine ls` so
    // initial connect does not stall local workspace rendering behind CLI/SSH probes.
    const localDoc = this.store("")
      .refresh()
      .then(
        (s) => ({ ok: true as const, s }),
        (e) => ({ ok: false as const, e }),
      );
    const value = await this.api.call("machines", {});
    signal?.throwIfAborted();
    this.machines = value.machines;
    this.machinesLoaded = true;
    const local = await localDoc;
    signal?.throwIfAborted();
    if (local.ok) this.accept("", local.s.document, false);
    else this.failures.set("", reason(local.e));
    await this.refreshDocs(signal, notify, true);
  }
  private scheduleMachinesRefresh(signal: AbortSignal, gen: number) {
    this.machinesPending = true;
    void (async () => {
      try {
        const value = await this.api.call("machines", {});
        if (signal.aborted || gen !== this.generation) return;
        this.machines = value.machines;
        this.machinesLoaded = true;
        this.machinesPending = false;
        const online = this.onlineMachines();
        for (const m of this.docs.keys()) {
          if (!online.includes(m)) {
            this.docs.delete(m);
            this.docsVersion++;
            this.layoutRevision++;
          }
        }
        const missing = online.filter((m) => m !== "" && !this.docs.has(m));
        if (missing.length > 0) {
          await Promise.all(
            missing.map(async (m) => {
              try {
                const s = await this.store(m).refresh();
                signal.throwIfAborted();
                this.accept(m, s.document, false);
              } catch (e) {
                if (signal.aborted) return;
                this.failures.set(m, reason(e));
              }
            }),
          );
        }
        if (signal.aborted || gen !== this.generation) return;
        this.derive();
        this.changed();
        void this.reconcile([], signal, true).catch(() => {});
      } catch (e) {
        if (gen === this.generation) this.machinesPending = false;
        if (signal.aborted || gen !== this.generation) return;
        this.report(e);
      }
    })();
  }
  private async refreshPriorityDocs(signal: AbortSignal) {
    const targets = this.machine ? ["", this.machine] : [""];
    await Promise.all(
      targets.map(async (m) => {
        try {
          const s = await this.store(m).refresh();
          signal.throwIfAborted();
          this.accept(m, s.document, false);
        } catch (e) {
          if (signal.aborted) return;
          // If a previously selected remote machine is currently unreachable, keep local
          // usable while `machines` finishes probing in the background.
          if (m === "" || this.machinesLoaded) this.failures.set(m, reason(e));
        }
      }),
    );
  }
  async connect() {
    if (this.live || this.phase !== "off") this.disconnect();
    const life = new AbortController();
    this.live = life;
    const sig = life.signal;
    let delay = 500,
      everOnline = false,
      failures = 0;
    while (!sig.aborted) {
      const gen = ++this.generation;
      this.machinesLoaded = false;
      this.machinesPending = false;
      this.phase = "connecting";
      this.changed();
      try {
        const hello = await this.api.call("hello", {});
        sig.throwIfAborted();
        this.hello = hello;
        const stream = await this.api.stream("watch", {}, sig);
        try {
          for await (const frame of stream) {
            sig.throwIfAborted();
            const wasOffline = !everOnline;
            this.raw = frame.terminals;
            this.phase = "online";
            this.watching = true;
            everOnline = true;
            failures = 0;
            delay = 500;
            if (frame.launchErrors?.length)
              this.error = frame.launchErrors
                .map((e: any) => `${e.terminal}: ${e.message}`)
                .join("\n");
            if (frame.docs) {
              if (frame.machines || (!this.machinesLoaded && !this.machinesPending)) {
                // If layout was already hydrated from a warm panel snapshot, notify online
                // right away so the active TerminalPane can start `attach` in parallel with
                // the background `doc.get` refresh instead of waiting an extra round-trip.
                if (wasOffline && this.docs.has(this.machine)) {
                  this.derive();
                  this.changed();
                }
                // Progressive boot: render the local/active workspace immediately without
                // blocking behind `hc machine ls` CLI or remote SSH `doc.get` round-trips.
                this.scheduleMachinesRefresh(sig, gen);
                await this.refreshPriorityDocs(sig);
              } else {
                await this.refreshDocs(sig, false);
              }
            }
            sig.throwIfAborted();
            this.derive();
            this.changed();
            void this.reconcile(frame.exited ?? [], sig, frame.docs).catch(() => {});
          }
          if (!sig.aborted) throw Error("Event connection closed");
        } finally {
          stream.dispose();
        }
      } catch (e) {
        if (sig.aborted) break;
        failures++;
        this.watching = false;
        // An initial failure is a result, not an invitation to keep probing a
        // host the user has not reached. Reconnecting continues only after a
        // connection that actually delivered a baseline, and is bounded.
        if (!everOnline) {
          this.phase = "off";
          // $mount/transport faults are local and say nothing about the core.
          const detail = reason(e);
          this.error = /Herdr Remote|endpoints\b/.test(detail)
            ? "Workbench backend remote is not ready yet; please reload the page and retry."
            : detail;
          this.changed();
          break;
        }
        this.phase = "lost";
        this.report(e);
        // Keep retrying with bounded exponential backoff + jitter so transient
        // cross-border drops never strand the workspace.
        const jittered = Math.round(delay * (0.75 + Math.random() * 0.5));
        await new Promise<void>((r) => {
          const done = () => {
            clearTimeout(t);
            sig.removeEventListener("abort", done);
            r();
          };
          const t = setTimeout(done, jittered);
          sig.addEventListener("abort", done, { once: true });
        });
        delay = Math.min(30000, delay * 2);
      }
    }
    if (sig.aborted) return;
  }
  private pendingExits = new Set<string>();
  private placement(m: string, signal = this.live?.signal) {
    const generation = this.generation;
    const addr = (a: string) => qualify(a, m);
    return {
      current: () =>
        !!signal &&
        generation === this.generation &&
        !signal.aborted &&
        this.phase === "online" &&
        this.docs.has(m) &&
        !this.failures.has(m),
      get: (a: string) => this.api.call("getTerminal", { terminal: addr(a) }),
      keep: (a: string, kept: boolean) => this.api.call("keep", { terminal: addr(a), kept }),
      label: (a: string, labels: Record<string, string>) =>
        this.api.call("label", { terminal: addr(a), labels }),
    };
  }
  async reconcile(exited: string[], signal: AbortSignal, baseline = false) {
    const live = new Set(this.raw.map((r) => r.address));
    for (const address of exited) this.pendingExits.add(address);
    if (baseline)
      for (const [machine, doc] of this.docs)
        for (const s of doc.spaces)
          for (const tab of s.tabs)
            for (const p of panes(tab.root)) {
              if (p.content?.terminal) {
                const address = qualify(p.content.terminal, machine);
                if (!live.has(address)) this.pendingExits.add(address);
              }
            }
    const candidates: Array<{
      addr: string;
      m: string;
      local: string;
      paneId: string;
      io: ReturnType<Workspace["placement"]>;
    }> = [];
    for (const addr of [...this.pendingExits]) {
      const [m, local] = where(addr);
      if (this.busy.has(m) || this.failures.has(m)) continue;
      const p = paneForTerminal(this.doc(m), local);
      if (!p || live.has(addr)) {
        this.pendingExits.delete(addr);
        continue;
      }
      candidates.push({ addr, m, local, paneId: p.id, io: this.placement(m, signal) });
    }
    const probed = await Promise.all(
      candidates.map(async (item) => {
        try {
          const r = await item.io.get(item.local);
          return { ...item, evidence: { source: "record" as const, reason: r.reason } };
        } catch (e) {
          const kind = (e as any)?.details?.kind;
          if (kind !== "not_found") return null;
          return { ...item, evidence: { source: "lookup-error" as const, kind } };
        }
      }),
    );
    for (const item of probed) {
      if (!item) continue;
      signal.throwIfAborted();
      try {
        const result = await pruneExited(
          this.store(item.m),
          item.paneId,
          item.local,
          item.evidence,
          item.io.current,
        );
        if (result) this.accept(item.m, result.document);
        this.pendingExits.delete(item.addr);
      } catch (e) {
        this.report(e);
      }
    }
    for (const r of this.raw) {
      if (!r.labels?.["herdr.space"]) continue;
      const [m, local] = where(r.address);
      if (
        this.busy.has(m) ||
        !this.docs.has(m) ||
        this.failures.has(m) ||
        this.ownerByAddress.has(r.address) ||
        paneForTerminal(this.doc(m), local)
      )
        continue;
      signal.throwIfAborted();
      try {
        const result = await adoptLabeled(this.store(m), local, r, this.placement(m, signal));
        if (result) this.accept(m, result.document);
      } catch (e) {
        this.report(e);
      }
    }
  }
  ready(m: string) {
    if (this.phase !== "online" || !this.docs.has(m) || this.failures.has(m))
      throw Error(this.failures.get(m) || "Machine layout is unavailable: " + (m || "local"));
  }
  async commit(op: LayoutOp, m = this.machine) {
    this.ready(m);
    const s = this.store(m);
    const guard = this.placement(m).current;
    try {
      const old = this.doc(m),
        screen = this.screen(m),
        current = this.placement(m).current;
      const r = await s.commit(op, current);
      if (!guard())
        throw Error("Layout acknowledgement arrived after disconnect; inspect the new baseline");
      this.accept(m, r.document, false);
      this.setScreen(m, afterLayout(screen, old, r.document, op, false));
      this.derive();
      this.changed();
      return r;
    } catch (e) {
      if (!guard()) throw e;
      if (s.current) this.accept(m, s.current.document);
      else {
        this.failures.set(m, reason(e));
        this.changed();
      }
      throw e;
    }
  }
  cwd(a?: string) {
    if (!a) return "";
    const cached = this.cwdByAddress.get(a);
    if (cached !== undefined) return cached;
    const r = this.rawByAddress.get(a) ?? this.raw.find((t) => t.address === a);
    return r?.foreground?.cwd || r?.reported?.cwd || r?.cwd || "";
  }
  async lock<T>(m: string, fn: () => Promise<T>) {
    if (this.busy.has(m)) throw Error("A machine operation is still running");
    this.busy.add(m);
    this.changed();
    try {
      return await fn();
    } finally {
      this.busy.delete(m);
      this.changed();
      if (
        this.live &&
        !this.live.signal.aborted &&
        this.phase === "online" &&
        this.pendingExits.size
      )
        void this.reconcile([], this.live.signal).catch((e) => this.report(e));
    }
  }
  async launch(
    kind: "space" | "tab" | "right" | "down",
    args: Record<string, any>,
    m = this.machine,
  ) {
    this.ready(m);
    return this.lock(m, async () => {
      let { s, t, p } = this.selected(m);
      if (args.space) {
        s = this.doc(m).spaces.find((s) => s.id === args.space);
        if (!s) throw Error("Unknown space");
        t = s.tabs.find((t) => t.id === this.screen(m).spaces[s!.id]);
        p = t && panes(t.root).find((p) => p.id === this.screen(m).tabs[t!.id]?.focused);
      }
      if (args.pane) {
        const owner = paneById(this.doc(m), args.pane);
        s = owner.space;
        t = owner.tab;
        p = owner.node;
      }
      if (!s && kind === "tab") kind = "space";
      const split = kind === "right" || kind === "down";
      if (split && !p) throw Error("No focused pane");
      const space = kind === "space" ? freshId("s") : s!.id,
        tab = split ? t!.id : freshId("t"),
        id = freshId("p"),
        cwd =
          args.folder ||
          (kind === "space" && m !== this.machine
            ? undefined
            : this.cwd(p?.content?.terminal ? qualify(p.content.terminal, m) : undefined) ||
              s?.folder);
      let terminal: string | undefined, block;
      if (args.mod) throw Error("Creating executable Mod panes is outside this workbench");
      const current = this.placement(m).current;
      const request = {
        machine: m,
        space,
        tab,
        ...(args.argv?.length ? { argv: args.argv } : {}),
        ...(args.task?.trim() ? { task: args.task.trim() } : {}),
        ...(cwd ? { cwd } : {}),
      };
      terminal = await this.api.call("run", {
        ...request,
        ...this.launchView?.(kind),
        follow: !args.folder && !!cwd,
      });
      if (!terminal) throw Error("No address returned by core");
      if (!current())
        throw Error(
          `Core returned ${terminal} after the connection changed. Inspect its status; no layout write was made.`,
        );
      const [reportedMachine, local] = where(terminal);
      if (reportedMachine && reportedMachine !== m)
        throw Error(`Unexpected launch address ${terminal} for ${m || "local"}`);
      block = terminalPane(id, local);
      try {
        if (kind === "space")
          await this.commit(
            {
              type: "space.new",
              id: space,
              name: args.name,
              folder: cwd ?? "",
              tab: newTab(tab, block, args.tab),
            },
            m,
          );
        else if (kind === "tab")
          await this.commit(
            {
              type: "tab.new",
              space,
              tab: newTab(tab, block, args.name),
              after: args.focus === false ? null : t?.id,
            },
            m,
          );
        else await this.commit({ type: "pane.split", pane: p!.id, direction: kind, block }, m);
      } catch (e) {
        throw Error(`Terminal ${terminal} is running; layout write failed: ${reason(e)}`);
      }
      if (args.focus !== false) {
        this.batch(() => {
          this.select(m);
          this.view({ type: "pane.focus", pane: id }, m);
        });
      }
      return { space, tab, pane: id, terminal: qualify(local, m) };
    });
  }
  async close(
    type: "space.close" | "tab.close" | "pane.close",
    id: string,
    confirmed: boolean,
    ask: (
      msg: string,
      preview?: { kind: "pane" | "tab" | "space"; name: string; terminals: string[] },
    ) => Promise<boolean>,
    m = this.machine,
  ) {
    this.ready(m);
    const guard = this.placement(m).current,
      expected = closePreview(this.doc(m), { type, id });
    if (expected.disabled) throw Error("This pane cannot be closed");
    const qualified = expected.terminals.map((a) => qualify(a, m));
    if (
      !confirmed &&
      !(await ask(
        qualified.length
          ? `Close ${expected.kind} "${expected.name}"? This will terminate ${qualified.join(", ")}.`
          : `Close ${expected.kind} "${expected.name}"? No terminals will be terminated.`,
        { kind: expected.kind, name: expected.name, terminals: qualified },
      ))
    )
      return { cancelled: true };
    return this.lock(m, async () => {
      if (!guard()) throw Error("The connection changed while closing; select the target again.");
      const r = await this.commit({ type, id, expected, confirmed: true }, m);
      const failed: string[] = [];
      for (const a of r.terminals)
        try {
          if (!guard()) throw Error("Connection changed before termination");
          await this.api.call("kill", {
            terminal: qualify(a, m),
            mode: "close",
            placed: this.terms.filter((t) => t.pane).map((t) => t.address),
          });
        } catch (e) {
          failed.push(`${qualify(a, m)}: ${reason(e)}`);
        }
      if (failed.length)
        throw Error(`Layout closed; core did not confirm termination: ${failed.join("; ")}`);
      return { closed: id, terminals: r.terminals };
    });
  }
  async place(address: string, place: "tab" | "right" | "down" | "park") {
    const [m, a] = where(address);
    this.ready(m);
    return this.lock(m, async () => {
      const d = this.doc(m),
        existing = paneForTerminal(d, a);
      const io = this.placement(m);
      if (place === "park") {
        const r = await parkTerminal(this.store(m), a, io);
        this.accept(m, r.document);
        return;
      }
      if (existing) {
        this.batch(() => {
          this.select(m);
          this.view({ type: "pane.focus", pane: existing.id }, m);
        });
        return;
      }
      let { s, t, p } = this.selected(m);
      if (m !== this.machine) {
        s = d.spaces[0];
        t = s?.tabs.find((t) => t.id === this.screen(m).spaces[s!.id]);
        p = t && panes(t.root).find((p) => p.id === this.screen(m).tabs[t!.id]?.focused);
        let parent = this.rawByAddress.get(address)?.parent;
        const seen = new Set<string>();
        while (parent && !seen.has(parent)) {
          seen.add(parent);
          const node = where(parent)[0] === m && paneForTerminal(d, where(parent)[1]);
          if (node) {
            const owner = paneById(d, node.id);
            s = owner.space;
            t = owner.tab;
            p = node;
            break;
          }
          parent = this.rawByAddress.get(parent)?.parent;
        }
      }
      const screen = s
        ? updateScreen(
            this.screen(m),
            d,
            p ? { type: "pane.focus", pane: p.id } : { type: "space.select", id: s.id },
          )
        : this.screen(m);
      const kept = await keepTerminal(this.store(m), screen, a, place, io);
      this.batch(() => {
        this.accept(m, kept.document, false);
        this.setScreen(m, kept.screen);
        this.derive();
        this.select(m);
        this.changed();
      });
    });
  }
}
