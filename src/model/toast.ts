/** Agent attention toasts: bounded, deduplicated per terminal and short-lived.
 * Pure so the queue can be tested without a browser. */
export interface Toast {
  id: string;
  address: string;
  kind: string;
  at: number;
}
export const TOAST_MAX = 4;
export const TOAST_TTL_MS = 8000;

/** Add or refresh one toast. Repeating the same terminal+kind replaces the
 * older row instead of stacking duplicates; the newest is last. */
export function enqueueToast(items: readonly Toast[], toast: Toast, max = TOAST_MAX): Toast[] {
  const rest = items.filter((t) => !(t.address === toast.address && t.kind === toast.kind));
  return [...rest, toast].slice(-Math.max(1, max));
}
/** Drop rows older than the TTL; `at` is the enqueue time. */
export function pruneToasts(items: readonly Toast[], now: number, ttl = TOAST_TTL_MS): Toast[] {
  return items.filter((t) => now >= t.at && now - t.at < ttl);
}
export function dismissToast(items: readonly Toast[], id: string): Toast[] {
  return items.filter((t) => t.id !== id);
}
