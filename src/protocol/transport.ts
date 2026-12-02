import type { MethodInput, UnaryMethod } from "./schemas.ts";
import type {
  AttachOutputFrame,
  AttachRequest,
  BackendCapabilities,
  CallContext,
  MethodResult,
  ScreenEvent,
  StreamItemOf,
  SurfaceAttach,
  SurfacePaste,
  TerminalAttachOptions,
  TerminalChannel,
  TerminalDisplay,
  WatchSnapshot,
} from "./types.ts";

/** Native binary terminal session returned by a WorkbenchBackend. */
export interface BackendTerminalSession {
  readonly output: AsyncIterable<AttachOutputFrame>;
  input(bytes: Uint8Array, automatic?: boolean): void;
  resize(cols: number, rows: number): void;
  focus(active: boolean): void;
  facts(display: TerminalDisplay): void;
  detach(): void;
}

/**
 * Standalone, transport-agnostic backend contract.
 * Any backend implementation (local TS HerdrBackend, future remote Hub, or
 * Rust/Go service bridged over gRPC/WS) fulfills this contract.
 */
export interface WorkbenchBackend {
  readonly capabilities: BackendCapabilities;
  call<K extends UnaryMethod>(
    method: K,
    request: MethodInput<K>,
    ctx: CallContext,
  ): Promise<MethodResult<K>>;
  /** Optional zero-copy binary fast path for file uploads (bypasses base64). */
  pasteFileBytes?(
    terminal: string,
    name: string,
    bytes: Uint8Array,
    ctx: CallContext,
  ): Promise<string>;
  watch(signal: AbortSignal, ctx: CallContext): AsyncIterable<WatchSnapshot>;
  screen(id: string, signal: AbortSignal, ctx: CallContext): AsyncIterable<ScreenEvent>;
  attach(
    request: AttachRequest,
    signal: AbortSignal,
    ctx: CallContext,
  ): Promise<BackendTerminalSession>;
  dispose(): void;
}

export interface StreamHandle<T> extends AsyncIterable<T> {
  dispose(): void;
}

/**
 * Pluggable client-side transport contract.
 * Implemented by DshTypertTransport, DirectBackendTransport (zero-copy in-process),
 * or future WebSocket/HTTP2/gRPC Hub transports.
 */
export interface WorkbenchTransport {
  call<K extends UnaryMethod>(
    method: K,
    request: MethodInput<K>,
    signal?: AbortSignal,
  ): Promise<MethodResult<K>>;
  stream<K extends "watch" | "screen">(
    method: K,
    request: MethodInput<K>,
    signal: AbortSignal,
  ): Promise<StreamHandle<StreamItemOf<K>>>;
  attach(address: string, options: TerminalAttachOptions): Promise<TerminalChannel>;
  /** Optional binary upload fast path; WorkbenchClient falls back to base64 pasteFile when absent. */
  pasteFileBytes?(
    terminal: string,
    name: string,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<string>;
}

/**
 * Frontend-facing typed client consumed by Workspace and Workbench UI.
 * Completely independent of DSH, Cordis, Typert, or any underlying wire format.
 */
export interface WorkbenchClient {
  call<K extends UnaryMethod>(
    method: K,
    request: MethodInput<K>,
    signal?: AbortSignal,
  ): Promise<MethodResult<K>>;
  stream<K extends "watch" | "screen">(
    method: K,
    request: MethodInput<K>,
    signal: AbortSignal,
  ): Promise<StreamHandle<StreamItemOf<K>>>;
  attach: SurfaceAttach;
  pasteFiles: SurfacePaste;
}

/**
 * Optional host shell metadata injected into the frontend so the UI stays
 * host-agnostic while seamlessly adapting to DSH, Web, Electron, or Tauri.
 */
export interface HostEnvironment {
  appName: string;
  packageName?: string;
  version: string;
  hostLabel?: string;
  repositoryUrl?: string;
  channel?: string;
  reservedStrokes: ReadonlySet<string>;
  supportsHostTheme: boolean;
}
