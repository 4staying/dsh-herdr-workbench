import { strictObject, type ZodType } from "zod";
import {
  METHOD_NAMES,
  STREAM_METHODS,
  losslessJsonSchema,
  methodSchemas,
  wireUplinkSchema,
  type Method,
  type MethodInput,
} from "../protocol/index.ts";

export const pkg = "@local/dsh-herdr-workbench";
export const ns = "herdrWorkbench";
export const schemas = methodSchemas;
export const uplink = wireUplinkSchema;
export type { Method, MethodInput as Input };

const codec = (typeSymbol: string, schema: ZodType) => ({
  mode: "strict",
  typeSymbol,
  create: () => schema,
});

// Compile both DSH Typert faces directly from the language-agnostic protocol schemas.
export const descriptors = METHOD_NAMES.map((method) => {
  const c = codec(`${method}.request`, methodSchemas[method]);
  const endpoint = `${ns}/${method}`;
  return {
    id: `${pkg}#${endpoint}`,
    namespace: ns,
    service: ns,
    method,
    invocation: { kind: "direct" },
    parameters: [
      {
        name: "request",
        wire: "request",
        source: "json",
        codec: c,
        strictCodec: c,
      },
    ],
    result: codec(`${method}.result`, losslessJsonSchema),
    ...(STREAM_METHODS.has(method)
      ? { mode: "stream", cancellation: { parameter: "signal" } }
      : {}),
    ...(method === "attach"
      ? { uplink: { codec: codec("terminal.input", wireUplinkSchema) } }
      : {}),
    input: () => ({ create: () => strictObject({ request: methodSchemas[method] }) }),
    invoke: (remote: any, input: any, signal?: AbortSignal) =>
      STREAM_METHODS.has(method)
        ? remote[ns][method](input.request, signal)
        : remote[ns][method](input.request),
  };
});

export const TYPERT_REMOTE = {
  package: pkg,
  descriptors,
  methods: Object.fromEntries(descriptors.map((d) => [`${ns}/${d.method}`, d])),
};

export const TYPERT = {
  package: pkg,
  face: "host",
  schemas: [],
  invocations: descriptors,
  model: {
    services: [
      {
        key: ns,
        exportName: "HerdrWorkbench",
        tags: [],
        members: descriptors.map((d) => ({
          name: d.method,
          kind: "method",
          signature: `${d.method}(request${d.mode ? ", signal: AbortSignal" : ""})`,
        })),
        types: [],
      },
    ],
    events: [],
    objects: [],
  },
};
