import type { TerminalEnd } from "../protocol/index.ts";

export const INPUT_CHUNK_BYTES = 16384;
export const MAX_PASTE_FILE_BYTES = 12 * 1024 * 1024;

type Base64Uint8Array = Uint8Array & { toBase64?: () => string };
type Base64Uint8ArrayCtor = Uint8ArrayConstructor & {
  fromBase64?: (input: string) => Uint8Array;
};

/** Fast base64 encoder: uses native V8/Chromium toBase64, Node Buffer SIMD, or chunked btoa. */
export function encodeBase64(bytes: Uint8Array): string {
  const native = (bytes as Base64Uint8Array).toBase64;
  if (typeof native === "function") {
    return native.call(bytes);
  }
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return buf.toString("base64");
  }
  let s = "";
  for (let i = 0; i < bytes.length; i += INPUT_CHUNK_BYTES) {
    s += String.fromCharCode(...bytes.subarray(i, i + INPUT_CHUNK_BYTES));
  }
  return btoa(s);
}

/** Fast base64 decoder: uses native V8/Chromium fromBase64, Node Buffer SIMD view, or atob. */
export function decodeBase64(s: string): Uint8Array {
  const native = (Uint8Array as Base64Uint8ArrayCtor).fromBase64;
  if (typeof native === "function") {
    return native(s);
  }
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(s, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(s);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const encode = encodeBase64;
export const decode = decodeBase64;

export function mapClosedReason(reason: unknown): TerminalEnd {
  const obj = reason && typeof reason === "object" ? (reason as Record<string, unknown>) : null;
  const why = obj && "reason" in obj ? obj.reason : reason;
  const code = obj && typeof obj.exit_code === "number" ? obj.exit_code : undefined;
  return {
    kind: why === "exited" || why === "killed" ? "exited" : "lost",
    message: typeof why === "string" ? why : undefined,
    code,
  };
}
