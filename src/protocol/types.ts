import type { MethodInput, StreamMethod, UnaryMethod } from "./schemas.ts";

export interface CallContext {
  /** Stable identifier of the calling peer/session (used by ScreenBus ownership). */
  peerId: string;
  signal?: AbortSignal;
}

export interface BackendCapabilities {
  topology: "local" | "hub" | "remote";
  localLinks: boolean;
  coreSelection: boolean;
  screenBus: boolean;
  binaryAttach: boolean;
}

export interface TerminalDisplay {
  fg: string;
  bg: string;
  cursor: string;
  cell: [number, number];
}

export type TerminalEnd = {
  kind: "lost" | "exited";
  message?: string;
  code?: number;
  /** True when the remote replay buffer rotated; viewer may clear & auto-reattach. */
  reset?: boolean;
};

export interface TerminalAttachOptions {
  cols: number;
  rows: number;
  display?: TerminalDisplay;
  signal: AbortSignal;
  /** Deliver bytes unchanged (including split UTF-8 and VT sequences). */
  onData(bytes: Uint8Array): void | Promise<void>;
  onEnd(event: TerminalEnd): void;
}

export interface TerminalChannel {
  input(bytes: Uint8Array, automatic?: boolean): void;
  resize(cols: number, rows: number): void;
  focus?(active: boolean): void;
  facts?(display: TerminalDisplay): void;
  /** Optional hint letting remote transports pause background tab output pushes. */
  visible?(shown: boolean): void;
  /** Optional transport-measured RTT (ms) for high-latency scroll pacing. */
  getRttMs?(): number | undefined;
  /** This viewer only. Never park, close a pane or kill a process. */
  detach(): void;
}

export type SurfaceAttach = (
  address: string,
  options: TerminalAttachOptions,
) => Promise<TerminalChannel>;

export type SurfacePaste = (
  address: string,
  files: readonly File[],
  signal: AbortSignal,
) => Promise<readonly string[]>;

/** Binary-native attach frames used between backend and zero-copy/binary adapters. */
export type AttachInputFrame =
  | { kind: "input"; bytes: Uint8Array; automatic: boolean }
  | { kind: "resize"; cols: number; rows: number }
  | { kind: "focus"; active: boolean }
  | { kind: "facts"; display: TerminalDisplay };

export type AttachOutputFrame =
  | { kind: "ready" }
  | { kind: "data"; bytes: Uint8Array }
  | { kind: "closed"; reason: unknown }
  | { kind: "lost" };

/** JSON+base64 wire frames used by JSON-framed transports (DSH Typert, JSON WebSocket, etc.). */
export type WireAttachOutputFrame =
  | { kind: "ready" }
  | { kind: "data"; data: string }
  | { kind: "closed"; reason: unknown }
  | { kind: "lost" };

export interface WatchSnapshot {
  seq: number;
  terminals: Record<string, any>[];
  docs: boolean;
  machines?: boolean;
  exited?: string[];
  launchErrors?: { terminal: string; message: string }[];
}

export type ScreenEvent =
  { ready: true } | { ticket: string; command: string; args: Record<string, unknown> };

export type CoreCandidateSource = "configured" | "path" | "usual" | "login";

export type CoreCandidateOrigin =
  | "configured"
  | "homebrew"
  | "app-bundle"
  | "local-bin"
  | "cargo"
  | "mise"
  | "nix"
  | "system"
  | "custom";

export interface CoreCandidate {
  path: string;
  resolvedPath: string;
  version: string;
  source: CoreCandidateSource;
  origin: CoreCandidateOrigin;
  aliases: string[];
}

export interface CoreCandidateItem extends CoreCandidate {
  displayPath: string;
  resolvedDisplayPath: string | null;
  selected: boolean;
}

export interface CoreCandidatesPayload {
  candidates: CoreCandidateItem[];
  selectedPath: string | null;
  session: string | null;
  configuredPath: string | null;
  configuredError: string | null;
  hostname: string;
}

export interface ProgramsPayload {
  agents: { key: string; name: string; run: string[] }[];
  programs: Record<string, { name?: string; match?: string[]; run?: string[] }>;
  shells: string[];
  interpreters: string[];
  source: "user" | "shipped";
  error: string | null;
}

export interface DocGetPayload {
  version: number;
  value: unknown;
}

export interface DocSetPayload {
  version: number;
  value: unknown;
  conflict: boolean;
}

export interface CoreStatusPayload {
  version: string;
  managed: string | null;
}

export interface CoreUpdateCheckPayload extends CoreStatusPayload {
  latest: string;
  ready: string | null;
  checked: number;
}

export interface MachinesPayload {
  machines: Record<string, any>[];
}

export interface SshHost {
  alias: string;
  aliases: string[];
  hostname: string | null;
  user: string | null;
}

export interface RevealLinkResult {
  path: string;
}

export interface KillResult {
  terminals: string[];
}

export interface MethodResultMap {
  hello: Record<string, any>;
  machines: MachinesPayload;
  getTerminal: Record<string, any>;
  revealLocalLink: RevealLinkResult;
  programs: ProgramsPayload;
  docGet: DocGetPayload;
  docSet: DocSetPayload;
  run: string;
  label: unknown;
  keep: unknown;
  kill: KillResult;
  sshHosts: SshHost[];
  coreCandidates: CoreCandidatesPayload;
  selectCore: CoreCandidatesPayload;
  coreStatus: CoreStatusPayload;
  checkCoreUpdate: CoreUpdateCheckPayload;
  machineRepair: unknown;
  machineAdd: unknown;
  machineRename: unknown;
  machineRemove: unknown;
  machineUpdate: unknown;
  coreUpdate: unknown;
  installedAgents: string[];
  folders: string[];
  pasteFile: string;
  screens: string[];
  execute: unknown;
  reply: boolean;
}

export type MethodResult<K extends UnaryMethod> = MethodResultMap[K];

export interface StreamItemMap {
  watch: WatchSnapshot;
  screen: ScreenEvent;
  attach: WireAttachOutputFrame;
}

export type StreamItemOf<K extends StreamMethod> = StreamItemMap[K];

export type AttachRequest = MethodInput<"attach">;
