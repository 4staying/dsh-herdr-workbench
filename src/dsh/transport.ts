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
  ready: Promise<unknown> = Promise.resolve(),
): WireClientEndpoints {
  const endpoints = (): any => {
    const remote = read();
    if (!remote) throw new Error("Herdr Remote is not mounted yet; please retry shortly.");
    return remote;
  };
  return {
    async call(method, request) {
      await ready;
      const result = await endpoints()[method](request);
      if (!result.ok) throw toError(result.error);
      return result.value;
    },
    async stream(method, request, signal): Promise<WireStreamHandle> {
      await ready;
      return endpoints()[method](request, signal);
    },
  };
}

export function createDshTransport(
  read: () => any,
  ready: Promise<unknown> = Promise.resolve(),
): WorkbenchTransport {
  return new WireClientTransport(createDshWireEndpoints(read, ready));
}

export function createDshClient(
  read: () => any,
  ready: Promise<unknown> = Promise.resolve(),
): WorkbenchClient {
  return createWorkbenchClient(createDshTransport(read, ready));
}
