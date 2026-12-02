import {
  toError,
  type MethodInput,
  type MethodResult,
  type StreamHandle,
  type StreamItemOf,
  type TerminalAttachOptions,
  type TerminalChannel,
  type UnaryMethod,
  type WireAttachOutputFrame,
  type WireUplinkItem,
  type WorkbenchTransport,
} from "../protocol/index.ts";
import { decodeBase64, encodeBase64, INPUT_CHUNK_BYTES, mapClosedReason } from "./codec.ts";

export interface WireStreamHandle<TOut = any, TIn = unknown> extends AsyncIterable<TOut> {
  send?(item: TIn): void;
  dispose(): void;
}

/**
 * Minimal JSON+base64 wire contract for any remote client transport
 * (DSH Typert, WebSocket JSON-RPC, HTTP/2 stream, etc.).
 */
export interface WireClientEndpoints {
  call(method: string, request: unknown, signal?: AbortSignal): Promise<unknown>;
  stream(method: string, request: unknown, signal: AbortSignal): Promise<WireStreamHandle>;
}

/**
 * Adapts any JSON+base64 WireClientEndpoints to WorkbenchTransport.
 * Handles attach framing, 16 KiB input chunking, base64 encode/decode, and stream teardown.
 */
export class WireClientTransport implements WorkbenchTransport {
  private readonly wire: WireClientEndpoints;

  constructor(wire: WireClientEndpoints) {
    this.wire = wire;
  }

  call<K extends UnaryMethod>(
    method: K,
    request: MethodInput<K>,
    signal?: AbortSignal,
  ): Promise<MethodResult<K>> {
    return this.wire.call(method, request, signal) as Promise<MethodResult<K>>;
  }

  stream<K extends "watch" | "screen">(
    method: K,
    request: MethodInput<K>,
    signal: AbortSignal,
  ): Promise<StreamHandle<StreamItemOf<K>>> {
    return this.wire.stream(method, request, signal) as Promise<StreamHandle<StreamItemOf<K>>>;
  }

  async attach(address: string, o: TerminalAttachOptions): Promise<TerminalChannel> {
    const handle = (await this.wire.stream(
      "attach",
      {
        terminal: address,
        cols: o.cols,
        rows: o.rows,
        ...(o.display ? { display: o.display } : {}),
      },
      o.signal,
    )) as WireStreamHandle<WireAttachOutputFrame, WireUplinkItem>;

    const it = handle[Symbol.asyncIterator]();
    try {
      const first = await it.next();
      if (first.done || first.value.kind !== "ready") {
        throw new Error("Terminal attach failed: no opening frame");
      }
    } catch (e) {
      handle.dispose();
      throw e;
    }

    let ended = false;
    void (async () => {
      try {
        while (!o.signal.aborted && !ended) {
          const item = await it.next();
          if (o.signal.aborted || ended) break;
          const x = item.value;
          if (item.done || x.kind === "lost") {
            o.onEnd({ kind: "lost" });
            break;
          }
          if (x.kind === "data") {
            await o.onData(decodeBase64(x.data));
          } else if (x.kind === "closed") {
            o.onEnd(mapClosedReason(x.reason));
            break;
          }
        }
      } catch (e) {
        if (!ended && !o.signal.aborted) {
          o.onEnd({ kind: "lost", message: toError(e).message });
        }
      } finally {
        ended = true;
        handle.dispose();
      }
    })();

    const send = (x: WireUplinkItem) => {
      if (!ended && !o.signal.aborted) handle.send?.(x);
    };

    return {
      input(bytes, automatic = false) {
        for (let i = 0; i < bytes.length; i += INPUT_CHUNK_BYTES) {
          send({
            kind: "input",
            data: encodeBase64(bytes.subarray(i, i + INPUT_CHUNK_BYTES)),
            automatic,
          });
        }
      },
      resize(cols, rows) {
        send({ kind: "resize", cols, rows });
      },
      focus(active) {
        send({ kind: "focus", active });
      },
      facts(display) {
        send({ kind: "facts", display });
      },
      detach() {
        ended = true;
        handle.dispose();
      },
    };
  }
}
