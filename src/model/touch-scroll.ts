import { consumeTouchScrollPixels, sgrMouseWheel } from "./touch-input.ts";

export type InertiaMode = "local" | "pty";
export type PtyWheelTarget = "mouse" | "keys";

const VELOCITY_WINDOW_MS = 85;
const PAUSE_RESET_MS = 75;
const MAX_VELOCITY_PX_PER_MS = 4.5;

/**
 * Tracks recent vertical touch samples to estimate natural fling release velocity.
 * Pausing a finger briefly before lifting zeroes velocity so deliberate stops never fling.
 */
export class TouchVelocityTracker {
  private samples: Array<{ dy: number; at: number }> = [];

  reset() {
    this.samples.length = 0;
  }

  push(dy: number, at: number) {
    this.samples.push({ dy, at });
    const cutoff = at - VELOCITY_WINDOW_MS;
    while (this.samples.length > 1 && this.samples[0]!.at < cutoff) {
      this.samples.shift();
    }
    if (this.samples.length > 16) {
      this.samples.splice(0, this.samples.length - 16);
    }
  }

  velocity(releaseAt: number): number {
    if (this.samples.length < 2) return 0;
    const last = this.samples[this.samples.length - 1]!;
    if (releaseAt - last.at > PAUSE_RESET_MS) return 0;
    const cutoff = releaseAt - VELOCITY_WINDOW_MS;
    let firstAt = last.at;
    let totalDy = 0;
    let count = 0;
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const s = this.samples[i]!;
      if (s.at < cutoff) break;
      totalDy += s.dy;
      firstAt = s.at;
      count++;
    }
    if (count < 2) return 0;
    const spanMs = Math.max(8, last.at - firstAt);
    const raw = totalDy / spanMs;
    if (Math.abs(raw) < 0.14) return 0;
    return Math.max(-MAX_VELOCITY_PX_PER_MS, Math.min(MAX_VELOCITY_PX_PER_MS, raw));
  }
}

/**
 * Advance frame-rate-independent inertial scrolling (60Hz / 120Hz ProMotion identical feel).
 */
export function stepInertia(
  velocityPxPerMs: number,
  dtMs: number,
  mode: InertiaMode,
): { deltaPx: number; nextVelocity: number; done: boolean } {
  const clampedDt = Math.max(1, Math.min(48, dtMs));
  const frictionPerFrame = mode === "local" ? 0.945 : 0.85;
  const stopThreshold = mode === "local" ? 0.04 : 0.14;
  const decay = Math.pow(frictionPerFrame, clampedDt / 16.667);
  const nextVelocity = velocityPxPerMs * decay;
  if (Math.abs(nextVelocity) < stopThreshold) {
    return { deltaPx: 0, nextVelocity: 0, done: true };
  }
  const avgVelocity = (velocityPxPerMs + nextVelocity) * 0.5;
  return {
    deltaPx: avgVelocity * clampedDt,
    nextVelocity,
    done: false,
  };
}

/** Normalize DOM WheelEvent deltaY into CSS pixels across pixel/line/page deltaModes. */
export function normalizeWheelDeltaY(
  ev: { deltaY: number; deltaMode?: number },
  rowHeightPx: number,
  rows: number,
): number {
  const rowH = Math.max(12, rowHeightPx || 18);
  if (ev.deltaMode === 1) return ev.deltaY * rowH;
  if (ev.deltaMode === 2) return ev.deltaY * rowH * Math.max(1, rows);
  return ev.deltaY;
}

/** Encode a mouse wheel tick in SGR 1006 (default) or legacy VT200 format. */
export function encodeMouseWheel(
  direction: "up" | "down",
  col: number,
  row: number,
  legacyVt200 = false,
): string {
  const cx = Math.max(1, Math.round(col));
  const cy = Math.max(1, Math.round(row));
  if (legacyVt200 && cx <= 223 && cy <= 223) {
    const cb = (direction === "up" ? 64 : 65) + 32;
    return `\x1b[M${String.fromCharCode(cb, cx + 32, cy + 32)}`;
  }
  return sgrMouseWheel(direction, cx, cy);
}

/**
 * Classifies high-frequency macOS trackpad `wheel` streams into:
 * - `"active"`: fingers are pushing on the trackpad (or discrete mouse wheel clicks)
 * - `"momentum"`: fingers have lifted and macOS is emitting its 60-120 event decaying tail
 *
 * Requires genuine deceleration from a recent peak so slow, steady finger drags
 * (e.g. `4, 4, 4, 4`) are NEVER misclassified as momentum.
 */
export class MacTrackpadMomentumDetector {
  private lastAt = 0;
  private lastSign = 0;
  private lastAbs = 0;
  private peakAbs = 0;
  private decayStreak = 0;
  private strictDrops = 0;
  private momentumSince: number | null = null;
  private momentumMinAbs = Infinity;

  reset() {
    this.lastAt = 0;
    this.lastSign = 0;
    this.lastAbs = 0;
    this.peakAbs = 0;
    this.decayStreak = 0;
    this.strictDrops = 0;
    this.momentumSince = null;
    this.momentumMinAbs = Infinity;
  }

  get inMomentum(): boolean {
    return this.momentumSince !== null;
  }

  observe(
    deltaPx: number,
    now: number,
    deltaMode = 0,
  ): { phase: "active" | "momentum"; momentumAgeMs: number } {
    const abs = Math.abs(deltaPx);
    const sign = deltaPx < 0 ? -1 : 1;

    // Discrete line/page wheels (traditional mouse) are always active user clicks.
    if (deltaMode !== 0) {
      this.reset();
      return { phase: "active", momentumAgeMs: 0 };
    }

    const dt = this.lastAt > 0 ? now - this.lastAt : Infinity;

    // New gesture: pause > 95ms or direction flip.
    if (dt > 95 || sign !== this.lastSign) {
      this.lastAt = now;
      this.lastSign = sign;
      this.lastAbs = abs;
      this.peakAbs = abs;
      this.decayStreak = 0;
      this.strictDrops = 0;
      this.momentumSince = null;
      this.momentumMinAbs = Infinity;
      return { phase: "active", momentumAgeMs: 0 };
    }

    // Genuine macOS momentum is monotonically non-increasing (modulo ±1px rounding).
    // Any meaningful rise above the previous frame or the momentum floor means fingers
    // are actively pushing again — immediately exit momentum so drags never get stuck.
    const exitedMomentum =
      this.momentumSince !== null && (abs > this.lastAbs + 1.5 || abs >= this.momentumMinAbs + 2.5);
    const strongReaccel = abs > this.lastAbs * 1.35 + 1.5;
    if (exitedMomentum || strongReaccel) {
      this.lastAt = now;
      this.lastAbs = abs;
      this.peakAbs = abs;
      this.decayStreak = 0;
      this.strictDrops = 0;
      this.momentumSince = null;
      this.momentumMinAbs = Infinity;
      return { phase: "active", momentumAgeMs: 0 };
    }

    if (this.momentumSince !== null) {
      this.lastAt = now;
      this.lastAbs = abs;
      if (abs < this.momentumMinAbs) this.momentumMinAbs = abs;
      return { phase: "momentum", momentumAgeMs: Math.max(0, now - this.momentumSince) };
    }

    if (abs > this.peakAbs) {
      this.peakAbs = abs;
      this.decayStreak = 0;
      this.strictDrops = 0;
    } else if (dt <= 36 && abs <= this.lastAbs + 0.5) {
      this.decayStreak++;
      if (abs < this.lastAbs - 0.1) this.strictDrops++;
    } else {
      this.decayStreak = 0;
      this.strictDrops = 0;
      this.peakAbs = abs;
    }

    this.lastAt = now;
    this.lastAbs = abs;

    const droppedFromPeak =
      this.peakAbs >= 6 && abs <= this.peakAbs * 0.72 && this.peakAbs - abs >= 3;
    const enteredMomentum =
      (this.decayStreak >= 4 && this.strictDrops >= 2 && droppedFromPeak) ||
      (this.decayStreak >= 5 && this.strictDrops >= 1 && this.peakAbs >= 5 && abs <= 2.5);
    if (enteredMomentum) {
      this.momentumSince = now;
      this.momentumMinAbs = abs;
      return { phase: "momentum", momentumAgeMs: 0 };
    }
    return { phase: "active", momentumAgeMs: 0 };
  }
}

const LOCAL_MOMENTUM_MAX_MS = 180;
const LOCAL_MOMENTUM_MAX_TICKS = 3;
const SLOW_RTT_THRESHOLD_MS = 110;
const IN_FLIGHT_STALE_MS = 350;
const GESTURE_PAUSE_RESET_MS = 280;

/**
 * Adaptive PTY scroll pacer for macOS trackpad & touch scrolling inside mouse-tracking
 * or alternate-screen TUIs (Claude Code, tmux, vim, less).
 *
 * - Calibrated for controlled, non-slippery feel: `~2.15 rows` per SGR mouse tick (since TUIs
 *   typically advance 3-5 lines per wheel event) and `~1.1 rows` per alternate-screen arrow key,
 *   with a snappy initial-impulse threshold on fresh gestures so light flicks respond immediately
 *   while sustained swipes stay steady and accurate.
 * - Clears stale sub-step pixel remainder after pauses > 280ms so later light touches never
 *   unexpectedly jump from leftover accumulator state.
 * - Detects macOS trackpad's 60-120 event synthetic momentum tail:
 *   - Normal / fast links (local or low-RTT remote): allows a short, damped glide (<= 180ms /
 *     3 ticks) and cleanly stops before overshooting or sending long low-speed drizzle tails.
 *   - Genuinely slow / congested links (measured RTT >= 110ms or active stall): never drops
 *     active finger scrolling, coalesces bursts cleanly, and ignores synthetic momentum pixels.
 * - Ignores silent scroll boundaries (e.g. already at top/bottom with no echo) so an
 *   unanswered scroll never poisons RTT estimates.
 * - Immediately flushes stale backlog on deliberate direction reversal or any user keypress.
 */
export class AdaptivePtyScrollPacer {
  readonly isRemote: boolean;
  private smoothedRttMs: number;
  private inFlightSince: number | null = null;
  private lastEmitAt = 0;
  private lastInputAt = 0;
  private pendingLines = 0;
  private accumPx = 0;
  private freshGesture = true;
  private momentum = new MacTrackpadMomentumDetector();
  private momentumTicksEmitted = 0;

  constructor(isRemote: boolean) {
    this.isRemote = isRemote;
    this.smoothedRttMs = isRemote ? 45 : 16;
  }

  get rttMs(): number {
    return this.smoothedRttMs;
  }

  get backlog(): number {
    return this.pendingLines;
  }

  get inTrackpadMomentum(): boolean {
    return this.momentum.inMomentum;
  }

  get momentumTicks(): number {
    return this.momentumTicksEmitted;
  }

  /** Record terminal output arrival to update real input->output response latency. */
  onOutput(now: number) {
    if (this.inFlightSince === null) return;
    const sample = now - this.inFlightSince;
    this.inFlightSince = null;
    // Ignore unrelated output arriving long after a silent boundary scroll.
    if (sample < 0 || sample > 1200) return;
    const clamped = Math.max(4, sample);
    // Recover quickly when a slow link becomes fast again, and ramp smoothly when slowing down.
    const alpha = clamped < this.smoothedRttMs ? 0.5 : 0.35;
    this.smoothedRttMs = this.smoothedRttMs * (1 - alpha) + clamped * alpha;
  }

  /** Clear stale in-flight tracking when a scroll produced no output (e.g. already at top/bottom). */
  private expireStaleInFlight(now: number) {
    if (this.inFlightSince !== null && now - this.inFlightSince >= IN_FLIGHT_STALE_MS) {
      this.inFlightSince = null;
    }
  }

  /** Whether the terminal/network is currently experiencing high latency or live congestion. */
  isSlowOrCongested(now: number): boolean {
    this.expireStaleInFlight(now);
    if (this.smoothedRttMs >= SLOW_RTT_THRESHOLD_MS) return true;
    if (this.inFlightSince !== null && now - this.inFlightSince >= SLOW_RTT_THRESHOLD_MS) {
      return true;
    }
    return false;
  }

  /** Allow short touch inertia into a PTY unless the link is genuinely high-latency or congested. */
  allowPtyInertia(now: number): boolean {
    return !this.isSlowOrCongested(now) && this.smoothedRttMs < 80;
  }

  /** Push vertical scroll pixels (positive = scroll down, negative = scroll up). */
  pushPixels(
    deltaPx: number,
    rowHeightPx: number,
    scrollSpeed: number,
    source: "wheel" | "touch",
    now: number,
    opts?: { deltaMode?: number; target?: PtyWheelTarget },
  ): boolean {
    if (!Number.isFinite(deltaPx) || deltaPx === 0) return false;

    // Drop stale sub-step pixel remainder after an idle pause so the next gentle scroll starts fresh.
    if (this.lastInputAt > 0 && now - this.lastInputAt >= GESTURE_PAUSE_RESET_MS) {
      this.accumPx = 0;
      this.freshGesture = true;
    }
    this.lastInputAt = now;

    const slow = this.isSlowOrCongested(now);
    const target = opts?.target ?? "keys";
    let effectivePx = deltaPx;

    if (source === "wheel") {
      const prevInMomentum = this.momentum.inMomentum;
      // Ignore tiny 1-2.5px opposite-direction lift jitter while coasting so trackpad finger
      // release never causes a reverse bounce tick.
      const oppositeTinyJitter =
        prevInMomentum &&
        Math.abs(deltaPx) <= 2.5 &&
        ((deltaPx > 0 && (this.pendingLines < 0 || this.accumPx < 0)) ||
          (deltaPx < 0 && (this.pendingLines > 0 || this.accumPx > 0)));
      if (oppositeTinyJitter) return false;

      const obs = this.momentum.observe(deltaPx, now, opts?.deltaMode ?? 0);
      if (obs.phase === "active") {
        this.momentumTicksEmitted = 0;
      } else {
        if (!prevInMomentum) this.momentumTicksEmitted = 0;
        // High-latency / congested link: ignore macOS synthetic momentum pixels immediately so
        // 60-120 coasting wheel events never flood the SSH pipe or stall subsequent typing,
        // while preserving any active-finger scroll already queued for the next coalesced burst.
        if (slow) {
          this.accumPx = 0;
          return false;
        }
        // Fast link: allow a short, controlled glide, then cleanly trim the low-speed tail.
        if (
          obs.momentumAgeMs > LOCAL_MOMENTUM_MAX_MS ||
          this.momentumTicksEmitted >= LOCAL_MOMENTUM_MAX_TICKS ||
          Math.abs(deltaPx) <= 2.5
        ) {
          this.accumPx = 0;
          return false;
        }
        const damp = Math.max(0.25, 1 - obs.momentumAgeMs / LOCAL_MOMENTUM_MAX_MS) * 0.62;
        effectivePx = deltaPx * damp;
      }
    }

    // Immediate direction-reversal flush on deliberate reverse scroll.
    if (
      (effectivePx > 0 && (this.pendingLines < 0 || this.accumPx < 0)) ||
      (effectivePx < 0 && (this.pendingLines > 0 || this.accumPx > 0))
    ) {
      this.pendingLines = 0;
      this.accumPx = 0;
      this.freshGesture = true;
    }

    const speed = Number.isFinite(scrollSpeed) ? Math.max(0.1, Math.min(5, scrollSpeed)) : 1;
    // Calibrate step size for controlled, accurate stopping: SGR mouse wheel ticks advance
    // 3-5 rows inside tmux/vim/Claude Code, while alternate-screen arrow keys move 1 row.
    const stepPx =
      target === "mouse"
        ? Math.max(34, Math.round(rowHeightPx * 2.15))
        : Math.max(16, Math.round(rowHeightPx * 1.1));

    this.accumPx += effectivePx * speed;
    let lines = 0;
    // Give the very first tick of a fresh gesture an early impulse threshold (55% of a step)
    // so light intentional nudges respond crisply without making sustained drags slippery.
    const firstStepThreshold = stepPx * 0.55;
    if (this.freshGesture && Math.abs(this.accumPx) >= firstStepThreshold) {
      const sign = this.accumPx < 0 ? -1 : 1;
      lines = sign;
      this.accumPx = Math.abs(this.accumPx) > stepPx ? this.accumPx - sign * stepPx : 0;
      this.freshGesture = false;
    }
    if (Math.abs(this.accumPx) >= stepPx) {
      const extra = consumeTouchScrollPixels(this.accumPx, stepPx);
      lines += extra.lines;
      this.accumPx = extra.remainderPx;
      this.freshGesture = false;
    }
    if (lines === 0) return false;

    if (source === "wheel" && this.momentum.inMomentum) {
      const remainingBudget = Math.max(0, LOCAL_MOMENTUM_MAX_TICKS - this.momentumTicksEmitted);
      if (remainingBudget === 0) return false;
      const capped = Math.sign(lines) * Math.min(Math.abs(lines), remainingBudget);
      this.momentumTicksEmitted += Math.abs(capped);
      const maxBacklog = 4;
      this.pendingLines = Math.max(-maxBacklog, Math.min(maxBacklog, this.pendingLines + capped));
      return true;
    }

    const maxBacklog = slow ? 6 : 10;
    this.pendingLines = Math.max(-maxBacklog, Math.min(maxBacklog, this.pendingLines + lines));
    return true;
  }

  /**
   * Decide whether to emit a coalesced PTY scroll burst right now or wait `waitMs`.
   * Returns `null` when there is nothing queued.
   */
  takeBurst(now: number): { lines: number; waitMs: number } | null {
    if (this.pendingLines === 0) return null;
    const slow = this.isSlowOrCongested(now);
    const minIntervalMs = slow
      ? Math.max(45, Math.min(120, Math.round(this.smoothedRttMs * 0.5)))
      : 22;

    // Backpressure only when a genuinely slow/congested link has a live unacked scroll in flight.
    if (slow && this.inFlightSince !== null) {
      const waitingFor = now - this.inFlightSince;
      const maxHoldMs = Math.max(
        minIntervalMs,
        Math.min(140, Math.round(this.smoothedRttMs * 0.65)),
      );
      if (waitingFor < maxHoldMs) {
        return { lines: 0, waitMs: maxHoldMs - waitingFor };
      }
      // Do not inflate smoothedRttMs on timeout — silent boundary scrolls produce no echo.
      this.inFlightSince = null;
    }

    const sinceLast = now - this.lastEmitAt;
    if (this.lastEmitAt > 0 && sinceLast < minIntervalMs) {
      return { lines: 0, waitMs: minIntervalMs - sinceLast };
    }

    const maxSteps = 3;
    const sign = this.pendingLines < 0 ? -1 : 1;
    const count = Math.min(Math.abs(this.pendingLines), maxSteps);
    const burst = sign * count;
    this.pendingLines -= burst;
    this.lastEmitAt = now;
    this.inFlightSince = now;
    return { lines: burst, waitMs: 0 };
  }

  /** Immediately cancel queued scroll backlog (called on keypress, touchstart, or buffer switch). */
  cancel() {
    this.pendingLines = 0;
    this.accumPx = 0;
    this.inFlightSince = null;
    this.freshGesture = true;
    this.momentum.reset();
    this.momentumTicksEmitted = 0;
  }
}
