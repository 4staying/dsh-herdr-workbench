// Installed Desktop integration, without a listener, SSH config, profile, or a real terminal.
// Run after `npm run build`: ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/test-desktop.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { runCli } from "./herdr.ts";

if (!process.versions.electron) {
  const bin = process.env.DSH_NODE_EXECUTABLE;
  if (!bin) throw Error("Run in a DSH session with DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR");
  const child = spawnSync(bin, [resolve("scripts/test-desktop.ts")], {
    stdio: "inherit",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    timeout: 20000,
  });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
} else {
  const anchor = process.env.DSH_INSTALL_DIR;
  if (!anchor) throw Error("Missing installed DSH package anchor");
  const require = createRequire(join(anchor, "package.json"));
  const load = (p: string) => import(pathToFileURL(require.resolve("@deepseek-ai/" + p)).href);
  const [
    { Context, Service },
    { TypertRegistry },
    { validateTypertManifest },
    HostConnection,
    { installConnection },
    Gateway,
    ClientGateway,
    Access,
    React,
  ] = await Promise.all([
    ...[
      "cordis",
      "dsh-typert-registry",
      "dsh-typert-loader",
      "dsh-client-connection",
      "dsh-client-connection/client",
      "dsh-api-gateway",
      "dsh-api-gateway/client",
      "dsh-api-remote-access",
    ].map(load),
    import("react"),
  ]);
  const bundle = (f: string) => import(pathToFileURL(resolve("bundle/dist", f)).href);
  const [{ default: Workbench }, { TYPERT }, { TYPERT_REMOTE }] = await Promise.all(
    ["index.js", "typert.js", "remote.js"].map(bundle),
  );
  const host = new Context(),
    client = new Context();
  const fibers: any[] = [];
  const mount = async (ctx: any, plugin: any, config?: unknown) => {
    const f = ctx.plugin(plugin, config);
    fibers.push(f);
    await f;
  };
  // This is the only credential provider present. Connection creates its own per-fixture signing key.
  const scratchRecords = new Map<string, unknown>();
  host.provide("credentials");
  host.set("credentials", {
    async readRecord(key: string) {
      return scratchRecords.get(key);
    },
    async modifyRecord(key: string, change: (record: unknown) => Promise<unknown>) {
      const next = await change(scratchRecords.get(key));
      if (next !== undefined) scratchRecords.set(key, next);
      return scratchRecords.get(key);
    },
  });
  let auth: any;
  try {
    await mount(host, TypertRegistry);
    await mount(host, Access.default);
    await mount(host, HostConnection);
    await mount(host, Gateway.default);
    await host.typert.register(validateTypertManifest(TYPERT.package, TYPERT));
    const workbenchFiber = host.plugin(Workbench, { hcPath: "/fixture/no-hc-may-run" });
    fibers.push(workbenchFiber);
    await workbenchFiber;
    // Replace core before any business calls. No real process or terminal may be started.
    const launch = {
      machine: "",
      space: "s1",
      tab: "tab1",
      display: { bg: "#eceae3", fg: "#1f2328", cursor: "#3664c2", cell: [8, 16] },
      size: { cols: 80, rows: 24 },
    };
    let sent: Buffer[] = [];
    let sizes: number[][] = [];
    let detached = 0;
    let closeOutput = () => {};
    host.herdrWorkbench.core = {
      dispose() {},
      async coreCandidates() {
        return {
          candidates: [
            {
              path: "/fixture/bin/hc",
              resolvedPath: "/fixture/bin/hc",
              displayPath: "/fixture/bin/hc",
              resolvedDisplayPath: null,
              version: "0.1.22",
              source: "path",
              origin: "custom",
              aliases: [],
              selected: true,
            },
          ],
          selectedPath: "/fixture/bin/hc",
          session: null,
          configuredPath: null,
          configuredError: null,
          hostname: "fixture-host",
        };
      },
      async selectCore(path: string) {
        assert.equal(path, "/fixture/bin/hc");
        return host.herdrWorkbench.core.coreCandidates();
      },
      async run(request: unknown) {
        assert.deepEqual(request, launch);
        return "fixture/t1";
      },
      async attach(request: any) {
        assert.equal(request.terminal, "fixture/t1");
        let stop!: () => void;
        const blocked = new Promise<void>((ok) => (stop = ok));
        closeOutput = stop;
        return {
          output: (async function* () {
            yield { kind: "data", bytes: Buffer.from([0, 255, 27]) };
            await blocked;
          })(),
          input(bytes: Uint8Array) {
            sent.push(Buffer.from(bytes));
          },
          resize(cols: number, rows: number) {
            sizes.push([cols, rows]);
          },
          focus() {},
          detach() {
            detached++;
            stop();
          },
        };
      },
    };
    const hc = host.connection;
    const realFetch = hc.createSharedFetchHandler("/api");
    const authority = "localhost";
    const base = `http://${authority}/`;
    assert.deepEqual(hc.admit({ headers: { host: authority } }), { rejection: 401 });
    // Newer Desktop builds register /connect through a separate authentication
    // plugin. Keep the real provider and gateway, with an in-memory route only.
    let authorize = hc.authorizeConnect?.bind(hc);
    let entry: string;
    if (typeof hc.authenticatedUrl === "function") {
      entry = hc.authenticatedUrl(base);
    } else {
      host.provide("webServer");
      host.set("webServer", {
        protocol: "http:",
        register(route: { path: string; handler: Function }) {
          if (route.path === "/connect") authorize = route.handler.bind(route);
          return () => {};
        },
      });
      await mount(host, await load("dsh-host-authentication-token"));
      const entries: { url: string }[] = [];
      host.emit("webserver/entry-url", base, entries);
      assert.ok(entries[0]?.url);
      entry = entries[0].url;
      assert.equal(typeof authorize, "function");
    }
    const admitConnection = (headers: Record<string, string>) => {
      if (hc.admitConnection) return hc.admitConnection({ headers });
      const { peer } = hc.admit({ headers });
      assert.ok(peer);
      return { peer, release: () => peer.dispose() };
    };
    function exchange(token: string) {
      let status = 0;
      let headers: Record<string, string> = {};
      authorize(
        {
          method: "GET",
          url: `/connect?token=${encodeURIComponent(token)}&interactions=none`,
          headers: { host: authority },
        },
        {
          writeHead(s: number, h: Record<string, string>) {
            status = s;
            headers = h;
          },
          end() {},
        },
      );
      return { status, headers };
    }
    const token = new URL(entry).searchParams.get("token");
    assert.ok(token);
    assert.equal(exchange("wrong").status, 401);
    const issued = exchange(token);
    assert.equal(issued.status, 302);
    const cookie = issued.headers["set-cookie"].split(";")[0];
    auth = admitConnection({ host: authority, cookie });
    assert.ok(auth.peer);
    assert.equal(auth.peer.interactions, "none");
    assert.deepEqual(hc.admit({ headers: { host: "untrusted.invalid", cookie } }), {
      rejection: 403,
    });
    const carry = async (url: URL, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set("host", authority);
      const admission = hc.admit({ headers });
      assert.ok(admission.peer);
      return realFetch.fetch(new Request(url, { ...init, headers }), admission.peer);
    };
    await mount(client, TypertRegistry);
    installConnection(client, {
      interactions: "none",
      transport: {
        fetch: (url: string, init: RequestInit) =>
          carry(new URL(url, base), { ...init, headers: { ...init.headers, cookie } }),
        openStream: async function* (
          endpoint: string,
          payload: unknown,
          signal: AbortSignal,
          uplink: AsyncIterable<unknown>,
        ) {
          yield* await host.typertGateway.wireStream.open(
            endpoint,
            payload,
            uplink,
            auth.peer,
            signal,
          );
        },
        createWebSocket() {
          throw Error("Fixture must not create a real browser socket");
        },
      },
    });
    await mount(client, ClientGateway);
    const unmountRemote = await client.remote.$mount(TYPERT_REMOTE);
    const api = client.remote.herdrWorkbench;
    assert.deepEqual(await api.screens({}), { ok: true, value: [] });
    assert.deepEqual(await api.run(launch), { ok: true, value: "fixture/t1" });
    const cand = await api.coreCandidates({});
    assert.equal(cand.ok, true);
    assert.equal(cand.value.selectedPath, "/fixture/bin/hc");
    assert.equal((await api.selectCore({ path: "/fixture/bin/hc" })).ok, true);
    const invalid = await api.execute({ id: "not-a-uuid", command: "status", args: {} });
    assert.equal(invalid.ok, false);
    assert.match(invalid.error.code, /invalid/);
    const other = hc.createPeer({ principal: { kind: "fixture-guest" }, interactions: "none" });
    try {
      await assert.rejects(
        host.typertGateway.invoke({
          namespace: "herdrWorkbench",
          method: "screens",
          args: { request: {} },
          peer: other,
        }),
        /denied|forbidden|access/i,
      );
    } finally {
      await other.dispose();
    }
    const id = randomUUID(),
      ctl = new AbortController();
    const stream = api.screen({ id }, ctl.signal),
      inbox = stream[Symbol.asyncIterator]();
    assert.deepEqual((await inbox.next()).value, { ready: true });
    assert.deepEqual(await api.screens({}), { ok: true, value: [id] });
    const result = api.execute({ id, command: "status", args: {} });
    const ticket = (await inbox.next()).value;
    assert.equal(ticket.command, "status");
    const reply = await api.reply({
      id,
      ticket: ticket.ticket,
      ok: true,
      value: { target: id, from: "fixture" },
    });
    assert.equal(reply.ok, true);
    assert.deepEqual(await result, { ok: true, value: { target: id, from: "fixture" } });
    // Exercise the actual CLI envelopes against Connection + authenticated Gateway. In-process transport only.
    let releaseCli: Promise<void> | undefined;
    const listed = await runCli(
      ["screens"],
      { HERDR_DSH_URL: base, HERDR_DSH_TOKEN: token },
      {
        secret: async () => {
          throw Error("unexpected stdin");
        },
        fetch: async (url, init) => {
          if (url.pathname === "/connect") {
            const q = exchange(url.searchParams.get("token")!);
            return new Response(null, { status: q.status, headers: q.headers });
          }
          return carry(url, init);
        },
        socket: async (url, c) => {
          assert.equal(url.pathname, "/api/remote.mux");
          const admission = admitConnection({ host: authority, cookie: c });
          assert.ok(admission.peer);
          return {
            close() {
              releaseCli = admission.release();
            },
          };
        },
      },
    );
    assert.deepEqual(listed, [id]);
    await releaseCli;
    const ac = new AbortController(),
      link = api.attach({ terminal: "fixture/t1", cols: 80, rows: 24 }, ac.signal),
      down = link[Symbol.asyncIterator]();
    assert.deepEqual((await down.next()).value, { kind: "ready" });
    link.send({ kind: "input", data: "AP8=", automatic: false });
    link.send({ kind: "resize", cols: 100, rows: 30 });
    assert.deepEqual((await down.next()).value, { kind: "data", data: "AP8b" });
    await new Promise<void>((ok) => setImmediate(ok));
    assert.deepEqual(sent, [Buffer.from([0, 255])]);
    assert.deepEqual(sizes, [[100, 30]]);
    ac.abort();
    link.dispose();
    closeOutput();
    await down.return?.();
    assert.ok(detached > 0);
    ctl.abort();
    stream.dispose();
    await inbox.return?.();
    await new Promise<void>((ok) => setImmediate(ok));
    assert.deepEqual((await api.screens({})).value, []);
    // Reload contract: one contribution per package at a time. A client reload
    // disposes the old mount first; a duplicate while live is refused, and the
    // same Context can mount a fresh generation afterwards.
    const duplicate = await client.remote.$mount(TYPERT_REMOTE).then(
      () => ({ ok: true as const }),
      (e: unknown) => ({ ok: false as const, error: String(e) }),
    );
    assert.equal(duplicate.ok, false, "a second live contribution must be refused");
    if (!duplicate.ok) assert.match(duplicate.error, /duplicate|already|endpoint|namespace|exist/i);
    await unmountRemote();
    const regenerated = await client.remote.$mount(TYPERT_REMOTE);
    assert.equal((await client.remote.herdrWorkbench.screens({})).ok, true);
    await regenerated();
    // Verify Host Cordis unload terminates active streams cleanly and frees the service slot.
    const liveScreenCtl = new AbortController();
    const liveScreen = host.herdrWorkbench.bus.listen(
      "dispose-check",
      "peer-1",
      liveScreenCtl.signal,
    );
    assert.deepEqual((await liveScreen.next()).value, { ready: true });
    await workbenchFiber.dispose();
    assert.equal(
      (await liveScreen.next()).done,
      true,
      "open screen stream must close on host dispose",
    );
    assert.equal(host.get("herdrWorkbench"), undefined, "service must unregister on host dispose");
    // Verify built client plugin cleanly mounts, disposes (0 leaked remote/locale/slots), and remounts.
    let clientFactory: ((req: (id: string) => unknown) => any) | undefined;
    (globalThis as any).window = {
      __ModuleLoader__: {
        load(spec: { factory: (req: (id: string) => unknown) => any }) {
          clientFactory = spec.factory;
        },
      },
    };
    new Function(readFileSync(resolve("bundle/dist/client.js"), "utf8"))();
    assert.ok(clientFactory, "client bundle must register with __ModuleLoader__");
    const ClientPlugin = clientFactory((mod: string) => {
      if (mod === "react") return React;
      throw Error("unexpected client require: " + mod);
    });
    const dicts = new Map<string, unknown>();
    const registeredSlots = new Map<string, unknown>();
    class MockLocale extends Service {
      constructor(ctx: any) {
        super(ctx, "locale");
      }
      register(namespace: string, lang: string, dict: unknown) {
        const key = `${namespace}:${lang}`;
        if (dicts.has(key)) throw Error(`duplicate locale ${key}`);
        dicts.set(key, dict);
        return () => {
          dicts.delete(key);
        };
      }
      bind() {
        return (k: string) => k;
      }
    }
    class MockSlots extends Service {
      constructor(ctx: any) {
        super(ctx, "slots");
      }
      inject(key: string, cb: () => unknown) {
        const caller = this.ctx;
        return caller.effect(() => {
          const d = caller.effect(cb, `slots.inject(${key}): decl`);
          return () => {
            void d();
          };
        }, `slots.inject(${key})`);
      }
      register(meta: { name: string; id?: string; key?: string }, comp: unknown) {
        const caller = this.ctx;
        const slotKey = `${meta.name}:${meta.id || meta.key}`;
        if (registeredSlots.has(slotKey)) throw Error(`duplicate slot ${slotKey}`);
        registeredSlots.set(slotKey, comp);
        return caller.effect(
          () => () => {
            registeredSlots.delete(slotKey);
          },
          `slots.register(${slotKey})`,
        );
      }
    }
    await mount(client, MockLocale);
    await mount(client, MockSlots);
    const cf1 = client.plugin(ClientPlugin);
    await cf1;
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(client.remote.herdrWorkbench, "client plugin must mount remote namespace");
    assert.equal(registeredSlots.size, 2, "client plugin must register sidebar and main slots");
    await cf1.dispose();
    assert.equal(client.remote.herdrWorkbench, undefined, "client dispose must unmount remote");
    assert.equal(dicts.size, 0, "client dispose must unregister locales");
    assert.equal(registeredSlots.size, 0, "client dispose must unregister all slots");
    const cf2 = client.plugin(ClientPlugin);
    await cf2;
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(client.remote.herdrWorkbench, "client plugin must remount after dispose");
    assert.equal(registeredSlots.size, 2, "client plugin must re-register slots after dispose");
    await cf2.dispose();
    assert.equal(registeredSlots.size, 0);
    await auth.release();
    assert.deepEqual(hc.admit({ headers: { host: authority, cookie } }), { rejection: 401 });
    console.log(
      `Desktop ${require(join(anchor, "package.json")).version}: strict artifacts, token/Peer admission, generated Remote screens/execute/reply, CLI, attach/uplink/cancel, duplicate-mount refusal, Cordis host+client unload and remount verified in memory.`,
    );
  } finally {
    await auth?.release?.();
    for (const fiber of fibers.reverse()) await fiber.dispose();
    await client.fiber.dispose();
    await host.fiber.dispose();
  }
}
