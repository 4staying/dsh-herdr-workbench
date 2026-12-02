import { test } from "node:test";
import assert from "node:assert/strict";
import {
  advanceAgents,
  agentGroups,
  backgroundTerminals,
  keepSpace,
  labelForAction,
  makeLaunch,
  statusOf,
  type Tracked,
} from "../src/frontend/surface/agents.ts";
import type { SurfaceTerminal } from "../src/frontend/surface/contracts.ts";
const agent = (address: string, fields: Partial<SurfaceTerminal> = {}): SurfaceTerminal => ({
  address,
  pane: `p:${address}`,
  status: "working",
  state: "live",
  turn: 1,
  ...fields,
});
const none = new Map<string, Tracked>(),
  away = new Set<string>();

test("status is core-reported; a missing seen label is not zero", () => {
  assert.equal(statusOf(agent("t1", { status: null })), undefined);
  assert.equal(statusOf(agent("t1", { status: "error" })), "blocked");
  assert.equal(statusOf(agent("t1", { state: "exited" })), undefined);
  const t = agent("t1", { status: "done", turn: 4 });
  assert.equal(statusOf(t), "idle");
  assert.equal(statusOf(t, false), "done");
  assert.equal(statusOf({ ...t, labels: { "herdr.seen": "0" } }), "done");
  assert.equal(statusOf({ ...t, labels: { "herdr.seen": "4" } }, false), "idle");
  assert.equal(statusOf({ ...t, labels: { "herdr.seen": "invalid" } }), "idle");
  assert.equal(statusOf({ ...t, parent: "p", pane: null }, false), "idle");
});
test("foreground turns join shared seen once, no hidden update, mark-unread persists until viewed again", () => {
  let t = agent("t1", { status: "idle", turn: 0 });
  let s = advanceAgents(none, [t], away, 1);
  assert.deepEqual(s.writes, []);
  const front = new Set(["t1"]);
  s = advanceAgents(s.next, [t], front, 2);
  assert.deepEqual(s.writes, [{ address: "t1", turn: 0 }]);
  t = { ...t, turn: 3, labels: { "herdr.seen": "2" } };
  s = advanceAgents(s.next, [t], front, 3);
  assert.deepEqual(s.writes, [{ address: "t1", turn: 3 }]);
  s = advanceAgents(s.next, [t], front, 4);
  assert.deepEqual(s.writes, []);
  s = advanceAgents(s.next, [t], away, 5);
  assert.deepEqual(s.writes, []);
  s = advanceAgents(s.next, [t], front, 6);
  assert.equal(s.writes[0].turn, 3);
  s = advanceAgents(s.next, [{ ...t, labels: { "herdr.seen": "7" } }], front, 7);
  assert.deepEqual(s.writes, []);
  assert.deepEqual(labelForAction(t, "unread"), { "herdr.seen": "2" });
  assert.equal(labelForAction({ ...t, turn: 0 }, "unread"), undefined);
  assert.deepEqual(labelForAction(t, "unpin"), { "herdr.pinned": "" });
});
test("alert at transition, not snapshot/reconnect; children do not alert; viewed blocked sounds without toast", () => {
  let t = agent("t1"),
    child = agent("t2", { parent: "t1" }),
    foreign = agent("t3", { pane: null });
  let s = advanceAgents(none, [t, child, foreign], away, 10);
  assert.deepEqual(s.notices, []);
  t = { ...t, status: "blocked" };
  child = { ...child, status: "error" };
  foreign = { ...foreign, status: "blocked" };
  s = advanceAgents(s.next, [t, child, foreign], new Set(["t1"]), 20);
  assert.deepEqual(s.notices, [{ address: "t1", kind: "blocked", toast: false }]);
  s = advanceAgents(s.next, [{ ...t, status: "error" }], away, 21);
  assert.deepEqual(s.notices, []);
  t = { ...t, status: "idle" };
  s = advanceAgents(s.next, [t], away, 22);
  assert.deepEqual(s.notices, [{ address: "t1", kind: "done", toast: true }]);
  assert.equal(statusOf(t, s.next.get("t1")!.seen), "done");
  s = advanceAgents(s.next, [], away, 23);
  assert.deepEqual(advanceAgents(s.next, [t], away, 24).notices, []);
});
test("promote parent for blocked descendant, but not for child completion; pinned before all, machine-qualified groups", () => {
  const records = [
    agent("mac/t1", { status: "working", space: "sp1", spaceName: "Mac" }),
    agent("mac/t2", { status: "idle", parent: "mac/t1", turn: 3, labels: { "herdr.seen": "1" } }),
    agent("mac/t3", { parent: "mac/t2", pane: null, status: "blocked" }),
    agent("t1", {
      space: "sp1",
      spaceName: "Here",
      labels: { "herdr.pinned": "1" },
      status: "idle",
    }),
    agent("unowned", { pane: null, status: "working" }),
    agent("shell", { status: null }),
  ];
  const groups = agentGroups(records, none);
  assert.deepEqual(
    groups.map((g) => g.label),
    ["Pinned", "Needs you"],
  );
  const root = groups[1].roots[0];
  assert.equal(root.status, "working");
  assert.deepEqual(
    root.children.map((k) => [k.term.address, k.depth, k.status]),
    [
      ["mac/t2", 1, "done"],
      ["mac/t3", 2, "blocked"],
    ],
  );
  assert.deepEqual(
    agentGroups(records.slice(0, 2), none).map((g) => g.label),
    ["Working"],
  );
  assert.equal(agentGroups(records, none, "priority", "mac/t3")[0].roots[0].term.address, "mac/t1");
  assert.deepEqual(
    agentGroups(
      [agent("mac/t1", { space: "sp1" }), agent("t1", { space: "sp1" })],
      none,
      "grouped",
    ).map((g) => g.id),
    ["space:mac:sp1", "space::sp1"],
  );
});
test("parent cycles terminate and keep-space follows nearest same-machine ancestor", () => {
  const root = agent("mac/t1", { space: "build", parent: "mac/t2" }),
    child = agent("mac/t2", { pane: null, parent: "mac/t1" }),
    spaces = [
      { id: "local", machine: null, active: true },
      { id: "misc", machine: "mac" },
      { id: "build", machine: "mac" },
    ];
  assert.equal(keepSpace(child, [root, child], spaces), "build");
  assert.equal(keepSpace(child, [], spaces), "misc");
  assert.equal(keepSpace(child, [], spaces.slice(0, 1)), undefined);
  assert.equal(
    keepSpace(
      child,
      [root, child],
      spaces.map((s) => ({ ...s, active: s.id === "misc" })),
    ),
    "misc",
  );
  const groups = agentGroups([root, { ...child, pane: "p2" }], none);
  assert.equal(groups.flatMap((g) => g.roots).length, 1);
  assert.equal(groups[0].roots[0].children.length, 1);
});
test("first task and folder stay separate from argv; no implicit shell or client keystrokes", () => {
  const a = { key: "codex", name: "Codex", run: ["codex", "--no-daemon"], installed: true };
  assert.deepEqual(makeLaunch("mac", a, "", '  check "this"\nand $that '), {
    machine: "mac",
    argv: ["codex", "--no-daemon"],
    task: 'check "this"\nand $that',
  });
  assert.deepEqual(makeLaunch(null, undefined, " /tmp/文 档 ", "ignored"), {
    machine: null,
    folder: "/tmp/文 档",
  });
  assert.throws(() => makeLaunch("other", { ...a, installed: false }, "", ""), /not installed/);
});
test("backgroundTerminals surfaces unplaced live terminals without duplicating nested sub-agents", () => {
  const records: SurfaceTerminal[] = [
    agent("mac/t1", { status: "working", space: "sp1", spaceName: "Mac" }),
    agent("mac/t2", { parent: "mac/t1", pane: null, status: "blocked" }),
    agent("placed-shell", { status: null }),
    agent("child-of-shell", { parent: "placed-shell", pane: null, status: "idle" }),
    agent("parked-agent", { pane: null, status: "working", title: "Antigravity" }),
    agent("parked-child", { parent: "parked-agent", pane: null, status: "idle" }),
    agent("parked-shell", { pane: null, status: null, program: { name: "zsh" } }),
    agent("exited", { pane: null, state: "exited", status: "idle" }),
  ];
  const bg = backgroundTerminals(records, none);
  assert.deepEqual(
    bg.map((r) => [r.term.address, r.children.map((c) => c.term.address)]),
    [
      ["parked-agent", ["parked-child"]],
      ["child-of-shell", []],
      ["parked-shell", []],
    ],
  );
  assert.equal(bg[0].status, "working");
  assert.equal(bg[2].status, undefined);
  assert.deepEqual(
    backgroundTerminals(records, none, "antigravity").map((r) => r.term.address),
    ["parked-agent"],
  );
  assert.deepEqual(
    backgroundTerminals(records, none, "zsh").map((r) => r.term.address),
    ["parked-shell"],
  );
  const cycA = agent("cycA", { pane: null, parent: "cycB", status: "idle" });
  const cycB = agent("cycB", { pane: null, parent: "cycA", status: "idle" });
  const cycBg = backgroundTerminals([cycA, cycB], none);
  assert.equal(cycBg.length, 1);
  assert.equal(cycBg[0].children.length, 1);
});
