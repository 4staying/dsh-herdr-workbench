import type {
  ScreenEvent,
  TerminalDisplay,
  UnaryMethod,
  WatchSnapshot,
} from "../protocol/index.ts";

export const BINARY_HEADER_BYTES = 9;

export const BinaryFrameType = {
  /** Server -> client terminal output bytes (with monotonic per-channel seq). */
  DATA_DOWN: 1,
  /** Client -> server user terminal input bytes. */
  DATA_UP: 2,
  /** Client -> server automatic VT reply bytes. */
  DATA_UP_AUTO: 3,
} as const;

export type BinaryFrameKind = (typeof BinaryFrameType)[keyof typeof BinaryFrameType];

export interface DecodedBinaryFrame {
  type: BinaryFrameKind;
  channelId: number;
  seq: number;
  payload: Uint8Array;
}

export function encodeBinaryFrame(
  type: BinaryFrameKind,
  channelId: number,
  seq: number,
  payload: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(BINARY_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, type);
  view.setUint32(1, channelId >>> 0, false);
  view.setUint32(5, seq >>> 0, false);
  out.set(payload, BINARY_HEADER_BYTES);
  return out;
}

export function decodeBinaryFrame(raw: Uint8Array): DecodedBinaryFrame | null {
  if (raw.byteLength < BINARY_HEADER_BYTES) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const type = view.getUint8(0);
  if (
    type !== BinaryFrameType.DATA_DOWN &&
    type !== BinaryFrameType.DATA_UP &&
    type !== BinaryFrameType.DATA_UP_AUTO
  ) {
    return null;
  }
  const channelId = view.getUint32(1, false);
  const seq = view.getUint32(5, false);
  const payload = raw.subarray(BINARY_HEADER_BYTES);
  return { type, channelId, seq, payload };
}

export interface ResumeChannelState {
  id: number;
  lastSeq: number;
  visible?: boolean;
}

export interface ResumeChannelResult {
  id: number;
  status: "resumed" | "reset" | "missing";
  replayed: number;
  nextSeq?: number;
}

export type ClientMessage =
  | {
      type: "hello";
      clientId: string;
      resume?: boolean;
      lastWatchSeq?: number;
      channels?: ResumeChannelState[];
    }
  | { type: "ping"; id: number; ts: number }
  | { type: "rpc"; id: number; method: UnaryMethod; request: unknown }
  | { type: "rpc_cancel"; id: number }
  | { type: "watch_open"; id: number }
  | { type: "watch_close"; id: number }
  | { type: "screen_open"; id: number; request: { id: string } }
  | { type: "screen_close"; id: number }
  | {
      type: "attach_open";
      id: number;
      request: { terminal: string; cols: number; rows: number; display?: TerminalDisplay };
      visible?: boolean;
    }
  | { type: "attach_resize"; id: number; cols: number; rows: number }
  | { type: "attach_focus"; id: number; active: boolean }
  | { type: "attach_facts"; id: number; display: TerminalDisplay }
  | { type: "attach_visibility"; id: number; visible: boolean }
  | { type: "attach_credit"; id: number; bytes: number }
  | { type: "attach_close"; id: number };

export interface SerializedProtocolError {
  message: string;
  code?: string;
  kind?: string;
}

export type ServerMessage =
  | {
      type: "welcome";
      resumed: boolean;
      watchActive?: boolean;
      serverTime: number;
      graceMs: number;
      windowBytes: number;
      historyLines: number;
      keepaliveMs: number;
      deadTimeoutMs: number;
      rpcTimeoutMs: number;
      channels?: ResumeChannelResult[];
    }
  | { type: "pong"; id: number; ts: number; serverTime: number }
  | { type: "rpc_result"; id: number; ok: true; value: unknown }
  | { type: "rpc_result"; id: number; ok: false; error: SerializedProtocolError }
  | { type: "watch_snapshot"; id: number; seq: number; snapshot: WatchSnapshot }
  | { type: "watch_error"; id: number; error: SerializedProtocolError }
  | { type: "screen_event"; id: number; event: ScreenEvent }
  | { type: "screen_error"; id: number; error: SerializedProtocolError }
  | { type: "attach_ready"; id: number; resumed?: boolean }
  | { type: "attach_reset"; id: number; reason: string }
  | { type: "attach_closed"; id: number; reason: unknown }
  | { type: "attach_lost"; id: number; message?: string };

export const DEFAULT_WEB_CONFIG = {
  host: "127.0.0.1",
  port: 8787,
  graceMs: 5 * 60 * 1000,
  rpcTimeoutMs: 60_000,
  keepaliveMs: 15_000,
  deadTimeoutMs: 90_000,
  slowRttMs: 2_000,
  silentWarnMs: 15_000,
  bufferBytes: 1024 * 1024,
  windowBytes: 512 * 1024,
  highWaterBytes: 256 * 1024,
  historyLines: 500,
  watchCoalesceMs: 150,
  outputCoalesceMs: 16,
  outputCoalesceMaxBytes: 64 * 1024,
  compressThresholdBytes: 1024,
} as const;

export const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export function isValidClientId(value: unknown): value is string {
  return typeof value === "string" && CLIENT_ID_PATTERN.test(value);
}
