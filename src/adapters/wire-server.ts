import {
  methodSchemas,
  ProtocolError,
  type AttachRequest,
  type BackendTerminalSession,
  type CallContext,
  type MethodInput,
  type MethodResult,
  type ScreenEvent,
  type UnaryMethod,
  type WatchSnapshot,
  type WireAttachOutputFrame,
  type WireUplinkItem,
  type WorkbenchBackend,
} from "../protocol/index.ts";
import { decodeBase64, encodeBase64 } from "./codec.ts";

/**
 * Bridge a binary BackendTerminalSession to a JSON+base64 wire duplex stream.
 * Shared across DSH Typert Host and any future JSON-framed WebSocket / HTTP hub.
 */
export async function* bridgeAttachSession(
  session: BackendTerminalSession,
  source: AsyncIterable<WireUplinkItem>,
  signal: AbortSignal,
): AsyncGenerator<WireAttachOutputFrame> {
  const it = source[Symbol.asyncIterator]();
  let uploadError: unknown;
  const stop = () => session.detach();
  signal.addEventListener("abort", stop, { once: true });
  const pump = (async () => {
    try {
      while (!signal.aborted) {
        const item = await it.next();
        if (item.done) break;
        const x = item.value;
        if (x.kind === "resize") session.resize(x.cols, x.rows);
        else if (x.kind === "focus") session.focus(x.active);
        else if (x.kind === "facts") session.facts(x.display);
        else {
          try {
            session.input(decodeBase64(x.data), x.automatic);
          } catch (error) {
            // The peer already closed. Reject further keystrokes but let the
            // independent downlink deliver its final bytes and close reason.
            if (error instanceof ProtocolError && error.kind === "terminal_detached") break;
            throw error;
          }
        }
      }
    } catch (e) {
      uploadError = e;
      stop();
    }
  })();

  try {
    for await (const frame of session.output) {
      if (uploadError) throw uploadError;
      if (frame.kind === "data") {
        yield { kind: "data", data: encodeBase64(frame.bytes) };
      } else {
        yield frame;
      }
    }
    if (uploadError) throw uploadError;
  } finally {
    signal.removeEventListener("abort", stop);
    session.detach();
    void it.return?.().catch?.(() => {});
    void pump.catch(() => {});
  }
}

/**
 * Transport-agnostic server-side wire adapter over any WorkbenchBackend.
 * Handles JSON+base64 stream bridging while delegating validation & execution to the backend.
 */
export class WireBackendAdapter {
  readonly backend: WorkbenchBackend;

  constructor(backend: WorkbenchBackend) {
    this.backend = backend;
  }

  call<K extends UnaryMethod>(
    method: K,
    request: MethodInput<K>,
    ctx: CallContext,
  ): Promise<MethodResult<K>> {
    return this.backend.call(method, request, ctx);
  }

  async *watch(
    request: MethodInput<"watch">,
    signal: AbortSignal,
    ctx: CallContext,
  ): AsyncGenerator<WatchSnapshot> {
    methodSchemas.watch.parse(request);
    yield* this.backend.watch(signal, ctx);
  }

  async *screen(
    request: MethodInput<"screen">,
    signal: AbortSignal,
    ctx: CallContext,
  ): AsyncGenerator<ScreenEvent> {
    const parsed = methodSchemas.screen.parse(request);
    yield* this.backend.screen(parsed.id, signal, ctx);
  }

  async *attach(
    request: AttachRequest,
    uplink: AsyncIterable<WireUplinkItem>,
    signal: AbortSignal,
    ctx: CallContext,
  ): AsyncGenerator<WireAttachOutputFrame> {
    const session = await this.backend.attach(request, signal, ctx);
    yield* bridgeAttachSession(session, uplink, signal);
  }
}
