import {
  WireClientTransport,
  createWorkbenchClient,
  type WireClientEndpoints,
  type WireStreamHandle,
} from "../adapters/index.ts";
import { toError, type WorkbenchClient, type WorkbenchTransport } from "../protocol/index.ts";

/**
 * Adapts DSH Typert's generated remote namespace (`ctx.remote.herdrWorkbench`)
 * to the transport-agnostic WireClientEndpoints contract.
 */
export function createDshWireEndpoints(
  read: () => any,
  lifetime?: AbortSignal,
): WireClientEndpoints {
  const endpoints = (): any => {
    lifetime?.throwIfAborted();
    const remote = read();
    if (!remote) throw new Error("Herdr Remote is unavailable.");
    return remote;
  };
  return {
    async call(method, request, signal) {
      signal?.throwIfAborted();
      const result = await endpoints()[method](request);
      lifetime?.throwIfAborted();
      signal?.throwIfAborted();
      if (!result.ok) throw toError(result.error);
      return result.value;
    },
    async stream(method, request, signal): Promise<WireStreamHandle> {
      signal.throwIfAborted();
      return endpoints()[method](request, lifetime ? AbortSignal.any([signal, lifetime]) : signal);
    },
  };
}

export function createDshTransport(read: () => any, lifetime?: AbortSignal): WorkbenchTransport {
  return new WireClientTransport(createDshWireEndpoints(read, lifetime));
}

export function createDshClient(read: () => any, lifetime?: AbortSignal): WorkbenchClient {
  return createWorkbenchClient(createDshTransport(read, lifetime));
}
