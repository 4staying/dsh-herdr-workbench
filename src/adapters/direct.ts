import {
  toError,
  type MethodInput,
  type MethodResult,
  type StreamHandle,
  type StreamItemOf,
  type TerminalAttachOptions,
  type TerminalChannel,
  type UnaryMethod,
  type WorkbenchBackend,
  type WorkbenchClient,
  type WorkbenchTransport,
} from "../protocol/index.ts";
import { createWorkbenchClient } from "./client.ts";
import { encodeBase64, mapClosedReason } from "./codec.ts";

export interface DirectAdapterOptions {
  /** Peer ID associated with this local client session (used by ScreenBus). */
  peerId?: string;
}

function wrapAsyncIterable<T>(source: AsyncIterable<T>, abort: AbortController): StreamHandle<T> {
  const iterator = source[Symbol.asyncIterator]();
  const dispose = () => {
    if (!abort.signal.aborted) abort.abort();
    void iterator.return?.().catch?.(() => {});
  };
  return {
    dispose,
    [Symbol.asyncIterator]() {
      return {
        next: () => iterator.next(),
        return: async () => {
          dispose();
          return { value: undefined, done: true };
        },
        throw: async (e) => {
          dispose();
          throw e;
        },
      };
    },
  };
}

/**
 * Zero-copy, zero-base64, zero-JSON in-process transport connecting a frontend
 * directly to any WorkbenchBackend (embedded Electron/Tauri, Worker, or tests).
 */
export class DirectBackendTransport implements WorkbenchTransport {
  private readonly backend: WorkbenchBackend;
  private readonly peerId: string;

  constructor(backend: WorkbenchBackend, options: DirectAdapterOptions = {}) {
    this.backend = backend;
    this.peerId = options.peerId ?? "local-direct";
  }

  call<K extends UnaryMethod>(
    method: K,
    request: MethodInput<K>,
    signal?: AbortSignal,
  ): Promise<MethodResult<K>> {
    return this.backend.call(method, request, { peerId: this.peerId, signal });
  }

  async pasteFileBytes(
    terminal: string,
    name: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<string> {
    if (this.backend.pasteFileBytes) {
      return this.backend.pasteFileBytes(terminal, name, bytes, { peerId: this.peerId, signal });
    }
    return this.call("pasteFile", { terminal, name, data: encodeBase64(bytes) }, signal);
  }

  async stream<K extends "watch" | "screen">(
    method: K,
    request: MethodInput<K>,
    signal: AbortSignal,
  ): Promise<StreamHandle<StreamItemOf<K>>> {
    const localAbort = new AbortController();
    const combined = AbortSignal.any([signal, localAbort.signal]);
    const ctx = { peerId: this.peerId, signal: combined };
    const source: AsyncIterable<StreamItemOf<K>> = (
      method === "watch"
        ? this.backend.watch(combined, ctx)
        : this.backend.screen((request as MethodInput<"screen">).id, combined, ctx)
    ) as AsyncIterable<StreamItemOf<K>>;
    return wrapAsyncIterable(source, localAbort);
  }

  async attach(address: string, o: TerminalAttachOptions): Promise<TerminalChannel> {
    const localAbort = new AbortController();
    const combined = AbortSignal.any([o.signal, localAbort.signal]);
    const session = await this.backend.attach(
      {
        terminal: address,
        cols: o.cols,
        rows: o.rows,
        ...(o.display ? { display: o.display } : {}),
      },
      combined,
      { peerId: this.peerId, signal: combined },
    );

    const it = session.output[Symbol.asyncIterator]();
    try {
      const first = await it.next();
      if (first.done || first.value.kind !== "ready") {
        throw new Error("Terminal attach failed: no opening frame");
      }
    } catch (e) {
      localAbort.abort();
      session.detach();
      throw e;
    }

    let ended = false;
    const stop = () => {
      ended = true;
      if (!localAbort.signal.aborted) localAbort.abort();
      session.detach();
      void it.return?.().catch?.(() => {});
    };

    void (async () => {
      try {
        while (!combined.aborted && !ended) {
          const item = await it.next();
          if (combined.aborted || ended) break;
          const x = item.value;
          if (item.done || x.kind === "lost") {
            o.onEnd({ kind: "lost" });
            break;
          }
          if (x.kind === "data") {
            await o.onData(x.bytes);
          } else if (x.kind === "closed") {
            o.onEnd(mapClosedReason(x.reason));
            break;
          }
        }
      } catch (e) {
        if (!ended && !combined.aborted) {
          o.onEnd({ kind: "lost", message: toError(e).message });
        }
      } finally {
        stop();
      }
    })();

    return {
      input(bytes, automatic = false) {
        if (!ended && !combined.aborted && bytes.length) {
          session.input(bytes, automatic);
        }
      },
      resize(cols, rows) {
        if (!ended && !combined.aborted) session.resize(cols, rows);
      },
      focus(active) {
        if (!ended && !combined.aborted) session.focus(active);
      },
      facts(display) {
        if (!ended && !combined.aborted) session.facts(display);
      },
      detach: stop,
    };
  }
}

export function createDirectTransport(
  backend: WorkbenchBackend,
  options?: DirectAdapterOptions,
): WorkbenchTransport {
  return new DirectBackendTransport(backend, options);
}

export function createDirectClient(
  backend: WorkbenchBackend,
  options?: DirectAdapterOptions,
): WorkbenchClient {
  return createWorkbenchClient(createDirectTransport(backend, options));
}
