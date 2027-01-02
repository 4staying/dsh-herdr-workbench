import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { HerdrBackend, type BackendOptions } from "../backend/service.ts";
import type { WorkbenchBackend } from "../protocol/index.ts";
import { WebAuth, type WebAuthOptions } from "./auth.ts";
import {
  BinaryFrameType,
  DEFAULT_WEB_CONFIG,
  decodeBinaryFrame,
  isValidClientId,
  type ClientMessage,
} from "./protocol.ts";
import { SessionHub, type ClientSession, type SocketSink } from "./session-hub.ts";

export interface WebServerOptions extends WebAuthOptions {
  host?: string;
  port?: number;
  basePath?: string;
  staticDir?: string;
  backend?: WorkbenchBackend;
  backendOptions?: BackendOptions;
  hcPath?: string;
  graceMs?: number;
  rpcTimeoutMs?: number;
  keepaliveMs?: number;
  deadTimeoutMs?: number;
  bufferBytes?: number;
  windowBytes?: number;
  highWaterBytes?: number;
  watchCoalesceMs?: number;
  outputCoalesceMs?: number;
  historyLines?: number;
  allowLocalLinks?: boolean;
  /** Enable permessage-deflate for payloads >= 1 KiB (default true). */
  compress?: boolean;
}

export interface RunningWebServer {
  readonly server: Server;
  readonly wss: WebSocketServer;
  readonly auth: WebAuth;
  readonly hub: SessionHub;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly authUrl: string;
  close(): Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(payload);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 16 * 1024,
): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) return null;
    chunks.push(buf);
  }
  if (!total) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toUint8Array(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) {
    const buf = Buffer.concat(data);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return new Uint8Array(data);
}

function isHashedAsset(relPath: string): boolean {
  return (
    relPath.startsWith("assets/") ||
    /[.-][A-Za-z0-9_-]{8,}\.(?:js|css|woff2?|png|svg|mp3)$/.test(relPath)
  );
}

function normalizeBasePath(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function stripBasePath(pathname: string, basePath: string): string {
  if (!basePath) return pathname;
  if (pathname === basePath) return "/";
  if (pathname.startsWith(basePath + "/")) return pathname.slice(basePath.length);
  return pathname;
}

type ApiEndpoint = "/api/health" | "/api/session" | "/api/auth" | "/api/logout";

function parseRequestUrl(rawUrl: string): URL {
  return new URL(rawUrl.replace(/^\/+/, "/"), "http://localhost");
}

function normalizeHeaderPrefix(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const first = raw.split(",")[0]?.trim();
  if (
    !first ||
    !first.startsWith("/") ||
    /[\s;\\\x00-\x1f\x7f]/.test(first) ||
    first.split("/").includes("..")
  ) {
    return undefined;
  }
  const cleaned = first.replace(/\/+$/, "");
  return cleaned || undefined;
}

function resolveCookiePath(
  rawPathname: string,
  endpoint: "/api/auth" | "/api/logout",
  basePath: string,
  req: IncomingMessage,
): string {
  if (rawPathname.endsWith(endpoint) && rawPathname.length > endpoint.length) {
    return rawPathname.slice(0, rawPathname.length - endpoint.length);
  }
  if (basePath) return basePath;
  return normalizeHeaderPrefix(req.headers["x-forwarded-prefix"]) ?? "/";
}

function matchApiEndpoint(pathname: string): ApiEndpoint | null {
  for (const endpoint of ["/api/health", "/api/session", "/api/auth", "/api/logout"] as const) {
    if (pathname === endpoint || pathname.endsWith(endpoint)) return endpoint;
  }
  return null;
}

export async function startWebServer(options: WebServerOptions = {}): Promise<RunningWebServer> {
  const host = options.host ?? DEFAULT_WEB_CONFIG.host;
  const requestedPort = options.port ?? DEFAULT_WEB_CONFIG.port;
  const basePath = normalizeBasePath(options.basePath);
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const staticDir = options.staticDir
    ? resolve(options.staticDir)
    : existsSync(join(moduleDir, "index.html"))
      ? moduleDir
      : resolve(process.cwd(), "dist-web");
  const keepaliveMs = options.keepaliveMs ?? DEFAULT_WEB_CONFIG.keepaliveMs;
  const deadTimeoutMs = options.deadTimeoutMs ?? DEFAULT_WEB_CONFIG.deadTimeoutMs;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_WEB_CONFIG.rpcTimeoutMs;
  const historyLines = options.historyLines ?? DEFAULT_WEB_CONFIG.historyLines;

  const auth = new WebAuth({
    token: options.token,
    ttlMs: options.ttlMs,
    strictOrigin: options.strictOrigin,
  });

  const ownsBackend = !options.backend;
  const backend =
    options.backend ??
    new HerdrBackend({
      topology: options.allowLocalLinks ? "local" : "remote",
      allowLocalLinks: options.allowLocalLinks === true,
      timeoutMs: rpcTimeoutMs,
      attachHistory: historyLines,
      ...(options.hcPath ? { hcPath: options.hcPath } : {}),
      ...options.backendOptions,
    });

  const hub = new SessionHub({
    backend,
    graceMs: options.graceMs,
    bufferBytes: options.bufferBytes,
    windowBytes: options.windowBytes,
    highWaterBytes: options.highWaterBytes,
    watchCoalesceMs: options.watchCoalesceMs,
    outputCoalesceMs: options.outputCoalesceMs,
    rpcTimeoutMs,
    keepaliveMs,
    deadTimeoutMs,
    historyLines,
  });

  const handleHttp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const rawPathOnly = rawUrl.split("?", 1)[0] ?? "/";
    let rawDecoded: string;
    try {
      rawDecoded = decodeURIComponent(rawPathOnly);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    if (rawDecoded.split(/[\\/]/).includes("..")) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    let parsedUrl: URL;
    try {
      parsedUrl = parseRequestUrl(rawUrl);
    } catch {
      sendJson(res, 400, { error: "Bad URL" });
      return;
    }
    const rawPathname = parsedUrl.pathname;
    const pathname = stripBasePath(rawPathname, basePath);

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Cache-Control": "no-store",
        Allow: "GET, HEAD, POST, OPTIONS",
      });
      res.end();
      return;
    }

    // Quietly accept bastion/proxy-injected RUM beacons instead of logging noisy 405s.
    if (method === "POST" && (pathname === "/rum" || pathname.endsWith("/rum"))) {
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    const apiEndpoint = matchApiEndpoint(pathname);
    if (apiEndpoint === "/api/health" && method === "GET") {
      sendJson(res, 200, { ok: true, time: Date.now() });
      return;
    }

    if (apiEndpoint === "/api/session" && method === "GET") {
      const authenticated = auth.isAuthenticated(req);
      sendJson(res, 200, {
        authenticated,
        allowLocalLinks: options.allowLocalLinks === true,
      });
      return;
    }

    if (apiEndpoint === "/api/auth" && method === "POST") {
      if (!auth.checkOrigin(req)) {
        sendJson(res, 403, { error: "Origin not allowed" });
        return;
      }
      const body = await readJsonBody(req);
      const token = body?.token;
      if (!auth.verifyToken(token)) {
        sendJson(res, 401, { error: "Invalid token" });
        return;
      }
      const sessionId = auth.createSession();
      const cookiePath = resolveCookiePath(rawPathname, "/api/auth", basePath, req);
      sendJson(
        res,
        200,
        { ok: true },
        { "Set-Cookie": auth.buildSetCookie(sessionId, req, cookiePath) },
      );
      return;
    }

    if (apiEndpoint === "/api/logout" && method === "POST") {
      auth.revokeFromRequest(req);
      const cookiePath = resolveCookiePath(rawPathname, "/api/logout", basePath, req);
      sendJson(res, 200, { ok: true }, { "Set-Cookie": auth.buildClearCookie(req, cookiePath) });
      return;
    }

    if (pathname.startsWith("/api/") || pathname.includes("/api/")) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    const rel = decoded.replace(/^\/+/, "");
    if (rel.split(/[\\/]/).includes("..")) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    const candidate = resolve(staticDir, rel);
    const isInside =
      candidate === staticDir ||
      candidate.startsWith(staticDir + "/") ||
      candidate.startsWith(staticDir + "\\");
    if (!isInside) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    let filePath = candidate;
    let fileRel = rel;
    let info = await stat(filePath).catch(() => null);
    if (!info || !info.isFile()) {
      // Support unstripped subpath proxies forwarding /<prefix>/assets/...
      const assetsMarker = rel.lastIndexOf("/assets/");
      if (assetsMarker >= 0) {
        const assetRel = rel.slice(assetsMarker + 1);
        const assetCandidate = resolve(staticDir, assetRel);
        const assetInside =
          assetCandidate === staticDir ||
          assetCandidate.startsWith(staticDir + "/") ||
          assetCandidate.startsWith(staticDir + "\\");
        if (assetInside) {
          const assetInfo = await stat(assetCandidate).catch(() => null);
          if (assetInfo?.isFile()) {
            filePath = assetCandidate;
            fileRel = assetRel;
            info = assetInfo;
          }
        }
      }
    }
    if (!info || !info.isFile()) {
      // SPA fallback only for extension-less routes.
      if (!extname(rel)) {
        if (rawPathname !== "/" && !rawPathname.endsWith("/")) {
          const lastSegment = rawPathname.slice(rawPathname.lastIndexOf("/") + 1);
          if (
            lastSegment &&
            lastSegment !== "." &&
            lastSegment !== ".." &&
            !lastSegment.includes(":") &&
            !lastSegment.includes("\\")
          ) {
            res.writeHead(302, {
              Location: `${lastSegment}/${parsedUrl.search}`,
              "Cache-Control": "no-store",
            });
            res.end();
            return;
          }
        }
        filePath = join(staticDir, "index.html");
        fileRel = "index.html";
        info = await stat(filePath).catch(() => null);
      }
    }
    if (!info || !info.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found (run `npm run build:web` first)");
      return;
    }

    const mime = MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
    const cacheControl =
      fileRel === "index.html"
        ? "no-cache"
        : isHashedAsset(fileRel)
          ? "public, max-age=31536000, immutable"
          : "public, max-age=3600";

    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": info.size,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    });
    if (method === "HEAD") {
      res.end();
      return;
    }
    const content = await readFile(filePath);
    res.end(content);
  };

  const server = createServer((req, res) => {
    void handleHttp(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error" });
      } else {
        res.end();
      }
    });
  });

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate:
      options.compress === false
        ? false
        : {
            zlibDeflateOptions: { level: 3 },
            serverMaxWindowBits: 12,
            clientMaxWindowBits: 12,
            threshold: DEFAULT_WEB_CONFIG.compressThresholdBytes,
            concurrencyLimit: 4,
          },
    maxPayload: 24 * 1024 * 1024,
  });

  const wsTimers = new Set<ReturnType<typeof setInterval>>();

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    let pathname = "/";
    try {
      pathname = stripBasePath(parseRequestUrl(req.url ?? "/").pathname, basePath);
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    if (pathname !== "/ws" && !pathname.endsWith("/ws")) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!auth.checkOrigin(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!auth.isAuthenticated(req)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws: WebSocket) => {
    const sink: SocketSink = {
      get open() {
        return ws.readyState === WebSocket.OPEN;
      },
      get bufferedAmount() {
        return ws.bufferedAmount;
      },
      sendText(text: string) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(text, { binary: false });
          } catch {}
        }
      },
      sendBinary(data: Uint8Array) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(data, { binary: true });
          } catch {}
        }
      },
      close(code?: number, reason?: string) {
        try {
          ws.close(code, reason);
        } catch {}
      },
    };

    let session: ClientSession | null = null;
    let lastInboundAt = Date.now();

    const heartbeat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastInboundAt > deadTimeoutMs) {
        try {
          ws.terminate();
        } catch {}
        return;
      }
      try {
        ws.ping();
      } catch {}
    }, keepaliveMs);
    heartbeat.unref?.();
    wsTimers.add(heartbeat);

    ws.on("pong", () => {
      lastInboundAt = Date.now();
    });

    ws.on("message", (data: RawData, isBinary: boolean) => {
      lastInboundAt = Date.now();
      if (isBinary) {
        if (!session) return;
        const decoded = decodeBinaryFrame(toUint8Array(data));
        if (!decoded) return;
        if (decoded.type === BinaryFrameType.DATA_UP) {
          session.handleBinary(decoded.channelId, decoded.payload, false);
        } else if (decoded.type === BinaryFrameType.DATA_UP_AUTO) {
          session.handleBinary(decoded.channelId, decoded.payload, true);
        }
        return;
      }

      let msg: ClientMessage;
      try {
        const text = toUint8Array(data);
        const parsed = JSON.parse(
          Buffer.from(text.buffer, text.byteOffset, text.byteLength).toString("utf8"),
        );
        if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") return;
        msg = parsed as ClientMessage;
      } catch {
        return;
      }

      if (msg.type === "hello") {
        if (!isValidClientId(msg.clientId)) {
          sink.close(4002, "Invalid clientId");
          return;
        }
        const { session: target, existed } = hub.getOrCreateSession(msg.clientId);
        session = target;
        session.attachSocket(sink, msg, existed);
        return;
      }

      if (!session) {
        sink.close(4001, "Expected hello first");
        return;
      }
      session.handleMessage(msg);
    });

    const cleanup = () => {
      clearInterval(heartbeat);
      wsTimers.delete(heartbeat);
      if (session) {
        session.detachSocket(sink);
        session = null;
      }
    };

    ws.on("close", cleanup);
    ws.on("error", cleanup);
  });

  await new Promise<void>((resolveStart, rejectStart) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      rejectStart(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveStart();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const displayHost =
    host === "0.0.0.0"
      ? "127.0.0.1"
      : host === "::"
        ? "[::1]"
        : host.includes(":")
          ? `[${host}]`
          : host;
  const url = `http://${displayHost}:${actualPort}${basePath}/`;
  const authUrl = `${url}#token=${auth.token}`;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const timer of wsTimers) clearInterval(timer);
    wsTimers.clear();
    hub.dispose();
    if (ownsBackend) backend.dispose();
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {}
    }
    await new Promise<void>((done) => wss.close(() => done()));
    await new Promise<void>((done) => server.close(() => done()));
  };

  return {
    server,
    wss,
    auth,
    hub,
    host,
    port: actualPort,
    url,
    authUrl,
    close,
  };
}
