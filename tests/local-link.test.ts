import { onTestFinished, test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveLocalLink } from "../src/backend/local-link.ts";

test("local links resolve only against this computer and this terminal’s working directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-links-"));
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, "notes.txt"),
    sub = join(dir, "sub");
  await writeFile(file, "x");
  await mkdir(sub);
  const real = await realpath(file);
  assert.equal(await resolveLocalLink("t1", file, ""), real);
  assert.equal(await resolveLocalLink("t1", "notes.txt", dir), real);
  assert.equal(await resolveLocalLink("t1", "sub/../notes.txt", dir), real);
  assert.equal(await resolveLocalLink("t1", "notes.txt:12:3", dir), real);
  assert.equal(await resolveLocalLink("t1", "notes.txt#L12-L14", dir), real);
  assert.equal(await resolveLocalLink("t1", pathToFileURL(file).href, ""), real);
  assert.equal(await resolveLocalLink("t1", "file://localhost" + file, ""), real);
  assert.equal(await resolveLocalLink("t1", "./notes.txt", dir), real);
  await assert.rejects(resolveLocalLink("mac/t1", file, ""), /Remote terminal/);
  await assert.rejects(resolveLocalLink("", file, ""), /Remote terminal/);
  await assert.rejects(resolveLocalLink("t1", "../outside.txt", dir), /Path does not exist/);
  await assert.rejects(resolveLocalLink("t1", "missing.txt", dir), /Path does not exist/);
  await assert.rejects(resolveLocalLink("t1", "notes\u0000.txt", dir), /Not a local path/);
  await assert.rejects(resolveLocalLink("t1", "\\\\server\\share", ""), /Not a local path/);
  await assert.rejects(resolveLocalLink("t1", "notes.txt", ""), /working directory/);
  await assert.rejects(resolveLocalLink("t1", "file://otherhost" + file, ""), /local file URL/);
});

test("~ and $HOME prefixes follow the current home, not a literal directory name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "herdr-home-"));
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "under-home.txt"), "x");
  const previous = process.env.HOME;
  process.env.HOME = dir;
  onTestFinished(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
  assert.equal(homedir(), dir);
  assert.equal(
    await resolveLocalLink("t1", "~/under-home.txt", ""),
    await realpath(join(dir, "under-home.txt")),
  );
  assert.equal(
    await resolveLocalLink("t1", "$HOME/under-home.txt", ""),
    await realpath(join(dir, "under-home.txt")),
  );
});
