import { test } from "vitest";
import assert from "node:assert/strict";
import {
  TOAST_MAX,
  dismissToast,
  enqueueToast,
  pruneToasts,
  type Toast,
} from "../src/frontend/model/toast.ts";

const t = (id: string, address: string, kind: string, at = 1000): Toast => ({
  id,
  address,
  kind,
  at,
});

test("toasts replace the same terminal+kind, keep the newest and stay bounded", () => {
  let items: Toast[] = [];
  items = enqueueToast(items, t("1", "t1", "blocked", 1));
  items = enqueueToast(items, t("2", "t2", "done", 2));
  assert.deepEqual(
    items.map((x) => x.id),
    ["1", "2"],
  );
  items = enqueueToast(items, t("3", "t1", "blocked", 3));
  assert.deepEqual(
    items.map((x) => x.id),
    ["2", "3"],
  );
  items = enqueueToast(items, t("4", "t1", "done", 4));
  assert.deepEqual(
    items.map((x) => x.id),
    ["2", "3", "4"],
  );
  for (let i = 0; i < 10; i++) items = enqueueToast(items, t(String(100 + i), "a" + i, "done", i));
  assert.equal(items.length, TOAST_MAX);
  assert.deepEqual(
    items.map((x) => x.address),
    ["a6", "a7", "a8", "a9"],
  );
  assert.deepEqual(enqueueToast([], t("x", "t9", "done"), 1).length, 1);
});

test("pruning drops expired rows and dismiss removes exactly one id", () => {
  const items = [
    t("a", "t1", "blocked", 0),
    t("b", "t2", "done", 7000),
    t("c", "t3", "done", 9000),
  ];
  assert.deepEqual(
    pruneToasts(items, 8000).map((x) => x.id),
    ["b"],
  );
  assert.deepEqual(
    pruneToasts(items, 100).map((x) => x.id),
    ["a"],
  );
  assert.deepEqual(pruneToasts(items, 20000), []);
  assert.deepEqual(
    pruneToasts([t("future", "t", "done", 9000)], 8000),
    [],
    "a clock that moved backwards hides nothing but drops the row",
  );
  assert.deepEqual(
    dismissToast(items, "b").map((x) => x.id),
    ["a", "c"],
  );
  assert.deepEqual(
    dismissToast(items, "missing").map((x) => x.id),
    ["a", "b", "c"],
  );
});
