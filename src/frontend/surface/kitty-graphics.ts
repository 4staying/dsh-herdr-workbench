import type { Terminal, IMarker, IDisposable } from "@xterm/xterm";
import { themeService } from "./terminal-colors.ts";
import {
  gridSlice,
  paletteColor,
  placeholderRuns,
  retainKittyPlacementColors,
} from "./kitty-grid.ts";
// Direct transfers only: APC `t=f`, `t=t`, `t=s` must NEVER read a path,
// mmap shared memory, fetch a URL or unlink a file on the viewer's machine.
// Spec: https://sw.kovidgoyal.net/kitty/graphics-protocol/
const ascii = new TextDecoder("ascii"),
  MAX = 16 * 1024 * 1024,
  PIXELS = 8 * 1024 * 1024;
export type KittyFrame = Uint8Array | { graphics: string } | { cancel: true };
/** Only intercept ESC _ G ... ST; preserve every other byte verbatim. Bound a
 * single APC independently of the image budget, including across transport frames. */
export class KittyFramer {
  private state = 0;
  private body = "";
  private drop = false;
  feed(bytes: Uint8Array): KittyFrame[] {
    const result: KittyFrame[] = [];
    let start = 0;
    const literal = (end: number) => {
      if (end > start) result.push(bytes.subarray(start, end));
    };
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (this.state === 0) {
        let pos = i;
        while (true) {
          const esc = bytes.indexOf(27, pos);
          if (esc < 0) {
            i = bytes.length;
            break;
          }
          const next1 = esc + 1 < bytes.length ? bytes[esc + 1] : -1;
          if (next1 >= 0 && next1 !== 95) {
            pos = esc + 1;
            continue;
          }
          if (next1 === 95 && esc + 2 < bytes.length && bytes[esc + 2] !== 71) {
            pos = esc + 2;
            continue;
          }
          literal(esc);
          start = esc + 1;
          this.state = 1;
          i = esc;
          break;
        }
        continue;
      }
      if (this.state === 1) {
        if (b === 95) {
          start = i + 1;
          this.state = 2;
          continue;
        }
        result.push(Uint8Array.of(27));
        this.state = 0;
        start = i;
        i--;
        continue;
      }
      if (this.state === 2) {
        if (b === 71) {
          // Preserve the APC envelope: ESC terminates any preceding incomplete
          // CSI, OSC or DCS in xterm even when we consume the graphic payload.
          result.push(Uint8Array.of(27, 95));
          this.state = 3;
          this.body = "";
          this.drop = false;
          start = i + 1;
          continue;
        }
        result.push(Uint8Array.of(27, 95));
        this.state = 0;
        start = i;
        i--;
        continue;
      }
      if (this.state === 3) {
        if (b === 27) {
          this.state = 4;
          continue;
        }
        if (b === 24 || b === 26) {
          result.push(Uint8Array.of(b), { cancel: true });
          this.state = 0;
          this.body = "";
          start = i + 1;
          continue;
        }
        if (!this.drop) {
          let end = i;
          while (end < bytes.length) {
            const c = bytes[end]!;
            if (c < 32 || c >= 127) break;
            end++;
          }
          if (end > i) {
            if (this.body.length + (end - i) <= 65536) {
              this.body += ascii.decode(bytes.subarray(i, end));
            } else {
              this.drop = true;
              this.body = "";
            }
            i = end - 1;
          } else {
            this.drop = true;
            this.body = "";
          }
        }
        continue;
      }
      if (b === 92) {
        result.push(Uint8Array.of(27, 92), this.drop ? { cancel: true } : { graphics: this.body });
        this.body = "";
        this.state = 0;
        start = i + 1;
        continue;
      }
      result.push({ cancel: true });
      this.body = "";
      this.state = 1;
      start = i;
      i--;
    }
    if (this.state === 0) literal(bytes.length);
    return result;
  }
}
type Params = Record<string, string>;
function number(p: Params, k: string, fallback = 0) {
  const s = p[k];
  if (s === undefined) return fallback;
  if (!/^-?\d{1,10}$/.test(s)) throw Error("EINVAL:bad number");
  return Number(s);
}
function natural(p: Params, k: string, fallback = 0) {
  const n = number(p, k, fallback);
  if (n < 0 || n > 0xffffffff) throw Error("EINVAL:bad number");
  return n;
}
export interface PixelImage {
  width: number;
  height: number;
  source: CanvasImageSource;
  close(): void;
}
export interface DirectPlacement {
  id: number;
  p: number;
  z: number;
  virtual: boolean;
  cols: number;
  rows: number;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  ox: number;
  oy: number;
  col: number;
  marker: IMarker | undefined;
  buffer: "normal" | "alternate";
}
async function inflate(bytes: Uint8Array<ArrayBuffer>) {
  const reader = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > MAX) {
        await reader.cancel();
        throw Error("E2BIG:inflated image too large");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(n);
  let i = 0;
  for (const part of parts) {
    out.set(part, i);
    i += part.length;
  }
  return out;
}
function dimensions(bytes: Uint8Array, format: number, s: number, v: number) {
  if (format === 100) {
    if (
      bytes.length < 33 ||
      bytes[0] !== 137 ||
      ascii.decode(bytes.subarray(1, 4)) !== "PNG" ||
      ascii.decode(bytes.subarray(12, 16)) !== "IHDR"
    )
      throw Error("EINVAL:invalid PNG");
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    s = dv.getUint32(16);
    v = dv.getUint32(20);
  } else if (![24, 32].includes(format)) throw Error("ENOTSUP:image format");
  if (!s || !v || s * v > PIXELS || s > 8192 || v > 8192) throw Error("E2BIG:image dimensions");
  if (format !== 100 && bytes.length !== (s * v * format) / 8)
    throw Error("EINVAL:pixel byte count");
  return { width: s, height: v };
}
export async function decodeKitty(
  bytes: Uint8Array<ArrayBuffer>,
  format: number,
  width: number,
  height: number,
): Promise<PixelImage> {
  let bmp: ImageBitmap;
  if (format === 100) bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  else {
    const rgba = new Uint8ClampedArray(width * height * 4);
    if (format === 32) rgba.set(bytes);
    else
      for (let i = 0, j = 0; i < bytes.length; i += 3, j += 4) {
        rgba[j] = bytes[i];
        rgba[j + 1] = bytes[i + 1];
        rgba[j + 2] = bytes[i + 2];
        rgba[j + 3] = 255;
      }
    bmp = await createImageBitmap(new ImageData(rgba, width, height));
  }
  return { width: bmp.width, height: bmp.height, source: bmp, close: () => bmp.close() };
}
export class KittyImages {
  readonly images = new Map<number, PixelImage>();
  readonly placements: DirectPlacement[] = [];
  private seq = 1;
  private byNumber = new Map<number, number>();
  cancelTransfer() {
    this.chunks = undefined;
  }
  private chunks?: { p: Params; encoded: string[]; n: number };
  private dead = false;
  constructor(
    privateVT: Terminal,
    respond: (s: string) => void,
    decode: typeof decodeKitty = decodeKitty,
  ) {
    this.term = privateVT;
    this.reply = respond;
    this.decode = decode;
  }
  private term: Terminal;
  private reply: (s: string) => void;
  private decode: typeof decodeKitty;
  clear(buffer?: "normal" | "alternate") {
    for (let i = this.placements.length - 1; i >= 0; i--) {
      const pl = this.placements[i];
      if (!buffer || pl.buffer === buffer) {
        pl.marker?.dispose();
        this.placements.splice(i, 1);
      }
    }
  }
  dispose() {
    this.dead = true;
    this.clear();
    this.chunks = undefined;
    for (const im of this.images.values()) im.close();
    this.images.clear();
    this.byNumber.clear();
  }
  async command(frame: string, cellWidth: number, cellHeight: number): Promise<string> {
    if (this.dead) return "";
    let p: Params = Object.create(null),
      response = "",
      prefix = "",
      quiet = 0;
    try {
      const split = frame.indexOf(";"),
        header = split < 0 ? frame : frame.slice(0, split),
        body = split < 0 ? "" : frame.slice(split + 1);
      if (
        header.length > 1024 ||
        (header && !/^(?:[A-Za-z]=[A-Za-z0-9+-]+)(?:,[A-Za-z]=[A-Za-z0-9+-]+)*$/.test(header))
      )
        throw Error("EINVAL:bad header");
      for (const pair of header.split(",").filter(Boolean)) p[pair[0]] = pair.slice(2);
      // Only m (more) and q (quiet) belong to continuation packets.
      // A new header must never be consumed as part of a stale upload.
      if (this.chunks && Object.keys(p).some((k) => k !== "m" && k !== "q")) this.cancelTransfer();
      let data = body;
      if (this.chunks || p.m === "1") {
        if (!this.chunks) this.chunks = { p, encoded: [], n: 0 };
        const ch = this.chunks;
        ch.n += body.length;
        if (ch.n > Math.ceil(MAX / 3) * 4 || ch.encoded.length >= 8192) {
          this.chunks = undefined;
          throw Error("E2BIG:encoded image too large");
        }
        ch.encoded.push(body);
        if (p.m === "1") return "";
        p = ch.p;
        data = ch.encoded.join("");
        this.chunks = undefined;
      }
      quiet = natural(p, "q");
      const action = p.a || "t",
        num = natural(p, "I");
      let id = natural(p, "i");
      const pid = natural(p, "p");
      if (id && num) throw Error("EINVAL:choose i or I");
      if (!id) {
        if (num && (action === "p" || action === "d")) id = this.byNumber.get(num) ?? 0;
        else {
          while (this.images.has(this.seq)) this.seq++;
          id = this.seq++;
        }
      }
      prefix = [
        ...(p.i || num ? [`i=${id}`] : []),
        ...(num ? [`I=${num}`] : []),
        ...(pid ? [`p=${pid}`] : []),
      ].join(",");
      if (action === "d") {
        const d = p.d || "a",
          kind = d.toLowerCase();
        if (!["a", "i", "n", "p"].includes(kind)) throw Error("ENOTSUP:delete selector");
        const removed = new Set<number>();
        for (let i = this.placements.length - 1; i >= 0; i--) {
          const pl = this.placements[i];
          if (
            pl.buffer !== this.term.buffer.active.type ||
            !(kind === "a" || (pl.id === id && (!pid || pl.p === pid)))
          )
            continue;
          pl.marker?.dispose();
          removed.add(pl.id);
          this.placements.splice(i, 1);
        }
        if (kind !== "a") removed.add(id);
        if (d !== kind)
          for (const image of removed)
            if (!this.placements.some((p) => p.id === image)) {
              this.images.get(image)?.close();
              this.images.delete(image);
              for (const [key, value] of this.byNumber)
                if (value === image) this.byNumber.delete(key);
            }
        return "";
      }
      if (action !== "p") {
        if (!["t", "T", "q"].includes(action) || (p.t && p.t !== "d") || (p.o && p.o !== "z"))
          throw Error("ENOTSUP:only inline RGB/RGBA/PNG images are supported");
        if (data.length > Math.ceil(MAX / 3) * 4 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(data))
          throw Error("EINVAL:image data");
        let bytes: Uint8Array<ArrayBuffer>;
        const fromBase64 = (
          Uint8Array as unknown as { fromBase64?: (input: string) => Uint8Array<ArrayBuffer> }
        ).fromBase64;
        if (typeof fromBase64 === "function") {
          bytes = fromBase64(data);
        } else {
          const bin = atob(data);
          bytes = new Uint8Array(bin.length);
          for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
        }
        if (p.o === "z") bytes = await inflate(bytes);
        const format = natural(p, "f", 32),
          { width, height } = dimensions(bytes, format, natural(p, "s"), natural(p, "v"));
        if (action !== "q") {
          let total = width * height;
          for (const [key, im] of this.images) if (key !== id) total += im.width * im.height;
          if (total > 2 * PIXELS || (!this.images.has(id) && this.images.size >= 256))
            throw Error("ENOSPC:image budget");
          const img = await this.decode(bytes, format, width, height);
          if (this.dead) {
            img.close();
            return "";
          }
          this.images.get(id)?.close();
          this.images.set(id, img);
          if (num) this.byNumber.set(num, id);
        }
      }
      if (action === "T" || action === "p") {
        const img = this.images.get(id);
        if (!img) throw Error("ENOENT:image not found");
        const buffer = this.term.buffer.active.type;
        // Pruned scrollback no longer owns its placement.
        for (let i = this.placements.length - 1; i >= 0; i--) {
          const old = this.placements[i];
          if (
            old.marker?.isDisposed ||
            (pid && old.id === id && old.p === pid && old.buffer === buffer)
          ) {
            old.marker?.dispose();
            this.placements.splice(i, 1);
          }
        }
        if (this.placements.length >= 2048) throw Error("ENOSPC:placement budget");
        const sx = natural(p, "x"),
          sy = natural(p, "y"),
          sw = Math.min(natural(p, "w") || img.width, img.width - sx),
          sh = Math.min(natural(p, "h") || img.height, img.height - sy),
          virtual = p.U === "1";
        if (sw <= 0 || sh <= 0) throw Error("EINVAL:source rectangle");
        const cols = natural(p, "c"),
          rows = natural(p, "r"),
          ox = natural(p, "X"),
          oy = natural(p, "Y");
        if (cols > 65535 || rows > 65535) throw Error("EINVAL:placement dimensions");
        this.placements.push({
          id,
          p: pid,
          z: number(p, "z"),
          virtual,
          cols,
          rows,
          sx,
          sy,
          sw,
          sh,
          ox,
          oy,
          col: this.term.buffer.active.cursorX,
          marker: virtual ? undefined : this.term.registerMarker(),
          buffer,
        });
        if (!virtual && p.C !== "1") {
          const totalRows = Math.min(this.term.rows, rows || Math.ceil((sh + oy) / cellHeight)),
            totalCols = Math.min(this.term.cols, cols || Math.ceil((sw + ox) / cellWidth));
          response =
            "\n".repeat(Math.max(0, totalRows - 1)) + (totalCols ? `\x1b[${totalCols}C` : "");
        }
      }
      if (quiet === 0 && prefix && !this.dead) this.reply(`\x1b_G${prefix};OK\x1b\\`);
    } catch (e) {
      this.cancelTransfer();
      if (quiet < 2 && prefix && !this.dead)
        this.reply(
          `\x1b_G${prefix};${e instanceof Error && /^[A-Z][A-Z0-9]+:/.test(e.message) ? e.message : "EINVAL:invalid graphic"}\x1b\\`,
        );
    }
    return response;
  }
}
export function graphicsLayer(term: Terminal, reply: (s: string) => void) {
  const framer = new KittyFramer(),
    model = new KittyImages(term, reply);
  const subs: IDisposable[] = [];
  let canvas: HTMLCanvasElement | undefined,
    screenEl: HTMLElement | null = null,
    raf = 0,
    destroyed = false;
  const screen = () => {
    if (screenEl && screenEl.isConnected) return screenEl;
    screenEl = term.element?.querySelector<HTMLElement>(".xterm-screen") ?? null;
    return screenEl;
  };
  const size = () => {
    const s = screen();
    return { w: s?.clientWidth || term.cols * 8, h: s?.clientHeight || term.rows * 16 };
  };
  const schedule = () => {
    if (!destroyed && !raf && (model.placements.length || canvas)) {
      raf = requestAnimationFrame(draw);
    }
  };
  function draw() {
    raf = 0;
    if (destroyed || (!model.placements.length && !canvas)) return;
    if (!model.placements.length) {
      canvas?.remove();
      canvas = undefined;
      return;
    }
    const s = screen();
    if (!s) return;
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.setAttribute("aria-hidden", "true");
      Object.assign(canvas.style, {
        position: "absolute",
        top: "0",
        left: "0",
        pointerEvents: "none",
        zIndex: "3",
      });
      s.appendChild(canvas);
    }
    const { w, h } = size(),
      cw = w / term.cols,
      ch = h / term.rows,
      dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (w <= 0 || h <= 0 || w * h * dpr * dpr > 32 * 1024 * 1024) {
      canvas.hidden = true;
      return;
    }
    canvas.hidden = false;
    if (canvas.width !== Math.ceil(w * dpr) || canvas.height !== Math.ceil(h * dpr)) {
      canvas.width = Math.ceil(w * dpr);
      canvas.height = Math.ceil(h * dpr);
      canvas.style.width = w + "px";
      canvas.style.height = h + "px";
    }
    const g = canvas.getContext("2d");
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const buf = term.buffer.active,
      places = model.placements.filter((p) => p.buffer === buf.type),
      direct = places.filter((p) => !p.virtual && !p.marker?.isDisposed).sort((a, b) => a.z - b.z);
    const paint = (p: DirectPlacement) => {
      const im = model.images.get(p.id);
      if (!im || !p.marker) return;
      const dw = p.cols ? p.cols * cw : p.rows ? p.sw * ((p.rows * ch) / p.sh) : p.sw / dpr,
        dh = p.rows ? p.rows * ch : p.cols ? p.sh * ((p.cols * cw) / p.sw) : p.sh / dpr;
      g.drawImage(
        im.source,
        p.sx,
        p.sy,
        p.sw,
        p.sh,
        p.col * cw + p.ox / dpr,
        (p.marker.line - buf.viewportY) * ch + p.oy / dpr,
        dw,
        dh,
      );
    };
    for (const p of direct) if (p.z < 0) paint(p);
    let virtualById: Map<number, DirectPlacement[]> | undefined;
    for (const p of places) {
      if (!p.virtual) continue;
      virtualById ??= new Map();
      const bucket = virtualById.get(p.id);
      if (bucket) bucket.push(p);
      else virtualById.set(p.id, [p]);
    }
    if (virtualById) {
      const colors = themeService(term)?.colors;
      for (const run of placeholderRuns(buf, term.cols, term.rows)) {
        const im = model.images.get(run.image);
        const bucket = im ? virtualById.get(run.image) : undefined;
        const p = bucket
          ? run.placement
            ? bucket.find((v) => v.p === run.placement)
            : bucket[0]
          : undefined;
        if (!p || !im) continue;
        g.fillStyle = paletteColor(
          run.background,
          run.rgb,
          colors?.background.css ?? term.options.theme?.background ?? "#101318",
          colors?.ansi,
        );
        g.fillRect(run.x * cw, run.y * ch, run.width * cw, ch);
        const geometry = gridSlice(run, im.width, im.height, p.cols, p.rows, cw, ch);
        if (geometry) g.drawImage(im.source, ...geometry);
      }
    }
    for (const p of direct) if (p.z >= 0) paint(p);
  }
  subs.push(
    retainKittyPlacementColors(term),
    term.onRender(schedule),
    term.onResize(schedule),
    term.onScroll(schedule),
    term.buffer.onBufferChange((b) => {
      if (b.type === "alternate") model.clear("alternate");
      schedule();
    }),
    term.parser.registerCsiHandler({ final: "J" }, (p) => {
      if (p[0] === 2) model.clear(term.buffer.active.type);
      schedule();
      return false;
    }),
  );
  return {
    async write(bytes: Uint8Array, write: (b: Uint8Array | string) => Promise<void>) {
      if (destroyed) return;
      const frames = framer.feed(bytes),
        parts: Uint8Array[] = [];
      // Batch all ordinary VT bytes between graphics commands. Await each parse
      // before using the cursor and viewport for a placement in that stream.
      const flush = async () => {
        if (!parts.length || destroyed) return;
        if (parts.length === 1) {
          await write(parts.pop()!);
          return;
        }
        const packed = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
        let pos = 0;
        for (const b of parts) {
          packed.set(b, pos);
          pos += b.length;
        }
        parts.length = 0;
        await write(packed);
      };
      for (const f of frames) {
        if (destroyed) return;
        if (f instanceof Uint8Array) {
          parts.push(f);
          continue;
        }
        if ("cancel" in f) {
          model.cancelTransfer();
          continue;
        }
        await flush();
        if (destroyed) return;
        const { w, h } = size(),
          cursor = await model.command(f.graphics, w / term.cols, h / term.rows);
        if (!destroyed && cursor) await write(cursor);
        schedule();
      }
      await flush();
    },
    dispose() {
      destroyed = true;
      cancelAnimationFrame(raf);
      for (const s of subs) s.dispose();
      model.dispose();
      canvas?.remove();
    },
  };
}
