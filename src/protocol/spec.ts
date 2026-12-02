import { toJSONSchema, type ZodType } from "zod";
import { PROTOCOL_ERROR_CODES } from "./errors.ts";
import {
  METHOD_MODES,
  METHOD_NAMES,
  PROTOCOL_VERSION,
  losslessJsonObjectSchema,
  losslessJsonSchema,
  methodSchemas,
  wireUplinkSchema,
  type Method,
  type MethodMode,
} from "./schemas.ts";

export interface ProtocolMethodSpec {
  mode: MethodMode;
  input: Record<string, unknown>;
  uplink?: Record<string, unknown>;
}

export interface ProtocolSpec {
  $schema: string;
  protocolVersion: typeof PROTOCOL_VERSION;
  errorCodes: readonly string[];
  methods: Record<Method, ProtocolMethodSpec>;
}

function schemaToJson(schema: ZodType): Record<string, unknown> {
  return toJSONSchema(schema, {
    unrepresentable: "any",
    override(ctx) {
      if (ctx.zodSchema === losslessJsonObjectSchema) {
        ctx.jsonSchema.type = "object";
        ctx.jsonSchema.additionalProperties = true;
      } else if (ctx.zodSchema === losslessJsonSchema) {
        delete ctx.jsonSchema.type;
      }
    },
  }) as Record<string, unknown>;
}

/**
 * Export a language-agnostic Draft 2020-12 JSON Schema contract for all
 * backend RPCs, streams, and bidirectional attach uplinks.
 * Useful for implementing or generating compatible backends in Rust, Go, etc.
 */
export function exportProtocolSpec(): ProtocolSpec {
  const uplinkJson = schemaToJson(wireUplinkSchema);
  const methods = Object.fromEntries(
    METHOD_NAMES.map((name) => {
      const mode = METHOD_MODES[name];
      const spec: ProtocolMethodSpec = {
        mode,
        input: schemaToJson(methodSchemas[name]),
      };
      if (mode === "duplex") spec.uplink = uplinkJson;
      return [name, spec];
    }),
  ) as Record<Method, ProtocolMethodSpec>;

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    protocolVersion: PROTOCOL_VERSION,
    errorCodes: PROTOCOL_ERROR_CODES,
    methods,
  };
}
