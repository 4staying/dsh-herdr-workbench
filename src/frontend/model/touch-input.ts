import { sendKey } from "../surface/keys.ts";

export type TouchBarMode = "auto" | "on" | "off";

export type MobileChromeMode = "auto" | "floating" | "classic";

export interface MobileFabPos {
  edge: "left" | "right";
  /** Normalized vertical position in [0, 1] inside the safe vertical track. */
  yRatio: number;
}

export const DEFAULT_MOBILE_FAB_POS: MobileFabPos = {
  edge: "right",
  yRatio: 0.03,
};

export type StickyState = "off" | "once" | "locked";

export interface StickyModifiers {
  ctrl: StickyState;
  alt: StickyState;
}

export const INITIAL_STICKY_MODIFIERS: StickyModifiers = {
  ctrl: "off",
  alt: "off",
};

export type TouchKeyKind = "key" | "modifier" | "dpad" | "text";

export interface TouchKeyItem {
  id: string;
  label: string;
  /** Accessible / title key description */
  ariaLabel: string;
  kind: TouchKeyKind;
  /** Key stroke passed to terminal.send_key (for kind === "key") */
  stroke?: string;
  /** Literal text sent to terminal (for kind === "text") */
  text?: string;
  /** Modifier name (for kind === "modifier") */
  modifier?: "ctrl" | "alt";
  /** Whether holding the key should auto-repeat */
  repeatable?: boolean;
}

export const TOUCH_KEY_PAGES: readonly (readonly TouchKeyItem[])[] = [
  // Page 1: Core modifiers & escape/tab (matches mobile dock primary bar)
  [
    { id: "esc", label: "esc", ariaLabel: "Escape", kind: "key", stroke: "escape" },
    {
      id: "ctrl",
      label: "ctrl",
      ariaLabel: "Control modifier",
      kind: "modifier",
      modifier: "ctrl",
    },
    { id: "alt", label: "alt", ariaLabel: "Alt modifier", kind: "modifier", modifier: "alt" },
    { id: "tab", label: "tab", ariaLabel: "Tab", kind: "key", stroke: "tab", repeatable: true },
    {
      id: "shift-tab",
      label: "⇧tab",
      ariaLabel: "Shift+Tab",
      kind: "key",
      stroke: "shift-tab",
      repeatable: true,
    },
  ],
  // Page 2: D-pad launcher & essential control signals
  [
    { id: "dpad", label: "arrows", ariaLabel: "Arrow keys pad", kind: "dpad" },
    { id: "ctrl-c", label: "^C", ariaLabel: "Ctrl+C (Interrupt)", kind: "key", stroke: "ctrl-c" },
    { id: "ctrl-d", label: "^D", ariaLabel: "Ctrl+D (EOF)", kind: "key", stroke: "ctrl-d" },
    { id: "ctrl-z", label: "^Z", ariaLabel: "Ctrl+Z (Suspend)", kind: "key", stroke: "ctrl-z" },
    { id: "ctrl-l", label: "^L", ariaLabel: "Ctrl+L (Clear)", kind: "key", stroke: "ctrl-l" },
  ],
  // Page 3: Navigation & editing
  [
    { id: "home", label: "home", ariaLabel: "Home", kind: "key", stroke: "home" },
    { id: "end", label: "end", ariaLabel: "End", kind: "key", stroke: "end" },
    {
      id: "pgup",
      label: "pgup",
      ariaLabel: "Page Up",
      kind: "key",
      stroke: "pageup",
      repeatable: true,
    },
    {
      id: "pgdn",
      label: "pgdn",
      ariaLabel: "Page Down",
      kind: "key",
      stroke: "pagedown",
      repeatable: true,
    },
    {
      id: "del",
      label: "del",
      ariaLabel: "Delete",
      kind: "key",
      stroke: "delete",
      repeatable: true,
    },
  ],
  // Page 4: Hard-to-reach shell symbols
  [
    { id: "sym-slash", label: "/", ariaLabel: "Slash /", kind: "text", text: "/" },
    { id: "sym-dash", label: "-", ariaLabel: "Hyphen -", kind: "text", text: "-" },
    { id: "sym-pipe", label: "|", ariaLabel: "Pipe |", kind: "text", text: "|" },
    { id: "sym-tilde", label: "~", ariaLabel: "Tilde ~", kind: "text", text: "~" },
    { id: "sym-backslash", label: "\\", ariaLabel: "Backslash \\", kind: "text", text: "\\" },
  ],
] as const;

export const DPAD_KEYS = [
  { id: "up", stroke: "up", ariaLabel: "Arrow Up" },
  { id: "left", stroke: "left", ariaLabel: "Arrow Left" },
  { id: "down", stroke: "down", ariaLabel: "Arrow Down" },
  { id: "right", stroke: "right", ariaLabel: "Arrow Right" },
] as const;

/**
 * Toggle a sticky modifier.
 * - Tapping when off arms it as one-shot ("once").
 * - Double-tapping within `doubleTapMs` (while "once") promotes it to "locked".
 * - Tapping again after the double-tap window or when "locked" turns it "off".
 */
export function toggleStickyModifier(
  mods: StickyModifiers,
  which: "ctrl" | "alt",
  isDoubleTap: boolean,
): StickyModifiers {
  const cur = mods[which];
  let next: StickyState;
  if (cur === "off") next = "once";
  else if (cur === "once") next = isDoubleTap ? "locked" : "off";
  else next = "off";
  return { ...mods, [which]: next };
}

export function hasActiveSticky(mods: StickyModifiers): boolean {
  return mods.ctrl !== "off" || mods.alt !== "off";
}

export function consumeOneShotModifiers(mods: StickyModifiers): StickyModifiers {
  if (mods.ctrl !== "once" && mods.alt !== "once") return mods;
  return {
    ctrl: mods.ctrl === "once" ? "off" : mods.ctrl,
    alt: mods.alt === "once" ? "off" : mods.alt,
  };
}

/** Combine active sticky modifiers with a base terminal keystroke (e.g., "up", "tab", "shift-tab"). */
export function combineStickyStroke(
  baseStroke: string,
  mods: StickyModifiers,
): { stroke: string; nextMods: StickyModifiers } {
  const parts = new Set<string>();
  let key = baseStroke;
  for (;;) {
    const m = /^(ctrl|alt|shift)-(.+)$/i.exec(key);
    if (!m) break;
    parts.add(m[1]!.toLowerCase());
    key = m[2]!;
  }
  const usedSticky = mods.ctrl !== "off" || mods.alt !== "off";
  if (mods.ctrl !== "off") parts.add("ctrl");
  if (mods.alt !== "off") parts.add("alt");
  const ordered = [
    ...(parts.has("ctrl") ? ["ctrl"] : []),
    ...(parts.has("alt") ? ["alt"] : []),
    ...(parts.has("shift") ? ["shift"] : []),
    key,
  ];
  return {
    stroke: ordered.join("-"),
    nextMods: usedSticky ? consumeOneShotModifiers(mods) : mods,
  };
}

/**
 * Transform soft-keyboard typed input when sticky ctrl/alt modifiers are armed.
 * Multi-character chunks (e.g., IME commits or paste) or escape sequences pass through untouched.
 */
export function applyStickyToTypedText(
  text: string,
  mods: StickyModifiers,
): { output: string; nextMods: StickyModifiers; applied: boolean } {
  if (!hasActiveSticky(mods) || !text) {
    return { output: text, nextMods: mods, applied: false };
  }
  // Only transform single printable characters / space / backspace / enter
  const chars = [...text];
  if (chars.length !== 1) {
    return { output: text, nextMods: mods, applied: false };
  }
  const ch = chars[0]!;
  // Do not rewrite existing escape/control sequences except Enter/Backspace/Tab
  const code = ch.charCodeAt(0);
  let keyName: string | null = null;
  if (ch === "\r" || ch === "\n") keyName = "enter";
  else if (ch === "\t") keyName = "tab";
  else if (ch === "\x7f" || ch === "\x08") keyName = "backspace";
  else if (code >= 0x20 && code <= 0x7e) keyName = ch;
  if (!keyName) {
    return { output: text, nextMods: mods, applied: false };
  }
  const { stroke, nextMods } = combineStickyStroke(keyName, mods);
  try {
    const output = sendKey(stroke, false);
    return { output, nextMods, applied: true };
  } catch {
    return { output: text, nextMods: consumeOneShotModifiers(mods), applied: false };
  }
}

/** Resolve next page index from a horizontal swipe delta. */
export function swipePage(
  current: number,
  deltaX: number,
  pageCount = TOUCH_KEY_PAGES.length,
  thresholdPx = 36,
): number {
  if (pageCount <= 1 || Math.abs(deltaX) < thresholdPx) return current;
  if (deltaX < 0) return Math.min(pageCount - 1, current + 1);
  return Math.max(0, current - 1);
}

/** Decide whether the touch input dock should be shown. */
export function shouldShowTouchDock(
  mode: TouchBarMode,
  env: { width: number; coarsePointer: boolean; hoverNone: boolean },
): boolean {
  if (mode === "on") return true;
  if (mode === "off") return false;
  return env.coarsePointer || env.hoverNone || (env.width > 0 && env.width <= 768);
}

/**
 * Decide whether automatic keyboard focus (auto-focusing terminals on connect/switch/close-find,
 * accidental touch taps on the terminal canvas, or modal `autoFocus` inputs) must be suppressed
 * so mobile, tablet, and narrow screens never pop up the soft keyboard unexpectedly.
 */
export function shouldSuppressAutoKeyboard(env: {
  width: number;
  coarsePointer: boolean;
  hoverNone: boolean;
}): boolean {
  return env.coarsePointer || env.hoverNone || (env.width > 0 && env.width <= 768);
}

/**
 * Decide whether the mobile floating chrome mode should collapse fixed top bars
 * (`.hd-top`, `.hd-tabs`, single-pane `.hd-pane-head`) into a floating trigger + sheet.
 *
 * - `"floating"`: always collapse top chrome into the floating hub.
 * - `"classic"`: always keep the traditional top bar, tab strip, and pane header.
 * - `"auto"`: activate on phone-sized viewports (<= 540px wide), touch phones (<= 640px wide),
 *   or landscape phone viewports (touch, <= 960px wide and <= 460px tall), leaving tablets
 *   (even with an open virtual keyboard) and desktop untouched.
 */
export function shouldUseMobileFloatingChrome(
  mode: MobileChromeMode,
  env: { width: number; height: number; coarsePointer: boolean; hoverNone: boolean },
): boolean {
  if (mode === "floating") return true;
  if (mode === "classic") return false;
  const isTouch = env.coarsePointer || env.hoverNone;
  if (env.width > 0 && env.width <= 540) return true;
  if (isTouch && env.width > 0 && env.width <= 640) return true;
  if (isTouch && env.width > 0 && env.width <= 960 && env.height > 0 && env.height <= 460)
    return true;
  return false;
}

/** Validate and normalize a stored floating trigger position. */
export function cleanMobileFabPos(raw: unknown): MobileFabPos {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_MOBILE_FAB_POS };
  const obj = raw as Record<string, unknown>;
  const edge = obj.edge === "left" || obj.edge === "right" ? obj.edge : DEFAULT_MOBILE_FAB_POS.edge;
  const yRatio =
    typeof obj.yRatio === "number" && Number.isFinite(obj.yRatio)
      ? Math.max(0, Math.min(1, obj.yRatio))
      : DEFAULT_MOBILE_FAB_POS.yRatio;
  return { edge, yRatio };
}

/**
 * Compute pixel `top` for the floating trigger inside the workbench viewport,
 * keeping it clear of top/bottom margins and the bottom TouchDock.
 */
export function computeFabTopPx(
  yRatio: number,
  containerHeight: number,
  fabHeight = 36,
  topMargin = 10,
  bottomMargin = 14,
): number {
  const usable = Math.max(0, containerHeight - fabHeight - topMargin - bottomMargin);
  const clamped = Number.isFinite(yRatio) ? Math.max(0, Math.min(1, yRatio)) : 0;
  return Math.round(topMargin + clamped * usable);
}

/** Convert a pointer drop point inside the container into a snapped edge + normalized yRatio. */
export function snapMobileFabPos(
  localX: number,
  localTopY: number,
  containerWidth: number,
  containerHeight: number,
  fabHeight = 36,
  topMargin = 10,
  bottomMargin = 14,
): MobileFabPos {
  const edge: "left" | "right" = localX < containerWidth / 2 ? "left" : "right";
  const usable = Math.max(1, containerHeight - fabHeight - topMargin - bottomMargin);
  const yRatio = Math.max(0, Math.min(1, (localTopY - topMargin) / usable));
  return { edge, yRatio };
}

/** Encode an SGR 1006 mouse wheel event for mouse-tracking TUIs (tmux, vim, Claude Code, etc.). */
export function sgrMouseWheel(direction: "up" | "down", col: number, row: number): string {
  const button = direction === "up" ? 64 : 65;
  const cx = Math.max(1, Math.round(col));
  const cy = Math.max(1, Math.round(row));
  return `\x1b[<${button};${cx};${cy}M`;
}

/** Accumulate vertical touch drag pixels into discrete terminal scroll lines. */
export function consumeTouchScrollPixels(
  accumulatedPx: number,
  rowHeightPx: number,
): { lines: number; remainderPx: number } {
  const step = Math.max(10, rowHeightPx || 18);
  const lines = Math.trunc(accumulatedPx / step);
  return {
    lines,
    remainderPx: accumulatedPx - lines * step,
  };
}

/**
 * Decide whether pressing Enter in the command composer should submit.
 * - Cmd/Ctrl+Enter always submits (desktop, iPad hardware keyboard, or mobile).
 * - Plain Enter (without Shift/Alt) submits on non-touch desktop environments;
 *   on touch-primary devices, Return inserts a newline while the circular Send button submits.
 */
export function shouldSubmitComposerEnter(
  ev: { key: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean },
  isTouchPrimary: boolean,
): boolean {
  if (ev.key !== "Enter") return false;
  if (ev.metaKey || ev.ctrlKey) return true;
  if (isTouchPrimary) return false;
  return !ev.shiftKey && !ev.altKey;
}

/**
 * Keep per-terminal composer drafts in a bounded in-memory LRU map (never written to disk/logs).
 */
export function setBoundedDraft(
  map: Map<string, string>,
  key: string,
  value: string,
  maxEntries = 32,
): void {
  if (!key) return;
  map.delete(key);
  if (value.length > 0) {
    map.set(key, value);
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
}
