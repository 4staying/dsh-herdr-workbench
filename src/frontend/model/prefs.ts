import { defaultKeys, parseKeys, type Keymap } from "./keymap.ts";
import type { MobileChromeMode, TouchBarMode } from "./touch-input.ts";
import type { TerminalSettings, WorkbenchTheme } from "../surface/contracts.ts";
export type { WorkbenchTheme, TouchBarMode, MobileChromeMode };
export const WORKBENCH_THEMES: readonly WorkbenchTheme[] = [
  "soft-dark",
  "warm-dark",
  "paper-light",
  "follow-dsh",
];
export const TOUCH_BAR_MODES: readonly TouchBarMode[] = ["auto", "on", "off"];
export const MOBILE_CHROME_MODES: readonly MobileChromeMode[] = ["auto", "floating", "classic"];
export interface Prefs extends TerminalSettings {
  theme: WorkbenchTheme;
  touchBar: TouchBarMode;
  mobileChrome: MobileChromeMode;
  zoom: number;
  alerts: boolean;
  sounds: boolean;
  keys: Keymap;
}
export const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform);
/** Merge stored preferences without trusting their types or ranges: a bad value
 * must never scale the page to zero or replace the key map with a string. */
export function cleanPrefs(raw: unknown): Prefs {
  const out = defaults();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const source = raw as Record<string, unknown>;
  const num = (key: keyof Prefs, min: number, max: number) => {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value))
      (out as any)[key] = Math.min(max, Math.max(min, value));
  };
  if (
    typeof source.theme === "string" &&
    (WORKBENCH_THEMES as readonly string[]).includes(source.theme)
  )
    out.theme = source.theme as WorkbenchTheme;
  if (
    typeof source.touchBar === "string" &&
    (TOUCH_BAR_MODES as readonly string[]).includes(source.touchBar)
  )
    out.touchBar = source.touchBar as TouchBarMode;
  if (
    typeof source.mobileChrome === "string" &&
    (MOBILE_CHROME_MODES as readonly string[]).includes(source.mobileChrome)
  )
    out.mobileChrome = source.mobileChrome as MobileChromeMode;
  num("zoom", 0.5, 3);
  num("fontSize", 7, 60);
  num("lineHeight", 1, 2);
  num("minimumContrastRatio", 1, 21);
  num("fontWeight", 100, 900);
  num("fontWeightBold", 100, 900);
  num("scrollSpeed", 0.1, 5);
  num("cellWidth", 0.8, 2);
  if (typeof source.fontFamily === "string" && source.fontFamily.length <= 200)
    out.fontFamily = source.fontFamily;
  for (const key of [
    "alerts",
    "sounds",
    "copyOnSelect",
    "clipboardWrite",
    "softenDarkBackgrounds",
    "macOptionIsMeta",
    "paneScrollbars",
  ] as const)
    if (typeof source[key] === "boolean") (out as any)[key] = source[key];
  if (source.keys && typeof source.keys === "object")
    try {
      out.keys = parseKeys(JSON.stringify(source.keys));
    } catch {
      /* keep defaults */
    }
  return out;
}
export const defaults = (): Prefs => ({
  theme: "soft-dark",
  touchBar: "auto",
  mobileChrome: "auto",
  zoom: 1,
  alerts: false,
  sounds: true,
  fontSize: 14,
  lineHeight: 1,
  softenDarkBackgrounds: false,
  copyOnSelect: true,
  clipboardWrite: true,
  fontWeight: 500,
  fontWeightBold: 700,
  scrollSpeed: 1,
  cellWidth: 1,
  paneScrollbars: true,
  keys: defaultKeys(isMac()),
});
