import assert from "node:assert/strict";
import { onTestFinished, test } from "vitest";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fixture, hello, ok } from "./host-fixture.ts";
import {
  listBinaries,
  selectBinary,
  shortenHome,
  sshCandidates,
  versionCompare,
} from "../src/backend/discovery.ts";
import { launchArgv, winLaunch } from "../src/backend/launch.ts";

const fail = () => assert.fail("unexpected hc connect RPC");
test("unsafe wire layout numbers and duplicate keys cannot round-trip into CAS", async () => {
  for (const literal of [
    "0.123456789012345678901",
    "9007199254740993",
    "1e-999",
    '{"k":1,"k":2}',
  ]) {
    const { host, peers } = fixture((r, p) =>
      p.send(0, 0, `{"id":${r.id},"result":{"version":1,"value":{"opaque":${literal}}}}`),
    );
    onTestFinished(() => host.dispose());
    await assert.rejects(host.docGet(""), /round-trip|Duplicate/);
    assert.deepEqual(
      peers[0].requests.map((r) => r.method),
      ["doc.get"],
    );
  }
});
test("doc scope and CAS: preserve unknown fields, conflict re-reads once, never auto-overwrites", async () => {
  const value = { spaces: [{ id: "S", vendor: 42 }], future: { opaque: ["mod"] } },
    requests: any[] = [];
  let conflict = true;
  const { host } = fixture((r, p) => {
    requests.push([r.method, r.params]);
    if (r.method === "doc.get") p.reply(r.id, { value, version: 3 });
    else if (conflict) p.error(r.id, "conflict");
    else p.reply(r.id, { version: 4 });
  });
  onTestFinished(() => host.dispose());
  assert.deepEqual(await host.docGet("fixture"), { version: 3, value });
  const result = await host.docSet("fixture", 1, { spaces: [] });
  assert.deepEqual(result, { version: 3, value, conflict: true });
  assert.deepEqual(requests, [
    ["doc.get", { name: "herdr-app", on: "fixture" }],
    ["doc.set", { name: "herdr-app", on: "fixture", version: 1, value: { spaces: [] } }],
    ["doc.get", { name: "herdr-app", on: "fixture" }],
  ]);
  conflict = false;
  assert.deepEqual(await host.docSet("", 3, value), { version: 4, value, conflict: false });
  assert.deepEqual(requests.at(-1)![1], { name: "herdr-app", on: null, version: 3, value });
});
test("program and initial task stay literal argv; machine-local labels, display, cwd-follow, keep and label wire", async () => {
  const task = 'code changes "quoted" ; test $(ignored)\nSecond line';
  let runs = 0;
  const { host, peers } = fixture((r, p) => {
    if (r.method === "terminal.run") {
      if (runs++ === 0) p.error(r.id, "spawn_failed", "missing directory");
      else p.reply(r.id, { address: "fixture/t12" });
    } else p.reply(r.id, {});
  });
  onTestFinished(() => host.dispose());
  const start = {
    machine: "fixture",
    argv: ["codex", "--no-daemon"],
    task,
    space: "fixture/spA",
    tab: "fixture/tbB",
    size: { cols: 100, rows: 35 },
    display: { bg: "#101010" },
    cwd: "/deleted",
    follow: true,
  };
  assert.equal(await host.run(start), "fixture/t12");
  const [a, b] = peers[0].requests;
  assert.deepEqual(a.params.argv.slice(4), ["codex", "--no-daemon", task]);
  assert.ok(!a.params.argv[2].includes(task));
  assert.equal(a.params.on, "fixture");
  assert.equal(a.params.cwd, "/deleted");
  assert.equal(b.params.cwd, null);
  assert.deepEqual(a.params.labels, {
    "herdr.seen": "0",
    "herdr.space": "spA",
    "herdr.tab": "tbB",
  });
  assert.deepEqual(a.params.env, {
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    TERM_PROGRAM: "herdr",
  });
  assert.equal(a.params.keep, true);
  assert.deepEqual(a.params.size, start.size);
  assert.deepEqual(a.params.display, start.display);
  await host.label("fixture/t12", { "herdr.space": "", "herdr.tab": "" });
  await host.keep("fixture/t12", false);
  await host.label("fixture/t12", { "herdr.seen": "2" });
  await host.label("fixture/t12", { "herdr.pinned": "1" });
  assert.deepEqual(
    peers[0].requests.slice(2).map((r) => [r.method, r.params]),
    [
      [
        "terminal.label",
        { terminal: "fixture/t12", labels: { "herdr.space": "", "herdr.tab": "" } },
      ],
      ["terminal.keep", { terminal: "fixture/t12", keep: false }],
      ["terminal.label", { terminal: "fixture/t12", labels: { "herdr.seen": "2" } }],
      ["terminal.label", { terminal: "fixture/t12", labels: { "herdr.pinned": "1" } }],
    ],
  );
});
test("do not retry ambiguous spawn timeouts or explicit bad folders; Windows fallback quotes all words", async () => {
  let timeout = true;
  const { host, peers } = fixture((r, p) =>
    p.error(r.id, "spawn_failed", timeout ? "the holder did not answer" : "folder missing"),
  );
  onTestFinished(() => host.dispose());
  await assert.rejects(host.run({ cwd: "/gone", follow: true }), /holder did not answer/);
  timeout = false;
  await assert.rejects(host.run({ cwd: "/gone" }), /folder missing/);
  assert.equal(peers[0].requests.length, 2);
  assert.deepEqual(launchArgv([], true), []);
  assert.deepEqual(launchArgv(["pi"], false, "darwin", "/bin/zsh"), [
    "/bin/zsh",
    "-lic",
    '"$@"; exec "$0" -li',
    "/bin/zsh",
    "pi",
  ]);
  assert.deepEqual(winLaunch(["agent", "it’s mine"], true), [
    "powershell.exe",
    "-NoLogo",
    "-NoExit",
    "-Command",
    "& 'agent' 'it’’s mine'",
  ]);
});
test("launchErrors reads last five lines only for this client’s launch exiting nonzero within two seconds", async () => {
  const reads: string[] = [],
    lookups: string[] = [];
  let next = 0;
  const record = (address: string, exit_code: number, elapsed: number) => ({
    address,
    state: "finished",
    reason: "exited",
    exit_code,
    created_ms: 1000,
    finished_ms: 1000 + elapsed,
  });
  const all = [
    record("t1", 127, 2000),
    record("t2", 1, 2001),
    record("t3", 0, 100),
    record("t4", 2, 25),
  ];
  const { host } = fixture((r, p) => {
    switch (r.method) {
      case "terminal.run":
        return p.reply(r.id, { address: `t${++next}` });
      case "events.subscribe":
        return p.reply(r.id, { seq: 4, channel: 90, terminals: all });
      case "terminal.get": {
        lookups.push(r.params.terminal);
        const item = all.find((t) => t.address === r.params.terminal);
        return item ? p.reply(r.id, item) : p.error(r.id, "not_found", "terminal gone");
      }
      case "terminal.read":
        reads.push(r.params.terminal);
        assert.deepEqual(r.params, { terminal: "t1", lines: 5 });
        return p.reply(r.id, { text: "omitted\nline1\nline2\nline3\nline4\nline5\n" });
      default:
        assert.fail(r.method);
    }
  });
  onTestFinished(() => host.dispose());
  for (let i = 0; i < 3; i++) await host.run({});
  const a = new AbortController(),
    it = host.watch(a.signal);
  const frame = (await it.next()).value!;
  assert.deepEqual(reads, ["t1"]);
  assert.deepEqual(lookups, ["t1", "t2", "t3"]);
  assert.deepEqual(frame.launchErrors, [
    { terminal: "t1", message: `Exit code 127\nline1\nline2\nline3\nline4\nline5` },
  ]);
  a.abort();
  await it.return(undefined);
  await assert.rejects(
    host.getTerminal("t99"),
    (e) => e instanceof Error && "kind" in e && e.kind === "not_found",
  );
});
test("machine CLI and login guidance use official argv, adding/renaming/removing do not attach or kill", async () => {
  const calls: string[][] = [];
  const { host, peers } = fixture(fail, {
    cli: async (a) => {
      calls.push(a);
      return a[1] === "ls"
        ? ok({
            machines: [
              { name: "old", target: "fixture-target", state: "needs_login" },
              { name: "tmp", temporary: true },
            ],
          })
        : a[1] === "add" && a[2] === "locked"
          ? {
              code: 1,
              stdout: "",
              stderr: JSON.stringify({
                error: { kind: "auth_failed", message: "needs a passphrase" },
              }),
            }
          : ok({});
    },
  });
  onTestFinished(() => host.dispose());
  assert.deepEqual(
    (await host.machines()).machines.map((m) => [m.name, m.loginCommand]),
    [["old", "hc machine login old"]],
  );
  await host.machineAdd("alice@fixture");
  await host.machineRename("old", "new");
  await host.machineRemove("new");
  await host.machineUpdate("older");
  assert.deepEqual(calls, [
    ["machine", "ls", "--json"],
    ["machine", "add", "alice@fixture", "--json"],
    ["machine", "rename", "old", "new"],
    ["machine", "rm", "new"],
    ["machine", "update", "older"],
  ]);
  await assert.rejects(host.machineAdd("locked"), /Run hc machine add locked in a terminal/);
  await assert.rejects(host.machineAdd("--via"), /Invalid/);
  assert.equal(peers.length, 0);
});
test("identity repair requires exact mismatch, preserves saved route and session and resumes add-only after failure", async () => {
  let why = "connection refused",
    exists = true,
    firstAdd = true;
  const calls: string[][] = [];
  const { host } = fixture(fail, {
    cli: async (a) => {
      calls.push(a);
      if (a[1] === "ls")
        return ok({
          machines: exists
            ? [
                {
                  name: "fixture",
                  target: "via-relay",
                  state: "unreachable",
                  why,
                  session: "training",
                  via: true,
                },
              ]
            : [],
        });
      if (a[1] === "rm") exists = false;
      if (a[1] === "add" && firstAdd) {
        firstAdd = false;
        return { code: 5, stdout: "", stderr: "fixture retry" };
      }
      return ok({});
    },
  });
  onTestFinished(() => host.dispose());
  await assert.rejects(host.machineRepair("fixture"), /not confirmed/);
  why = 'a different core answers there ("new-id")';
  await assert.rejects(host.machineRepair("fixture"), /fixture retry/);
  assert.equal((await host.machines()).machines[0].canRepair, true);
  await host.machineRepair("fixture");
  assert.deepEqual(
    calls.filter((a) => a[1] === "rm"),
    [["machine", "rm", "fixture", "--json"]],
  );
  assert.deepEqual(
    calls.filter((a) => a[1] === "add"),
    Array(2).fill([
      "machine",
      "add",
      "--via",
      "via-relay",
      "--name",
      "fixture",
      "--session",
      "training",
      "--json",
    ]),
  );
});
test("same generation release check and package-managed core guard; no network in fixture", async () => {
  let gen = 2,
    managed: string | null = "Homebrew";
  let checks = 0;
  const args: string[][] = [];
  const { host } = fixture(
    (r, p) => {
      assert.equal(r.method, "server.status");
      p.reply(r.id, { version: "hc 0.1.21", installed_by: managed });
    },
    {
      latestRelease: async () => {
        checks++;
        return { version: "0.1.22", generation: gen };
      },
      cli: async (a) => {
        args.push(a);
        return ok({ now: "0.1.22" });
      },
    },
  );
  onTestFinished(() => host.dispose());
  assert.deepEqual(await host.coreStatus(), { version: "0.1.21", managed });
  assert.equal(checks, 0);
  assert.equal((await host.checkCoreUpdate()).ready, null);
  gen = 1;
  assert.equal((await host.checkCoreUpdate()).ready, "0.1.22");
  await assert.rejects(host.coreUpdate(), /Homebrew/);
  assert.deepEqual(args, []);
  managed = null;
  await host.coreUpdate();
  assert.deepEqual(args, [["update", "--json"]]);
  assert.ok(versionCompare("0.2.0", "0.2.0-rc.1") > 0);
  assert.ok(versionCompare("0.2.0-rc.10", "0.2.0-rc.2") > 0);
});
test("explicit kill walks unplaced descendants; close walks only old cores; kept subtrees spared", async () => {
  for (const [mode, version, targets] of [
    ["close", "0.1.13", ["t1"]],
    ["close", "0.1.12", ["t1", "t2", "t4"]],
    ["explicit", "0.1.22", ["t1", "t2", "t4"]],
  ] as const) {
    const terminal = (address: string, parent?: string, labels?: any) => ({
      state: "live",
      address,
      parent,
      labels,
    });
    const live = [
      terminal("t1"),
      terminal("t2", "t1"),
      terminal("t3", "t1"),
      terminal("t4", "t2"),
      terminal("t5", "t3"),
      terminal("t6", "t1", { "herdr.space": "saved" }),
      terminal("t7", "t6"),
    ];
    const { host, peers } = fixture(
      (r, p) =>
        r.method === "events.subscribe"
          ? p.reply(r.id, { channel: 11, seq: 2, terminals: live })
          : p.reply(r.id, {}),
      {
        cli: async (a) => {
          assert.deepEqual(a, ["machine", "ls", "--json"]);
          return ok({ machines: [] });
        },
      },
      { ...hello, version },
    );
    onTestFinished(() => host.dispose());
    assert.deepEqual((await host.kill("t1", mode, ["t3"])).terminals, targets);
    assert.deepEqual(
      peers[0].requests.filter((r) => r.method === "terminal.kill").map((r) => r.params.terminal),
      targets,
    );
    host.dispose();
  }
});
test("agent and folder probes are named, cached, literal args; marked output only, never turns read/exec into a remote", async () => {
  const calls: string[][] = [];
  const { host } = fixture(fail, {
    cli: async (a) => {
      calls.push(a);
      const result =
        a.at(-1) === "pi"
          ? "hello\nherdr-has:pi\nherdr-check-complete\n"
          : "/workspace/中文\0/workspace/c\0";
      return ok({ code: 0, stdout: Buffer.from(result).toString("base64"), stderr: "" });
    },
  });
  onTestFinished(() => host.dispose());
  assert.deepEqual(await host.installedAgents("fixture", ["codex", "pi"]), ["pi"]);
  await host.installedAgents("fixture", ["codex", "pi"]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 7), [
    "exec",
    "--json",
    "--on",
    "fixture",
    "--timeout",
    "30",
    "--",
  ]);
  assert.deepEqual(calls[0].slice(-2), ["codex", "pi"]);
  assert.deepEqual(await host.folders("fixture", "/workspace/user's literal; path"), [
    "/workspace/中文",
    "/workspace/c",
  ]);
  assert.equal(calls[1].at(-1), "/workspace/user's literal; path");
});
test("browser file bytes are staged privately, put on correct remote target, and remote staging always removed", async () => {
  const data = Buffer.from([0, 255, 20, 120]);
  let written = "";
  let bad = false;
  const { host } = fixture(fail, {
    cli: async (args) => {
      assert.deepEqual(args.slice(0, 3), ["put", "--json", "fixture/t1"]);
      written = args[3];
      assert.equal(args.length, 4);
      assert.deepEqual(await readFile(written), data);
      return ok({ path: bad ? "bad\npath" : "/remote/drop/O'Brien.png" });
    },
  });
  onTestFinished(() => host.dispose());
  assert.equal(await host.pasteFile("fixture/t1", "剪贴图.png", data), "/remote/drop/O'Brien.png");
  await assert.rejects(access(written));
  bad = true;
  await assert.rejects(host.pasteFile("fixture/t1", "image.png", data), /safe path/);
  await assert.rejects(access(written));
  await assert.rejects(host.pasteFile("fixture/t1", "../outside", data), /Invalid/);
  const local = await host.pasteFile("t3", "note.txt", data);
  assert.deepEqual(await readFile(local), data);
  const d = resolve(dirname(local));
  assert.equal(dirname(d), resolve(tmpdir()));
  assert.match(d.split("/").at(-1)!, /^dsh-herdr-paste-/);
  await rm(d, { recursive: true });
});
test("lazy binary discovery uses simulated PATH, Finder paths and login fallback, rejects unrelated hc", async () => {
  const visited: string[] = [];
  let login = 0;
  const d = {
    home: "/fixture/home",
    path: "/fixture/bin",
    platform: "darwin" as const,
    async version(p: string) {
      visited.push(p);
      return p === "/login/bin/hc"
        ? "hc 0.1.22"
        : p === "/fixture/bin/hc"
          ? "window manager hc"
          : null;
    },
    async loginPath() {
      login++;
      return "/login/bin";
    },
  };
  assert.equal(await selectBinary(d), "/login/bin/hc");
  assert.equal(login, 1);
  assert.ok(visited.includes("/opt/homebrew/bin/herdr-core"));
  assert.ok(visited.includes("/fixture/home/.local/share/mise/shims/hc"));
  assert.ok(visited.includes("/fixture/home/.local/bin/hc"));
  assert.equal(
    await selectBinary({
      ...d,
      configured: "~/bin/custom",
      async version(p) {
        return p === "/fixture/home/bin/custom" ? "hc 0.1.12" : null;
      },
    }),
    "/fixture/home/bin/custom",
  );
  assert.equal(login, 1);
});
test("SSH candidates only parse isolated config fixture; ignore wildcard hosts/Match and process Include without shell", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-ssh-fixture-"));
  const d = resolve(dir);
  assert.equal(dirname(d), resolve(tmpdir()));
  assert.match(d.split("/").at(-1)!, /^herdr-ssh-fixture-/);
  onTestFinished(() => rm(d, { recursive: true }));
  const base = join(d, ".ssh");
  await mkdir(join(base, "conf.d"), { recursive: true });
  await writeFile(
    join(base, "config"),
    'Host fixture short\n  HostName server.test\n  User me\nHost * !special\n  HostName ignored\nMatch exec "false"\nInclude "conf.d/*.conf"\n',
  );
  await writeFile(join(base, "conf.d", "a.conf"), "Host second\n User remote\nInclude config\n");
  assert.deepEqual(await sshCandidates(d), [
    { alias: "fixture", aliases: ["short"], hostname: "server.test", user: "me" },
    { alias: "second", aliases: [], hostname: null, user: "remote" },
  ]);
});
test("base-36 terminal addresses, Unicode/spaced machine names, ssh:// targets, path commands and idempotent close work consistently", async () => {
  let ch = 10;
  const cliCalls: string[][] = [];
  const { host } = fixture(
    (r, p) => {
      if (r.method === "terminal.run") p.reply(r.id, { address: "开发机 1/t1g" });
      else if (r.method === "terminal.attach")
        p.reply(r.id, { channel: ++ch, terminal: { address: r.params.terminal } });
      else if (r.method === "terminal.get") p.reply(r.id, { address: r.params.terminal });
      else if (r.method === "terminal.kill" && r.params.terminal === "t1c")
        p.error(r.id, "finished", "already exited");
      else p.reply(r.id, {});
    },
    {
      cli: async (args) => {
        cliCalls.push(args);
        return { code: 0, stdout: JSON.stringify({ machines: [] }), stderr: "" };
      },
    },
  );
  onTestFinished(() => host.dispose());
  assert.equal(await host.run({ machine: "开发机 1" }), "开发机 1/t1g");
  assert.deepEqual(await host.getTerminal("开发机 1/t1g"), { address: "开发机 1/t1g" });
  await host.label("开发机 1/t1g", { "herdr.seen": "1" });
  await host.keep("t1c", true);
  const link = await host.attach(
    { terminal: "开发机 1/t1g", cols: 80, rows: 24 },
    new AbortController().signal,
  );
  link.detach();
  assert.deepEqual(await host.kill("开发机 1/t1g", "close"), { terminals: ["开发机 1/t1g"] });
  // Closing an already-finished terminal in close mode is idempotent.
  assert.deepEqual(await host.kill("t1c", "close"), { terminals: ["t1c"] });
  await host.machineAdd("ssh://user@example.test:2222");
  assert.deepEqual(cliCalls.at(-1), ["machine", "add", "ssh://user@example.test:2222", "--json"]);
  for (const bad of ["", "-t1", "a/b/t1", "fixture/-t1", "fixture/t1!", "fixture/t1\n"]) {
    await assert.rejects(async () => host.getTerminal(bad), /Invalid terminal address/);
  }
});
test("listBinaries deduplicates symlinks, infers origins, reports broken configured path and host enforces verified selection", async () => {
  const realMap: Record<string, string> = {
    "/fixture/home/.local/bin/herdr-core":
      "/fixture/home/.local/share/herdr-core/current/Contents/MacOS/herdr-core",
    "/fixture/home/.local/bin/hc":
      "/fixture/home/.local/share/herdr-core/current/Contents/MacOS/herdr-core",
    "/opt/homebrew/bin/hc": "/opt/homebrew/Cellar/herdr-core/0.1.21/bin/herdr-core",
  };
  const versions: Record<string, string> = {
    "/fixture/home/.local/bin/herdr-core": "hc 0.1.22\n",
    "/fixture/home/.local/bin/hc": "hc 0.1.22\n",
    "/fixture/home/.local/share/herdr-core/current/Contents/MacOS/herdr-core": "hc 0.1.22\n",
    "/opt/homebrew/bin/hc": "hc 0.1.21\n",
    "/fixture/bin/hc": "unrelated window manager",
    "/login/bin/herdr-core": "hc 0.1.23-rc.1\n",
  };
  const probes: string[] = [];
  const listed = await listBinaries({
    home: "/fixture/home",
    path: "/fixture/bin",
    platform: "darwin",
    configured: "~/missing/hc",
    async realpath(p) {
      return realMap[p] ?? p;
    },
    async version(p) {
      probes.push(p);
      return versions[p] ?? null;
    },
    async loginPath() {
      return "/login/bin";
    },
  });
  assert.match(listed.configuredError ?? "", /Configured herdr-core path/);
  assert.deepEqual(
    listed.candidates.map((c) => [c.path, c.version, c.origin, c.source, c.aliases]),
    [
      [
        "/fixture/home/.local/bin/herdr-core",
        "0.1.22",
        "app-bundle",
        "usual",
        [
          "/fixture/home/.local/bin/hc",
          "/fixture/home/.local/share/herdr-core/current/Contents/MacOS/herdr-core",
        ],
      ],
      ["/opt/homebrew/bin/hc", "0.1.21", "homebrew", "usual", []],
      ["/login/bin/herdr-core", "0.1.23-rc.1", "custom", "login", []],
    ],
  );
  // Deduplicated symlink targets are probed only once.
  assert.equal(probes.includes("/fixture/home/.local/bin/hc"), false);
  assert.equal(
    probes.includes("/fixture/home/.local/share/herdr-core/current/Contents/MacOS/herdr-core"),
    false,
  );
  assert.equal(shortenHome("/fixture/home/.local/bin/hc", "/fixture/home"), "~/.local/bin/hc");
  assert.equal(shortenHome("/opt/homebrew/bin/hc", "/fixture/home"), "/opt/homebrew/bin/hc");

  let scanCount = 0;
  let releaseScan!: () => void;
  const gate = new Promise<void>((r) => {
    releaseScan = r;
  });
  const { host } = fixture((r, p) => p.reply(r.id, {}), {
    discoverCandidates: async () => {
      scanCount++;
      if (scanCount === 1) await gate;
      return listed;
    },
  });
  onTestFinished(() => host.dispose());
  const p1 = host.coreCandidates();
  const p2 = host.coreCandidates();
  releaseScan();
  const [first, second] = await Promise.all([p1, p2]);
  assert.equal(scanCount, 1);
  assert.equal(first.candidates.length, 3);
  assert.equal(second.candidates.length, 3);
  assert.equal(first.selectedPath, "/fixture/home/.local/bin/herdr-core");
  assert.equal(first.candidates[0].selected, true);
  assert.equal(first.candidates[1].selected, false);
  // Cached call reuses the discovered result without re-scanning; explicit refresh rescans.
  await host.coreCandidates(false);
  assert.equal(scanCount, 1);
  await host.coreCandidates(true);
  assert.equal(scanCount, 2);
  const switched = await host.selectCore("/opt/homebrew/bin/hc");
  assert.equal(switched.selectedPath, "/opt/homebrew/bin/hc");
  assert.equal(switched.candidates[1].selected, true);
  // Arbitrary browser-supplied paths outside the host-verified candidate list must be rejected.
  await assert.rejects(
    host.selectCore("/bin/sh"),
    /not among verified local herdr-core candidates/,
  );
});
test("concurrent machines and installedAgents probes deduplicate in-flight subprocesses", async () => {
  let machineCalls = 0,
    probeCalls = 0;
  let releaseMachines!: () => void, releaseProbe!: () => void;
  const mGate = new Promise<void>((r) => (releaseMachines = r));
  const pGate = new Promise<void>((r) => (releaseProbe = r));
  const { host } = fixture((r, p) => p.reply(r.id, {}), {
    cli: async (args) => {
      if (args[0] === "machine" && args[1] === "ls") {
        machineCalls++;
        await mGate;
        return { code: 0, stdout: JSON.stringify({ machines: [] }), stderr: "" };
      }
      if (args[0] === "exec") {
        probeCalls++;
        await pGate;
        const out = Buffer.from("herdr-has:claude\nherdr-check-complete\n").toString("base64");
        return {
          code: 0,
          stdout: JSON.stringify({ code: 0, stdout: out, stderr: "" }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });
  onTestFinished(() => host.dispose());
  const mp1 = host.machines(),
    mp2 = host.machines();
  releaseMachines();
  await Promise.all([mp1, mp2]);
  assert.equal(machineCalls, 1);

  const ap1 = host.installedAgents("", ["claude"]),
    ap2 = host.installedAgents("", ["claude"]);
  releaseProbe();
  const [r1, r2] = await Promise.all([ap1, ap2]);
  assert.equal(probeCalls, 1);
  assert.deepEqual(r1, ["claude"]);
  assert.deepEqual(r2, ["claude"]);
});
