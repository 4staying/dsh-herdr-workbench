import type { SurfaceAttach, SurfaceDisplay, TerminalChannel, TerminalEnd } from "./contracts";

/** One attach attempt = one viewer epoch. Nothing here starts a shell. Bytes
 * from earlier viewers, including clipboard promises, cannot enter this one. */
export class Attachment {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private channel?: TerminalChannel;
  private ended = false;
  private size: { cols: number; rows: number };
  private active = false;
  private shown = true;
  private fitting = false;
  private reclaimAfterFit = false;
  private reported?: SurfaceDisplay;
  private display: () => SurfaceDisplay | undefined;
  constructor(cols: number, rows: number, display?: () => SurfaceDisplay | undefined) {
    this.size = { cols, rows };
    // The measurement callback may reuse both the object and its cell tuple.
    // Keep the last value sent to the peer stable across subsequent readings.
    this.display = () => {
      const value = display?.();
      return value && { ...value, cell: [...value.cell] };
    };
  }
  get ready() {
    return !!this.channel && !this.ended && !this.signal.aborted;
  }
  async open(
    address: string,
    attach: SurfaceAttach,
    sink: {
      data(bytes: Uint8Array): void | Promise<void>;
      ready(): void;
      end(event: TerminalEnd): void;
    },
  ) {
    const start = this.size;
    const pending: Uint8Array[] = [];
    let pendingSize = 0;
    const finish = (e: TerminalEnd) => {
      if (this.ended || this.signal.aborted) return;
      this.ended = true;
      // A very short-lived process can exit before its attach Promise resolves.
      for (const bytes of pending.splice(0)) sink.data(bytes);
      this.controller.abort();
      this.channel?.detach();
      this.channel = undefined;
      sink.end(e);
    };
    try {
      this.reported = this.display();
      const ch = await attach(address, {
        ...start,
        signal: this.signal,
        display: this.reported,
        onData: (bytes) => {
          if (this.ended || this.signal.aborted) return;
          if (this.ready) return sink.data(bytes);
          else if ((pendingSize += bytes.byteLength) <= 16 * 1024 * 1024)
            pending.push(bytes.slice());
          else finish({ kind: "lost", message: "Attach replay exceeded 16 MiB before ready." });
        },
        onEnd: finish,
      });
      if (this.signal.aborted || this.ended) {
        ch.detach();
        return;
      }
      this.channel = ch;
      // Geometry and the effective palette may have changed during the handshake.
      this.facts();
      for (const bytes of pending) sink.data(bytes);
      pending.length = 0;
      if (start.cols !== this.size.cols || start.rows !== this.size.rows)
        ch.resize(this.size.cols, this.size.rows);
      ch.focus?.(this.active);
      ch.visible?.(this.shown);
      sink.ready();
    } catch (e) {
      finish({ kind: "lost", message: e instanceof Error ? e.message : String(e) });
    }
  }
  input(bytes: Uint8Array, automatic = false) {
    if (!this.ready || !bytes.byteLength) return false;
    this.channel!.input(bytes, automatic);
    return true;
  }
  resize(cols: number, rows: number) {
    if (cols === this.size.cols && rows === this.size.rows) return;
    this.size = { cols, rows };
    this.reclaimAfterFit = false;
    if (this.ready) this.channel!.resize(cols, rows);
  }
  /** A returning pane may also have changed width. Do not send the previous
   * grid on focus and then immediately replace it with the measured one. */
  beginFit() {
    this.fitting = true;
  }
  endFit() {
    this.fitting = false;
    // A sub-cell change does not fire xterm's resize event.
    if (this.reclaimAfterFit) this.reclaimSize();
  }
  /** Report the viewer's current pixel cell and colours; no bytes, no process state. */
  facts() {
    if (!this.ready || !this.channel?.facts) return;
    const display = this.display();
    if (!display) return;
    const prev = this.reported;
    if (
      prev &&
      prev.fg === display.fg &&
      prev.bg === display.bg &&
      prev.cursor === display.cursor &&
      prev.cell[0] === display.cell[0] &&
      prev.cell[1] === display.cell[1]
    )
      return;
    this.channel.facts(display);
    this.reported = display;
  }
  focus(active: boolean) {
    if (this.active === active) return;
    this.active = active;
    if (!active) this.reclaimAfterFit = false;
    if (this.ready) {
      if (active) this.reclaimSize();
      this.channel!.focus?.(active);
    }
  }
  visible(shown: boolean) {
    if (this.shown === shown) return;
    this.shown = shown;
    if (this.ready) this.channel?.visible?.(shown);
  }
  getRttMs(): number | undefined {
    return this.ready ? this.channel?.getRttMs?.() : undefined;
  }
  /** A second viewer can resize the shared PTY without changing our DOM. */
  reclaimSize() {
    if (!this.ready || !this.active) return;
    this.reclaimAfterFit = this.fitting;
    if (!this.fitting) this.channel!.resize(this.size.cols, this.size.rows);
  }
  dispose() {
    this.ended = true;
    this.controller.abort();
    this.channel?.detach();
    this.channel = undefined;
  }
}
