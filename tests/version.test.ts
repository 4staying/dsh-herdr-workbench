import { test } from "vitest";
import assert from "node:assert/strict";
import { versionCompare } from "../src/protocol/version.ts";

test("core versions compare by triple, prerelease and build metadata like the native updater", () => {
  assert.equal(versionCompare("0.1.22", "0.1.21"), 1);
  assert.equal(versionCompare("hc 0.1.22", "0.1.22"), 0);
  assert.equal(versionCompare("0.1.22", "0.2.0"), -1);
  assert.equal(versionCompare("0.1.22-rc.1", "0.1.22"), -1);
  assert.equal(versionCompare("0.1.22", "0.1.22-rc.2"), 1);
  assert.equal(versionCompare("0.1.22-rc.2", "0.1.22-rc.1"), 1);
  assert.equal(versionCompare("0.1.22-rc.10", "0.1.22-rc.9"), 1);
  assert.equal(versionCompare("0.1.22+abc", "0.1.22"), 0);
  assert.equal(versionCompare("1.0.0", "1.0.0-rc"), 1);
  assert.throws(() => versionCompare("nope", "0.1.0"), /Invalid core version/);
  assert.throws(() => versionCompare("0.1", "0.1.0"), /Invalid core version/);
});
