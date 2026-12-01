import type { AgentAction, KnownAgent, LaunchRequest, SurfaceTerminal } from "./contracts";

export type AgentStatus = "working" | "blocked" | "done" | "idle";
export interface AgentNotice {
  address: string;
  kind: "blocked" | "done";
  toast: boolean;
}
export const priority = { idle: 1, working: 2, done: 3, blocked: 4 } as const;
export function live(t: SurfaceTerminal) {
  return !t.state || t.state === "live" || t.state === "running";
}
export function turnOf(t: SurfaceTerminal) {
  return typeof t.turn === "number" && Number.isSafeInteger(t.turn) && t.turn >= 0
    ? t.turn
    : undefined;
}
export function sharedSeen(t: SurfaceTerminal) {
  const s = t.labels?.["herdr.seen"];
  if (s === undefined || !/^\d+$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : undefined;
}
export function statusOf(t: SurfaceTerminal, locallySeen = true): AgentStatus | undefined {
  if (!t.status || !live(t)) return;
  if (t.status === "working") return "working";
  if (t.status === "blocked" || t.status === "error") return "blocked";
  if (!t.pane && t.parent) return "idle";
  const seen = sharedSeen(t),
    turn = turnOf(t);
  return (seen !== undefined && turn !== undefined ? turn > seen : !locallySeen) ? "done" : "idle";
}

export function labelForAction(
  t: SurfaceTerminal,
  action: AgentAction,
): Record<string, string> | undefined {
  if (action === "pin" || action === "unpin")
    return { "herdr.pinned": action === "pin" ? "1" : "" };
  const turn = turnOf(t);
  if (action === "unread" && turn !== undefined && turn > 0)
    return { "herdr.seen": String(turn - 1) };
}
export interface Tracked {
  word: string | null;
  seen: boolean;
  marked?: number;
  changed: number;
}
const isBlockedWord = (w?: string | null) => w === "blocked" || w === "error";
const isBusyWord = (w?: string | null) => isBlockedWord(w) || w === "working";

export function advanceAgents(
  previous: ReadonlyMap<string, Tracked>,
  records: readonly SurfaceTerminal[],
  looking: ReadonlySet<string>,
  now: number,
) {
  const next = new Map<string, Tracked>(),
    notices: AgentNotice[] = [],
    writes: { address: string; turn: number }[] = [];
  for (const t of records) {
    if (!live(t)) continue;
    const prior = previous.get(t.address),
      word = t.status || null,
      visible = looking.has(t.address);
    const change = prior?.word !== word;
    let seen = prior?.seen ?? true;
    if (visible || isBusyWord(word)) seen = true;
    else if (change && word && isBusyWord(prior?.word)) seen = false;
    if ((prior || previous.size) && t.pane && !t.parent && change && word) {
      if (isBlockedWord(word) && !isBlockedWord(prior?.word))
        notices.push({ address: t.address, kind: "blocked", toast: !visible });
      else if (!visible && isBusyWord(prior?.word) && !isBusyWord(word))
        notices.push({ address: t.address, kind: "done", toast: true });
    }
    let marked = visible ? prior?.marked : undefined;
    const turn = turnOf(t),
      shared = sharedSeen(t);
    if (word && visible && turn !== undefined && marked !== turn) {
      marked = turn;
      if (shared === undefined || turn > shared) writes.push({ address: t.address, turn });
    }
    next.set(t.address, { word, seen, marked, changed: !change && prior ? prior.changed : now });
  }
  return { next, notices, writes };
}
export function terminalTitle(t: SurfaceTerminal) {
  const title = (t.name || t.title || "")
    .replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|[⠁-⣿✦✶✻✽]\s*[-–·:]?\s*)+/u, "")
    .trim();
  return title || t.template || t.program?.name || t.address;
}
export interface AgentNode {
  term: SurfaceTerminal;
  status?: AgentStatus;
  depth: number;
}
export interface AgentRoot extends AgentNode {
  children: AgentNode[];
  urgency: number;
}
export interface AgentGroup {
  id: string;
  label: string;
  roots: AgentRoot[];
}
export function agentGroups(
  records: readonly SurfaceTerminal[],
  tracked: ReadonlyMap<string, Tracked>,
  sort: "priority" | "grouped" = "priority",
  query = "",
): AgentGroup[] {
  const byId = new Map(records.filter(live).map((t) => [t.address, t]));
  const roots = [...byId.values()].filter((t) => t.pane && t.status);
  const listed = new Set(roots.map((t) => t.address));
  const kids = new Map<string, SurfaceTerminal[]>();
  for (const t of byId.values())
    if (t.parent && t.parent !== t.address) {
      const group = kids.get(t.parent) ?? [];
      group.push(t);
      kids.set(t.parent, group);
    }
  const needle = query.trim().toLowerCase();
  const matches = (n: AgentNode) =>
    [n.term.address, terminalTitle(n.term), n.term.spaceName, n.status].some((s) =>
      s?.toLowerCase().includes(needle),
    );
  const emitted = new Set<string>();
  const top: AgentRoot[] = [];
  // Ascend to a listed ancestor. A malformed parent cycle must neither hide
  // all its roots nor loop forever; in a cycle choose the first stable root.
  for (const t of roots) {
    let parent = t.parent;
    const seen = new Set([t.address]);
    let nested = false;
    while (parent && byId.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      if (listed.has(parent)) nested = true;
      parent = byId.get(parent)?.parent;
    }
    if (parent && seen.has(parent))
      nested = roots.some((r) => seen.has(r.address) && emitted.has(r.address));
    if (nested && !t.labels?.["herdr.pinned"]) continue;
    const status = statusOf(t, tracked.get(t.address)?.seen),
      children: AgentNode[] = [];
    const visited = new Set([t.address]);
    const stack: Array<{ term: SurfaceTerminal; depth: number }> = [];
    const rootKids = kids.get(t.address);
    if (rootKids) {
      for (let j = rootKids.length - 1; j >= 0; j--) stack.push({ term: rootKids[j]!, depth: 1 });
    }
    while (stack.length) {
      const n = stack.pop()!;
      if (visited.has(n.term.address)) continue;
      visited.add(n.term.address);
      children.push({ ...n, status: statusOf(n.term, tracked.get(n.term.address)?.seen) });
      const nextKids = kids.get(n.term.address);
      if (nextKids) {
        for (let j = nextKids.length - 1; j >= 0; j--)
          stack.push({ term: nextKids[j]!, depth: n.depth + 1 });
      }
    }
    const root = {
      term: t,
      depth: 0,
      status,
      children,
      urgency: children.reduce(
        (p, k) => Math.max(p, k.status === "done" ? 1 : k.status ? priority[k.status] : 0),
        status ? priority[status] : 0,
      ),
    };
    emitted.add(t.address);
    if (!needle || matches(root) || children.some(matches)) top.push(root);
  }
  if (sort === "priority")
    top.sort(
      (a, b) =>
        b.urgency - a.urgency ||
        (tracked.get(b.term.address)?.changed ?? 0) - (tracked.get(a.term.address)?.changed ?? 0) ||
        (b.term.seq ?? 0) - (a.term.seq ?? 0),
    );
  const groups = new Map<string, AgentGroup>();
  const pinnedRoots: AgentRoot[] = [];
  const regularRoots: AgentRoot[] = [];
  for (const n of top) {
    if (n.term.labels?.["herdr.pinned"]) pinnedRoots.push(n);
    else regularRoots.push(n);
  }
  const addGroupRoot = (root: AgentRoot, pinned: boolean) => {
    const t = root.term;
    const label = pinned
      ? "Pinned"
      : sort === "priority"
        ? (["", "Idle", "Working", "Done", "Needs you"][root.urgency] ?? "Idle")
        : t.spaceName || t.space || "Space";
    const id = pinned
      ? "pinned"
      : sort === "priority"
        ? `priority:${root.urgency}`
        : `space:${t.address.includes("/") ? t.address.split("/")[0] : ""}:${t.space ?? t.spaceName ?? ""}`;
    let group = groups.get(id);
    if (!group) {
      group = { id, label, roots: [] };
      groups.set(id, group);
    }
    group.roots.push(root);
  };
  for (const root of pinnedRoots) addGroupRoot(root, true);
  for (const root of regularRoots) addGroupRoot(root, false);
  return [...groups.values()];
}
/**
 * Live terminals that have no pane AND are not already nested under a placed
 * agent root in `agentGroups`. Covers parked terminals, orphaned sub-agents,
 * and unplaced background terminals so none can become unreachable in the UI.
 */
export function backgroundTerminals(
  records: readonly SurfaceTerminal[],
  tracked: ReadonlyMap<string, Tracked>,
  query = "",
): AgentRoot[] {
  const byId = new Map(records.filter(live).map((t) => [t.address, t]));
  const placedRoots = new Set(
    [...byId.values()].filter((t) => t.pane && t.status).map((t) => t.address),
  );
  const hasPlacedAncestor = (t: SurfaceTerminal): boolean => {
    let parent = t.parent;
    const seen = new Set([t.address]);
    while (parent && byId.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      if (placedRoots.has(parent)) return true;
      parent = byId.get(parent)?.parent;
    }
    return false;
  };
  const unplaced = [...byId.values()].filter((t) => !t.pane && !hasPlacedAncestor(t));
  if (!unplaced.length) return [];
  const unplacedSet = new Set(unplaced.map((t) => t.address));
  const kids = new Map<string, SurfaceTerminal[]>();
  for (const t of unplaced) {
    if (t.parent && t.parent !== t.address && unplacedSet.has(t.parent)) {
      const group = kids.get(t.parent) ?? [];
      group.push(t);
      kids.set(t.parent, group);
    }
  }
  const needle = query.trim().toLowerCase();
  const matches = (n: AgentNode) =>
    [n.term.address, terminalTitle(n.term), n.term.spaceName, n.term.program?.name, n.status].some(
      (s) => s?.toLowerCase().includes(needle),
    );
  const emitted = new Set<string>();
  const top: AgentRoot[] = [];
  for (const t of unplaced) {
    let parent = t.parent;
    const seen = new Set([t.address]);
    let nested = false;
    while (parent && unplacedSet.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      nested = true;
      parent = byId.get(parent)?.parent;
    }
    if (parent && seen.has(parent))
      nested = unplaced.some((r) => seen.has(r.address) && emitted.has(r.address));
    if (nested) continue;
    const status = statusOf(t, tracked.get(t.address)?.seen),
      children: AgentNode[] = [];
    const visited = new Set([t.address]);
    const stack: Array<{ term: SurfaceTerminal; depth: number }> = [];
    const rootKids = kids.get(t.address);
    if (rootKids) {
      for (let j = rootKids.length - 1; j >= 0; j--) stack.push({ term: rootKids[j]!, depth: 1 });
    }
    while (stack.length) {
      const n = stack.pop()!;
      if (visited.has(n.term.address)) continue;
      visited.add(n.term.address);
      children.push({ ...n, status: statusOf(n.term, tracked.get(n.term.address)?.seen) });
      const nextKids = kids.get(n.term.address);
      if (nextKids) {
        for (let j = nextKids.length - 1; j >= 0; j--)
          stack.push({ term: nextKids[j]!, depth: n.depth + 1 });
      }
    }
    const root: AgentRoot = {
      term: t,
      depth: 0,
      status,
      children,
      urgency: children.reduce(
        (p, k) => Math.max(p, k.status === "done" ? 1 : k.status ? priority[k.status] : 0),
        status ? priority[status] : 0,
      ),
    };
    emitted.add(t.address);
    if (!needle || matches(root) || children.some(matches)) top.push(root);
  }
  top.sort(
    (a, b) =>
      b.urgency - a.urgency ||
      (tracked.get(b.term.address)?.changed ?? 0) - (tracked.get(a.term.address)?.changed ?? 0) ||
      (b.term.seq ?? 0) - (a.term.seq ?? 0) ||
      a.term.address.localeCompare(b.term.address),
  );
  return top;
}
export function makeLaunch(
  machine: string | null,
  agent: KnownAgent | undefined,
  folder: string,
  task: string,
): LaunchRequest {
  if (agent && (!agent.installed || !agent.run.length || !agent.run[0]))
    throw new Error("This agent is not installed on the selected machine.");
  return {
    machine,
    ...(agent ? { argv: [...agent.run] } : {}),
    ...(folder.trim() ? { folder: folder.trim() } : {}),
    ...(agent && task.trim() ? { task: task.trim() } : {}),
  };
}
/** Guard against keeping a terminal in a space owned by another machine. */
export function keepSpace(
  term: SurfaceTerminal,
  records: readonly SurfaceTerminal[],
  spaces: readonly { id: string; machine?: string | null; active?: boolean }[],
) {
  const machine = term.address.includes("/") ? term.address.split("/")[0] : null;
  const there = spaces.filter((s) => (s.machine || null) === machine);
  const active = there.find((s) => s.active);
  if (active) return active.id;
  const byId = new Map(records.map((t) => [t.address, t])),
    seen = new Set([term.address]);
  let p = term.parent;
  while (p && !seen.has(p)) {
    seen.add(p);
    const parent = byId.get(p);
    const s = parent?.pane && there.find((s) => s.id === parent.space);
    if (s) return s.id;
    p = parent?.parent;
  }
  return there[0]?.id;
}
