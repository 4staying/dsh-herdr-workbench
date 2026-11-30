import type { Input, Method } from "./contract.ts";
import type { SurfaceAttach, SurfacePaste } from "./surface/contracts.ts";
export function encode(bytes: Uint8Array) {
  if (typeof (bytes as Uint8Array & { toBase64?: () => string }).toBase64 === "function") {
    return (bytes as Uint8Array & { toBase64: () => string }).toBase64();
  }
  let s = "";
  for (let i = 0; i < bytes.length; i += 16384)
    s += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(s);
}
export function decode(s: string) {
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (input: string) => Uint8Array })
    .fromBase64;
  if (typeof fromBase64 === "function") {
    return fromBase64(s);
  }
  const bin = atob(s);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function toError(e: unknown): Error {
  if (e instanceof Error) return e;
  if (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string")
    return Object.assign(new Error((e as { message: string }).message), e);
  return new Error(String(e));
}
export class Api {
  private read: () => any;
  private ready: Promise<unknown>;
  constructor(read: () => any, ready: Promise<unknown> = Promise.resolve()) {
    this.read = read;
    this.ready = ready;
  }
  /** Generated namespaces are installed by the async $mount; never cache the
   *  namespace object read before that promise settled. */
  private endpoints(): any {
    const get = this.read();
    if (!get) throw Error("Herdr Remote is not mounted yet; please retry shortly.");
    return get;
  }
  async call<K extends Method>(name: K, request: Input<K>): Promise<any> {
    await this.ready;
    const result = await this.endpoints()[name](request);
    if (!result.ok) throw toError(result.error);
    return result.value;
  }
  async stream(name: "watch" | "screen" | "attach", request: object, signal: AbortSignal) {
    await this.ready;
    return this.endpoints()[name](request, signal);
  }
  attach: SurfaceAttach = async (address, o) => {
    const handle = await this.stream(
      "attach",
      {
        terminal: address,
        cols: o.cols,
        rows: o.rows,
        ...(o.display ? { display: o.display } : {}),
      },
      o.signal,
    );
    const it = handle[Symbol.asyncIterator]();
    try {
      const first = await it.next();
      if (first.done || first.value.kind !== "ready")
        throw Error("Terminal attach failed: no opening frame");
    } catch (e) {
      handle.dispose();
      throw e;
    }
    let ended = false;
    void (async () => {
      try {
        while (!o.signal.aborted && !ended) {
          const item = await it.next();
          if (o.signal.aborted || ended) break;
          const x = item.value;
          if (item.done || x.kind === "lost") {
            o.onEnd({ kind: "lost" });
            break;
          }
          if (x.kind === "data") await o.onData(decode(x.data));
          else if (x.kind === "closed") {
            const why = x.reason?.reason ?? x.reason;
            o.onEnd({
              kind: why === "exited" || why === "killed" ? "exited" : "lost",
              message: typeof why === "string" ? why : undefined,
              code: x.reason?.exit_code,
            });
            break;
          }
        }
      } catch (e) {
        if (!ended && !o.signal.aborted) o.onEnd({ kind: "lost", message: toError(e).message });
      } finally {
        ended = true;
        handle.dispose();
      }
    })();
    const send = (x: object) => {
      if (!ended && !o.signal.aborted) handle.send(x);
    };
    return {
      input(bytes, automatic = false) {
        for (let i = 0; i < bytes.length; i += 16384)
          send({
            kind: "input",
            data: encode(bytes.subarray(i, i + 16384)),
            automatic,
          });
      },
      resize(cols, rows) {
        send({ kind: "resize", cols, rows });
      },
      focus(active) {
        send({ kind: "focus", active });
      },
      facts(display) {
        send({ kind: "facts", display });
      },
      detach() {
        ended = true;
        handle.dispose();
      },
    };
  };
  pasteFiles: SurfacePaste = async (terminal, files, signal) => {
    const paths: string[] = [];
    for (const file of files) {
      signal.throwIfAborted();
      if (file.size > 12 * 1024 * 1024) throw Error("File exceeds the 12 MiB paste limit");
      const data = encode(new Uint8Array(await file.arrayBuffer()));
      signal.throwIfAborted();
      paths.push(
        await this.call("pasteFile", {
          terminal,
          name: file.name || "clipboard.png",
          data,
        }),
      );
      signal.throwIfAborted();
    }
    return paths;
  };
}
