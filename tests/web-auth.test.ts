import { test } from "vitest";
import assert from "node:assert/strict";
import { get as httpGet } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { WebAuth } from "../src/web/auth.ts";
import { parseWebCliArgs } from "../src/web/cli.ts";
import { startWebServer } from "../src/web/server.ts";
import { resolveApiUrl, resolveAppBase, resolveWsUrl } from "../src/web/url.ts";
import type { WorkbenchBackend } from "../src/protocol/index.ts";

function fakeBackend(): WorkbenchBackend {
  return {
    capabilities: {
      topology: "remote",
      localLinks: false,
      coreSelection: false,
      screenBus: true,
      binaryAttach: true,
    },
    async call(method) {
      if (method === "hello") return { version: "0.1.20" } as any;
      return null as any;
    },
    async *watch() {},
    async *screen() {},
    async attach() {
      throw new Error("not used");
    },
    dispose() {},
  };
}

test("WebAuth generates high-entropy token, compares safely, and manages long-lived sessions", () => {
  const auth = new WebAuth();
  assert.equal(auth.generated, true);
  assert.ok(auth.token.length >= 24);
  assert.equal(auth.verifyToken(auth.token), true);
  assert.equal(auth.verifyToken(auth.token + "x"), false);
  assert.equal(auth.verifyToken(""), false);

  const now = Date.now();
  const sid = auth.createSession(now);
  assert.equal(auth.verifySessionId(sid, now + 1000), true);
  assert.equal(auth.verifySessionId(sid, now + auth.ttlMs + 1), false);
});

test("WebAuth Origin check defaults open for bastion proxies and enforces when strictOrigin is set", () => {
  const relaxed = new WebAuth({ token: "secret-123" });
  const strict = new WebAuth({ token: "secret-123", strictOrigin: true });
  const req = {
    headers: {
      host: "127.0.0.1:8787",
      origin: "https://bastion.example.internal",
    },
  } as any;
  assert.equal(relaxed.checkOrigin(req), true);
  assert.equal(strict.checkOrigin(req), false);

  const forwardedReq = {
    headers: {
      host: "127.0.0.1:8787",
      "x-forwarded-host": "bastion.example.internal",
      origin: "https://bastion.example.internal",
    },
  } as any;
  assert.equal(strict.checkOrigin(forwardedReq), true);
});

test("standalone web server enforces token auth for /ws and issues persistent HttpOnly cookies", async () => {
  const srv = await startWebServer({
    host: "127.0.0.1",
    port: 0,
    token: "test-token-abc123",
    backend: fakeBackend(),
  });
  try {
    // Health endpoint is public.
    const health = await fetch(`${srv.url}api/health`);
    assert.equal(health.status, 200);

    // Unauthenticated /api/session reports false.
    const unauth = await fetch(`${srv.url}api/session`);
    assert.deepEqual(await unauth.json(), { authenticated: false, allowLocalLinks: false });

    // Malformed percent-encoding returns 400 Bad Request (not 500).
    const badPath = await fetch(`${srv.url}%E0%A4%A`);
    assert.equal(badPath.status, 400);

    // Unauthenticated WebSocket upgrade is rejected with 401.
    const wsUrl = srv.url.replace("http://", "ws://") + "ws";
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.once("unexpected-response", (_req, res) => {
        ws.terminate();
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        resolve(200);
      });
      ws.once("error", () => {});
    });
    assert.equal(status, 401);

    // Wrong token fails with 401.
    const badLogin = await fetch(`${srv.url}api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "wrong" }),
    });
    assert.equal(badLogin.status, 401);

    // Valid token sets HttpOnly SameSite=Lax cookie with 30-day Max-Age.
    const okLogin = await fetch(`${srv.url}api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "test-token-abc123" }),
    });
    assert.equal(okLogin.status, 200);
    const setCookie = okLogin.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /herdr_web_session=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Max-Age=2592000/);

    const cookie = setCookie.split(";", 1)[0]!;
    const authed = await fetch(`${srv.url}api/session`, { headers: { Cookie: cookie } });
    assert.deepEqual(await authed.json(), { authenticated: true, allowLocalLinks: false });

    // Authenticated WebSocket connects and receives welcome.
    const welcome = await new Promise<any>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers: { Cookie: cookie } });
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "hello", clientId: "client_test_01" }));
      });
      ws.once("message", (data) => {
        ws.close();
        resolve(JSON.parse(data.toString()));
      });
      ws.once("error", reject);
    });
    assert.equal(welcome.type, "welcome");
    assert.equal(welcome.resumed, false);

    // Logout revokes the session cookie.
    const logout = await fetch(`${srv.url}api/logout`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    assert.equal(logout.status, 200);
    const afterLogout = await fetch(`${srv.url}api/session`, { headers: { Cookie: cookie } });
    assert.deepEqual(await afterLogout.json(), { authenticated: false, allowLocalLinks: false });
  } finally {
    await srv.close();
  }
});

test("parseWebCliArgs imports without side effects and validates required/bounded flags", () => {
  assert.equal(parseWebCliArgs(["--help"], {}), "help");

  const valid = parseWebCliArgs(
    [
      "--host",
      "0.0.0.0",
      "--port",
      "9090",
      "--base-path",
      "/proxy/48698",
      "--token",
      "abc",
      "--no-compress",
    ],
    {},
  );
  assert.notEqual(valid, "help");
  if (valid !== "help") {
    assert.equal(valid.host, "0.0.0.0");
    assert.equal(valid.port, 9090);
    assert.equal(valid.basePath, "/proxy/48698");
    assert.equal(valid.token, "abc");
    assert.equal(valid.compress, false);
  }

  assert.throws(() => parseWebCliArgs(["--token"], {}), /Missing value for --token/);
  assert.throws(
    () => parseWebCliArgs(["--host", "--port", "8787"], {}),
    /Missing value for --host/,
  );
  assert.throws(() => parseWebCliArgs(["--port", "99999"], {}), /Invalid value for --port/);
  assert.throws(
    () => parseWebCliArgs([], { HERDR_WEB_PORT: "70000" }),
    /Invalid value for HERDR_WEB_PORT/,
  );
});

test("resolveAppBase, resolveApiUrl, and resolveWsUrl support root and bastion subpaths", () => {
  const rootBase = resolveAppBase(
    "http://127.0.0.1:8787/",
    "http://127.0.0.1:8787/assets/index-abc.js",
  );
  assert.equal(resolveApiUrl("api/session", rootBase), "http://127.0.0.1:8787/api/session");
  assert.equal(resolveWsUrl(rootBase), "ws://127.0.0.1:8787/ws");

  const bastionBase = resolveAppBase(
    "https://bastion.example/proxy/48698/",
    "https://bastion.example/proxy/48698/assets/index-abc.js",
  );
  assert.equal(
    resolveApiUrl("api/session", bastionBase),
    "https://bastion.example/proxy/48698/api/session",
  );
  assert.equal(resolveWsUrl(bastionBase), "wss://bastion.example/proxy/48698/ws");

  const viteDevBase = resolveAppBase("http://localhost:5173/", "http://localhost:5173/main.tsx");
  assert.equal(resolveApiUrl("api/session", viteDevBase), "http://localhost:5173/api/session");
  assert.equal(resolveWsUrl(viteDevBase), "ws://localhost:5173/ws");

  const noSlashFallback = resolveAppBase("https://bastion.example/proxy/48698", "file:///app.js");
  assert.equal(
    resolveApiUrl("api/session", noSlashFallback),
    "https://bastion.example/proxy/48698/api/session",
  );
  assert.equal(resolveWsUrl(noSlashFallback), "wss://bastion.example/proxy/48698/ws");

  // Proxy mount path containing /assets/ before the real bundle /assets/ segment.
  const nestedAssetsBase = resolveAppBase(
    "https://bastion.example/assets/proxy/48698/",
    "https://bastion.example/assets/proxy/48698/assets/index-abc.js",
  );
  assert.equal(
    resolveApiUrl("api/session", nestedAssetsBase),
    "https://bastion.example/assets/proxy/48698/api/session",
  );

  // Cross-origin module URL falls back to the page location.
  const crossOriginBase = resolveAppBase(
    "https://bastion.example/proxy/48698/",
    "https://cdn.example/assets/index-abc.js",
  );
  assert.equal(
    resolveApiUrl("api/session", crossOriginBase),
    "https://bastion.example/proxy/48698/api/session",
  );
});

test("standalone web server supports unstripped subpath proxies, OPTIONS, and RUM beacons", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-web-subpath-"));
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><html><body><script src="./assets/app.js"></script></body></html>',
  );
  await writeFile(join(dir, "assets/app.js"), "console.log('ok');");

  const srv = await startWebServer({
    host: "127.0.0.1",
    port: 0,
    token: "subpath-token-123",
    staticDir: dir,
    backend: fakeBackend(),
  });
  try {
    const base = `${srv.url}proxy/48698/`;

    // Missing trailing slash redirects relatively so ./assets/ resolves properly.
    const noSlashRes = await fetch(`${srv.url}proxy/48698?foo=1`, { redirect: "manual" });
    assert.equal(noSlashRes.status, 302);
    assert.equal(noSlashRes.headers.get("location"), "48698/?foo=1");

    const indexRes = await fetch(base);
    assert.equal(indexRes.status, 200);
    assert.match(await indexRes.text(), /\.\/assets\/app\.js/);

    const assetRes = await fetch(`${base}assets/app.js`);
    assert.equal(assetRes.status, 200);
    assert.match(await assetRes.text(), /console\.log/);

    const sessRes = await fetch(`${base}api/session`);
    assert.equal(sessRes.status, 200);
    assert.deepEqual(await sessRes.json(), { authenticated: false, allowLocalLinks: false });

    const optsRes = await fetch(`${base}api/auth`, { method: "OPTIONS" });
    assert.equal(optsRes.status, 204);
    assert.match(optsRes.headers.get("allow") ?? "", /OPTIONS/);

    const rumRes = await fetch(`${base}rum`, { method: "POST", body: "{}" });
    assert.equal(rumRes.status, 204);

    // Unstripped subpath + RFC 7239 Forwarded proto=https scopes cookie path and sets Secure.
    const authRes = await fetch(`${base}api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Forwarded: "proto=https;for=10.0.0.1" },
      body: JSON.stringify({ token: "subpath-token-123" }),
    });
    assert.equal(authRes.status, 200);
    const setCookie = authRes.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /Path=\/proxy\/48698(?:;|$)/);
    assert.match(setCookie, /(?:;\s*)Secure(?:;|$)/);
    const cookie = setCookie.split(";", 1)[0]!;

    // Duplicate session cookie (valid subpath cookie followed by stale root cookie) still authenticates.
    const dupCookieRes = await fetch(`${base}api/session`, {
      headers: { Cookie: `${cookie}; herdr_web_session=stale_root_sid` },
    });
    assert.deepEqual(await dupCookieRes.json(), { authenticated: true, allowLocalLinks: false });

    // Prefix-stripping proxy forwarding X-Forwarded-Prefix scopes cookie path properly.
    const prefixAuthRes = await fetch(`${srv.url}api/auth`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Prefix": "/proxy/48698",
      },
      body: JSON.stringify({ token: "subpath-token-123" }),
    });
    assert.equal(prefixAuthRes.status, 200);
    assert.match(prefixAuthRes.headers.get("set-cookie") ?? "", /Path=\/proxy\/48698(?:;|$)/);

    // Double leading slash never misparses the first segment as hostname.
    const doubleSlashStatus = await new Promise<number>((resolve, reject) => {
      const req = httpGet(
        {
          hostname: "127.0.0.1",
          port: srv.port,
          path: "//proxy/48698/api/session",
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
    });
    assert.equal(doubleSlashStatus, 200);

    const wsUrl = base.replace("http://", "ws://") + "ws";
    const welcome = await new Promise<any>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers: { Cookie: cookie } });
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "hello", clientId: "subpath_client_01" }));
      });
      ws.once("message", (data) => {
        ws.close();
        resolve(JSON.parse(data.toString()));
      });
      ws.once("error", reject);
    });
    assert.equal(welcome.type, "welcome");
    assert.equal(welcome.resumed, false);

    // Path traversal remains blocked even under subpath handling (raw request avoids URL normalization).
    const travStatus = await new Promise<number>((resolve, reject) => {
      const req = httpGet(
        {
          hostname: "127.0.0.1",
          port: srv.port,
          path: "/proxy/48698/assets/%2e%2e/%2e%2e/%2e%2e/etc/passwd",
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
    });
    assert.ok(travStatus === 403 || travStatus === 404, `expected 403/404, got ${travStatus}`);

    // Explicit --base-path is reflected in srv.url and srv.authUrl.
    const prefixed = await startWebServer({
      host: "127.0.0.1",
      port: 0,
      basePath: "/herdr",
      token: "prefixed-token-123",
      staticDir: dir,
      backend: fakeBackend(),
    });
    try {
      assert.ok(prefixed.url.endsWith("/herdr/"));
      assert.equal(prefixed.authUrl, `${prefixed.url}#token=prefixed-token-123`);
    } finally {
      await prefixed.close();
    }
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});
