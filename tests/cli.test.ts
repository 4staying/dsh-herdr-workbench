import assert from "node:assert/strict";
import { test } from "vitest";
import { runCli } from "../scripts/herdr.ts";
const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const env = { HERDR_DSH_URL: "https://fixture.invalid/dsh/", HERDR_DSH_TOKEN: "fixture_token" };
const cookie = "dsh-auth-fixture=v2.fixture.signed";
const catalog = [
  {
    name: "pane.split",
    args: [
      { name: "direction", required: true },
      { name: "pane", required: false },
    ],
    about: "Split a pane.",
  },
  {
    name: "space.rename",
    args: [
      { name: "id", required: false },
      { name: "name", required: false },
    ],
    about: "Rename a space.",
  },
];
function fixture(
  options: {
    screens?: string[];
    correlation?: boolean;
    badRedirect?: boolean;
    unauthorized?: boolean;
    rpcError?: boolean;
    missingCookie?: boolean;
  } = {},
) {
  const calls: any[] = [];
  let socket = false,
    closed = 0;
  const io = {
    secret: async () => "fixture_token",
    async socket(url: URL, c: string) {
      assert.equal(url.href, "wss://fixture.invalid/dsh/api/remote.mux");
      assert.equal(c, cookie);
      socket = true;
      return {
        close() {
          closed++;
          socket = false;
        },
      };
    },
    async fetch(url: URL, init: RequestInit) {
      assert.equal(url.origin, "https://fixture.invalid");
      assert.ok(init.signal instanceof AbortSignal);
      if (init.method === "GET") {
        assert.equal(init.redirect, "manual");
        assert.equal(url.pathname, "/dsh/connect");
        assert.deepEqual(Object.fromEntries(url.searchParams), {
          token: "fixture_token",
          interactions: "none",
        });
        assert.equal(init.headers, undefined);
        return new Response(null, {
          status: options.unauthorized ? 401 : 302,
          headers: {
            location: options.badRedirect
              ? "https://elsewhere.invalid/capture"
              : "./api/remote.mux",
            ...(options.missingCookie
              ? {}
              : { "set-cookie": cookie + "; HttpOnly; SameSite=Strict" }),
          },
        });
      }
      assert.ok(socket);
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(url.search, "");
      const headers = new Headers(init.headers);
      assert.equal(headers.get("cookie"), cookie);
      assert.equal(headers.get("authorization"), null);
      const body = JSON.parse(String(init.body));
      assert.equal(body.type, "client-request");
      assert.ok(body.rpcId);
      assert.equal(url.pathname, "/dsh/api/" + body.method);
      assert.deepEqual(Object.keys(body.payload.args), ["request"]);
      calls.push(body);
      const { method } = body,
        { request } = body.payload.args;
      let value: unknown;
      if (method === "herdrWorkbench/screens") {
        assert.deepEqual(request, {});
        value = options.screens ?? [id];
      } else {
        assert.equal(method, "herdrWorkbench/execute");
        assert.ok([id, other].includes(request.id));
        value = request.command === "commands" ? catalog : request;
      }
      return Response.json({
        type: "server-response",
        rpcId: options.correlation === false ? "wrong" : body.rpcId,
        result: options.rpcError
          ? {
              ok: false,
              error: { code: "herdr/failed", message: "fixture command refused", details: {} },
            }
          : { ok: true, value },
      });
    },
  };
  return { io, calls, closed: () => closed };
}
test("one nonanswering owner Peer; mounted root, same-authority Cookie, request correlation; close after screens", async () => {
  const f = fixture();
  assert.deepEqual(await runCli(["screens"], env, f.io), [id]);
  assert.equal(f.closed(), 1);
  assert.deepEqual(
    f.calls.map((v) => v.method),
    ["herdrWorkbench/screens"],
  );
});
test("do selects exactly one screen, parses object or typed flags and preserves numeric names", async () => {
  const f = fixture();
  assert.deepEqual(
    await runCli(
      ["do", "tab.new", "--name", "2", "--focus", "false", "--argv", '["codex","--no-daemon"]'],
      env,
      f.io,
    ),
    { id, command: "tab.new", args: { name: "2", focus: false, argv: ["codex", "--no-daemon"] } },
  );
  const g = fixture({ screens: [id, other] });
  assert.deepEqual(
    await runCli(
      ["--screen", other, "do", "space.close", '{"id":"sp1","confirmed":true}'],
      env,
      g.io,
    ),
    { id: other, command: "space.close", args: { id: "sp1", confirmed: true } },
  );
  assert.equal(g.calls.length, 1);
  const h = fixture();
  assert.deepEqual(await runCli(["do", "pane.split:right"], env, h.io), {
    id,
    command: "pane.split",
    args: { direction: "right" },
  });
  assert.equal(h.calls.length, 2);
  const indexed = fixture();
  assert.deepEqual(await runCli(["--screen", id, "do", "space.move:+3"], env, indexed.io), {
    id,
    command: "space.move",
    args: { index: 3 },
  });
  assert.equal(indexed.calls.length, 1);
  const text = fixture();
  assert.deepEqual(await runCli(["--screen", id, "do", "send:literal:colon"], env, text.io), {
    id,
    command: "send",
    args: { text: "literal:colon" },
  });
  assert.equal(text.calls.length, 1);
});
test("ls/status/commands do not use alternate hc operations; named catalog lookup, supplied token-stdin", async () => {
  for (const cmd of ["ls", "status"]) {
    const f = fixture();
    assert.deepEqual(
      await runCli(
        ["--token-stdin", "--screen", id, cmd],
        { HERDR_DSH_URL: env.HERDR_DSH_URL },
        f.io,
      ),
      { id, command: cmd, args: {} },
    );
  }
  const f = fixture();
  assert.deepEqual(await runCli(["commands", "space.rename"], env, f.io), catalog[1]);
  assert.deepEqual(await runCli(["commands"], env, f.io), catalog);
  await assert.rejects(
    runCli(["commands", "unknown.name"], env, f.io),
    /Unknown workbench command/,
  );
});
test("ambiguous screens and expired peers fail without replay or arbitrary target selection", async () => {
  for (const screens of [[], [id, other]]) {
    const f = fixture({ screens });
    await assert.rejects(runCli(["do", "pane.close"], env, f.io), /workbench/i);
    assert.equal(f.calls.length, 1);
    assert.equal(f.closed(), 1);
  }
  for (const options of [{ correlation: false }, { rpcError: true }]) {
    const f = fixture(options);
    await assert.rejects(
      runCli(["--screen", id, "do", "tab.new"], env, f.io),
      /correlation|refused/,
    );
    assert.equal(f.calls.length, 1);
    assert.equal(f.closed(), 1);
  }
});
test("no implicit credentials, no token URL disclosure, no cross-authority redirect or plain remote cookie transfer", async () => {
  for (const [e, expected] of [
    [{}, /URL/],
    [{ HERDR_DSH_URL: env.HERDR_DSH_URL }, /token/i],
    [{ ...env, HERDR_DSH_URL: "http://remote.invalid/" }, /HTTPS/],
    [{ ...env, HERDR_DSH_URL: "https://fixture.invalid/?token=secret" }, /clean/],
  ] as const) {
    const f = fixture();
    await assert.rejects(runCli(["screens"], e, f.io), expected);
    assert.equal(f.calls.length, 0);
  }
  for (const options of [{ badRedirect: true }, { unauthorized: true }, { missingCookie: true }]) {
    const f = fixture(options);
    await assert.rejects(
      runCli(["screens"], env, f.io),
      (e) => e instanceof Error && !e.message.includes(env.HERDR_DSH_TOKEN),
    );
    assert.equal(f.calls.length, 0);
    assert.equal(f.closed(), 0);
  }
});
