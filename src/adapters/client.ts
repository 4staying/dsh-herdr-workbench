import type {
  MethodInput,
  MethodResult,
  StreamHandle,
  StreamItemOf,
  SurfaceAttach,
  SurfacePaste,
  UnaryMethod,
  WorkbenchClient,
  WorkbenchTransport,
} from "../protocol/index.ts";
import { encodeBase64, MAX_PASTE_FILE_BYTES } from "./codec.ts";

/**
 * High-performance frontend client over any pluggable WorkbenchTransport.
 * Uses zero-copy binary paths (`attach`, `pasteFileBytes`) whenever the transport
 * supports them, and transparently falls back to base64 wire RPC otherwise.
 */
export class WorkbenchClientAdapter implements WorkbenchClient {
  readonly transport: WorkbenchTransport;

  constructor(transport: WorkbenchTransport) {
    this.transport = transport;
  }

  call<K extends UnaryMethod>(
    method: K,
    request: MethodInput<K>,
    signal?: AbortSignal,
  ): Promise<MethodResult<K>> {
    return this.transport.call(method, request, signal);
  }

  stream<K extends "watch" | "screen">(
    method: K,
    request: MethodInput<K>,
    signal: AbortSignal,
  ): Promise<StreamHandle<StreamItemOf<K>>> {
    return this.transport.stream(method, request, signal);
  }

  attach: SurfaceAttach = (address, options) => this.transport.attach(address, options);

  pasteFiles: SurfacePaste = async (terminal, files, signal) => {
    const paths: string[] = [];
    for (const file of files) {
      signal.throwIfAborted();
      if (file.size > MAX_PASTE_FILE_BYTES) {
        throw new Error("File exceeds the 12 MiB paste limit");
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      signal.throwIfAborted();
      const name = file.name || "clipboard.png";
      const path = this.transport.pasteFileBytes
        ? await this.transport.pasteFileBytes(terminal, name, bytes, signal)
        : await this.transport.call(
            "pasteFile",
            { terminal, name, data: encodeBase64(bytes) },
            signal,
          );
      signal.throwIfAborted();
      paths.push(path);
    }
    return paths;
  };
}

export function createWorkbenchClient(transport: WorkbenchTransport): WorkbenchClient {
  return new WorkbenchClientAdapter(transport);
}
