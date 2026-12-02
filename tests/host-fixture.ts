import assert from "node:assert/strict";
import { Writable, PassThrough } from "node:stream";
import {
  HerdrHost,
  type HostOptions,
  type WireProcess,
  type Fields,
} from "../src/backend/index.ts";
export const hello = {
  generation: 1,
  version: "0.1.22",
  methods: [
    "terminal.run",
    "terminal.list",
    "terminal.kill",
    "terminal.label",
    "terminal.attach",
    "terminal.keep",
    "doc.get",
    "doc.set",
    "events.subscribe",
  ],
  features: ["automatic_input"],
  core: { name: "local", id: "c-local" },
};
export type Req = { jsonrpc: "2.0"; id: number; method: string; params: Fields };
export function chunk(channel: number, kind: number, input: Buffer | string) {
  const p = Buffer.from(input),
    h = Buffer.alloc(9);
  h.writeUInt32LE(channel, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
}
export const response = (id: number, result: unknown) =>
  chunk(0, 0, JSON.stringify({ jsonrpc: "2.0", id, result }));
export const tick = () => new Promise<void>((ok) => setImmediate(ok));
export class Peer implements WireProcess {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stopped = 0;
  greeted = false;
  requests: Req[] = [];
  frames: { id: number; k: number; b: Buffer }[] = [];
  stdin: Writable;
  _onError?: (e: Error) => void;
  constructor(onRequest: (req: Req, peer: Peer) => void, greeting: Fields = hello, greet = true) {
    this.stdin = new Writable({
      write: (b, _enc, next) => {
        try {
          if (!this.greeted) {
            assert.equal(
              b.toString(),
              '{"jsonrpc":"2.0","id":0,"method":"hello","params":{"framed":true}}\n',
            );
            this.greeted = true;
            if (greet)
              queueMicrotask(() => {
                const v = Buffer.from(
                  JSON.stringify({ jsonrpc: "2.0", id: 0, result: greeting }) + "\n",
                );
                for (const c of v) this.stdout.write(Buffer.of(c));
              });
          } else {
            const id = b.readUInt32LE(),
              k = b[4],
              n = b.readUInt32LE(5);
            assert.equal(n, b.length - 9);
            const p = b.subarray(9);
            this.frames.push({ id, k, b: p });
            if (id === 0) {
              assert.equal(k, 0);
              const req = JSON.parse(p);
              assert.equal(req.jsonrpc, "2.0");
              this.requests.push(req);
              queueMicrotask(() => onRequest(req, this));
            }
          }
          next();
        } catch (e) {
          next(e as Error);
        }
      },
    });
  }
  send(id: number, k: number, p: Buffer | string) {
    this.stdout.write(chunk(id, k, p));
  }
  reply(id: number, v: unknown) {
    this.stdout.write(response(id, v));
  }
  error(id: number, kind: string, message = kind, hint?: string) {
    this.send(0, 0, JSON.stringify({ id, error: { message, data: { kind, hint } } }));
  }
  event(id: number, method: string, params: Fields) {
    this.send(id, 0, JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }
  onError(fn: (e: Error) => void) {
    this._onError = fn;
  }
  stop() {
    this.stopped++;
  }
}
export function fixture(
  handler: (r: Req, p: Peer) => void,
  opts: HostOptions = {},
  greeting: Fields = hello,
) {
  const peers: Peer[] = [];
  const host = new HerdrHost({
    connect: () => {
      const p = new Peer(handler, greeting);
      peers.push(p);
      return p;
    },
    cli: async (args) => {
      throw Error(`Unexpected fixture CLI: ${args.join(" ")}`);
    },
    latestRelease: async () => {
      throw Error("Unexpected release check");
    },
    ...opts,
  });
  return { host, peers };
}
export const ok = (obj: unknown) => ({ code: 0, stdout: JSON.stringify(obj), stderr: "" });
