/** Reference counting for terminal viewers. Two panes (or a pane and a peek)
 * may show the same address; the agent counts as viewed until the last one
 * that is really on screen goes away. Pure and independent of React. */
export class ViewerCounter {
  private readonly counts = new Map<string, number>();
  /** @returns whether the set of viewed addresses changed, and its new value. */
  update(address: string, active: boolean): { changed: boolean; addresses: string[] } {
    const current = this.counts.get(address) ?? 0;
    let changed = false;
    if (active) {
      if (current === 0) changed = true;
      this.counts.set(address, current + 1);
    } else if (current > 1) {
      this.counts.set(address, current - 1);
    } else if (current === 1) {
      this.counts.delete(address);
      changed = true;
    }
    return { changed, addresses: this.addresses };
  }
  get addresses(): string[] {
    return [...this.counts.keys()];
  }
  count(address: string): number {
    return this.counts.get(address) ?? 0;
  }
  reset(): void {
    this.counts.clear();
  }
}
