// Browser-only surface. No process, socket or host service is touched here.
import type {
  SurfaceAttach,
  SurfacePaste,
  TerminalAttachOptions,
  TerminalChannel,
  TerminalDisplay,
  TerminalEnd,
} from "../../protocol/index.ts";

export type {
  SurfaceAttach,
  SurfacePaste,
  TerminalAttachOptions,
  TerminalChannel,
  TerminalDisplay as SurfaceDisplay,
  TerminalEnd,
};
export interface SurfaceTerminal {
  /** Address as exposed by the client: t7 or machine/t7; not a display name. */
  address: string;
  parent?: string | null;
  state?: string | null;
  /** OSC 7501 word from core. Absent is not idle and never implies an Agent. */
  status?: string | null;
  turn?: number;
  labels?: Readonly<Record<string, string>>;
  pane?: string | null;
  space?: string | null;
  tab?: string | null;
  spaceName?: string;
  title?: string;
  name?: string;
  template?: string;
  program?: { name?: string; key?: string } | null;
  seq?: number;
}
export type AgentAction =
  "focus" | "peek" | "keep" | "keep-right" | "keep-down" | "park" | "pin" | "unpin" | "unread";
export type AgentActionHandler = (action: AgentAction, address: string) => void | Promise<unknown>;
export interface KnownAgent {
  key: string;
  name: string;
  run: readonly string[];
  installed: boolean;
}
export interface LaunchRequest {
  machine: string | null;
  argv?: string[];
  folder?: string;
  task?: string;
}
export type TerminalDispatch = {
  (command: string, args?: Record<string, unknown>): boolean;
  /** Commands from scripts and the palette can await actual clipboard/transfer
   * completion, with rejects for invalid input or unavailable capabilities. */
  execute?(command: string, args?: Record<string, unknown>): Promise<boolean>;
};
export type WorkbenchTheme = "soft-dark" | "warm-dark" | "paper-light" | "follow-dsh";
export interface TerminalSettings {
  theme?: WorkbenchTheme;
  fontSize?: number;
  fontFamily?: string;
  scrollback?: number;
  lineHeight?: number;
  /** Omitted means automatic. An explicit 1 disables contrast correction. */
  minimumContrastRatio?: number;
  softenDarkBackgrounds?: boolean;
  fontWeight?: number;
  fontWeightBold?: number;
  scrollSpeed?: number;
  cellWidth?: number;
  paneScrollbars?: boolean;
  copyOnSelect?: boolean;
  clipboardWrite?: boolean;
  macOptionIsMeta?: boolean;
}
export interface TerminalPaneProps {
  address: string;
  attach: SurfaceAttach;
  pasteFiles?: SurfacePaste;
  focused?: boolean;
  liveAddresses?: readonly string[];
  onFocus?(address: string): void;
  onPeek?(address: string): void;
  onViewed?(address: string, looking: boolean): void;
  /** Set false when an overlay covers this terminal. */
  visible?: boolean;
  /** Suppress automatic terminal focus and virtual keyboard popups on mobile/touch/narrow viewports. */
  suppressAutoFocus?: boolean;
  onStatus?(address: string, kind: "ready" | "lost" | "exited", message?: string): void;
  settings?: TerminalSettings;
  registerCommands?(address: string, dispatch: TerminalDispatch): void | (() => void);
  /** Let the workbench resolve custom bindings before the platform defaults. */
  onShortcut?(event: KeyboardEvent, dispatch: TerminalDispatch): "handled" | "terminal" | undefined;
  rightClick?: "program" | "menu";
  onContextMenu?(address: string, x: number, y: number): void;
  /** Resolve only against this terminal's machine; never interpret a remote path as local. */
  onPathLink?(address: string, path: string): void | Promise<unknown>;
  /** Optional transform for user-typed input (e.g. sticky touch ctrl/alt modifiers). */
  transformInput?(text: string): string;
}
