import { test } from "vitest";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { WebAuth } from "../src/web/auth.ts";
import { parseWebCliArgs } from "../src/web/cli.ts";
import { startWebServer } from "../src/web/server.ts";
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
    ["--host", "0.0.0.0", "--port", "9090", "--token", "abc", "--no-compress"],
    {},
  );
  assert.notEqual(valid, "help");
  if (valid !== "help") {
    assert.equal(valid.host, "0.0.0.0");
    assert.equal(valid.port, 9090);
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
