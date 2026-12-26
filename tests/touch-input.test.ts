import xterm from "@xterm/xterm";
import { pointerPosition, reportWheel } from "../src/frontend/surface/mouse.ts";
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  applyStickyToTypedText,
  cleanMobileFabPos,
  combineStickyStroke,
  computeFabTopPx,
  consumeTouchScrollPixels,
  DEFAULT_MOBILE_FAB_POS,
  DPAD_KEYS,
  INITIAL_STICKY_MODIFIERS,
  setBoundedDraft,
  shouldShowTouchDock,
  shouldSubmitComposerEnter,
  shouldSuppressAutoKeyboard,
  shouldUseMobileFloatingChrome,
  snapMobileFabPos,
  swipePage,
  toggleStickyModifier,
  TOUCH_KEY_PAGES,
} from "../src/frontend/model/touch-input.ts";
import {
  AdaptivePtyScrollPacer,
  MacTrackpadMomentumDetector,
  normalizeWheelDeltaY,
  stepInertia,
  TouchVelocityTracker,
} from "../src/frontend/model/touch-scroll.ts";
import { sendKey } from "../src/frontend/surface/keys.ts";

test("touch key pages expose 4 balanced pages and valid terminal keystrokes", () => {
  assert.equal(TOUCH_KEY_PAGES.length, 4);
  for (const page of TOUCH_KEY_PAGES) {
    assert.equal(page.length, 5);
    for (const item of page) {
      if (item.kind === "key") {
        assert.ok(item.stroke, `missing stroke for ${item.id}`);
        assert.ok(sendKey(item.stroke, false).length > 0, `invalid stroke ${item.stroke}`);
      } else if (item.kind === "text") {
        assert.ok(item.text && item.text.length === 1, `expected single symbol for ${item.id}`);
      }
    }
  }
  assert.deepEqual(
    DPAD_KEYS.map((d) => d.stroke),
    ["up", "left", "down", "right"],
  );
  assert.equal(sendKey("shift-tab", false), "\x1b[Z");
  assert.equal(sendKey("ctrl-c", false), "\x03");
});

test("sticky modifier state machine supports one-shot, double-tap lock, and release", () => {
  let mods = INITIAL_STICKY_MODIFIERS;
  mods = toggleStickyModifier(mods, "ctrl", false);
  assert.deepEqual(mods, { ctrl: "once", alt: "off" });

  // Double-tap while armed promotes to locked.
  mods = toggleStickyModifier(mods, "ctrl", true);
  assert.deepEqual(mods, { ctrl: "locked", alt: "off" });

  // Single tap while locked turns it off.
  mods = toggleStickyModifier(mods, "ctrl", false);
  assert.deepEqual(mods, { ctrl: "off", alt: "off" });

  // Single tap after double-tap window while armed turns it off.
  mods = toggleStickyModifier(mods, "alt", false);
  assert.deepEqual(mods, { ctrl: "off", alt: "once" });
  mods = toggleStickyModifier(mods, "alt", false);
  assert.deepEqual(mods, { ctrl: "off", alt: "off" });
});

test("combineStickyStroke merges modifiers and consumes one-shot while keeping locked", () => {
  const armed = { ctrl: "once" as const, alt: "locked" as const };
  const r1 = combineStickyStroke("up", armed);
  assert.equal(r1.stroke, "ctrl-alt-up");
  assert.deepEqual(r1.nextMods, { ctrl: "off", alt: "locked" });

  const r2 = combineStickyStroke("shift-tab", { ctrl: "off", alt: "once" });
  assert.equal(r2.stroke, "alt-shift-tab");
  assert.equal(sendKey(r2.stroke, false), "\x1b\x1b[Z");
  assert.deepEqual(r2.nextMods, { ctrl: "off", alt: "off" });
});

test("applyStickyToTypedText transforms soft-keyboard characters and ignores multi-char IME/paste", () => {
  const ctrlOnce = { ctrl: "once" as const, alt: "off" as const };
  const c = applyStickyToTypedText("c", ctrlOnce);
  assert.equal(c.applied, true);
  assert.equal(c.output, "\x03");
  assert.deepEqual(c.nextMods, { ctrl: "off", alt: "off" });

  const altLocked = { ctrl: "off" as const, alt: "locked" as const };
  const b = applyStickyToTypedText("b", altLocked);
  assert.equal(b.applied, true);
  assert.equal(b.output, "\x1bb");
  assert.deepEqual(b.nextMods, altLocked);

  // Multi-character IME commit or paste passes through untouched.
  const ime = applyStickyToTypedText("hello", ctrlOnce);
  assert.equal(ime.applied, false);
  assert.equal(ime.output, "hello");
  assert.deepEqual(ime.nextMods, ctrlOnce);

  // Escape sequences are not rewritten.
  const esc = applyStickyToTypedText("\x1b", ctrlOnce);
  assert.equal(esc.applied, false);
  assert.equal(esc.output, "\x1b");
});

test("swipePage clamps cleanly across pages and ignores small jitter", () => {
  assert.equal(swipePage(0, -10), 0);
  assert.equal(swipePage(0, -50), 1);
  assert.equal(swipePage(3, -80), 3);
  assert.equal(swipePage(2, 60), 1);
  assert.equal(swipePage(0, 60), 0);
});

test("shouldShowTouchDock respects auto, on, and off modes across desktop, tablet, and phone", () => {
  assert.equal(
    shouldShowTouchDock("auto", { width: 1280, coarsePointer: false, hoverNone: false }),
    false,
  );
  // iPad / tablet with wide screen and touch pointer
  assert.equal(
    shouldShowTouchDock("auto", { width: 1024, coarsePointer: true, hoverNone: false }),
    true,
  );
  // Narrow phone or narrow split pane on desktop
  assert.equal(
    shouldShowTouchDock("auto", { width: 420, coarsePointer: false, hoverNone: false }),
    true,
  );
  assert.equal(
    shouldShowTouchDock("on", { width: 1440, coarsePointer: false, hoverNone: false }),
    true,
  );
  assert.equal(
    shouldShowTouchDock("off", { width: 390, coarsePointer: true, hoverNone: true }),
    false,
  );
});

test("shouldSuppressAutoKeyboard blocks default keyboard popups on phone, tablet, and narrow screens only", () => {
  // Wide non-touch desktop allows automatic focus
  assert.equal(
    shouldSuppressAutoKeyboard({ width: 1280, coarsePointer: false, hoverNone: false }),
    false,
  );
  // Phone portrait & landscape
  assert.equal(
    shouldSuppressAutoKeyboard({ width: 390, coarsePointer: true, hoverNone: true }),
    true,
  );
  assert.equal(
    shouldSuppressAutoKeyboard({ width: 844, coarsePointer: true, hoverNone: true }),
    true,
  );
  // Tablet / iPad
  assert.equal(
    shouldSuppressAutoKeyboard({ width: 1024, coarsePointer: true, hoverNone: false }),
    true,
  );
  // Narrow screen (even with fine pointer)
  assert.equal(
    shouldSuppressAutoKeyboard({ width: 768, coarsePointer: false, hoverNone: false }),
    true,
  );
  assert.equal(
    shouldSuppressAutoKeyboard({ width: 420, coarsePointer: false, hoverNone: false }),
    true,
  );
});

test("shouldUseMobileFloatingChrome activates on phone portrait, phone landscape, and narrow panes without affecting desktop/tablets", () => {
  // Desktop wide window
  assert.equal(
    shouldUseMobileFloatingChrome("auto", {
      width: 1280,
      height: 800,
      coarsePointer: false,
      hoverNone: false,
    }),
    false,
  );
  // Tablet (iPad portrait & landscape) keeps classic chrome in auto mode
  assert.equal(
    shouldUseMobileFloatingChrome("auto", {
      width: 820,
      height: 1180,
      coarsePointer: true,
      hoverNone: true,
    }),
    false,
  );
  assert.equal(
    shouldUseMobileFloatingChrome("auto", {
      width: 1024,
      height: 768,
      coarsePointer: true,
      hoverNone: true,
    }),
    false,
  );
  // iPad landscape with virtual keyboard open (wide screen, shortened height) stays classic
  assert.equal(
    shouldUseMobileFloatingChrome("auto", {
      width: 1180,
      height: 440,
      coarsePointer: true,
      hoverNone: true,
    }),
    false,
  );
  // Phone portrait
  assert.equal(
    shouldUseMobileFloatingChrome("auto", {
      width: 390,
      height: 844,
      coarsePointer: true,
      hoverNone: true,
    }),
    true,
  );
  // Phone landscape (wide but very short)
  assert.equal(
    shouldUseMobileFloatingChrome("auto", {
      width: 844,
      height: 390,
      coarsePointer: true,
      hoverNone: true,
    }),
    true,
  );
  // Narrow desktop / DevTools mobile preview
  assert.equal(
    shouldUseMobileFloatingChrome("auto", {
      width: 430,
      height: 760,
      coarsePointer: false,
      hoverNone: false,
    }),
    true,
  );
  // Explicit overrides
  assert.equal(
    shouldUseMobileFloatingChrome("floating", {
      width: 1440,
      height: 900,
      coarsePointer: false,
      hoverNone: false,
    }),
    true,
  );
  assert.equal(
    shouldUseMobileFloatingChrome("classic", {
      width: 390,
      height: 844,
      coarsePointer: true,
      hoverNone: true,
    }),
    false,
  );
});

test("mobile floating trigger position sanitizes, clamps, and snaps cleanly to viewport edges", () => {
  assert.deepEqual(cleanMobileFabPos(null), DEFAULT_MOBILE_FAB_POS);
  assert.deepEqual(cleanMobileFabPos({ edge: "center", yRatio: 5 }), {
    edge: "right",
    yRatio: 1,
  });
  assert.deepEqual(cleanMobileFabPos({ edge: "left", yRatio: -0.5 }), {
    edge: "left",
    yRatio: 0,
  });
  assert.equal(computeFabTopPx(0, 600, 36, 10, 72), 10);
  assert.equal(computeFabTopPx(1, 600, 36, 10, 72), 492);
  assert.equal(computeFabTopPx(0.5, 600, 36, 10, 72), 251);

  const leftSnap = snapMobileFabPos(80, 120, 400, 600, 36, 10, 72);
  assert.equal(leftSnap.edge, "left");
  assert.ok(leftSnap.yRatio > 0.2 && leftSnap.yRatio < 0.25);

  const rightSnap = snapMobileFabPos(340, 999, 400, 600, 36, 10, 72);
  assert.equal(rightSnap.edge, "right");
  assert.equal(rightSnap.yRatio, 1);
});

test("touch scroll pixel accumulator produces accurate scroll steps", () => {
  const s1 = consumeTouchScrollPixels(35, 16);
  assert.equal(s1.lines, 2);
  assert.equal(s1.remainderPx, 3);

  const s2 = consumeTouchScrollPixels(-25, 16);
  assert.equal(s2.lines, -1);
  assert.equal(s2.remainderPx, -9);
});

test("shouldSubmitComposerEnter differentiates desktop Enter from touch virtual Return", () => {
  const plainEnter = {
    key: "Enter",
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
  };
  assert.equal(shouldSubmitComposerEnter(plainEnter, false), true);
  assert.equal(shouldSubmitComposerEnter(plainEnter, true), false);
  assert.equal(shouldSubmitComposerEnter({ ...plainEnter, shiftKey: true }, false), false);
  assert.equal(shouldSubmitComposerEnter({ ...plainEnter, metaKey: true }, true), true);
  assert.equal(shouldSubmitComposerEnter({ ...plainEnter, ctrlKey: true }, true), true);
  assert.equal(shouldSubmitComposerEnter({ ...plainEnter, key: "a" }, false), false);
});

test("setBoundedDraft preserves per-terminal drafts with LRU eviction and clears empty values", () => {
  const map = new Map<string, string>();
  setBoundedDraft(map, "t1", "first", 2);
  setBoundedDraft(map, "t2", "second", 2);
  // Touch t1 so t2 becomes oldest
  setBoundedDraft(map, "t1", "first-updated", 2);
  setBoundedDraft(map, "t3", "third", 2);
  assert.deepEqual(
    [...map.entries()],
    [
      ["t1", "first-updated"],
      ["t3", "third"],
    ],
  );
  setBoundedDraft(map, "t1", "", 2);
  assert.deepEqual([...map.entries()], [["t3", "third"]]);
});

test("TouchVelocityTracker estimates fling velocity and zeroes velocity after finger pause", () => {
  const tracker = new TouchVelocityTracker();
  tracker.push(12, 100);
  tracker.push(16, 116);
  tracker.push(20, 132);
  const vFast = tracker.velocity(140);
  assert.ok(vFast > 1.0 && vFast <= 4.5, `expected positive fling velocity, got ${vFast}`);

  // Pausing finger > 75ms before lift must not trigger an accidental fling.
  assert.equal(tracker.velocity(230), 0);
});

test("stepInertia decays consistently across 60Hz and 120Hz and stops sooner in pty mode", () => {
  // Two 8.33ms frames (120Hz) should decay identically to one 16.67ms frame (60Hz).
  const one60 = stepInertia(2.0, 16.667, "local");
  const half1 = stepInertia(2.0, 8.3335, "local");
  const half2 = stepInertia(half1.nextVelocity, 8.3335, "local");
  assert.ok(Math.abs(one60.nextVelocity - half2.nextVelocity) < 1e-6);

  // PTY mode damps significantly faster than local scrollback.
  const localStep = stepInertia(1.5, 16.667, "local");
  const ptyStep = stepInertia(1.5, 16.667, "pty");
  assert.ok(ptyStep.nextVelocity < localStep.nextVelocity);
  assert.equal(stepInertia(0.03, 16.667, "local").done, true);
  assert.equal(stepInertia(0.1, 16.667, "pty").done, true);
});

test("AdaptivePtyScrollPacer stays responsive locally & on fast SSH while protecting slow networks", () => {
  // Fast local terminal (keys stepPx = max(16, round(16 * 1.15)) = 18)
  const local = new AdaptivePtyScrollPacer(false);
  assert.equal(local.allowPtyInertia(100), true);
  assert.equal(local.pushPixels(54, 16, 1, "wheel", 100), true);
  const b1 = local.takeBurst(100);
  assert.deepEqual(b1, { lines: 3, waitMs: 0 });
  local.onOutput(112); // fast 12ms echo
  assert.equal(local.allowPtyInertia(115), true);

  // Silent boundary scroll (already at top/bottom, no output ever arrives):
  // waiting seconds before the next scroll must NEVER poison smoothedRttMs!
  assert.equal(local.pushPixels(36, 16, 1, "wheel", 200), true);
  assert.deepEqual(local.takeBurst(200), { lines: 2, waitMs: 0 });
  // 5 seconds later with zero output in between:
  assert.equal(local.isSlowOrCongested(5200), false);
  assert.ok(local.rttMs < 30, `silent boundary poisoned rttMs to ${local.rttMs}`);
  assert.equal(local.pushPixels(-36, 16, 1, "wheel", 5200), true);
  assert.deepEqual(local.takeBurst(5200), { lines: -2, waitMs: 0 });

  // Fast remote SSH (e.g. LAN 20ms RTT) stays responsive instead of being forced into slow mode.
  const fastRemote = new AdaptivePtyScrollPacer(true);
  assert.equal(fastRemote.isSlowOrCongested(100), false);
  assert.equal(fastRemote.pushPixels(36, 16, 1, "wheel", 100), true);
  assert.deepEqual(fastRemote.takeBurst(100), { lines: 2, waitMs: 0 });
  fastRemote.onOutput(120);
  assert.equal(fastRemote.isSlowOrCongested(130), false);

  // Genuinely slow remote SSH (measured 220ms RTT): bounds backlog, paces on unacked scroll,
  // and flushes immediately on direction flip.
  const slowRemote = new AdaptivePtyScrollPacer(true);
  // Seed real high RTT via actual slow echoes.
  for (let i = 0; i < 4; i++) {
    const t = 1000 + i * 300;
    slowRemote.pushPixels(36, 16, 1, "wheel", t);
    slowRemote.takeBurst(t);
    slowRemote.onOutput(t + 220);
  }
  assert.equal(slowRemote.isSlowOrCongested(2300), true);
  assert.equal(slowRemote.allowPtyInertia(2300), false);
  // Large burst is capped to bounded backlog (6) and emits up to 3 lines in one coalesced packet.
  assert.equal(slowRemote.pushPixels(240, 16, 1, "wheel", 2300), true);
  assert.equal(slowRemote.backlog, 6);
  const r1 = slowRemote.takeBurst(2300);
  assert.deepEqual(r1, { lines: 3, waitMs: 0 });
  assert.equal(slowRemote.backlog, 3);

  // While previous burst is still unacknowledged at t=2340ms, pacer holds back instead of flooding.
  const hold = slowRemote.takeBurst(2340);
  assert.ok(hold && hold.lines === 0 && hold.waitMs > 0);

  // Reversing scroll direction immediately discards stale opposite-direction backlog.
  slowRemote.onOutput(2420);
  assert.equal(slowRemote.pushPixels(-36, 16, 1, "wheel", 2430), true);
  assert.equal(slowRemote.backlog, -2);
  const rev = slowRemote.takeBurst(2550);
  assert.deepEqual(rev, { lines: -2, waitMs: 0 });

  // Fresh-gesture initial impulse: a light 22px nudge in mouse mode (stepPx ~34) responds immediately,
  // and stale sub-step pixels decay after an idle pause (> 280ms) so later light touches never jump.
  const crisp = new AdaptivePtyScrollPacer(false);
  assert.equal(crisp.pushPixels(22, 16, 1, "wheel", 1000, { deltaMode: 0, target: "mouse" }), true);
  assert.deepEqual(crisp.takeBurst(1000), { lines: 1, waitMs: 0 });
  // Sub-threshold 15px followed by > 280ms idle pause clears stale accumulator:
  assert.equal(
    crisp.pushPixels(15, 16, 1, "wheel", 1050, { deltaMode: 0, target: "mouse" }),
    false,
  );
  assert.equal(
    crisp.pushPixels(10, 16, 1, "wheel", 1500, { deltaMode: 0, target: "mouse" }),
    false,
  );
});

test("normalizeWheelDeltaY handles all wheel modes", () => {
  assert.equal(normalizeWheelDeltaY({ deltaY: 24, deltaMode: 0 }, 16, 30), 24);
  assert.equal(normalizeWheelDeltaY({ deltaY: 3, deltaMode: 1 }, 16, 30), 48);
  assert.equal(normalizeWheelDeltaY({ deltaY: 1, deltaMode: 2 }, 16, 30), 480);
});

test("MacTrackpadMomentumDetector separates real macOS flick momentum from steady or re-accelerating finger drags", () => {
  const det = new MacTrackpadMomentumDetector();

  // Steady slow reading drag (e.g., 4px every 16ms for 30 frames) must NEVER trigger momentum.
  let t = 1000;
  for (let i = 0; i < 30; i++) {
    t += 16;
    assert.equal(det.observe(4, t, 0).phase, "active");
  }

  // Real macOS two-finger flick: acceleration peak then monotonic exponential decay (~80 events).
  det.reset();
  t = 2000;
  const activeRamp = [4, 10, 18, 28, 32];
  for (const d of activeRamp) {
    t += 12;
    assert.equal(det.observe(d, t, 0).phase, "active");
  }
  let momentumDetectedAt = -1;
  let v = 29;
  for (let i = 0; i < 60; i++) {
    t += 12;
    const res = det.observe(v, t, 0);
    if (res.phase === "momentum" && momentumDetectedAt < 0) momentumDetectedAt = i;
    v = Math.max(0.5, v * 0.9);
  }
  assert.ok(
    momentumDetectedAt >= 3 && momentumDetectedAt <= 7,
    `expected reliable momentum detection, got index ${momentumDetectedAt}`,
  );

  // Smoothly accelerating fingers back up (10 -> 11 -> 12 -> 14) must exit momentum, never get stuck!
  det.reset();
  t = 4000;
  for (const d of [10, 22, 18, 15, 12, 10]) {
    t += 12;
    det.observe(d, t, 0);
  }
  assert.equal(det.inMomentum, true);
  // Gradual finger push upward:
  t += 12;
  det.observe(11, t, 0);
  t += 12;
  det.observe(12, t, 0);
  t += 12;
  const resumed = det.observe(13.5, t, 0);
  assert.equal(resumed.phase, "active");
  assert.equal(det.inMomentum, false);
});

test("90-event macOS trackpad flick feels effortless locally while protecting slow remote TUIs", () => {
  // Build a realistic 90-event macOS trackpad two-finger flick (10 active + 80 momentum events).
  const events: Array<{ dt: number; dy: number }> = [];
  for (const dy of [3, 8, 14, 22, 30, 34, 33, 30, 27, 25]) events.push({ dt: 12, dy });
  let tail = 23;
  for (let i = 0; i < 80; i++) {
    events.push({ dt: 12, dy: Math.max(0.5, Math.round(tail * 10) / 10) });
    tail *= 0.93;
  }
  assert.equal(events.length, 90);

  const runSimulation = (isRemote: boolean, echoDelayMs: number, seedSlow = false) => {
    const pacer = new AdaptivePtyScrollPacer(isRemote);
    let now = 1000;
    if (seedSlow) {
      // Simulate an already-observed slow SSH link before the flick begins.
      for (let i = 0; i < 4; i++) {
        pacer.pushPixels(20, 16, 1, "wheel", now, { deltaMode: 0, target: "mouse" });
        pacer.takeBurst(now);
        now += echoDelayMs;
        pacer.onOutput(now);
        now += 150;
      }
    }
    let totalLinesSent = 0;
    let totalBursts = 0;
    let nextEchoAt: number | null = null;
    for (const ev of events) {
      now += ev.dt;
      if (nextEchoAt !== null && now >= nextEchoAt) {
        pacer.onOutput(now);
        nextEchoAt = null;
      }
      pacer.pushPixels(ev.dy, 16, 1, "wheel", now, { deltaMode: 0, target: "mouse" });
      const burst = pacer.takeBurst(now);
      if (burst && burst.lines !== 0) {
        totalBursts++;
        totalLinesSent += Math.abs(burst.lines);
        nextEchoAt ??= now + echoDelayMs;
      }
    }
    return {
      totalBursts,
      totalLinesSent,
      momentumTicks: pacer.momentumTicks,
      remainingBacklog: pacer.backlog,
    };
  };

  // Fast local TUI (10ms echo): controlled, non-slippery glide (~7-12 SGR ticks = ~25-45 TUI rows)
  // across <= 14 compact writes, with <= 4 damped momentum ticks.
  const localSim = runSimulation(false, 10);
  assert.ok(
    localSim.totalLinesSent >= 6 && localSim.totalLinesSent <= 14,
    `local flick out of controlled range: ${localSim.totalLinesSent} ticks`,
  );
  assert.ok(localSim.totalBursts <= 14, `too many local bursts: ${localSim.totalBursts}`);
  assert.ok(
    localSim.momentumTicks <= 4,
    `too many local momentum ticks: ${localSim.momentumTicks}`,
  );

  // Slow remote SSH TUI (220ms echo): adds 0 synthetic momentum ticks while STILL delivering
  // the user's active finger swipe cleanly in a few coalesced bursts without backlog pile-up.
  const remoteSim = runSimulation(true, 220, true);
  assert.equal(remoteSim.momentumTicks, 0);
  assert.ok(
    remoteSim.totalLinesSent >= 4,
    `remote active scroll felt stuck: ${remoteSim.totalLinesSent}`,
  );
  assert.ok(remoteSim.totalBursts <= 5, `too many remote bursts: ${remoteSim.totalBursts}`);
  assert.equal(remoteSim.remainingBacklog, 0);
});

test("paced wheel events use native binary, SGR cell and SGR pixel paths without protocol fallback", async () => {
  const term = new xterm.Terminal({ cols: 260, rows: 25 });
  const write = (s: string) => new Promise<void>((done) => term.write(s, done));
  const binary: number[][] = [],
    data: string[] = [];
  term.onBinary((s) => binary.push(Array.from(s, (c) => c.charCodeAt(0))));
  term.onData((s) => data.push(s));
  const screen = {
    clientWidth: 2080,
    clientHeight: 400,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 1040, height: 200 }),
  } as HTMLElement;
  const point = pointerPosition(term, screen, 391, 48);
  try {
    assert.deepEqual(point, { col: 95, row: 3, x: 762, y: 56 });
    await write("\x1b[?1000h");
    reportWheel(term, -2, point);
    reportWheel(term, 1, { ...point, col: 222 });
    reportWheel(term, 1, { ...point, col: 223 });
    assert.deepEqual(binary, [
      [27, 91, 77, 96, 128, 36],
      [27, 91, 77, 96, 128, 36],
      [27, 91, 77, 97, 255, 36],
    ]);
    assert.deepEqual(data, []);
    await write("\x1b[?1006h");
    reportWheel(term, -1, point);
    await write("\x1b[?1016h");
    reportWheel(term, 1, point);
    assert.deepEqual(data, ["\x1b[<64;96;4M", "\x1b[<65;762;56M"]);
  } finally {
    term.dispose();
  }
});
