import * as React from "react";
import { useT } from "../i18n.ts";
import {
  combineStickyStroke,
  DPAD_KEYS,
  setBoundedDraft,
  shouldSubmitComposerEnter,
  swipePage,
  toggleStickyModifier,
  TOUCH_KEY_PAGES,
  type StickyModifiers,
  type TouchKeyItem,
} from "../model/touch-input.ts";
import { transferredFiles } from "../surface/clipboard.ts";
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconClipboard,
  IconClose,
  IconDpad,
  IconKeyboard,
  IconMic,
  IconPaperclip,
  IconPencil,
  IconReturn,
  IconSpinner,
} from "./Icons.tsx";

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult:
    | ((ev: { results: ArrayLike<{ isFinal: boolean; 0?: { transcript?: string } }> }) => void)
    | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as Record<string, unknown>;
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === "function" ? (ctor as SpeechRecognitionCtor) : null;
}

export interface TouchDockProps {
  terminalKey: string;
  isTouchPrimary: boolean;
  disabled: boolean;
  sticky: StickyModifiers;
  onStickyChange: React.Dispatch<React.SetStateAction<StickyModifiers>>;
  onSendKey: (stroke: string) => void;
  onSendText: (text: string) => void;
  onSubmitComposer: (text: string) => void;
  onPasteClipboard: () => Promise<void>;
  onAttachFiles: (files: readonly File[]) => Promise<string | null>;
  onFocusTerminal: () => void;
  onBlurTerminal: () => void;
  onNotice: (message: string) => void;
}

const DOUBLE_TAP_MS = 360;
const REPEAT_DELAY_MS = 360;
const REPEAT_INTERVAL_MS = 75;
const WHEEL_COOLDOWN_MS = 240;

function tapHaptic() {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(6);
    }
  } catch {}
}

export const TouchDock = React.memo(function TouchDock({
  terminalKey,
  isTouchPrimary,
  disabled,
  sticky,
  onStickyChange,
  onSendKey,
  onSendText,
  onSubmitComposer,
  onPasteClipboard,
  onAttachFiles,
  onFocusTerminal,
  onBlurTerminal,
  onNotice,
}: TouchDockProps) {
  const t = useT();
  const dockRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLTextAreaElement>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const draftsRef = React.useRef(new Map<string, string>());
  const lastHeightRef = React.useRef(0);
  const lastWheelAtRef = React.useRef(0);

  const [composerOpen, setComposerOpen] = React.useState(false);
  const [dpadOpen, setDpadOpen] = React.useState(false);
  const [page, setPage] = React.useState(0);
  const [pageDir, setPageDir] = React.useState<"left" | "right" | "none">("none");
  const [draft, setDraftState] = React.useState("");
  const [uploading, setUploading] = React.useState(false);
  const [listening, setListening] = React.useState(false);
  const [keyboardActive, setKeyboardActive] = React.useState(false);

  const terminalKeyRef = React.useRef(terminalKey);
  terminalKeyRef.current = terminalKey;

  const setDraft = React.useCallback((updater: string | ((prev: string) => string)) => {
    setDraftState((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater;
      setBoundedDraft(draftsRef.current, terminalKeyRef.current, next);
      return next;
    });
  }, []);

  // Swap to the per-terminal draft when switching tabs/panes/peek.
  React.useEffect(() => {
    setDraftState(draftsRef.current.get(terminalKey) ?? "");
  }, [terminalKey]);

  const selectPage = React.useCallback((next: number) => {
    setPage((cur) => {
      if (next === cur) return cur;
      setPageDir(next > cur ? "left" : "right");
      return next;
    });
  }, []);

  const stickyRef = React.useRef(sticky);
  stickyRef.current = sticky;
  const lastModTapRef = React.useRef<{ which: "ctrl" | "alt" | null; at: number }>({
    which: null,
    at: 0,
  });
  const speechRef = React.useRef<SpeechRecognitionLike | null>(null);
  const repeatTimerRef = React.useRef<{
    delay?: ReturnType<typeof setTimeout>;
    interval?: ReturnType<typeof setInterval>;
    repeated?: boolean;
  }>({});

  const stopRepeat = React.useCallback(() => {
    if (repeatTimerRef.current.delay !== undefined) {
      clearTimeout(repeatTimerRef.current.delay);
      repeatTimerRef.current.delay = undefined;
    }
    if (repeatTimerRef.current.interval !== undefined) {
      clearInterval(repeatTimerRef.current.interval);
      repeatTimerRef.current.interval = undefined;
    }
  }, []);

  React.useEffect(() => {
    return () => {
      stopRepeat();
      try {
        speechRef.current?.stop();
      } catch {}
      speechRef.current = null;
    };
  }, [stopRepeat]);

  // Track whether an xterm helper textarea currently holds soft-keyboard focus.
  React.useEffect(() => {
    const syncFocus = () => {
      const el = document.activeElement;
      setKeyboardActive(
        !!(
          el &&
          el.classList.contains("xterm-helper-textarea") &&
          el.getAttribute("inputmode") !== "none"
        ),
      );
    };
    syncFocus();
    document.addEventListener("focusin", syncFocus);
    document.addEventListener("focusout", syncFocus);
    return () => {
      document.removeEventListener("focusin", syncFocus);
      document.removeEventListener("focusout", syncFocus);
    };
  }, []);

  // Auto-size composer textarea smoothly up to 5 rows without redundant reflows.
  React.useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || !composerOpen) {
      lastHeightRef.current = 0;
      return;
    }
    el.style.height = "auto";
    const nextH = Math.min(120, Math.max(30, el.scrollHeight));
    el.style.height = `${nextH}px`;
    lastHeightRef.current = nextH;
  }, [draft, composerOpen]);

  // Dismiss floating D-pad on outside tap or Escape.
  React.useEffect(() => {
    if (!dpadOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && dockRef.current?.contains(target)) return;
      setDpadOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDpadOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [dpadOpen]);

  const insertIntoComposer = React.useCallback((chunk: string) => {
    const el = inputRef.current;
    if (!el) {
      setDraft((prev) => prev + chunk);
      return;
    }
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    setDraft((prev) => prev.slice(0, start) + chunk + prev.slice(end));
    requestAnimationFrame(() => {
      if (!inputRef.current) return;
      const pos = start + chunk.length;
      inputRef.current.focus();
      inputRef.current.setSelectionRange(pos, pos);
    });
  }, []);

  const fireKeyStroke = React.useCallback(
    (baseStroke: string) => {
      if (disabled) return;
      tapHaptic();
      const { stroke, nextMods } = combineStickyStroke(baseStroke, stickyRef.current);
      if (nextMods !== stickyRef.current) onStickyChange(nextMods);
      onSendKey(stroke);
    },
    [disabled, onSendKey, onStickyChange],
  );

  const fireLiteralText = React.useCallback(
    (text: string) => {
      if (disabled) return;
      const cur = stickyRef.current;
      if (cur.ctrl !== "off" || cur.alt !== "off") {
        const { stroke, nextMods } = combineStickyStroke(text, cur);
        onStickyChange(nextMods);
        onSendKey(stroke);
        return;
      }
      if (composerOpen && document.activeElement === inputRef.current) {
        insertIntoComposer(text);
        return;
      }
      onSendText(text);
    },
    [disabled, composerOpen, insertIntoComposer, onSendKey, onSendText, onStickyChange],
  );

  const triggerKeyItem = React.useCallback(
    (item: TouchKeyItem) => {
      if (disabled) return;
      if (item.kind === "modifier" && item.modifier) {
        const now = Date.now();
        const isDouble =
          lastModTapRef.current.which === item.modifier &&
          now - lastModTapRef.current.at <= DOUBLE_TAP_MS;
        lastModTapRef.current = { which: item.modifier, at: now };
        onStickyChange((prev) => toggleStickyModifier(prev, item.modifier!, isDouble));
        return;
      }
      if (item.kind === "dpad") {
        setDpadOpen((open) => !open);
        return;
      }
      if (item.kind === "key" && item.stroke) {
        fireKeyStroke(item.stroke);
        return;
      }
      if (item.kind === "text" && item.text) {
        fireLiteralText(item.text);
      }
    },
    [disabled, fireKeyStroke, fireLiteralText, onStickyChange],
  );

  const startRepeatableAction = React.useCallback(
    (action: () => void, repeatable: boolean, immediate = true) => {
      stopRepeat();
      repeatTimerRef.current.repeated = false;
      if (immediate) action();
      if (!repeatable) return;
      repeatTimerRef.current.delay = setTimeout(() => {
        repeatTimerRef.current.repeated = true;
        action();
        repeatTimerRef.current.interval = setInterval(action, REPEAT_INTERVAL_MS);
      }, REPEAT_DELAY_MS);
    },
    [stopRepeat],
  );

  // Horizontal swipe gesture across the shortcut pill to flip pages smoothly.
  const swipeRef = React.useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    swiped: boolean;
  } | null>(null);

  const onPillPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    swipeRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      swiped: false,
    };
  };

  const onPillPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = swipeRef.current;
    if (!s || s.pointerId !== e.pointerId || s.swiped) return;
    const dx = e.clientX - s.startX;
    const dy = e.clientY - s.startY;
    if (Math.abs(dx) >= 36 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      s.swiped = true;
      stopRepeat();
      setPage((cur) => {
        const next = swipePage(cur, dx);
        if (next !== cur) setPageDir(next > cur ? "left" : "right");
        return next;
      });
    }
  };

  const onPillPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (swipeRef.current?.pointerId === e.pointerId) {
      swipeRef.current = null;
    }
    stopRepeat();
  };

  const onPillWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const delta = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(delta) < 12) return;
    const now = Date.now();
    if (now - lastWheelAtRef.current < WHEEL_COOLDOWN_MS) return;
    lastWheelAtRef.current = now;
    setPage((cur) => {
      const next = swipePage(cur, delta > 0 ? -40 : 40);
      if (next !== cur) setPageDir(next > cur ? "left" : "right");
      return next;
    });
  };

  const attachFiles = React.useCallback(
    async (files: readonly File[]) => {
      if (!files.length || disabled) return;
      setUploading(true);
      try {
        const quoted = await onAttachFiles(files);
        if (quoted) {
          const curDraft = draftsRef.current.get(terminalKeyRef.current) ?? "";
          const sep = curDraft && !/\s$/.test(curDraft) ? " " : "";
          insertIntoComposer(sep + quoted + " ");
        }
      } catch (err) {
        onNotice(
          t("touchUploadFailed", { error: err instanceof Error ? err.message : String(err) }),
        );
      } finally {
        setUploading(false);
      }
    },
    [disabled, insertIntoComposer, onAttachFiles, onNotice, t],
  );

  const handleSubmit = React.useCallback(() => {
    if (disabled) return;
    tapHaptic();
    const text = draft;
    if (text.length > 0) {
      setDraft("");
      onSubmitComposer(text);
    } else {
      fireKeyStroke("enter");
    }
  }, [disabled, draft, setDraft, onSubmitComposer, fireKeyStroke]);

  const handlePasteClick = React.useCallback(async () => {
    if (disabled) return;
    try {
      const clip = navigator.clipboard;
      if (clip?.read) {
        try {
          const items = await clip.read();
          const hasImage = items.some((item) => item.types.some((mt) => mt.startsWith("image/")));
          if (hasImage) {
            await onPasteClipboard();
            return;
          }
          for (const item of items) {
            if (item.types.includes("text/plain")) {
              const text = await (await item.getType("text/plain")).text();
              if (text) {
                insertIntoComposer(text);
                return;
              }
            }
          }
        } catch {
          // Fall through to readText or terminal paste
        }
      }
      if (clip?.readText) {
        const text = await clip.readText();
        if (text) {
          insertIntoComposer(text);
          return;
        }
      }
      await onPasteClipboard();
    } catch (e) {
      onNotice(t("touchPasteFailed", { error: e instanceof Error ? e.message : String(e) }));
    }
  }, [disabled, onPasteClipboard, insertIntoComposer, onNotice, t]);

  const handleFilesSelected = React.useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = "";
      await attachFiles(files);
    },
    [attachFiles],
  );

  const handleVoiceToggle = React.useCallback(() => {
    if (listening && speechRef.current) {
      try {
        speechRef.current.stop();
      } catch {}
      speechRef.current = null;
      setListening(false);
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      onNotice(t("touchComposerVoiceUnsupported"));
      return;
    }
    try {
      const rec = new Ctor();
      rec.lang = t("_lang") === "zh" ? "zh-CN" : "en-US";
      rec.continuous = false;
      rec.interimResults = false;
      rec.onresult = (ev) => {
        let spoken = "";
        for (let i = 0; i < ev.results.length; i++) {
          const res = ev.results[i];
          if (res?.isFinal && res[0]?.transcript) spoken += res[0].transcript;
        }
        if (spoken.trim()) {
          insertIntoComposer(spoken);
        }
      };
      rec.onerror = (ev) => {
        setListening(false);
        speechRef.current = null;
        if (ev.error && ev.error !== "aborted" && ev.error !== "no-speech") {
          onNotice(t("touchComposerVoiceFailed", { error: ev.error }));
        }
      };
      rec.onend = () => {
        setListening(false);
        speechRef.current = null;
      };
      speechRef.current = rec;
      setListening(true);
      rec.start();
    } catch (err) {
      setListening(false);
      speechRef.current = null;
      onNotice(
        t("touchComposerVoiceFailed", { error: err instanceof Error ? err.message : String(err) }),
      );
    }
  }, [listening, insertIntoComposer, onNotice, t]);

  const toggleComposer = () => {
    setComposerOpen((open) => {
      const next = !open;
      if (next) {
        setDpadOpen(false);
        requestAnimationFrame(() => inputRef.current?.focus());
      } else {
        inputRef.current?.blur();
      }
      return next;
    });
  };

  const toggleKeyboard = () => {
    setDpadOpen(false);
    if (keyboardActive) {
      onBlurTerminal();
    } else {
      if (composerOpen) setComposerOpen(false);
      onFocusTerminal();
    }
  };

  const currentKeys = TOUCH_KEY_PAGES[page] ?? TOUCH_KEY_PAGES[0]!;

  return (
    <div
      ref={dockRef}
      className="hd-touch-dock"
      role="region"
      aria-label={t("touchDockAria")}
      data-disabled={disabled ? "true" : undefined}
      data-composer={composerOpen ? "open" : undefined}
    >
      <div className="hd-touch-dock-inner">
        {composerOpen && (
          <div className="hd-touch-composer">
            <textarea
              ref={inputRef}
              className="hd-touch-composer-input"
              rows={1}
              value={draft}
              disabled={disabled}
              placeholder={t("touchComposerPlaceholder")}
              aria-label={t("touchComposerAria")}
              autoComplete="off"
              autoCorrect="on"
              spellCheck={false}
              onChange={(e) => setDraft(e.target.value)}
              onPaste={(e) => {
                const files = e.clipboardData ? transferredFiles(e.clipboardData) : [];
                if (!files.length) return;
                e.preventDefault();
                void attachFiles(files);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (shouldSubmitComposerEnter(e, isTouchPrimary)) {
                  e.preventDefault();
                  handleSubmit();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setComposerOpen(false);
                  if (isTouchPrimary) inputRef.current?.blur();
                  else onFocusTerminal();
                }
              }}
            />
            <div className="hd-touch-composer-bar">
              <div className="hd-touch-composer-tools">
                <button
                  type="button"
                  className="hd-touch-tool-btn"
                  disabled={disabled}
                  aria-label={t("touchComposerPaste")}
                  title={t("touchComposerPaste")}
                  onClick={() => void handlePasteClick()}
                >
                  <IconClipboard size={16} strokeWidth={1.65} />
                </button>
                <button
                  type="button"
                  className="hd-touch-tool-btn"
                  disabled={disabled || uploading}
                  aria-label={t("touchComposerAttach")}
                  title={t("touchComposerAttach")}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {uploading ? (
                    <IconSpinner size={16} strokeWidth={1.65} />
                  ) : (
                    <IconPaperclip size={16} strokeWidth={1.65} />
                  )}
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => void handleFilesSelected(e)}
                />
              </div>
              <div className="hd-touch-composer-tools">
                {draft.length > 0 && (
                  <button
                    type="button"
                    className="hd-touch-tool-btn hd-touch-clear-btn"
                    aria-label={t("touchComposerClear")}
                    title={t("touchComposerClear")}
                    onClick={() => {
                      setDraft("");
                      inputRef.current?.focus();
                    }}
                  >
                    <IconClose size={15} strokeWidth={1.7} />
                  </button>
                )}
                <button
                  type="button"
                  className={`hd-touch-tool-btn${listening ? " hd-touch-mic-active" : ""}`}
                  disabled={disabled}
                  aria-pressed={listening}
                  aria-label={
                    listening ? t("touchComposerVoiceStop") : t("touchComposerVoiceStart")
                  }
                  title={listening ? t("touchComposerVoiceStop") : t("touchComposerVoiceStart")}
                  onClick={handleVoiceToggle}
                >
                  <IconMic size={16} strokeWidth={1.65} />
                </button>
                <button
                  type="button"
                  className="hd-touch-send-btn"
                  data-has-draft={draft.length > 0 ? "true" : undefined}
                  disabled={disabled}
                  aria-label={t("touchComposerSend")}
                  title={t("touchComposerSend")}
                  onPointerDown={(e) => {
                    // Keep keyboard open on mobile when tapping send while composing.
                    if (composerOpen) e.preventDefault();
                  }}
                  onClick={handleSubmit}
                >
                  <IconReturn size={16} strokeWidth={1.85} />
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="hd-touch-row">
          {dpadOpen && (
            <div className="hd-touch-dpad" role="group" aria-label={t("touchDpadAria")}>
              {DPAD_KEYS.map((dir) => (
                <button
                  key={dir.id}
                  type="button"
                  className={`hd-touch-dpad-btn hd-touch-dpad-${dir.id}`}
                  aria-label={dir.ariaLabel}
                  disabled={disabled}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                    startRepeatableAction(() => fireKeyStroke(dir.stroke), true);
                  }}
                  onPointerUp={stopRepeat}
                  onPointerCancel={stopRepeat}
                  onLostPointerCapture={stopRepeat}
                >
                  {dir.id === "up" ? (
                    <IconChevronUp size={20} strokeWidth={1.85} />
                  ) : dir.id === "down" ? (
                    <IconChevronDown size={20} strokeWidth={1.85} />
                  ) : dir.id === "left" ? (
                    <IconChevronLeft size={20} strokeWidth={1.85} />
                  ) : (
                    <IconChevronRight size={20} strokeWidth={1.85} />
                  )}
                </button>
              ))}
            </div>
          )}

          <div
            className="hd-touch-keys-pill"
            aria-label={t("touchKeyPageAria", {
              page: page + 1,
              total: TOUCH_KEY_PAGES.length,
            })}
            onPointerDown={onPillPointerDown}
            onPointerMove={onPillPointerMove}
            onPointerUp={onPillPointerEnd}
            onPointerCancel={onPillPointerEnd}
            onWheel={onPillWheel}
          >
            <div key={page} className="hd-touch-keys-grid" data-dir={pageDir}>
              {currentKeys.map((item) => {
                const modState = item.modifier ? sticky[item.modifier] : undefined;
                const isActive =
                  (item.kind === "dpad" && dpadOpen) ||
                  (modState !== undefined && modState !== "off");
                const title =
                  modState === "locked"
                    ? t("touchModifierLocked", { key: item.label })
                    : modState === "once"
                      ? t("touchModifierArmed", { key: item.label })
                      : item.ariaLabel;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="hd-touch-key"
                    data-sticky={modState && modState !== "off" ? modState : undefined}
                    data-active={isActive ? "true" : undefined}
                    aria-label={item.ariaLabel}
                    aria-pressed={
                      item.kind === "modifier" || item.kind === "dpad" ? isActive : undefined
                    }
                    aria-expanded={item.kind === "dpad" ? dpadOpen : undefined}
                    title={title}
                    disabled={disabled}
                    onPointerDown={(e) => {
                      // Prevent stealing focus from xterm / composer so the OS soft keyboard stays steady.
                      e.preventDefault();
                      if (item.repeatable) {
                        startRepeatableAction(
                          () => {
                            if (!swipeRef.current?.swiped) triggerKeyItem(item);
                          },
                          true,
                          false,
                        );
                      }
                    }}
                    onPointerUp={(e) => {
                      const repeated = repeatTimerRef.current.repeated;
                      stopRepeat();
                      if (swipeRef.current?.swiped || repeated) return;
                      if (e.pointerType !== "mouse" || e.button === 0) {
                        triggerKeyItem(item);
                      }
                    }}
                    onPointerCancel={stopRepeat}
                    onClick={(e) => {
                      // Keyboard accessibility fallback (Enter/Space on focused button).
                      if (e.detail === 0) triggerKeyItem(item);
                    }}
                  >
                    {item.kind === "dpad" ? <IconDpad size={17} /> : item.label}
                  </button>
                );
              })}
            </div>
            <div className="hd-touch-dots" role="tablist" aria-label={t("touchDockAria")}>
              {TOUCH_KEY_PAGES.map((_, idx) => (
                <button
                  key={idx}
                  type="button"
                  role="tab"
                  className="hd-touch-dot"
                  aria-selected={idx === page}
                  aria-label={t("touchKeyPageAria", {
                    page: idx + 1,
                    total: TOUCH_KEY_PAGES.length,
                  })}
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => selectPage(idx)}
                />
              ))}
            </div>
          </div>

          <div className="hd-touch-mode-pill">
            <button
              type="button"
              className="hd-touch-mode-btn"
              data-active={keyboardActive ? "true" : undefined}
              aria-pressed={keyboardActive}
              aria-label={t("touchKeyboardToggle")}
              title={t("touchKeyboardToggle")}
              disabled={disabled}
              onPointerDown={(e) => e.preventDefault()}
              onClick={toggleKeyboard}
            >
              <IconKeyboard size={16} strokeWidth={1.65} />
            </button>
            <span className="hd-touch-mode-sep" aria-hidden="true" />
            <button
              type="button"
              className="hd-touch-mode-btn"
              data-active={composerOpen ? "true" : undefined}
              data-has-draft={!composerOpen && draft.length > 0 ? "true" : undefined}
              aria-pressed={composerOpen}
              aria-label={t("touchComposerToggle")}
              title={t("touchComposerToggle")}
              disabled={disabled}
              onPointerDown={(e) => e.preventDefault()}
              onClick={toggleComposer}
            >
              <IconPencil size={15} strokeWidth={1.65} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});
