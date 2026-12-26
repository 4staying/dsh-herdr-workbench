import type { Readable, Writable } from "node:stream";
import { ProtocolError } from "../protocol/errors.ts";

export type Fields = Record<string, any>;
export const METHODS = [
  "terminal.run",
  "terminal.list",
  "terminal.kill",
  "terminal.label",
  "terminal.attach",
  "terminal.keep",
  "doc.get",
  "doc.set",
  "events.subscribe",
] as const;
export const MIN_VERSION = "0.1.11";
export const Kind = {
  data: 0,
  credit: 1,
  close: 2,
  resize: 3,
  focus: 4,
  facts: 5,
  automatic: 6,
} as const;
const MAX_FRAME = 16 * 1024 * 1024;
const MAX_QUEUE = 32 * 1024 * 1024;
const HELLO = '{"jsonrpc":"2.0","id":0,"method":"hello","params":{"framed":true}}\n';
export function object(v: unknown): v is Fields {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
export function numeric(v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number {
  return Number.isSafeInteger(v) && Number(v) >= min && Number(v) <= max;
}
export function checkHello(value: unknown): Fields {
  if (!object(value)) throw new Error("Missing core hello");
  const { generation, version, methods } = value;
  if (numeric(generation) && generation > 1)
    throw new Error(`Core generation ${generation} requires a newer client`);
  const m =
    typeof version === "string" && /^(?:hc )?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  if (generation !== 1 || !m || !(+m[1] > 0 || +m[2] > 1 || (+m[2] === 1 && +m[3] >= 11)))
    throw new Error(
      `Incompatible core ${version ?? "(unknown)"}; need generation 1, hc >= ${MIN_VERSION}`,
    );
  const missing = METHODS.filter((key) => !Array.isArray(methods) || !methods.includes(key));
  if (missing.length) throw new Error(`Core is missing methods: ${missing.join(", ")}`);
  return value;
}
export class CoreError extends Error {
  readonly kind?: string;
  readonly hint?: string;
  constructor(op: string, error: unknown) {
    const e = object(error) ? error : {};
    const hint = e.data?.hint ?? e.hint;
    super(`${op}: ${e.message ?? "core call failed"}${hint ? ` (${hint})` : ""}`);
    this.name = "CoreError";
    this.kind = e.data?.kind ?? e.kind;
    this.hint = hint;
  }
}
function validateWireJson(text: string): void {
  // Reject duplicate object keys and non-round-trippable numeric literals. In particular
  // 9007199254740993 or a long decimal in an unknown mod field must not be silently
  // rounded by V8 and subsequently written into another client's core document.
  let i = 0;
  const len = text.length;
  const whitespace = () => {
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch === 32 || ch === 10 || ch === 13 || ch === 9) i++;
      else break;
    }
  };
  function stringToken() {
    const start = i++;
    while (i < len) {
      const c = text.charCodeAt(i++);
      if (c === 34) return text.slice(start, i);
      if (c === 92) i++;
    }
    throw Error("Invalid JSON string");
  }
  function value(depth: number): void {
    if (depth > 256) throw Error("Core JSON nesting limit exceeded");
    whitespace();
    const c = text.charCodeAt(i);
    if (c === 34) {
      stringToken();
      return;
    }
    if (c === 123 || c === 91) {
      i++;
      whitespace();
      const end = c === 123 ? 125 : 93,
        keys = c === 123 ? new Set<string>() : null;
      if (text.charCodeAt(i) === end) {
        i++;
        return;
      }
      while (i < len) {
        if (keys) {
          whitespace();
          if (text.charCodeAt(i) !== 34) throw Error("Invalid core JSON object");
          const rawKey = stringToken();
          const key = rawKey.includes("\\") ? JSON.parse(rawKey) : rawKey.slice(1, -1);
          if (keys.has(key)) throw Error("Duplicate core JSON key");
          keys.add(key);
          whitespace();
          if (text.charCodeAt(i++) !== 58) throw Error("Invalid core JSON object");
        }
        value(depth + 1);
        whitespace();
        const next = text.charCodeAt(i++);
        if (next === end) return;
        if (next !== 44) throw Error("Invalid core JSON container");
      }
      throw Error("Partial core JSON");
    }
    const start = i;
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch === 32 || ch === 10 || ch === 13 || ch === 9 || ch === 44 || ch === 93 || ch === 125)
        break;
      i++;
    }
    if (i === start) throw Error("Invalid core JSON token");
    const first = text.charCodeAt(start);
    if (first === 45 || (first >= 48 && first <= 57)) {
      const s = text.slice(start, i);
      const n = Number(s);
      if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n)))
        throw Error("Cannot round-trip core JSON number");
      const decimal = (raw: string) => {
        const [mantissa, exp = "0"] = raw.toLowerCase().split("e"),
          neg = mantissa.startsWith("-"),
          [p, q = ""] = mantissa.replace(/^-/, "").split(".");
        const bare = (p + q).replace(/^0+/, "");
        if (!bare) return "0";
        const digits = bare.replace(/0+$/, "");
        return `${neg ? "-" : ""}${digits}e${Number(exp) - q.length + bare.length - digits.length}`;
      };
      if (decimal(s) !== decimal(JSON.stringify(n)))
        throw Error("Cannot round-trip core JSON decimal");
    }
  }
  value(0);
  whitespace();
  if (i !== len) throw Error("Trailing core JSON");
}
export function parseWireJson(text: string): unknown {
  validateWireJson(text);
  return JSON.parse(text);
}
export function frame(channel: number, kind: number, bytes: Uint8Array): Buffer {
  if (!numeric(channel, 0, 0xffffffff) || bytes.length > MAX_FRAME)
    throw new Error("Invalid hc frame");
  const out = Buffer.allocUnsafe(9 + bytes.length);
  out.writeUInt32LE(channel);
  out[4] = kind;
  out.writeUInt32LE(bytes.length, 5);
  out.set(bytes, 9);
  return out;
}
// Data can split at any byte, including inside UTF-8. Never repeatedly concatenate a growing frame.
export class Framer {
  private header = Buffer.alloc(9);
  private h = 0;
  private channel = 0;
  private kind = 0;
  private body?: Buffer;
  private b = 0;
  feed(bytes: Buffer, receive: (channel: number, kind: number, bytes: Buffer) => void) {
    let i = 0;
    const len = bytes.length;
    while (i < len) {
      if (!this.body) {
        let size: number;
        if (this.h === 0 && len - i >= 9) {
          this.channel = bytes.readUInt32LE(i);
          this.kind = bytes[i + 4]!;
          size = bytes.readUInt32LE(i + 5);
          i += 9;
        } else {
          const n = Math.min(9 - this.h, len - i);
          bytes.copy(this.header, this.h, i, i + n);
          i += n;
          this.h += n;
          if (this.h < 9) return;
          this.channel = this.header.readUInt32LE(0);
          this.kind = this.header[4]!;
          size = this.header.readUInt32LE(5);
        }
        if (size > MAX_FRAME) throw new Error("Oversized hc frame");
        if (size === 0) {
          this.h = 0;
          receive(this.channel, this.kind, Buffer.alloc(0));
          continue;
        }
        this.body = Buffer.allocUnsafe(size);
        this.b = 0;
      }
      const n = Math.min(this.body.length - this.b, len - i);
      bytes.copy(this.body, this.b, i, i + n);
      i += n;
      this.b += n;
      if (this.b === this.body.length) {
        const payload = this.body;
        this.body = undefined;
        this.h = 0;
        receive(this.channel, this.kind, payload);
      }
    }
  }
}

export interface WireProcess {
  stdout: Readable;
  stdin: Writable;
  stderr?: Readable;
  onError(fn: (error: Error) => void): void;
  stop(): void; // Stop only the hc connect child owned by this Wire, never the server or a PTY.
}
export type StreamItem =
  { kind: "data"; bytes: Uint8Array } | { kind: "closed"; reason: unknown } | { kind: "lost" };
export interface Attachment {
  output: AsyncIterable<StreamItem>;
  terminal: unknown;
  input(bytes: Uint8Array, automatic?: boolean): void;
  resize(cols: number, rows: number): void;
  focus(focused: boolean): void;
  facts(display: Fields): void;
  detach(): void;
}
export function dimensions(cols: number, rows: number): void {
  if (!numeric(cols, 1, 65535) || !numeric(rows, 1, 65535))
    throw new Error("Invalid terminal dimensions");
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, no) => {
    resolve = ok;
    reject = no;
  });
  return { promise, resolve, reject };
}
export async function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {});
    throw signal.reason;
  }
  const cancel = deferred<T>();
  const abort = () => cancel.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work, cancel.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
const MAX_COALESCE_BYTES = 65536;
class Inbox {
  items: StreamItem[] = [];
  private head = 0;
  bytes = 0;
  ended = false;
  wake?: () => void;
  push(item: StreamItem) {
    if (this.ended) return;
    if (
      item.kind === "data" &&
      (this.bytes + item.bytes.length > MAX_QUEUE || this.items.length - this.head >= 16384)
    )
      throw new Error("hc viewer exceeded its receive window");
    this.items.push(item);
    this.bytes += item.kind === "data" ? item.bytes.length : 0;
    this.ended = item.kind !== "data";
    const w = this.wake;
    if (w) {
      this.wake = undefined;
      w();
    }
  }
  cancel() {
    this.ended = true;
    this.items = [];
    this.head = 0;
    this.bytes = 0;
    const w = this.wake;
    if (w) {
      this.wake = undefined;
      w();
    }
  }
  private compact() {
    if (this.head === this.items.length) {
      this.items.length = 0;
      this.head = 0;
    } else if (this.head >= 128 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }
  async *read(): AsyncGenerator<StreamItem> {
    while (true) {
      if (this.head < this.items.length) {
        const first = this.items[this.head++]!;
        if (first.kind !== "data") {
          this.compact();
          yield first;
          continue;
        }
        // Coalesce consecutive queued data chunks (up to 64 KiB) to amortize
        // credit frames, base64 encoding, IPC messages, and xterm writes under bursts.
        let end = this.head;
        let total = first.bytes.length;
        while (end < this.items.length) {
          const next = this.items[end]!;
          if (next.kind !== "data" || total + next.bytes.length > MAX_COALESCE_BYTES) break;
          total += next.bytes.length;
          end++;
        }
        if (end === this.head) {
          this.bytes -= first.bytes.length;
          this.compact();
          yield first;
        } else {
          const merged = Buffer.allocUnsafe(total);
          merged.set(first.bytes, 0);
          let offset = first.bytes.length;
          for (let j = this.head; j < end; j++) {
            const chunk = (this.items[j] as { kind: "data"; bytes: Uint8Array }).bytes;
            merged.set(chunk, offset);
            offset += chunk.length;
          }
          this.head = end;
          this.bytes -= total;
          this.compact();
          yield { kind: "data", bytes: merged };
        }
      } else if (this.ended) return;
      else
        await new Promise<void>((ok) => {
          this.wake = ok;
        });
    }
  }
}
type Channel = {
  box: Inbox;
  detach: () => void;
  end: () => void;
  live: boolean;
  id: number;
  result: Fields;
};
export class Wire {
  private proc: WireProcess;
  private timeout: number;
  private greeting = deferred<Fields>();
  readonly ready = this.greeting.promise;
  hello?: Fields;
  dead = false;
  private stderr = Buffer.alloc(0);
  private line: Buffer[] = [];
  private lineBytes = 0;
  private framer = new Framer();
  private seq = 0;
  private timer: ReturnType<typeof setTimeout>;
  private calls = new Map<
    number,
    { method: string; ok: (v: Fields) => void; no: (e: unknown) => void }
  >();
  private channels = new Map<number, Channel>();
  private lateOpens = new Set<number>();
  // Most cores send reply before replay. Also handle legal early frames, bounded and only while opening.
  private opening = 0;
  private early = new Map<number, StreamItem[]>();
  private earlyBytes = 0;
  private earlyCount = 0;
  constructor(proc: WireProcess, timeout = 10000) {
    this.ready.catch(() => {});
    this.proc = proc;
    this.timeout = timeout;
    this.timer = setTimeout(() => this.close(new Error("hc hello timed out")), timeout);
    proc.onError((e) => this.close(e));
    proc.stdin.on("error", (e) => this.close(e));
    proc.stdout.on("error", (e) => this.close(e));
    proc.stderr?.on("error", () => {});
    proc.stderr?.on("data", (b: Buffer) => {
      if (this.stderr.length < 65536)
        this.stderr = Buffer.concat([
          this.stderr,
          Buffer.from(b).subarray(0, 65536 - this.stderr.length),
        ]);
    });
    proc.stdout.on("end", () => this.close(this.endError()));
    proc.stdout.on("close", () => this.close(this.endError()));
    proc.stdout.on("data", (data: Buffer) => {
      try {
        this.feed(Buffer.isBuffer(data) ? data : Buffer.from(data));
      } catch (e) {
        this.close(e);
      }
    });
    try {
      this.write(Buffer.from(HELLO));
    } catch (e) {
      this.close(e);
    }
  }
  private endError() {
    if (!this.hello && this.stderr.length) {
      try {
        return new CoreError("hc connect", JSON.parse(this.stderr.toString()).error);
      } catch {}
    }
    return new Error(this.hello ? "Lost the core connection" : "hc connect ended before hello");
  }
  private write(buf: Buffer) {
    if (this.dead) throw new Error("Lost the core connection");
    if (this.proc.stdin.writableLength + buf.length > MAX_QUEUE)
      throw new Error("hc is not reading; input not sent");
    this.proc.stdin.write(buf);
  }
  private feed(b: Buffer) {
    if (this.dead) return;
    if (!this.hello) {
      const nl = b.indexOf(10);
      const end = nl < 0 ? b.length : nl;
      this.lineBytes += end;
      if (this.lineBytes > 65536) throw new Error("Oversized hc hello");
      this.line.push(b.subarray(0, end));
      if (nl < 0) return;
      const msg = JSON.parse(Buffer.concat(this.line).toString("utf8"));
      this.line = [];
      if (msg.id !== 0 || (msg.jsonrpc !== undefined && msg.jsonrpc !== "2.0"))
        throw new Error("Invalid core hello response");
      if (msg.error) throw new CoreError("hello", msg.error);
      this.hello = checkHello(msg.result);
      clearTimeout(this.timer);
      this.greeting.resolve(this.hello);
      b = b.subarray(nl + 1);
    }
    this.framer.feed(b, (id, k, buf) => {
      if (id === 0) {
        const text = buf.toString("utf8");
        let msg: Fields;
        try {
          msg = JSON.parse(text);
        } catch {
          throw new Error("Malformed core RPC response");
        }
        const call = this.calls.get(msg.id);
        if (!call) {
          if (
            this.lateOpens.delete(msg.id) &&
            numeric(msg.result?.channel, 1, 0xffffffff) &&
            !this.channels.has(msg.result.channel)
          )
            this.send(msg.result.channel, Kind.close, Buffer.alloc(0));
          return;
        }
        this.calls.delete(msg.id);
        if (!msg.error && call.method === "doc.get") {
          try {
            validateWireJson(text);
          } catch (e) {
            call.no(e instanceof Error ? e : new Error("Unsafe core layout JSON"));
            return;
          }
        }
        if (msg.error) call.no(msg.error);
        else call.ok(msg.result);
        return;
      }
      if (k !== Kind.data && k !== Kind.close) return;
      let reason: unknown = null;
      if (k === Kind.close && buf.length) {
        try {
          reason = JSON.parse(buf.toString("utf8"));
        } catch {}
      }
      const item: StreamItem =
        k === Kind.data ? { kind: "data", bytes: buf } : { kind: "closed", reason };
      const ch = this.channels.get(id);
      if (ch) {
        ch.box.push(item);
        if (k === Kind.close) {
          ch.live = false;
          ch.end();
          this.channels.delete(id);
        }
      } else if (this.opening) {
        this.earlyBytes += buf.length;
        this.earlyCount++;
        if (this.earlyBytes > MAX_FRAME || this.earlyCount > 8192)
          throw new Error("Excess early hc frames");
        const items = this.early.get(id) ?? [];
        items.push(item);
        this.early.set(id, items);
      }
    });
  }
  close(error: unknown = new Error("Herdr connection disposed")) {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.timer);
    this.greeting.reject(error);
    for (const c of this.calls.values()) c.no(error);
    this.calls.clear();
    for (const c of this.channels.values()) {
      c.live = false;
      c.end();
      c.box.push({ kind: "lost" });
    }
    this.channels.clear();
    this.early.clear();
    this.proc.stop();
  }
  private send(id: number, kind: number, b: Uint8Array) {
    this.write(frame(id, kind, b));
  }
  private request<T>(method: string, params: Fields, transform: (v: Fields) => T): Promise<T> {
    if (!this.hello || this.dead) return Promise.reject(new Error(`${method}: not connected`));
    if (this.calls.size >= 512)
      return Promise.reject(new Error("Too many pending core operations"));
    const id = ++this.seq,
      reply = deferred<T>();
    const timer = setTimeout(() => {
      this.calls.delete(id);
      if (method === "events.subscribe" || method === "terminal.attach") {
        this.lateOpens.add(id);
        if (this.lateOpens.size > 256)
          this.close(new Error("Too many unacknowledged core channels"));
      }
      reply.reject(new Error(`${method}: no reply from core`));
    }, this.timeout);
    this.calls.set(id, {
      method,
      ok: (v) => {
        try {
          reply.resolve(transform(v));
        } catch (e) {
          reply.reject(e);
        }
      },
      no: (e) => reply.reject(e instanceof Error ? e : new CoreError(method, e)),
    });
    try {
      this.send(0, Kind.data, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params })));
    } catch (e) {
      this.calls.delete(id);
      reply.reject(e);
    }
    return reply.promise.finally(() => clearTimeout(timer));
  }
  call(method: string, params: Fields) {
    return this.request(method, params, (v) => v);
  }
  async stream(
    method: "terminal.attach" | "events.subscribe",
    params: Fields,
    signal: AbortSignal,
  ): Promise<Attachment & { result: Fields; ended: Promise<void> }> {
    signal.throwIfAborted();
    this.opening++;
    const acquisition = this.request(method, params, (result) => {
      const id = result?.channel;
      if (!numeric(id, 1, 0xffffffff) || this.channels.has(id))
        throw new Error("Invalid or duplicate hc stream channel");
      const box = new Inbox(),
        ended = deferred<void>();
      const ch: Channel = {
        id,
        box,
        live: true,
        result,
        end: () => ended.resolve(),
        detach: () => {
          signal.removeEventListener("abort", ch.detach);
          box.cancel();
          ch.end();
          if (!ch.live) return;
          ch.live = false;
          this.channels.delete(id);
          if (!this.dead) {
            try {
              this.send(id, Kind.close, Buffer.alloc(0));
            } catch (error) {
              this.close(error);
            }
          }
        },
      };
      this.channels.set(id, ch);
      const earlyItems = this.early.get(id);
      if (earlyItems) {
        this.early.delete(id);
        this.earlyCount = Math.max(0, this.earlyCount - earlyItems.length);
        for (const item of earlyItems) {
          if (item.kind === "data")
            this.earlyBytes = Math.max(0, this.earlyBytes - item.bytes.length);
          box.push(item);
          if (item.kind === "closed") {
            this.channels.delete(id);
            ch.live = false;
            ch.end();
          }
        }
      }
      if (signal.aborted) {
        ch.detach();
        throw signal.reason;
      }
      signal.addEventListener("abort", ch.detach, { once: true });
      const send = (kind: number, p: Uint8Array, userInput = false) => {
        // A core close ends the uplink before the viewer finishes draining
        // its output. Ignore stale metadata and automatic VT replies (also
        // on older cores where automatic replies use the normal data kind).
        // Throwing on these would cancel the unread bytes and exit status.
        if (!ch.live && !userInput) return;
        if (!ch.live || this.dead)
          throw new ProtocolError("Terminal detached; input not sent", {
            code: "unavailable",
            kind: "terminal_detached",
          });
        this.send(id, kind, p);
      };
      const credit = (n: number) => {
        if (ch.live && n) {
          const b = Buffer.alloc(4);
          b.writeUInt32LE(n);
          send(Kind.credit, b);
        }
      };
      if (method === "events.subscribe") credit(1024 * 1024);
      const automatic =
        this.hello?.features?.includes("automatic_input") && result.automatic_input === true;
      return {
        result,
        ended: ended.promise,
        terminal: result.terminal,
        detach: ch.detach,
        output: (async function* () {
          try {
            for await (const item of box.read()) {
              yield item;
              if (item.kind === "data") credit(item.bytes.length);
            }
          } finally {
            ch.detach();
          }
        })(),
        input: (bytes: Uint8Array, auto = false) => {
          if (bytes.length) send(auto && automatic ? Kind.automatic : Kind.data, bytes, !auto);
        },
        resize: (cols: number, rows: number) => {
          dimensions(cols, rows);
          const b = Buffer.alloc(4);
          b.writeUInt16LE(cols);
          b.writeUInt16LE(rows, 2);
          send(Kind.resize, b);
        },
        focus: (focused: boolean) => send(Kind.focus, Buffer.from([+focused])),
        facts: (display: Fields) => send(Kind.facts, Buffer.from(JSON.stringify(display))),
      };
    }).finally(() => {
      if (!--this.opening) {
        this.early.clear();
        this.earlyBytes = 0;
        this.earlyCount = 0;
      }
    });
    // If abort wins, still reap the late channel in the reply handler above.
    return untilAbort(acquisition, signal);
  }
}
