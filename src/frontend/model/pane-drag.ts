import { dropZone, type Edge, type LayoutNode } from "../layout/index.ts";

export interface ActivePaneDrag {
  paneId: string;
  tabId: string;
  machine: string;
}

export type DropZoneVisual = Edge | "center";

let currentDrag: ActivePaneDrag | null = null;

export function setActivePaneDrag(drag: ActivePaneDrag | null): void {
  currentDrag = drag;
}

export function getActivePaneDrag(): ActivePaneDrag | null {
  return currentDrag;
}

export function clearActivePaneDrag(): void {
  currentDrag = null;
  if (typeof document !== "undefined") {
    for (const el of document.querySelectorAll<HTMLElement>(
      '.hd-pane-head[data-dragging="true"]',
    )) {
      delete el.dataset.dragging;
    }
  }
}

export interface ResizePreviewInput {
  first: LayoutNode;
  second: LayoutNode;
  firstPx: number;
  secondPx: number;
  deltaPx: number;
}

export interface ResizePreviewResult {
  clampedFirstPx: number;
  clampedSecondPx: number;
  clampedDeltaPx: number;
  firstFlex: string;
  secondFlex: string;
}

function nodeFlex(node: LayoutNode): string {
  const s = node.size;
  return s?.px !== undefined ? `0 0 ${s.px}px` : `${s?.weight ?? 1} 1 0`;
}

/**
 * Compute live preview flex styles for a divider drag using the exact same
 * weight/px invariants as `resizePair()` in layout/tree.ts.
 * Keeping `wA + wB === sum` prevents sibling panes in 3+ splits from shifting
 * and ensures zero snap-back when `pane.resize` commits.
 */
export function computeResizePreview(input: ResizePreviewInput): ResizePreviewResult | null {
  const { first, second, firstPx, secondPx, deltaPx } = input;
  if (![firstPx, secondPx, deltaPx].every(Number.isFinite) || firstPx < 0 || secondPx < 0) {
    return null;
  }
  const total = firstPx + secondPx;
  if (total <= 48) return null;

  const defaultMin = total >= 240 ? 96 : 24;
  const minA = typeof first.min === "number" ? Math.max(24, first.min) : defaultMin;
  const maxA = typeof first.max === "number" ? first.max : total - 24;
  const minB = typeof second.min === "number" ? Math.max(24, second.min) : defaultMin;
  const maxB = typeof second.max === "number" ? second.max : total - 24;

  const lower = Math.min(total - 24, Math.max(24, minA, total - maxB));
  const upper = Math.max(lower, Math.min(total - 24, maxA, total - minB));
  const clampedFirstPx = Math.max(lower, Math.min(upper, firstPx + deltaPx));
  const clampedSecondPx = total - clampedFirstPx;
  const clampedDeltaPx = clampedFirstPx - firstPx;

  let firstFlex = nodeFlex(first);
  let secondFlex = nodeFlex(second);
  if (first.size?.px != null) {
    firstFlex = `0 0 ${Math.round(clampedFirstPx)}px`;
  } else if (second.size?.px != null) {
    secondFlex = `0 0 ${Math.round(clampedSecondPx)}px`;
  } else {
    const rawSum = (first.size?.weight ?? 1) + (second.size?.weight ?? 1);
    const sum = rawSum > 0 ? rawSum : 2;
    const wA = (sum * clampedFirstPx) / total;
    const wB = (sum * clampedSecondPx) / total;
    firstFlex = `${wA} 1 0`;
    secondFlex = `${wB} 1 0`;
  }

  return {
    clampedFirstPx,
    clampedSecondPx,
    clampedDeltaPx,
    firstFlex,
    secondFlex,
  };
}

/**
 * Determine whether a pane drag can drop on `target` and which visual drop zone applies.
 * Rejects self-drops, zoomed tabs, and cross-tab/cross-machine drags before highlight/commit.
 */
export function resolvePaneDropTarget(
  dragged: ActivePaneDrag | null,
  target: ActivePaneDrag,
  rect: { x: number; y: number; width: number; height: number },
  clientX: number,
  clientY: number,
  isZoomActive: boolean,
): DropZoneVisual | null {
  if (isZoomActive || !dragged) return null;
  if (dragged.paneId === target.paneId) return null;
  if (dragged.tabId !== target.tabId || dragged.machine !== target.machine) return null;
  const zone = dropZone(rect, clientX, clientY);
  if (zone === undefined) return null;
  return zone ?? "center";
}

export function dropZoneToEdge(zone: DropZoneVisual): Edge | null {
  return zone === "center" ? null : zone;
}
