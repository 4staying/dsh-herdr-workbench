import { numeric, object, type Fields } from "./wire.ts";

export type Snapshot = {
  seq: number;
  terminals: Fields[];
  docs: boolean;
  machines?: boolean;
  exited?: string[];
  launchErrors?: { terminal: string; message: string }[];
};
const statusWord = (s: unknown) => (object(s) ? s.state : s);
export class EventState {
  seq = 0;
  private records = new Map<string, Fields>();
  private pending: Buffer[] = [];
  private lineBytes = 0;
  private exits = new Set<string>();
  /** True when the last change can alter the machine list (connect, removed, missed). */
  private machines = false;
  constructor(snapshot: Fields) {
    this.reset(snapshot);
  }
  private reset(snapshot: Fields) {
    if (!numeric(snapshot.seq) || !Array.isArray(snapshot.terminals))
      throw new Error("Invalid events baseline");
    const records = new Map<string, Fields>();
    for (const t of snapshot.terminals) {
      if (!object(t) || typeof t.address !== "string") throw new Error("Invalid terminal record");
      records.set(t.address, { ...t });
      if (t.state === "finished" && (t.reason === "exited" || t.reason === "killed"))
        this.exits.add(t.address);
    }
    this.seq = snapshot.seq;
    this.records = records;
  }
  snapshot(docs: boolean, hello: Fields = {}, machines: Fields[] = []): Snapshot {
    const terminals = Array.from(this.records.values())
      .filter((t) => t.state === "live")
      .map((t) => {
        const parent = t.parent;
        if (typeof parent !== "string" || !parent.includes("/")) return { ...t };
        const i = parent.indexOf("/"),
          machine = parent.slice(0, i),
          id = parent.slice(i + 1);
        if (machine === hello.core?.id || machine === hello.core?.name) return { ...t, parent: id };
        let m = machines.find((m) => m.name === machine || m.id === machine);
        if (!m) {
          const hosts = machines.filter((m) => m.host === machine);
          if (hosts.length === 1) m = hosts[0];
        }
        return { ...t, parent: m?.name ? `${m.name}/${id}` : parent };
      });
    const exited = [...this.exits].filter((a) => this.records.get(a)?.state !== "live");
    this.exits.clear();
    const machinesChanged = this.machines;
    this.machines = false;
    return {
      seq: this.seq,
      terminals,
      docs,
      machines: machinesChanged,
      ...(exited.length ? { exited } : {}),
    };
  }
  /** A sequence jump without a replacement snapshot must not advance this replica. */
  push(chunk: Uint8Array): { docs: boolean; changed: boolean; gap: boolean } {
    let docs = false,
      changed = false,
      start = 0;
    const b = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    while (start < b.length) {
      const nl = b.indexOf(10, start),
        end = nl < 0 ? b.length : nl;
      this.lineBytes += end - start;
      if (this.lineBytes > 16 * 1024 * 1024 || this.pending.length > 65536)
        throw new Error("Oversized events record");
      this.pending.push(b.subarray(start, end));
      if (nl < 0) break;
      const raw = Buffer.concat(this.pending).toString("utf8");
      this.pending = [];
      this.lineBytes = 0;
      start = nl + 1;
      if (!raw.trim()) continue;
      let msg: Fields;
      try {
        msg = JSON.parse(raw);
      } catch {
        throw new Error("Malformed core event");
      }
      const p = msg.params;
      if (msg.method === "missed") {
        if (!object(p) || !numeric(p.seq) || !Array.isArray(p.terminals)) {
          this.machines = true;
          return { docs: true, changed: true, gap: true };
        }
        this.reset(p);
        this.machines = true;
        docs = changed = true;
        continue;
      }
      if (msg.method !== "event") continue;
      if (!object(p)) throw new Error("Invalid hc event");
      if (p.seq !== undefined) {
        if (!numeric(p.seq) || p.seq > this.seq + 1) {
          this.machines = true;
          return { docs: true, changed: true, gap: true };
        }
        if (p.seq <= this.seq) continue;
        this.seq = p.seq;
      }
      if (p.type === "doc") {
        docs = changed = true;
        continue;
      }
      // A machine change has no terminal; connected/disconnected machines may have new layouts.
      if (p.type === "machine") {
        this.machines = true;
        docs = changed = true;
        continue;
      }
      if (this.apply(p)) changed = true;
    }
    return { docs, changed, gap: false };
  }
  private apply(p: Fields): boolean {
    const addr = p.terminal,
      d = object(p.data) ? p.data : {};
    if (typeof addr !== "string") return false;
    const prev = this.records.get(addr);
    const typ = p.type;
    if (
      typ === "removed" ||
      (typ === "finished" && (d.reason === "exited" || d.reason === "killed"))
    )
      this.exits.add(addr);
    const whole = typ === "created" || typ === "restarted" ? d : typ === "labels" ? d.record : null;
    if (object(whole)) {
      const t: Fields = { ...whole, address: whole.address ?? addr };
      if (typ === "labels" && prev && statusWord(t.status) === statusWord(prev.status)) {
        const since = prev.agent_since ?? prev.status_ms;
        if (numeric(since, 1)) t.agent_since = since;
      }
      this.records.set(addr, t);
      return true;
    }
    if (!prev) return typ === "removed" || typ === "finished";
    if (typ === "removed") {
      this.records.delete(addr);
      return true;
    }
    const t: Fields = { ...prev };
    const copy = (...keys: string[]) => {
      for (const k of keys) t[k] = d[k] ?? null;
    };
    switch (typ) {
      case "finished":
      case "lost":
        copy("reason", "exit_code", "signal", "finished_ms");
        t.state = typ === "lost" ? "live" : "finished";
        if (typ === "lost") t.pid = null;
        delete t.foreground;
        break;
      case "status":
        if (numeric(d.status_ms, 1)) t.agent_since = d.status_ms;
        else if (statusWord(prev.status) !== statusWord(d.status)) t.agent_since = Date.now();
        copy("status", "records", "reported");
        break;
      case "turn":
      case "title":
      case "labels":
      case "keep":
        copy(typ);
        break;
      case "size":
        copy("cols", "rows");
        break;
      case "foreground":
        t.foreground = d;
        break;
      default:
        return false;
    }
    this.records.set(addr, t);
    return true;
  }
}
