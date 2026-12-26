import type { IDisposable, Terminal } from "@xterm/xterm";
import type { SurfacePaste } from "./contracts";
import { quotePaths } from "./terminal-tools.ts";

/** OSC 52 may span writes with different focus permissions. The public
 * handler only sees the completed string. Observe xterm 6's incremental
 * callbacks as well so a background payload cannot be authorized by a
 * foreground terminator. xterm still owns the payload, limits and decoding. */
export function watchClipboard(
  term: Terminal,
  allowed: () => boolean,
  copy: (text: string) => void,
) {
  type Parser = {
    registerOscHandler(
      id: number,
      handler: { start(): void; put(): void; end(): boolean },
    ): IDisposable;
  };
  const parser = (term as unknown as { _core?: { _inputHandler?: { _parser?: Parser } } })._core
    ?._inputHandler?._parser;
  let blocked = false;
  const guard = parser?.registerOscHandler?.(52, {
    start() {
      blocked = !allowed();
    },
    put() {
      blocked ||= !allowed();
    },
    end() {
      return false;
    },
  });
  const payload = term.parser.registerOscHandler(52, (data) => {
    if (!blocked && allowed()) {
      const text = oscClipboard(data);
      if (text !== undefined) copy(text);
    }
    return true;
  });
  return {
    dispose() {
      payload.dispose();
      guard?.dispose();
    },
  };
}

/** Clipboard reads occur only in response to an explicit click, paste or key.
 * OSC 52 from a terminal process can write (if enabled) but NEVER read. */
export function oscClipboard(data: string): string | undefined {
  const split = data.indexOf(";");
  if (split < 0) return;
  const targets = data.slice(0, split),
    b64 = data.slice(split + 1);
  if (
    (targets && !/[c0-7]/.test(targets)) ||
    b64 === "?" ||
    b64.length > 1_398_104 ||
    !/^[a-zA-Z0-9+/]*={0,2}$/.test(b64)
  )
    return;
  try {
    const decoded = atob(b64);
    if (decoded.length > 1024 * 1024) return;
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(decoded, (c) => c.charCodeAt(0)),
    );
  } catch {
    return;
  }
}
export function transferredFiles(transfer: DataTransfer) {
  const listed = Array.from(transfer.files);
  if (listed.length) return listed;
  return Array.from(transfer.items)
    .filter((i) => i.kind === "file")
    .map((i) => i.getAsFile())
    .filter((f): f is File => !!f);
}
async function portableImage(f: File) {
  if (!/^image\/(?:bmp|x-ms-bmp|tiff)$/i.test(f.type)) return f;
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(f);
  } catch {
    throw Error(
      "This browser cannot convert the pasted image to PNG. Paste a PNG or JPEG instead.",
    );
  }
  try {
    const canvas = document.createElement("canvas");
    if (!bmp.width || !bmp.height || bmp.width * bmp.height > 32 * 1024 * 1024)
      throw Error("Pasted image is too large.");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("Image conversion is unavailable.");
    ctx.drawImage(bmp, 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(Error("Image conversion failed."))),
        "image/png",
      ),
    );
    return new File([blob], f.name.replace(/\.(?:bmp|tiff?)$/i, "") + ".png", {
      type: "image/png",
    });
  } finally {
    bmp.close();
  }
}
export function terminalClipboard(
  term: Pick<Terminal, "paste" | "input" | "getSelection" | "hasSelection">,
  opts: {
    address: string;
    windows: boolean;
    signal: AbortSignal;
    ready(): boolean;
    transfer(): SurfacePaste | undefined;
    activity(s: string): void;
  },
) {
  const { address, signal } = opts;
  const online = () => !signal.aborted && opts.ready();
  async function files(input: readonly File[]) {
    if (!online()) return;
    const transfer = opts.transfer();
    if (!transfer) throw Error("File transfer is not available for this terminal.");
    if (input.some((f) => !f.name || /[\u0000-\u001f\u007f-\u009f]/.test(f.name)))
      throw Error("File names containing control characters cannot be pasted.");
    opts.activity(`Sending ${input.length} file${input.length === 1 ? "" : "s"}…`);
    try {
      const upload = [];
      for (const file of input) {
        if (!online()) return;
        upload.push(await portableImage(file));
      }
      if (!online()) return;
      const paths = await transfer(address, upload, signal);
      if (online()) term.paste(quotePaths(paths, address, opts.windows));
    } finally {
      if (!signal.aborted) opts.activity("");
    }
  }
  async function paste(imageOnly: boolean) {
    if (!online()) return;
    const clipboard = navigator.clipboard,
      remote = address.includes("/");
    // Local programs can handle Ctrl-V themselves, just as in a native PTY.
    if (imageOnly && !remote && !opts.windows) {
      term.input("\x16", true);
      return;
    }
    if (clipboard?.read && (!imageOnly || remote)) {
      let items: ClipboardItems = [];
      try {
        items = await clipboard.read();
      } catch (e) {
        if (!online()) return;
        if (imageOnly && !opts.windows) {
          term.input("\x16", true);
          return;
        }
        if (!clipboard?.readText) throw e;
      }
      if (!online()) return;
      const imgs: File[] = [];
      for (const item of items) {
        const mime = item.types.find((m) => m.startsWith("image/"));
        if (mime) {
          const b = await item.getType(mime);
          imgs.push(
            new File([b], `clipboard-${imgs.length + 1}.${mime.split("/")[1] || "png"}`, {
              type: mime,
            }),
          );
        }
      }
      if (!online()) return;
      if (imgs.length) {
        await files(imgs);
        return;
      }
      if (!imageOnly || opts.windows) {
        for (const item of items)
          if (item.types.includes("text/plain")) {
            const text = await (await item.getType("text/plain")).text();
            if (online()) term.paste(text);
            return;
          }
      }
    }
    if (imageOnly && !opts.windows) {
      if (online()) term.input("\x16", true);
      return;
    }
    if (!clipboard?.readText)
      throw Error("Clipboard read is unavailable. Use your browser’s Paste command.");
    const text = await clipboard.readText();
    if (online()) term.paste(text);
  }
  return {
    files,
    paste,
    copy() {
      if (!term.hasSelection()) return false;
      if (!navigator.clipboard?.writeText) throw Error("Clipboard write is unavailable.");
      return navigator.clipboard.writeText(term.getSelection());
    },
  };
}
