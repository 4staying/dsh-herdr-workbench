// Installed Desktop integration, with an isolated, temporary profile. No network listener, SSH config or real terminal.
// Run after `npm run build`: ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --expose-internals scripts/test-desktop.ts
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { runCli } from "./herdr.ts";

if (!process.versions.electron) {
  const bin = process.env.DSH_NODE_EXECUTABLE;
  if (!bin) throw Error("Run in a DSH session with DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR");
  const child = spawnSync(bin, ["--expose-internals", resolve("scripts/test-desktop.ts")], {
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
    TypertLoader,
    { Loader },
    { ClientModuleRegistry },
    Boot,
    { default: Hmr },
    Timer,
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
      "cordis-plugin-loader",
      "dsh-client-modules",
      "dsh-app-boot",
      "dsh-hmr",
      "cordis-plugin-timer",
      "dsh-client-connection",
      "dsh-client-connection/client",
      "dsh-api-gateway",
      "dsh-api-gateway/client",
      "dsh-api-remote-access",
    ].map(load),
    import("react"),
  ]);
  const bundle = (f: string) => import(pathToFileURL(resolve("bundle/dist", f)).href);
  const { TYPERT_REMOTE, TYPERT } = await bundle("remote.js");
  TypertLoader.validateTypertManifest(TYPERT.package, TYPERT);
  const pkg = TYPERT.package;
  mkdirSync(".cache", { recursive: true });
  const home = mkdtempSync(resolve(".cache/herdr-test-"));
  const dir = join(home, "profile");
  mkdirSync(dir);
  const installed = join(dir, "node_modules", pkg);
  const profile = {
    dir,
    home,
    installAnchor: join(dir, "package.json"),
    patchPath: join(dir, "cordis.patch.yml"),
    overlayPaths: [],
    startedBundles: [pkg],
    telemetryDisabledEnv: "1",
  };
  const host = new Context(),
    client = new Context();
  host.baseUrl = pathToFileURL(profile.installAnchor).href;
  host.provide("profileContext");
  host.set("profileContext", profile);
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
    await mount(host, Loader, { baseUrl: host.baseUrl });
    await mount(host, Timer.default ?? Timer);
    await mount(host, Boot.PluginPackages);
    await mount(host, TypertLoader, { packages: [] });
    await mount(host, ClientModuleRegistry);
    let onReady!: () => Promise<void>;
    host.provide("appReady");
    host.set("appReady", {
      onReady(callback: typeof onReady) {
        onReady = callback;
        return () => {};
      },
    });
    await mount(host, Hmr, { base: ".", root: [], ignored: ["**/*"] });
    const source = join(profile.dir, "empty.yml");
    writeFileSync(source, "[]\n");
    const enable = (on: boolean) =>
      writeFileSync(
        profile.installAnchor,
        JSON.stringify({
          name: "herdr-desktop-fixture",
          private: true,
          type: "module",
          dependencies: { [pkg]: "file:./node_modules/" + pkg },
          dsh: { profile: { bundles: on ? [pkg] : [] } },
        }),
      );
    const install = (dir: string) => {
      assert.equal(JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8")).name, pkg);
      rmSync(installed, { force: true, recursive: true });
      cpSync(resolve(dir), installed, { recursive: true });
    };
    // Descriptor discovery is asynchronous and completes after loader.await().
    const settle = async (mounted: boolean) => {
      await host.loader.await();
      const deadline = Date.now() + 5000;
      while (Boolean(host.typert.local.get("herdrWorkbench/run")) !== mounted) {
        if (Date.now() > deadline) throw Error("Timed out waiting for Typert registration change");
        await new Promise<void>((done) => setImmediate(done));
      }
      assert.equal(Boolean(host.get("herdrWorkbench")), mounted);
      assert.equal(
        host.clientModules.clientPath(pkg),
        mounted ? join(installed, "dist/client.js") : undefined,
      );
      assert.equal(Boolean(host.typert.getPackage(pkg)), mounted);
      for (const d of TYPERT.invocations) {
        assert.equal(Boolean(host.typert.local.get(d.namespace + "/" + d.method)), mounted);
      }
    };
    const update = async (enabled: boolean) => {
      enable(enabled);
      const result = await host.hmr.runExclusive(() => host.hmr.reconcileProfile());
      assert.equal(result.restartReason, undefined);
      assert.deepEqual(result.pending, []);
      assert.deepEqual(result.warnings, []);
      await settle(enabled);
    };
    const previous = process.env.HERDR_TEST_PREVIOUS_BUNDLE;
    install(previous ?? "bundle");
    enable(true);
    await Boot.mountRootInclude(host, source, Boot.readProfilePatches("dsh", profile));
    await settle(true);
    await onReady();
    const unloadHost = () => update(false);
    // Replace core before any business calls. No real process or terminal may be started.
    const launch = process.env.HERDR_TEST_LAUNCH
      ? JSON.parse(process.env.HERDR_TEST_LAUNCH)
      : {
          machine: "",
          cwd: "/fixture/project",
          follow: false,
          space: "s1",
          tab: "tab1",
          display: { bg: "#eceae3", fg: "#1f2328", cursor: "#3664c2", cell: [8, 16] },
          size: { cols: 80, rows: 24 },
        };
    let sent: Buffer[] = [];
    let sizes: number[][] = [];
    let detached = 0;
    let closeOutput = () => {};
    const launches: unknown[] = [];
    const mockCore = {
      async hello() {
        return { version: "fixture" };
      },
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
        launches.push(request);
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
    host.herdrWorkbench.core = mockCore;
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
    // Run the published client factories, including the Desktop slot registry, without a DOM.
    function factory(path: string, dependencies: Record<string, unknown>) {
      let load: ((req: (id: string) => unknown) => any) | undefined;
      new Function("window", readFileSync(path, "utf8"))({
        __ModuleLoader__: {
          load(spec: { factory: typeof load }) {
            load = spec.factory;
          },
        },
      });
      assert.ok(load, "client bundle must register with __ModuleLoader__");
      return load((id) => {
        assert.ok(Object.hasOwn(dependencies, id), "unexpected client require: " + id);
        return dependencies[id];
      });
    }
    const loadClient = () => factory(host.clientModules.clientPath(pkg), { react: React });
    const slotsPackage = "@deepseek-ai/dsh-client-ui-slots/client";
    const { SlotRegistry } = factory(
      require.resolve("@deepseek-ai/dsh-client-ui-renderer/client"),
      {
        [slotsPackage]: factory(require.resolve(slotsPackage), {}),
        "@deepseek-ai/cordis": await load("cordis"),
        react: React,
        "react/jsx-runtime": await import("react/jsx-runtime"),
        // Only the registry runs, the renderer never mounts a React root.
        "react-dom": {},
        "react-dom/client": {},
      },
    );
    const dicts = new Map<string, unknown>();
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
    await mount(client, MockLocale);
    const localeFiber = fibers.at(-1);
    await mount(client, SlotRegistry);
    const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
    const declareFrame = () =>
      client.slots.register(
        {
          name: "root",
          children: {
            main: { kind: "keyed", scope: "root" },
            "sidebar.panellist": { kind: "list", scope: "root" },
          },
        },
        () => null,
      );
    let removeFrame = declareFrame();
    const panelApi = () => {
      const [panel] = client.slots.entriesOfSlot("main");
      assert.equal(panel.options.key, "herdr-workbench");
      return panel.component(panel.inject?.() ?? {}).props.children.props.api;
    };
    const assertSlots = (count: number) => {
      for (const seat of ["main", "sidebar.panellist"])
        assert.equal(client.slots.entriesOfSlot(seat).length, count);
    };
    const assertUiGone = () => {
      assert.equal(dicts.size, 0);
      assertSlots(0);
    };
    const exercisePrevious = async () => {
      const oldClient = client.plugin(loadClient());
      await oldClient;
      await turn();
      assertSlots(1);
      const request = { machine: "", space: "previous", tab: "previous", cwd: "/fixture/project" };
      assert.equal(await panelApi().call("run", request), "fixture/t1");
      assert.deepEqual(launches.splice(0), [request]);
      await oldClient.dispose();
      assertUiGone();
      assert.equal(client.remote.herdrWorkbench, undefined);
      assert.equal(client.typert.remotes.list().length, 0);
      await unloadHost();
    };
    if (previous) {
      await exercisePrevious();
      install("bundle");
      await update(true);
      host.herdrWorkbench.core = mockCore;
    }
    const unmountRemote = await client.remote.$mount(TYPERT_REMOTE);
    const api = client.remote.herdrWorkbench;
    assert.deepEqual(await api.screens({}), { ok: true, value: [] });
    assert.deepEqual(await api.run(launch), { ok: true, value: "fixture/t1" });
    assert.deepEqual(launches.splice(0), [launch]);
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
    await unloadHost();
    assert.equal(
      (await liveScreen.next()).done,
      true,
      "open screen stream must close on host dispose",
    );
    assert.equal(host.get("herdrWorkbench"), undefined, "service must unregister on host dispose");
    let previousApi: any;
    for (let cycle = 0; cycle < 3; cycle++) {
      await update(true);
      host.herdrWorkbench.core = mockCore;
      const activation = client.plugin(loadClient());
      await activation;
      await turn();
      assertSlots(1);
      assert.equal(dicts.size, 2);
      if (previousApi) await assert.rejects(previousApi.call("run", launch));
      if (cycle === 0) {
        const prior = panelApi();
        await localeFiber.dispose();
        await turn();
        assertUiGone();
        assert.equal((await client.remote.herdrWorkbench.screens({})).ok, true);
        await mount(client, MockLocale);
        await turn();
        assertSlots(1);
        assert.equal(dicts.size, 2);
        await assert.rejects(prior.call("run", launch));
      }
      if (cycle === 1) {
        const prior = panelApi();
        await removeFrame();
        await turn();
        await assert.rejects(prior.call("run", launch));
        assert.equal(dicts.size, 2);
        removeFrame = declareFrame();
        await turn();
        assertSlots(1);
      }
      const bound = panelApi();
      await assert.rejects(bound.call("run", { ...launch, machine: "-bad" }));
      assert.equal(launches.length, 0);
      assert.equal(await bound.call("run", launch), "fixture/t1");
      assert.deepEqual(launches.splice(0), [launch]);
      const screen = await bound.stream(
        "screen",
        { id: randomUUID() },
        new AbortController().signal,
      );
      const events = screen[Symbol.asyncIterator]();
      assert.deepEqual((await events.next()).value, { ready: true });
      const beforeDetach = detached;
      const term = await bound.attach("fixture/t1", {
        signal: new AbortController().signal,
        cols: 80,
        rows: 24,
        onData() {},
        onEnd() {},
      });
      const closed = assert.rejects(events.next(), { code: "gateway/cancelled" });
      await activation.dispose();
      await closed;
      await turn();
      assert.ok(detached > beforeDetach, "unmount must detach the live viewer");
      term.detach();
      assert.deepEqual(host.herdrWorkbench.bus.list(), []);
      await assert.rejects(bound.call("run", launch));
      assert.equal(launches.length, 0);
      assertUiGone();
      assert.equal(client.remote.herdrWorkbench, undefined);
      assert.equal(client.typert.remotes.list().length, 0);
      await unloadHost();
      assert.equal(host.get("connection") !== undefined, true);
      previousApi = bound;
    }
    if (previous) {
      install(previous);
      await update(true);
      host.herdrWorkbench.core = mockCore;
      await exercisePrevious();
    }
    await removeFrame();
    await auth.release();
    assert.deepEqual(hc.admit({ headers: { host: authority, cookie } }), { rejection: 401 });
    console.log(
      `Desktop ${require(join(anchor, "package.json")).version}: strict artifacts, token/Peer admission, generated Remote screens/execute/reply, CLI, attach/uplink/cancel, duplicate-mount refusal, Cordis loader, strict descriptor teardown, full plugin unload and remount verified in memory.`,
    );
  } finally {
    await auth?.release?.();
    for (const fiber of fibers.reverse()) await fiber.dispose();
    await client.fiber.dispose();
    await host.fiber.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}
