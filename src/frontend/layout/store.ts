import {
  decodeDocument,
  deepEqual,
  encodeDocument,
  LayoutError,
  object,
  requireThat,
} from "./document.ts";
import type { LayoutDocument } from "./document.ts";
import { applyLayout, intentGuard, rebasePosition, stableOp } from "./actions.ts";
import type { LayoutOp } from "./actions.ts";

export interface LayoutIO {
  /** Calls only doc.get({name:'herdr-app',on}) for this machine. */
  get(): Promise<unknown>;
  /** Calls doc.set({name:'herdr-app',on,version,value}). No unconditional sets. */
  set(version: number, value: LayoutDocument): Promise<unknown>;
  isConflict?(error: unknown): boolean;
}
export interface Snapshot {
  version: number;
  document: LayoutDocument;
}
export interface Committed extends Snapshot {
  terminals: string[];
}
export class LayoutConflict extends LayoutError {}
function versionOf(v: unknown): number {
  requireThat(
    object(v) && typeof v.version === "number" && Number.isSafeInteger(v.version) && v.version >= 0,
    "No usable layout version",
  );
  return v.version;
}
function snapshot(version: number, document: LayoutDocument): Snapshot {
  function freeze(o: unknown) {
    if (o && typeof o === "object" && !Object.isFrozen(o)) {
      Object.values(o).forEach(freeze);
      Object.freeze(o);
    }
  }
  const s = { version, document };
  freeze(s);
  return s;
}
function conflict(e: unknown) {
  return (
    object(e) &&
    (e.kind === "conflict" ||
      e.code === "conflict" ||
      (object(e.data) && e.data.kind === "conflict"))
  );
}
/** One instance per machine; serializes this client's activity. A stale CAS
 * re-reads then reapplies an ID-addressed intent; it never merges array indices
 * or replays terminal.label/keep/kill. A non-conflict transport error is final:
 * an unanswered write may already have reached core. */
export class LayoutStore {
  private io: LayoutIO;
  private retries: number;
  private last: Snapshot | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(io: LayoutIO, maxConflicts = 4) {
    this.io = io;
    requireThat(Number.isSafeInteger(maxConflicts) && maxConflicts >= 0, "Invalid retry budget");
    this.retries = maxConflicts;
  }
  get current(): Snapshot | null {
    return this.last;
  }
  private enqueue<T>(f: () => Promise<T>): Promise<T> {
    const result = this.queue.then(f);
    this.queue = result.catch(() => {});
    return result;
  }
  private async read(): Promise<Snapshot> {
    this.last = null;
    const reply = await this.io.get(),
      version = versionOf(reply);
    requireThat(
      object(reply) && Object.hasOwn(reply, "value"),
      "Missing layout value; not a new document",
    );
    this.last = snapshot(version, decodeDocument(reply.value));
    return this.last;
  }
  refresh(): Promise<Snapshot> {
    return this.enqueue(() => this.read());
  }
  commit(input: LayoutOp, stillCurrent: () => boolean = () => true): Promise<Committed> {
    const observed = this.last,
      op = stableOp(input);
    return this.enqueue(async () => {
      let state = this.last ?? (await this.read());
      const base = observed ?? state;
      const guard = intentGuard(base.document, op);
      // Validate user intent (including confirmation!) against exactly what
      // was presented, even if another local write got to the queue first.
      const first = applyLayout(base.document, op);
      for (let round = 0; ; round++) {
        requireThat(stillCurrent(), "Connection changed; stale terminal update ignored");
        let change = first;
        if (state !== base) {
          if (!deepEqual(guard, intentGuard(state.document, op)))
            throw new LayoutConflict("Layout target changed. Review the latest layout and retry.");
          change = applyLayout(state.document, rebasePosition(base.document, state.document, op));
        }
        const wire = encodeDocument(change.document);
        if (deepEqual(encodeDocument(state.document), wire)) return { ...state, terminals: [] };
        let reply: unknown;
        try {
          reply = await this.io.set(state.version, wire);
        } catch (e) {
          if (!(this.io.isConflict?.(e) ?? conflict(e))) {
            this.last = null;
            throw e;
          }
          reply = { conflict: true };
        }
        if (object(reply) && reply.conflict === true) {
          // The Host already performed doc.get when it returned a conflict
          // containing a fresh value. Plain conflict errors still need a get.
          this.last = null;
          if (Object.hasOwn(reply, "value")) {
            state = snapshot(versionOf(reply), decodeDocument(reply.value));
            this.last = state;
          } else state = await this.read();
          if (round >= this.retries)
            throw new LayoutConflict("Layout is still changing. Review and retry.");
          continue;
        }
        // A malformed ACK is not proof that our write failed. Do not replay it.
        this.last = null;
        const version = versionOf(reply);
        requireThat(version > state.version, "Layout write did not advance version");
        this.last = snapshot(version, change.document);
        return { ...this.last, terminals: change.terminals };
      }
    });
  }
}
