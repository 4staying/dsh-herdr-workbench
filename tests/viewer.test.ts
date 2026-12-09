import { test } from "vitest";
import assert from "node:assert/strict";
import { ViewerCounter } from "../src/frontend/model/viewer.ts";

test("viewer reference counts keep an address viewed until its last viewer leaves", () => {
  const viewers = new ViewerCounter();
  assert.deepEqual(viewers.addresses, []);
  assert.deepEqual(viewers.update("t1", true), { changed: true, addresses: ["t1"] });
  assert.deepEqual(viewers.update("t1", true), { changed: false, addresses: ["t1"] });
  assert.equal(viewers.count("t1"), 2);
  assert.deepEqual(viewers.update("t1", false), { changed: false, addresses: ["t1"] });
  assert.deepEqual(viewers.update("t1", false), { changed: true, addresses: [] });
  assert.deepEqual(
    viewers.update("t1", false),
    { changed: false, addresses: [] },
    "leaving twice is ignored",
  );
  assert.deepEqual(viewers.update("t1", true), { changed: true, addresses: ["t1"] });
  assert.deepEqual(viewers.update("mac/t2", true), { changed: true, addresses: ["t1", "mac/t2"] });
  assert.equal(viewers.count("missing"), 0);
  viewers.reset();
  assert.deepEqual(viewers.addresses, []);
});
