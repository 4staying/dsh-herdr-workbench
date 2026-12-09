import { onTestFinished, test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { knownAgents, mergePrograms } from "../src/backend/programs.ts";
import { HerdrHost } from "../src/backend/index.ts";

test("program overrides replace fields, add agents and ignore malformed entries", () => {
  const base = mergePrograms(null);
  assert.ok(knownAgents(base).some((a) => a.key === "claude"));
  const table = mergePrograms({
    shells: ["xonsh", "bad name", 7],
    programs: {
      claude: { name: "Claude (mine)", run: ["my-claude"] },
      "my-agent": { name: "Mine", run: ["mine", "--flag"], match: ["mine"] },
      "bad key": { run: ["x"] },
      empty: {},
      wrong: { run: "nope" },
    },
  });
  const claude = table.programs.claude!;
  assert.equal(claude.name, "Claude (mine)");
  assert.deepEqual(claude.run, ["my-claude"]);
  assert.equal(claude.icon, base.programs.claude!.icon); // untouched fields survive
  assert.deepEqual(table.programs["my-agent"], {
    name: "Mine",
    run: ["mine", "--flag"],
    match: ["mine"],
  });
  assert.equal(table.programs["bad key"], undefined);
  assert.equal(table.programs.wrong.run, undefined);
  assert.ok(table.shells.includes("xonsh"));
  assert.ok(!table.shells.includes("bad name"));
  const agents = knownAgents(table);
  assert.deepEqual(
    agents.find((a) => a.key === "my-agent"),
    { key: "my-agent", name: "Mine", run: ["mine", "--flag"] },
  );
  assert.equal(
    agents.some((a) => a.key === "empty"),
    false,
  );
  for (const raw of [null, 42, [], { programs: [] }, { programs: { claude: { run: [] } } }])
    assert.ok(knownAgents(mergePrograms(raw)).length > 0);
});

test("the Host reads ~/.config/herdr-app/programs.json (or HERDR_APP_HOME) and reports bad files without failing", async () => {
  const home = await mkdtemp(join(tmpdir(), "herdr-programs-"));
  onTestFinished(async () => {
    await rm(home, { recursive: true, force: true });
  });
  const host = new HerdrHost({ hcPath: "/fixture/no-hc-may-run", herdrHome: home });
  onTestFinished(() => host.dispose());
  const shipped = await host.programs();
  assert.equal(shipped.source, "shipped");
  assert.equal(shipped.error, null);
  assert.ok(shipped.agents.some((a) => a.key === "claude"));
  await writeFile(
    join(home, "programs.json"),
    JSON.stringify({ programs: { mine: { name: "Mine", run: ["mine", "--flag"] } } }),
  );
  const merged = await host.programs();
  assert.equal(merged.source, "user");
  assert.equal(merged.error, null);
  assert.deepEqual(merged.agents.find((a) => a.key === "mine")?.run, ["mine", "--flag"]);
  assert.ok(merged.agents.some((a) => a.key === "claude"));
  await writeFile(join(home, "programs.json"), "{not json");
  const broken = await host.programs();
  assert.equal(broken.source, "shipped");
  assert.match(String(broken.error), /JSON|Unexpected|expected/i);
  assert.ok(broken.agents.length > 0);
  await mkdir(join(home, "nested"), { recursive: true });
  await writeFile(join(home, "nested", "programs.json"), "{}");
  assert.equal((await host.programs()).source, "shipped");
});
