export interface ReorderSlot {
  id: string;
  /** 0-based index in the underlying full layout array (e.g. space.tabs or doc.spaces). */
  realIndex: number;
  /** Leading edge along the reorder axis (left for horizontal tabs, top for vertical spaces). */
  start: number;
  /** Trailing edge along the reorder axis (right for horizontal tabs, bottom for vertical spaces). */
  end: number;
}

export interface ReorderCalculation {
  fromIndex: number;
  toIndex: number;
  clampedDelta: number;
  shifts: Map<string, number>;
  /** 1-based target index suitable for `tab.move` / `space.move` (`reorder()`). */
  targetOneBasedIndex: number;
  moved: boolean;
}

/**
 * Pure geometry for Chrome/VS Code-style live gliding reorder of variable-sized items
 * (horizontal tab strips or vertical space lists).
 */
export function computeReorderState(
  slots: readonly ReorderSlot[],
  fromIndex: number,
  rawDelta: number,
): ReorderCalculation {
  const shifts = new Map<string, number>();
  const n = slots.length;
  if (n <= 1 || fromIndex < 0 || fromIndex >= n || !Number.isFinite(rawDelta)) {
    const fallbackReal = slots[fromIndex]?.realIndex ?? 0;
    return {
      fromIndex,
      toIndex: fromIndex,
      clampedDelta: 0,
      shifts,
      targetOneBasedIndex: fallbackReal + 1,
      moved: false,
    };
  }

  const drag = slots[fromIndex]!;
  const dragSize = Math.max(0, drag.end - drag.start);
  const first = slots[0]!;
  const last = slots[n - 1]!;

  // Clamp travel neatly within the strip bounds.
  const minDelta = first.start - drag.start;
  const maxDelta = last.end - drag.end;
  const clampedDelta = Math.max(minDelta, Math.min(maxDelta, rawDelta));

  // Measure the stride (size + inter-item gap) so shifted siblings open the exact footprint.
  const dragStride =
    fromIndex + 1 < n
      ? Math.max(dragSize, slots[fromIndex + 1]!.start - drag.start)
      : fromIndex > 0
        ? Math.max(dragSize, drag.end - slots[fromIndex - 1]!.end)
        : dragSize;

  const dragLeading = drag.start + clampedDelta;
  const dragTrailing = drag.end + clampedDelta;
  let toIndex = fromIndex;
  if (clampedDelta > 0) {
    for (let j = fromIndex + 1; j < n; j++) {
      const s = slots[j]!;
      const mid = (s.start + s.end) / 2;
      if (dragTrailing > mid) toIndex = j;
      else break;
    }
  } else if (clampedDelta < 0) {
    for (let j = fromIndex - 1; j >= 0; j--) {
      const s = slots[j]!;
      const mid = (s.start + s.end) / 2;
      if (dragLeading < mid) toIndex = j;
      else break;
    }
  }

  for (let j = 0; j < n; j++) {
    const id = slots[j]!.id;
    if (j === fromIndex) {
      shifts.set(id, clampedDelta);
    } else if (toIndex > fromIndex && j > fromIndex && j <= toIndex) {
      shifts.set(id, -dragStride);
    } else if (toIndex < fromIndex && j >= toIndex && j < fromIndex) {
      shifts.set(id, dragStride);
    }
  }

  return {
    fromIndex,
    toIndex,
    clampedDelta,
    shifts,
    targetOneBasedIndex: slots[toIndex]!.realIndex + 1,
    moved: toIndex !== fromIndex,
  };
}

/**
 * Reorder a display list optimistically so items stay settled in their new slot
 * while the async `tab.move` / `space.move` commit round-trips (zero snap-back).
 */
export function applyOptimisticOrder<T>(
  items: readonly T[],
  getId: (item: T) => string,
  orderedIds: readonly string[] | null | undefined,
): T[] {
  if (!orderedIds || orderedIds.length !== items.length) return [...items];
  const byId = new Map(items.map((item) => [getId(item), item]));
  const result: T[] = [];
  for (const id of orderedIds) {
    const found = byId.get(id);
    if (!found) return [...items];
    result.push(found);
  }
  return result;
}
