#!/usr/bin/env node
// One authenticated DSH Peer per invocation. No profiles, browser storage, keychains, or hc subprocesses.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expandBinding } from "../src/frontend/model/keymap.ts";

const usage = `DSH Herdr workbench CLI (Node 24+)
  herdr [--url URL] [--token-stdin] screens
  herdr [--screen UUID] ls | status | commands [command]
  herdr [--screen UUID] do COMMAND [JSON_OBJECT | --argument VALUE ...]

Supply HERDR_DSH_URL and HERDR_DSH_TOKEN explicitly, or pipe the launch token to --token-stdin.
Use the DSH Web root (HTTPS, or loopback HTTP). No browser/profile credentials are discovered.
If exactly one workbench is open, --screen can be omitted. Multiple screens require a choice.
Examples: herdr screens; herdr do tab.new --name Review; herdr do pane.split:right
A failed/disconnected call is never retried automatically. Check status before retrying.`;
type Dict = Record<string, unknown>;
const record = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
interface ClientIO {
  fetch: (url: URL, options: RequestInit) => Promise<Response>;
  socket: (url: URL, cookie: string, signal: AbortSignal) => Promise<{ close(): void }>;
  secret: () => Promise<string>;
  /** Auto-cancel on Ctrl+C, shutdown, or a caller-owned deadline. */
  signal?: AbortSignal;
}
// Node's Undici WebSocketInit (rather than the DOM sequence overload) carries the API Cookie.
async function mux(url: URL, cookie: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const Ws = globalThis.WebSocket as unknown as new (
    url: string,
    options: { headers: Record<string, string> },
  ) => WebSocket;
  const socket = new Ws(url.href, { headers: { Cookie: cookie } });
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      socket.close();
      done(reject, new Error("Mux connection cancelled"));
    };
    const opened = () => done(resolve),
      failed = () => done(reject, new Error("Could not open authenticated DSH Mux"));
    function done(cb: Function, arg?: unknown) {
      signal.removeEventListener("abort", abort);
      socket.removeEventListener("open", opened);
      socket.removeEventListener("error", failed);
      socket.removeEventListener("close", failed);
      cb(arg);
    }
    socket.addEventListener("open", opened, { once: true });
    socket.addEventListener("error", failed, { once: true });
    socket.addEventListener("close", failed, { once: true });
    signal.addEventListener("abort", abort, { once: true });
  });
  return { close: () => socket.close(1000, "CLI finished") };
}
async function stdinSecret() {
  if (process.stdin.isTTY)
    throw Error("--token-stdin requires a pipe; do not type a visible token into the terminal");
  const parts: Buffer[] = [];
  let n = 0;
  for await (const part of process.stdin) {
    const b = Buffer.from(part);
    if ((n += b.length) > 4096) throw Error("Token too long");
    parts.push(b);
  }
  return Buffer.concat(parts).toString().trim();
}
const defaultIO: ClientIO = {
  fetch: (url, init) => fetch(url, init),
  socket: mux,
  secret: stdinSecret,
};
function args(tokens: string[]): Dict {
  if (!tokens.length) return {};
  if (tokens.length === 1 && !tokens[0].startsWith("--")) {
    let obj;
    try {
      obj = JSON.parse(tokens[0]);
    } catch {
      throw Error("Expected a JSON object for command arguments");
    }
    if (!record(obj)) throw Error("Expected a JSON object for command arguments");
    return obj;
  }
  const out = Object.create(null) as Dict;
  for (let i = 0; i < tokens.length; i += 2) {
    const key = tokens[i];
    if (
      !/^--[A-Za-z_][A-Za-z_\d]*$/.test(key) ||
      i + 1 >= tokens.length ||
      Object.hasOwn(out, key.slice(2))
    )
      throw Error("Use --argument VALUE pairs, without duplicate arguments");
    const name = key.slice(2),
      s = tokens[i + 1];
    let v: unknown = s;
    // Preserve string destinations and names (notably "2" and "false"). Parse typed arguments only.
    if (
      [
        "confirmed",
        "pinned",
        "focus",
        "index",
        "by",
        "px",
        "lines",
        "pages",
        "weight",
        "argv",
        "props",
        "layout",
        "at",
      ].includes(name) ||
      (name === "to" && s.startsWith("{"))
    ) {
      try {
        v = JSON.parse(s);
      } catch {
        if (!(name === "at" && s === "cursor")) throw Error(`Invalid typed value for --${name}`);
      }
    }
    out[name] = v;
  }
  return out;
}
function baseURL(value?: string) {
  if (!value) throw Error("Set HERDR_DSH_URL or --url explicitly");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Error("Invalid DSH Web root URL");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error("Supply a clean HTTP(S) Web root without credentials, query, or fragment");
  if (url.protocol === "http:" && !["localhost", "[::1]", "127.0.0.1"].includes(url.hostname))
    throw Error("Use HTTPS for a non-loopback DSH Host");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export async function runCli(
  argv: string[],
  env: Record<string, string | undefined>,
  io: ClientIO = defaultIO,
): Promise<unknown> {
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h") return usage;
  const tokens = [...argv];
  let url = env.HERDR_DSH_URL,
    screen = env.HERDR_DSH_SCREEN,
    stdin = false;
  while (tokens[0]?.startsWith("--")) {
    const flag = tokens.shift();
    if (flag === "--url") url = tokens.shift();
    else if (flag === "--screen") screen = tokens.shift();
    else if (flag === "--token-stdin") stdin = true;
    else throw Error("Unknown connection option (see --help)");
  }
  const action = tokens.shift();
  if (!action || !["screens", "ls", "status", "commands", "do"].includes(action))
    throw Error("Expected screens, ls, status, commands, or do");
  let command = action,
    executeArgs: Dict = {},
    filter: string | undefined;
  if (action === "do") {
    const c = tokens.shift();
    if (!c) throw Error("do needs a workbench command");
    if (c.includes(":")) {
      if (tokens.length) throw Error("Use a shorthand or named arguments, not both");
      ({ command, args: executeArgs } = expandBinding(c));
    } else {
      command = c;
      executeArgs = args(tokens);
    }
    if (!/^[a-z][a-z_]*(?:\.[a-z_]+)*$/.test(command))
      throw Error("Invalid workbench command name");
  } else {
    if (action === "commands" && tokens.length === 1) filter = tokens.shift();
    if (tokens.length) throw Error("Unexpected command arguments");
  }
  if (screen && !UUID.test(screen)) throw Error("Invalid screen UUID");
  const base = baseURL(url);
  const token = stdin ? await io.secret() : env.HERDR_DSH_TOKEN;
  if (!token || !/^[A-Za-z0-9_-]{1,4096}$/.test(token))
    throw Error("Supply a launch token via HERDR_DSH_TOKEN or --token-stdin");
  const exchange = new URL("connect", base);
  exchange.searchParams.set("token", token);
  exchange.searchParams.set("interactions", "none");
  const signal = AbortSignal.any([AbortSignal.timeout(75000), ...(io.signal ? [io.signal] : [])]);
  const response = await io.fetch(exchange, { method: "GET", redirect: "manual", signal });
  if (response.status !== 302) throw Error(`DSH authentication failed (HTTP ${response.status})`);
  const dest = response.headers.get("location"),
    expected = new URL("api/remote.mux", base);
  if (!dest || new URL(dest, exchange).href !== expected.href)
    throw Error("Unexpected DSH Mux destination; credential not forwarded");
  const cookies = response.headers.getSetCookie();
  const cookie = cookies
    .map((s) => s.split(";", 1)[0])
    .find((s) => /^dsh-auth-[A-Za-z0-9_-]+=v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(s));
  if (!cookie) throw Error("DSH did not issue an API Peer Cookie");
  expected.protocol = expected.protocol === "https:" ? "wss:" : "ws:";
  const peer = await io.socket(expected, cookie, signal);
  try {
    async function call(method: "screens" | "execute", request: Dict) {
      const endpoint = `herdrWorkbench/${method}`,
        rpcId = randomUUID(),
        url = new URL("api/" + endpoint, base);
      const r = await io.fetch(url, {
        method: "POST",
        signal,
        redirect: "error",
        headers: { "Content-Type": "application/json", Cookie: cookie! },
        body: JSON.stringify({
          type: "client-request",
          rpcId,
          method: endpoint,
          payload: { args: { request } },
        }),
      });
      if (!r.ok) throw Error(`DSH ${method} failed: HTTP ${r.status}`);
      const data = (await r.json()) as unknown;
      if (
        !record(data) ||
        data.type !== "server-response" ||
        data.rpcId !== rpcId ||
        !record(data.result)
      )
        throw Error("Invalid DSH response or correlation ID");
      if (
        data.result.ok === false &&
        record(data.result.error) &&
        typeof data.result.error.message === "string"
      )
        throw Error(data.result.error.message);
      if (data.result.ok !== true || !Object.hasOwn(data.result, "value"))
        throw Error("Invalid DSH result");
      return data.result.value;
    }
    if (action === "screens" || !screen) {
      const list = await call("screens", {});
      if (!Array.isArray(list) || !list.every((i) => typeof i === "string" && UUID.test(i)))
        throw Error("Invalid workbench screen list");
      if (action === "screens") return list;
      if (list.length !== 1)
        throw Error(
          list.length
            ? "Multiple workbenches are open. Choose --screen UUID (see screens)."
            : "No workbench screen is open.",
        );
      screen = list[0];
    }
    const execute = (c: string, a: Dict) => call("execute", { id: screen, command: c, args: a });
    const value = await execute(command, executeArgs);
    if (filter !== undefined) {
      if (!Array.isArray(value)) throw Error("Invalid command catalog");
      const row = value.find((i) => record(i) && i.name === filter);
      if (!row) throw Error("Unknown workbench command");
      return row;
    }
    return value;
  } finally {
    peer.close();
  }
}
/** A main check that also works when npm runs the package through its .bin symlink. */
function isMainModule(entry: string | undefined, moduleUrl: string): boolean {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return pathToFileURL(entry).href === moduleUrl;
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  try {
    const value = await runCli(process.argv.slice(2), process.env, {
      ...defaultIO,
      signal: stop.signal,
    });
    console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Workbench command failed");
    process.exitCode = 1;
  }
}
