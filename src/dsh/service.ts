import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { WireBackendAdapter, bridgeAttachSession } from "../adapters/wire-server.ts";
import { HerdrBackend, type HerdrHost, type ScreenBus } from "../backend/index.ts";
import type { CallContext, MethodInput, UnaryMethod } from "../protocol/index.ts";
import { ns } from "./typert.ts";

const TYPERT_PROTOCOL_PKG = "@deepseek-ai/dsh-typert-protocol";
const REMOTE_METHOD_DESCRIPTOR = "@deepseek-ai/dsh-typert-protocol/remote-methods";

interface TypertRuntime {
  TypertRemoteService: any;
  Remote: any;
  RemoteError: any;
}

function markRemoteMethod(prototype: object, method: string, mode?: "stream") {
  const existing = Object.getOwnPropertyDescriptor(prototype, REMOTE_METHOD_DESCRIPTOR)?.value as
    { version: number; methods: readonly { method: string; mode?: "stream" }[] } | undefined;
  if (existing?.methods.some((m) => m.method === method)) return;
  const marker = Object.freeze({
    method,
    ...(mode === undefined ? {} : { mode }),
    invocation: Object.freeze({ kind: "direct" as const }),
  });
  Object.defineProperty(prototype, REMOTE_METHOD_DESCRIPTOR, {
    configurable: true,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze([...(existing?.methods ?? []), marker]),
    }),
  });
}

export function createFallbackTypertRuntime(): TypertRuntime {
  const kTracker = Symbol.for("cordis.tracker");
  const kFilter = Symbol.for("cordis.filter");
  const kIsolate = Symbol.for("cordis.isolate");
  const kExtend = Symbol.for("cordis.extend");
  const kCheck = Symbol.for("cordis.check");

  class FallbackRemoteError extends Error {
    readonly code: string;
    readonly details: unknown;
    readonly isDSHRemoteError = true;
    constructor(code: string, message: string, details?: unknown, options?: ErrorOptions) {
      super(message, options);
      this.code = code;
      this.details = details;
      this.name = "RemoteError";
    }
  }

  class FallbackTypertRemoteService {
    ctx: any;
    name: string;
    readonly typertRemote: Readonly<{ service: any; serviceKey: string; namespace: string }>;
    constructor(ctx: any, serviceKey: string, options: { namespace?: string } = {}) {
      this.ctx = ctx;
      this.name = serviceKey;
      Object.defineProperty(this, kTracker, {
        value: { associate: serviceKey, property: "ctx" },
      });
      ctx.reflect.provide(serviceKey, this, (this as any)[kCheck]);
      if (ctx.root?.reflect?.props && !Object.hasOwn(ctx.root.reflect.props, "invocation")) {
        ctx.root.accessor("invocation", { get: () => undefined });
      }
      this.typertRemote = Object.freeze({
        service: this,
        serviceKey,
        namespace: options.namespace ?? serviceKey,
      });
    }
    [kFilter](ctx: any) {
      return ctx[kIsolate][this.name] === this.ctx[kIsolate][this.name];
    }
    [kExtend](props: Record<string, unknown>) {
      return Object.assign(Object.create(this), props);
    }
  }

  function FallbackRemote(
    methodOrOptions: unknown,
    context?: { name: string | symbol; addInitializer(fn: (this: any) => void): void },
  ): any {
    if (typeof methodOrOptions === "object" && methodOrOptions !== null && context === undefined) {
      const mode = (methodOrOptions as { mode?: "stream" }).mode;
      return (
        _method: unknown,
        ctx: { name: string | symbol; addInitializer(fn: (this: any) => void): void },
      ) => {
        const name = String(ctx.name);
        ctx.addInitializer(function (this: any) {
          markRemoteMethod(Object.getPrototypeOf(this), name, mode);
        });
      };
    }
    if (context) {
      const name = String(context.name);
      context.addInitializer(function (this: any) {
        markRemoteMethod(Object.getPrototypeOf(this), name);
      });
    }
  }

  return {
    TypertRemoteService: FallbackTypertRemoteService,
    Remote: FallbackRemote,
    RemoteError: FallbackRemoteError,
  };
}

// Reuse the running DSH Host's Service/decorator implementation across all layouts:
// 1. Native ESM import (routed by DSH's ProfileRuntimeResolution hook in Desktop/CLI),
// 2. Anchor-based CJS resolution (Desktop ASAR / unpacked / DSH_INSTALL_DIR),
// 3. Structural zero-import Cordis + Typert fallback.
async function loadTypertRuntime(): Promise<TypertRuntime> {
  try {
    const mod = await import(TYPERT_PROTOCOL_PKG);
    if (mod?.TypertRemoteService && mod?.Remote && mod?.RemoteError) return mod;
  } catch {}
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const anchors = [
    import.meta.url,
    ...(process.env.DSH_INSTALL_DIR ? [join(process.env.DSH_INSTALL_DIR, "package.json")] : []),
    ...(resourcesPath
      ? [
          join(resourcesPath, "app.asar", "dsh", "package.json"),
          join(resourcesPath, "dsh", "package.json"),
          join(resourcesPath, "app.asar", "package.json"),
        ]
      : []),
    process.argv[1],
    join(process.cwd(), "package.json"),
  ].filter(Boolean);
  for (const a of anchors) {
    try {
      const mod = await import(pathToFileURL(createRequire(a).resolve(TYPERT_PROTOCOL_PKG)).href);
      if (mod?.TypertRemoteService && mod?.Remote && mod?.RemoteError) return mod;
    } catch {}
  }
  return createFallbackTypertRuntime();
}

const { TypertRemoteService, Remote, RemoteError } = await loadTypertRuntime();

export { bridgeAttachSession as bridge };

/**
 * Thin DSH Cordis / Typert compatibility host service.
 * Enforces DSH owner authentication and Cordis fiber disposal while delegating
 * all backend operations to the standalone HerdrBackend via WireBackendAdapter.
 */
export default class HerdrWorkbench extends TypertRemoteService {
  readonly backend: HerdrBackend;
  private readonly wire: WireBackendAdapter;

  constructor(ctx: any, config: { hcPath?: string }) {
    super(ctx, ns);
    this.backend = new HerdrBackend({ hcPath: config?.hcPath, idleMs: 15_000 });
    this.wire = new WireBackendAdapter(this.backend);
    ctx.effect(() => () => {
      this.backend.dispose();
    });
  }

  get core(): HerdrHost {
    return this.backend.core;
  }

  set core(host: HerdrHost) {
    this.backend.core = host;
  }

  get bus(): ScreenBus {
    return this.backend.bus;
  }

  private owner(): CallContext {
    if (this.ctx.invocation?.peer?.principal?.kind !== "owner") {
      throw new RemoteError(
        "herdr/owner",
        "Herdr workbench requires the authenticated DSH owner",
        {},
      );
    }
    return { peerId: String(this.ctx.invocation.peer.id ?? "owner") };
  }

  private failure(e: unknown) {
    return new RemoteError("herdr/failed", e instanceof Error ? e.message : String(e), {
      kind: (e as { kind?: string })?.kind ?? "error",
    });
  }

  private async invoke<K extends UnaryMethod>(key: K, request: MethodInput<K>) {
    const callCtx = this.owner();
    try {
      return await this.wire.call(key, request, callCtx);
    } catch (e) {
      throw this.failure(e);
    }
  }

  @Remote revealLocalLink(r: MethodInput<"revealLocalLink">) {
    return this.invoke("revealLocalLink", r);
  }
  @Remote getTerminal(r: MethodInput<"getTerminal">) {
    return this.invoke("getTerminal", r);
  }
  @Remote hello(r: MethodInput<"hello">) {
    return this.invoke("hello", r);
  }
  @Remote machines(r: MethodInput<"machines">) {
    return this.invoke("machines", r);
  }
  @Remote docGet(r: MethodInput<"docGet">) {
    return this.invoke("docGet", r);
  }
  @Remote docSet(r: MethodInput<"docSet">) {
    return this.invoke("docSet", r);
  }
  @Remote run(r: MethodInput<"run">) {
    return this.invoke("run", r);
  }
  @Remote label(r: MethodInput<"label">) {
    return this.invoke("label", r);
  }
  @Remote keep(r: MethodInput<"keep">) {
    return this.invoke("keep", r);
  }
  @Remote kill(r: MethodInput<"kill">) {
    return this.invoke("kill", r);
  }
  @Remote installedAgents(r: MethodInput<"installedAgents">) {
    return this.invoke("installedAgents", r);
  }
  @Remote folders(r: MethodInput<"folders">) {
    return this.invoke("folders", r);
  }
  @Remote coreCandidates(r: MethodInput<"coreCandidates">) {
    return this.invoke("coreCandidates", r);
  }
  @Remote selectCore(r: MethodInput<"selectCore">) {
    return this.invoke("selectCore", r);
  }
  @Remote coreStatus(r: MethodInput<"coreStatus">) {
    return this.invoke("coreStatus", r);
  }
  @Remote checkCoreUpdate(r: MethodInput<"checkCoreUpdate">) {
    return this.invoke("checkCoreUpdate", r);
  }
  @Remote programs(r: MethodInput<"programs">) {
    return this.invoke("programs", r);
  }
  @Remote sshHosts(r: MethodInput<"sshHosts">) {
    return this.invoke("sshHosts", r);
  }
  @Remote machineRepair(r: MethodInput<"machineRepair">) {
    return this.invoke("machineRepair", r);
  }
  @Remote machineAdd(r: MethodInput<"machineAdd">) {
    return this.invoke("machineAdd", r);
  }
  @Remote machineRename(r: MethodInput<"machineRename">) {
    return this.invoke("machineRename", r);
  }
  @Remote machineRemove(r: MethodInput<"machineRemove">) {
    return this.invoke("machineRemove", r);
  }
  @Remote machineUpdate(r: MethodInput<"machineUpdate">) {
    return this.invoke("machineUpdate", r);
  }
  @Remote coreUpdate(r: MethodInput<"coreUpdate">) {
    return this.invoke("coreUpdate", r);
  }
  @Remote pasteFile(r: MethodInput<"pasteFile">) {
    return this.invoke("pasteFile", r);
  }
  @Remote screens(r: MethodInput<"screens">) {
    return this.invoke("screens", r);
  }
  @Remote execute(r: MethodInput<"execute">) {
    return this.invoke("execute", r);
  }
  @Remote reply(r: MethodInput<"reply">) {
    return this.invoke("reply", r);
  }

  @Remote({ mode: "stream" }) async *watch(request: MethodInput<"watch">, signal: AbortSignal) {
    const callCtx = this.owner();
    try {
      yield* this.wire.watch(request, signal, callCtx);
    } catch (e) {
      throw this.failure(e);
    }
  }

  @Remote({ mode: "stream" }) async *attach(request: MethodInput<"attach">, signal: AbortSignal) {
    const callCtx = this.owner();
    try {
      yield* this.wire.attach(request, this.ctx.invocation.uplink(), signal, callCtx);
    } catch (e) {
      throw this.failure(e);
    }
  }

  @Remote({ mode: "stream" }) async *screen(request: MethodInput<"screen">, signal: AbortSignal) {
    const callCtx = this.owner();
    try {
      yield* this.wire.screen(request, signal, callCtx);
    } catch (e) {
      throw this.failure(e);
    }
  }
}
