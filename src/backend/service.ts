import {
  methodSchemas,
  toProtocolError,
  type AttachOutputFrame,
  type AttachRequest,
  type BackendCapabilities,
  type BackendTerminalSession,
  type CallContext,
  type MethodInput,
  type MethodResult,
  type ScreenEvent,
  type UnaryMethod,
  type WatchSnapshot,
  type WorkbenchBackend,
} from "../protocol/index.ts";
import { HerdrHost, type HostOptions } from "./host.ts";
import { revealLink } from "./local-link.ts";
import { ScreenBus } from "./screens.ts";

export interface BackendOptions extends HostOptions {
  /** Inject an existing HerdrHost (useful for custom composition or tests). */
  host?: HerdrHost;
  /** Inject an existing ScreenBus (useful for custom composition or tests). */
  bus?: ScreenBus;
  /** Override declared topology (defaults to "local"). */
  topology?: BackendCapabilities["topology"];
  /** Override whether local file links can be revealed on the backend host (defaults to topology === "local"). */
  allowLocalLinks?: boolean;
}

/**
 * Standalone, transport-agnostic Herdr workbench backend.
 * Zero dependency on DSH, Cordis, Typert, or any UI framework.
 * Can be hosted in-process, behind DSH Typert, or behind a standalone remote Hub.
 */
export class HerdrBackend implements WorkbenchBackend {
  core: HerdrHost;
  bus: ScreenBus;
  readonly capabilities: BackendCapabilities;
  private disposed = new AbortController();

  constructor(options: BackendOptions = {}) {
    const topology = options.topology ?? "local";
    this.core = options.host ?? new HerdrHost({ idleMs: 15_000, ...options });
    this.bus = options.bus ?? new ScreenBus();
    this.capabilities = {
      topology,
      localLinks: options.allowLocalLinks ?? topology === "local",
      coreSelection: topology === "local",
      screenBus: true,
      binaryAttach: true,
    };
  }

  private streamSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.disposed.signal]) : this.disposed.signal;
  }

  private assertLive(): void {
    if (this.disposed.signal.aborted) {
      throw toProtocolError(this.disposed.signal.reason ?? new Error("Herdr backend disposed"));
    }
  }

  async call<K extends UnaryMethod>(
    method: K,
    request: MethodInput<K>,
    ctx: CallContext,
  ): Promise<MethodResult<K>> {
    this.assertLive();
    try {
      const parsed = methodSchemas[method].parse(request);
      const value = await this.dispatch(method, parsed, ctx);
      return (value ?? null) as MethodResult<K>;
    } catch (e) {
      throw toProtocolError(e);
    }
  }

  private async dispatch(method: UnaryMethod, r: any, ctx: CallContext): Promise<unknown> {
    switch (method) {
      case "hello":
        return this.core.hello();
      case "machines":
        return this.core.machines();
      case "getTerminal":
        return this.core.getTerminal(r.terminal);
      case "revealLocalLink": {
        if (!this.capabilities.localLinks || r.terminal.includes("/")) {
          throw new Error("Remote paths cannot be opened locally");
        }
        const t = await this.core.getTerminal(r.terminal);
        return revealLink(r.terminal, r.path, t.foreground?.cwd || t.cwd || "");
      }
      case "programs":
        return this.core.programs();
      case "docGet":
        return this.core.docGet(r.machine);
      case "docSet":
        return this.core.docSet(r.machine, r.version, r.value);
      case "run":
        return this.core.run(r);
      case "label":
        return this.core.label(r.terminal, r.labels);
      case "keep":
        return this.core.keep(r.terminal, r.kept);
      case "kill":
        return this.core.kill(r.terminal, r.mode, r.placed);
      case "sshHosts":
        return this.core.sshHosts();
      case "coreCandidates":
        return this.core.coreCandidates(r.refresh);
      case "selectCore":
        return this.core.selectCore(r.path);
      case "coreStatus":
        return this.core.coreStatus();
      case "checkCoreUpdate":
        return this.core.checkCoreUpdate();
      case "machineRepair":
        return this.core.machineRepair(r.machine);
      case "machineAdd":
        return this.core.machineAdd(r.target);
      case "machineRename":
        return this.core.machineRename(r.machine, r.name);
      case "machineRemove":
        return this.core.machineRemove(r.machine);
      case "machineUpdate":
        return this.core.machineUpdate(r.machine);
      case "coreUpdate":
        return this.core.coreUpdate();
      case "installedAgents":
        return this.core.installedAgents(r.machine, r.commands);
      case "folders":
        return this.core.folders(r.machine, r.path);
      case "pasteFile":
        return this.core.pasteFile(r.terminal, r.name, Buffer.from(r.data, "base64"));
      case "screens":
        return this.bus.list();
      case "execute":
        return this.bus.execute(r.id, r.command, r.args);
      case "reply":
        return this.bus.reply(r.id, r.ticket, ctx.peerId, r.ok, r.value);
    }
  }

  /** Zero-copy binary upload path for direct / binary-framed adapters (no base64). */
  async pasteFileBytes(
    terminal: string,
    name: string,
    bytes: Uint8Array,
    _ctx: CallContext,
  ): Promise<string> {
    this.assertLive();
    try {
      return await this.core.pasteFile(terminal, name, bytes);
    } catch (e) {
      throw toProtocolError(e);
    }
  }

  async *watch(signal: AbortSignal, _ctx: CallContext): AsyncGenerator<WatchSnapshot> {
    this.assertLive();
    try {
      yield* this.core.watch(this.streamSignal(signal));
    } catch (e) {
      throw toProtocolError(e);
    }
  }

  async *screen(id: string, signal: AbortSignal, ctx: CallContext): AsyncGenerator<ScreenEvent> {
    this.assertLive();
    try {
      const parsed = methodSchemas.screen.parse({ id });
      yield* this.bus.listen(
        parsed.id,
        ctx.peerId,
        this.streamSignal(signal),
      ) as AsyncIterable<ScreenEvent>;
    } catch (e) {
      throw toProtocolError(e);
    }
  }

  /**
   * Open a binary-native terminal session with zero base64 encoding.
   * Adapters that speak binary (in-process, binary WebSocket, gRPC) consume
   * `session.output` and call `session.input(Uint8Array)` directly.
   */
  async attach(
    request: AttachRequest,
    signal: AbortSignal,
    _ctx: CallContext,
  ): Promise<BackendTerminalSession> {
    this.assertLive();
    const combined = this.streamSignal(signal);
    try {
      const parsed = methodSchemas.attach.parse(request);
      const link = await this.core.attach(parsed, combined);
      const output = (async function* (): AsyncGenerator<AttachOutputFrame> {
        try {
          yield { kind: "ready" };
          for await (const item of link.output) {
            yield item;
          }
        } finally {
          link.detach();
        }
      })();
      return {
        output,
        input: (bytes, automatic = false) => link.input(bytes, automatic),
        resize: (cols, rows) => link.resize(cols, rows),
        focus: (active) => link.focus(active),
        facts: (display) => link.facts?.(display),
        detach: () => link.detach(),
      };
    } catch (e) {
      throw toProtocolError(e);
    }
  }

  dispose(): void {
    if (this.disposed.signal.aborted) return;
    this.disposed.abort(new Error("Herdr backend disposed"));
    this.bus.dispose();
    this.core.dispose();
  }
}
