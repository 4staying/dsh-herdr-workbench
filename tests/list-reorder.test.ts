import { test } from "vitest";
import assert from "node:assert/strict";
import {
  applyLayout,
  newTab,
  terminalPane,
  type LayoutDocument,
} from "../src/frontend/layout/index.ts";
import {
  applyOptimisticOrder,
  computeReorderState,
  type ReorderSlot,
} from "../src/frontend/model/list-reorder.ts";

test("computeReorderState glides variable-width tabs, shifts siblings by stride, and clamps to strip bounds", () => {
  // 3 tabs with 4px gap: [0..120], [124..284], [288..388]
  const slots: ReorderSlot[] = [
    { id: "t1", realIndex: 0, start: 0, end: 120 },
    { id: "t2", realIndex: 1, start: 124, end: 284 },
    { id: "t3", realIndex: 2, start: 288, end: 388 },
  ];

  // Small move that does not cross neighbor midpoint is a no-op.
  const stay = computeReorderState(slots, 1, 40);
  assert.equal(stay.moved, false);
  assert.equal(stay.toIndex, 1);
  assert.equal(stay.shifts.get("t2"), 40);
  assert.equal(stay.shifts.has("t3"), false);

  // Dragging t2 far past the right edge clamps neatly to strip end and shifts t3 left by t2's stride (164px).
  const right = computeReorderState(slots, 1, 500);
  assert.equal(right.moved, true);
  assert.equal(right.toIndex, 2);
  assert.equal(right.clampedDelta, 388 - 284);
  assert.equal(right.shifts.get("t3"), -(288 - 124));
  assert.equal(right.targetOneBasedIndex, 3);

  // Dragging t3 far past the left edge clamps to 0 and shifts t1 & t2 right by t3's stride (104px).
  const left = computeReorderState(slots, 2, -600);
  assert.equal(left.moved, true);
  assert.equal(left.toIndex, 0);
  assert.equal(left.clampedDelta, -288);
  assert.equal(left.shifts.get("t1"), 104);
  assert.equal(left.shifts.get("t2"), 104);
  assert.equal(left.targetOneBasedIndex, 1);
});

test("computeReorderState targetOneBasedIndex matches applyLayout(tab.move) even with hidden settled tabs", () => {
  const baseDoc: LayoutDocument = {
    spaces: [
      {
        id: "s1",
        name: "work",
        folder: "/w",
        tabs: [
          newTab("a", terminalPane("pa", "ta")),
          newTab("settled1", terminalPane("ps1", "ts1")),
          newTab("b", terminalPane("pb", "tb")),
          newTab("settled2", terminalPane("ps2", "ts2")),
          newTab("c", terminalPane("pc", "tc")),
        ],
      },
    ],
  };
  // Only visible tabs a(0), b(2), c(4) appear in the tab bar.
  const visibleSlots: ReorderSlot[] = [
    { id: "a", realIndex: 0, start: 0, end: 100 },
    { id: "b", realIndex: 2, start: 104, end: 204 },
    { id: "c", realIndex: 4, start: 208, end: 308 },
  ];

  // Move a -> after b
  const forward = computeReorderState(visibleSlots, 0, 120);
  assert.equal(forward.toIndex, 1);
  const afterForward = applyLayout(baseDoc, {
    type: "tab.move",
    id: "a",
    index: forward.targetOneBasedIndex,
  }).document;
  assert.deepEqual(
    afterForward.spaces[0]!.tabs.map((t) => t.id).filter((id) => !id.startsWith("settled")),
    ["b", "a", "c"],
  );

  // Move c -> before b
  const backward = computeReorderState(visibleSlots, 2, -120);
  assert.equal(backward.toIndex, 1);
  const afterBackward = applyLayout(baseDoc, {
    type: "tab.move",
    id: "c",
    index: backward.targetOneBasedIndex,
  }).document;
  assert.deepEqual(
    afterBackward.spaces[0]!.tabs.map((t) => t.id).filter((id) => !id.startsWith("settled")),
    ["a", "c", "b"],
  );
});

test("applyOptimisticOrder reorders cleanly and falls back safely when items change", () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepEqual(
    applyOptimisticOrder(items, (x) => x.id, ["b", "c", "a"]).map((x) => x.id),
    ["b", "c", "a"],
  );
  // Stale optimistic list with different length or unknown id falls back to source order.
  assert.deepEqual(
    applyOptimisticOrder(items, (x) => x.id, ["b", "a"]).map((x) => x.id),
    ["a", "b", "c"],
  );
  assert.deepEqual(
    applyOptimisticOrder(items, (x) => x.id, ["b", "x", "a"]).map((x) => x.id),
    ["a", "b", "c"],
  );
});
