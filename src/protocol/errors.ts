export const PROTOCOL_ERROR_CODES = [
  "unauthorized",
  "invalid_request",
  "not_found",
  "conflict",
  "timeout",
  "unavailable",
  "cancelled",
  "failed",
] as const;

export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number];

export interface ProtocolErrorOptions {
  code?: ProtocolErrorCode;
  kind?: string;
  hint?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  readonly kind: string;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(message: string, options: ProtocolErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ProtocolError";
    this.code = options.code ?? "failed";
    this.kind = options.kind ?? "error";
    if (options.hint !== undefined) this.hint = options.hint;
    if (options.details !== undefined) this.details = options.details;
  }
}

export function toError(e: unknown): Error {
  if (e instanceof Error) return e;
  if (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string") {
    return Object.assign(new Error((e as { message: string }).message), e);
  }
  return new Error(String(e));
}

function inferErrorCode(e: unknown, kind?: string): ProtocolErrorCode {
  if (e instanceof ProtocolError) return e.code;
  if (e && typeof e === "object") {
    const name = (e as { name?: unknown }).name;
    if (name === "ZodError") return "invalid_request";
    if (name === "AbortError") return "cancelled";
  }
  if (kind === "conflict") return "conflict";
  if (kind === "not_found") return "not_found";
  if (kind === "timeout") return "timeout";
  if (kind === "unauthorized" || kind === "forbidden") return "unauthorized";
  return "failed";
}

export function toProtocolError(e: unknown): ProtocolError {
  if (e instanceof ProtocolError) return e;
  const obj = e && typeof e === "object" ? (e as Record<string, unknown>) : undefined;
  const kind = typeof obj?.kind === "string" ? obj.kind : undefined;
  const hint = typeof obj?.hint === "string" ? obj.hint : undefined;
  const details =
    obj?.details && typeof obj.details === "object" && !Array.isArray(obj.details)
      ? (obj.details as Record<string, unknown>)
      : undefined;
  const message =
    e instanceof Error ? e.message : typeof obj?.message === "string" ? obj.message : String(e);
  return new ProtocolError(message, {
    code: inferErrorCode(e, kind),
    kind: kind ?? "error",
    hint,
    details,
    cause: e,
  });
}
