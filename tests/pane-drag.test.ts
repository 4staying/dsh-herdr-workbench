import { test } from "vitest";
import assert from "node:assert/strict";
import {
  applyLayout,
  newTab,
  terminalPane,
  type LayoutDocument,
} from "../src/frontend/layout/index.ts";
import {
  clearActivePaneDrag,
  computeResizePreview,
  dropZoneToEdge,
  getActivePaneDrag,
  resolvePaneDropTarget,
  setActivePaneDrag,
} from "../src/frontend/model/pane-drag.ts";

test("computeResizePreview matches resizePair weight math exactly and preserves sibling weight sum", () => {
  const first = { ...terminalPane("p1", "t1"), size: { weight: 0.5 } };
  const second = { ...terminalPane("p2", "t2"), size: { weight: 0.5 } };
  const preview = computeResizePreview({
    first,
    second,
    firstPx: 400,
    secondPx: 400,
    deltaPx: 120,
  });
  assert.ok(preview);
  assert.equal(preview.clampedFirstPx, 520);
  assert.equal(preview.clampedSecondPx, 280);
  assert.equal(preview.clampedDeltaPx, 120);
  assert.equal(preview.firstFlex, "0.65 1 0");
  assert.equal(preview.secondFlex, "0.35 1 0");

  // Verify exact parity with layout/tree.ts resizePair() so there is zero snap-back on commit!
  const doc: LayoutDocument = {
    spaces: [
      {
        id: "s1",
        name: "",
        folder: "",
        tabs: [
          {
            id: "tab1",
            name: "",
            root: { id: "tab1", type: "row", children: [first, second, terminalPane("p3", "t3")] },
          },
        ],
      },
    ],
  };
  const committed = applyLayout(doc, {
    type: "pane.resize",
    tab: "tab1",
    container: "tab1",
    first: "p1",
    second: "p2",
    firstPx: 400,
    secondPx: 400,
    deltaPx: preview.clampedDeltaPx,
  }).document;
  const kids = committed.spaces[0]!.tabs[0]!.root.children!;
  assert.equal(`${kids[0]!.size?.weight} 1 0`, preview.firstFlex);
  assert.equal(`${kids[1]!.size?.weight} 1 0`, preview.secondFlex);
  // 3rd sibling stays untouched and total weight sum of first+second stays invariant (1.0).
  assert.equal(kids[2]!.size, undefined);
  assert.equal((kids[0]!.size?.weight ?? 0) + (kids[1]!.size?.weight ?? 0), 1);
});

test("computeResizePreview clamps extreme drags cleanly and honors px-sized nodes and min/max", () => {
  const a = { ...terminalPane("a", "t1"), size: { weight: 1 } };
  const b = { ...terminalPane("b", "t2"), size: { weight: 1 } };
  // Large container (>= 240px) enforces 96px usable minimum so terminals are never crushed to 24px.
  const crushed = computeResizePreview({
    first: a,
    second: b,
    firstPx: 300,
    secondPx: 300,
    deltaPx: -290,
  });
  assert.ok(crushed);
  assert.equal(crushed.clampedFirstPx, 96);
  assert.equal(crushed.clampedSecondPx, 504);

  // Explicit px-sized sibling updates px cleanly.
  const fixed = { ...terminalPane("a", "t1"), size: { px: 220 } };
  const flex = terminalPane("b", "t2");
  const pxRes = computeResizePreview({
    first: fixed,
    second: flex,
    firstPx: 220,
    secondPx: 580,
    deltaPx: 80,
  });
  assert.ok(pxRes);
  assert.equal(pxRes.firstFlex, "0 0 300px");
  assert.equal(pxRes.secondFlex, "1 1 0");
});

test("resolvePaneDropTarget rejects self-drop, zoomed tabs, and cross-tab/machine drags; resolves all 5 zones", () => {
  const rect = { x: 100, y: 50, width: 400, height: 300 };
  const target = { paneId: "p2", tabId: "t1", machine: "" };
  const source = { paneId: "p1", tabId: "t1", machine: "" };

  // Self-drop is rejected (no false drop highlight).
  assert.equal(resolvePaneDropTarget(target, target, rect, 200, 150, false), null);
  // Cross-tab & cross-machine drags are rejected.
  assert.equal(
    resolvePaneDropTarget(
      { paneId: "p1", tabId: "t2", machine: "" },
      target,
      rect,
      200,
      150,
      false,
    ),
    null,
  );
  assert.equal(
    resolvePaneDropTarget(
      { paneId: "p1", tabId: "t1", machine: "dev" },
      target,
      rect,
      200,
      150,
      false,
    ),
    null,
  );
  // Zoomed tab rejects drop.
  assert.equal(resolvePaneDropTarget(source, target, rect, 200, 150, true), null);

  // Directional drop zones map accurately.
  assert.equal(resolvePaneDropTarget(source, target, rect, 120, 200, false), "left");
  assert.equal(resolvePaneDropTarget(source, target, rect, 480, 200, false), "right");
  assert.equal(resolvePaneDropTarget(source, target, rect, 300, 65, false), "top");
  assert.equal(resolvePaneDropTarget(source, target, rect, 300, 335, false), "bottom");
  assert.equal(resolvePaneDropTarget(source, target, rect, 300, 200, false), "center");

  assert.equal(dropZoneToEdge("left"), "left");
  assert.equal(dropZoneToEdge("center"), null);

  // Active drag state round-trips and clears cleanly.
  setActivePaneDrag(source);
  assert.deepEqual(getActivePaneDrag(), source);
  clearActivePaneDrag();
  assert.equal(getActivePaneDrag(), null);

  // Sanity: newTab still produces a row container for immediate left-right splits.
  assert.equal(newTab("t1", terminalPane("p1", "a")).root.type, "row");
});
