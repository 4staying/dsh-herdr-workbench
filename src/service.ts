import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HerdrHost } from "./host/index.ts";
import { ns, schemas, type Method, type Input, type uplink } from "./contract.ts";
import { ScreenBus } from "./host/screens.ts";
import { revealLink } from "./host/local-link.ts";
import type { z } from "zod";
// Reuse the running Host's Service/decorator implementation (including Desktop ASAR).
function resolveProtocol() {
  const anchors = [
    import.meta.url,
    ...(process.env.DSH_INSTALL_DIR ? [join(process.env.DSH_INSTALL_DIR, "package.json")] : []),
    ...((process as any).resourcesPath
      ? [join((process as any).resourcesPath, "app.asar", "dsh", "package.json")]
      : []),
    process.argv[1],
  ].filter(Boolean);
  for (const a of anchors) {
    try {
      return pathToFileURL(createRequire(a).resolve("@deepseek-ai/dsh-typert-protocol")).href;
    } catch {}
  }
  throw Error("Missing DSH Typert runtime");
}
const { TypertRemoteService, Remote, RemoteError } = await import(resolveProtocol());
type Link = Awaited<ReturnType<HerdrHost["attach"]>>;
export async function* bridge(
  link: Link,
  source: AsyncIterable<z.infer<typeof uplink>>,
  signal: AbortSignal,
) {
  const it = source[Symbol.asyncIterator]();
  let uploadError: unknown;
  const stop = () => link.detach();
  signal.addEventListener("abort", stop, { once: true });
  const pump = (async () => {
    try {
      while (!signal.aborted) {
        const item = await it.next();
        if (item.done) break;
        const x = item.value;
        if (x.kind === "resize") link.resize(x.cols, x.rows);
        else if (x.kind === "focus") link.focus(x.active);
        else if (x.kind === "facts") link.facts(x.display);
        else link.input(Buffer.from(x.data, "base64"), x.automatic);
      }
    } catch (e) {
      uploadError = e;
      stop();
    }
  })();
  try {
    yield { kind: "ready" };
    for await (const x of link.output) {
      if (uploadError) throw uploadError;
      if (x.kind === "data") {
        const b = Buffer.isBuffer(x.bytes)
          ? x.bytes
          : Buffer.from(x.bytes.buffer, x.bytes.byteOffset, x.bytes.byteLength);
        yield { kind: "data", data: b.toString("base64") };
      } else yield x;
    }
    if (uploadError) throw uploadError;
  } finally {
    signal.removeEventListener("abort", stop);
    link.detach();
    void it.return?.().catch?.(() => {});
    void pump.catch(() => {});
  }
}
export default class HerdrWorkbench extends TypertRemoteService {
  core: HerdrHost;
  bus = new ScreenBus();
  private disposed = new AbortController();
  constructor(ctx: any, config: { hcPath?: string }) {
    super(ctx, ns);
    this.core = new HerdrHost({ hcPath: config?.hcPath, idleMs: 15_000 });
    ctx.effect(() => () => {
      this.disposed.abort(new Error("Herdr workbench unloaded"));
      this.bus.dispose();
      this.core.dispose();
    });
  }
  private streamSignal(signal: AbortSignal) {
    return AbortSignal.any([signal, this.disposed.signal]);
  }
  owner() {
    if (this.ctx.invocation?.peer?.principal?.kind !== "owner")
      throw new RemoteError(
        "herdr/owner",
        "Herdr workbench requires the authenticated DSH owner",
        {},
      );
  }
  async call<K extends Method>(key: K, r: Input<K>, cb: () => unknown) {
    this.owner();
    try {
      schemas[key].parse(r);
      return (await cb()) ?? null;
    } catch (e) {
      throw this.failure(e);
    }
  }
  failure(e: unknown) {
    return new RemoteError("herdr/failed", e instanceof Error ? e.message : String(e), {
      kind: (e as { kind?: string })?.kind ?? "error",
    });
  }
  @Remote revealLocalLink(r: Input<"revealLocalLink">) {
    return this.call("revealLocalLink", r, async () => {
      if (r.terminal.includes("/")) throw Error("Remote paths cannot be opened locally");
      const t = await this.core.getTerminal(r.terminal);
      return revealLink(r.terminal, r.path, t.foreground?.cwd || t.cwd || "");
    });
  }
  @Remote getTerminal(r: Input<"getTerminal">) {
    return this.call("getTerminal", r, () => this.core.getTerminal(r.terminal));
  }
  @Remote hello(r: Input<"hello">) {
    return this.call("hello", r, () => this.core.hello());
  }
  @Remote machines(r: Input<"machines">) {
    return this.call("machines", r, () => this.core.machines());
  }
  @Remote docGet(r: Input<"docGet">) {
    return this.call("docGet", r, () => this.core.docGet(r.machine));
  }
  @Remote docSet(r: Input<"docSet">) {
    return this.call("docSet", r, () => this.core.docSet(r.machine, r.version, r.value));
  }
  @Remote run(r: Input<"run">) {
    return this.call("run", r, () => this.core.run(r));
  }
  @Remote label(r: Input<"label">) {
    return this.call("label", r, () => this.core.label(r.terminal, r.labels));
  }
  @Remote keep(r: Input<"keep">) {
    return this.call("keep", r, () => this.core.keep(r.terminal, r.kept));
  }
  @Remote kill(r: Input<"kill">) {
    return this.call("kill", r, () => this.core.kill(r.terminal, r.mode, r.placed));
  }
  @Remote installedAgents(r: Input<"installedAgents">) {
    return this.call("installedAgents", r, () => this.core.installedAgents(r.machine, r.commands));
  }
  @Remote folders(r: Input<"folders">) {
    return this.call("folders", r, () => this.core.folders(r.machine, r.path));
  }
  @Remote coreCandidates(r: Input<"coreCandidates">) {
    return this.call("coreCandidates", r, () => this.core.coreCandidates(r.refresh));
  }
  @Remote selectCore(r: Input<"selectCore">) {
    return this.call("selectCore", r, () => this.core.selectCore(r.path));
  }
  @Remote coreStatus(r: Input<"coreStatus">) {
    return this.call("coreStatus", r, () => this.core.coreStatus());
  }
  @Remote checkCoreUpdate(r: Input<"checkCoreUpdate">) {
    return this.call("checkCoreUpdate", r, () => this.core.checkCoreUpdate());
  }
  @Remote programs(r: Input<"programs">) {
    return this.call("programs", r, () => this.core.programs());
  }
  @Remote sshHosts(r: Input<"sshHosts">) {
    return this.call("sshHosts", r, () => this.core.sshHosts());
  }
  @Remote machineRepair(r: Input<"machineRepair">) {
    return this.call("machineRepair", r, () => this.core.machineRepair(r.machine));
  }
  @Remote machineAdd(r: Input<"machineAdd">) {
    return this.call("machineAdd", r, () => this.core.machineAdd(r.target));
  }
  @Remote machineRename(r: Input<"machineRename">) {
    return this.call("machineRename", r, () => this.core.machineRename(r.machine, r.name));
  }
  @Remote machineRemove(r: Input<"machineRemove">) {
    return this.call("machineRemove", r, () => this.core.machineRemove(r.machine));
  }
  @Remote machineUpdate(r: Input<"machineUpdate">) {
    return this.call("machineUpdate", r, () => this.core.machineUpdate(r.machine));
  }
  @Remote coreUpdate(r: Input<"coreUpdate">) {
    return this.call("coreUpdate", r, () => this.core.coreUpdate());
  }
  @Remote pasteFile(r: Input<"pasteFile">) {
    return this.call("pasteFile", r, () =>
      this.core.pasteFile(r.terminal, r.name, Buffer.from(r.data, "base64")),
    );
  }
  @Remote({ mode: "stream" }) async *watch(request: Input<"watch">, signal: AbortSignal) {
    this.owner();
    schemas.watch.parse(request);
    try {
      yield* this.core.watch(this.streamSignal(signal));
    } catch (e) {
      throw this.failure(e);
    }
  }
  @Remote({ mode: "stream" }) async *attach(request: Input<"attach">, signal: AbortSignal) {
    this.owner();
    const combined = this.streamSignal(signal);
    try {
      const link = await this.core.attach(schemas.attach.parse(request), combined);
      yield* bridge(link, this.ctx.invocation.uplink(), combined);
    } catch (e) {
      throw this.failure(e);
    }
  }
  @Remote({ mode: "stream" }) async *screen(request: Input<"screen">, signal: AbortSignal) {
    this.owner();
    yield* this.bus.listen(request.id, this.ctx.invocation.peer.id, this.streamSignal(signal));
  }
  @Remote screens(r: Input<"screens">) {
    this.owner();
    return this.call("screens", r, () => this.bus.list());
  }
  @Remote execute(r: Input<"execute">) {
    this.owner();
    return this.call("execute", r, () => this.bus.execute(r.id, r.command, r.args));
  }
  @Remote reply(r: Input<"reply">) {
    this.owner();
    return this.call("reply", r, () =>
      this.bus.reply(r.id, r.ticket, this.ctx.invocation.peer.id, r.ok, r.value),
    );
  }
}
