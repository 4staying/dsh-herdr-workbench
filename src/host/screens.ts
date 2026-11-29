import { randomUUID } from "node:crypto";
type Ticket = {
  ticket: string;
  command: string;
  args: Record<string, unknown>;
};
type Screen = {
  peer: string;
  queue: Ticket[];
  wake: () => void;
  pending: Map<string, (ok: boolean, value: unknown) => void>;
};
/** Scripts name a specific mounted screen. A disconnect fails pending calls, never replays them. */
export class ScreenBus {
  private items = new Map<string, Screen>();
  private closed = false;
  list() {
    return [...this.items.keys()];
  }
  async *listen(id: string, peer: string, signal: AbortSignal) {
    if (this.closed) throw Error("Workbench service disposed");
    if (this.items.has(id)) throw Error("Screen already open");
    const s: Screen = { peer, queue: [], pending: new Map(), wake: () => {} };
    this.items.set(id, s);
    const stop = () => s.wake();
    signal.addEventListener("abort", stop, { once: true });
    try {
      yield { ready: true };
      while (!signal.aborted && !this.closed) {
        const next = s.queue.shift();
        if (next) yield next;
        else await new Promise<void>((res) => (s.wake = res));
      }
    } finally {
      signal.removeEventListener("abort", stop);
      this.items.delete(id);
      for (const done of s.pending.values())
        done(false, "Screen disconnected; inspect state before retrying.");
    }
  }
  async execute(id: string, command: string, args: Record<string, unknown>) {
    if (this.closed) throw Error("Workbench service disposed");
    const s = this.items.get(id);
    if (!s) throw Error("Workbench screen is not open");
    if (s.pending.size >= 16) throw Error("Screen busy");
    const ticket = randomUUID();
    return new Promise((resolve, reject) => {
      const done = (ok: boolean, v: unknown) => {
        clearTimeout(timer);
        s.pending.delete(ticket);
        s.queue = s.queue.filter((t) => t.ticket !== ticket);
        ok ? resolve(v) : reject(Error(String(v)));
      };
      const timer = setTimeout(
        () => done(false, "Command timed out; inspect state before retrying."),
        60000,
      );
      s.pending.set(ticket, done);
      s.queue.push({ ticket, command, args });
      s.wake();
    });
  }
  reply(id: string, ticket: string, peer: string, ok: boolean, value: unknown) {
    const s = this.items.get(id);
    if (!s || s.peer !== peer || !s.pending.has(ticket))
      throw Error("Command expired or belongs to a different screen");
    s.pending.get(ticket)!(ok, value);
    return true;
  }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    for (const s of [...this.items.values()]) {
      for (const done of [...s.pending.values()])
        done(false, "Workbench unloaded; inspect state before retrying.");
      s.queue.length = 0;
      s.wake();
    }
    this.items.clear();
  }
}
