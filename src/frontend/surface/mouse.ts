import type { Terminal } from "@xterm/xterm";

interface MousePosition {
  col: number;
  row: number;
  x: number;
  y: number;
}

/** Track both zero-based cells and CSS pixels. The stage can include padding
 * and a scrollbar, and its bounding rectangle can be scaled by host zoom. */
export function pointerPosition(
  term: Terminal,
  screen: HTMLElement,
  clientX: number,
  clientY: number,
): MousePosition {
  const r = screen.getBoundingClientRect();
  const x = (clientX - r.left) / Math.max(1, r.width);
  const y = (clientY - r.top) / Math.max(1, r.height);
  const index = (fraction: number, count: number) =>
    Math.max(0, Math.min(count - 1, Math.floor(fraction * count)));
  return {
    col: index(x, term.cols),
    row: index(y, term.rows),
    x: index(x, screen.clientWidth),
    y: index(y, screen.clientHeight),
  };
}

/** Use the same xterm 6 encoder as native mouse events. VT200 goes through
 * onBinary, SGR and SGR_PIXELS through onData. Never switch protocols if a
 * column exceeds VT200's range. xterm mutates each event to one-based cells. */
export function reportWheel(term: Terminal, lines: number, pos: MousePosition) {
  type MouseService = {
    triggerMouseEvent(
      event: MousePosition & {
        button: 4;
        action: 0 | 1;
        ctrl: boolean;
        alt: boolean;
        shift: boolean;
      },
    ): boolean;
  };
  const mouse = (term as unknown as { _core?: { coreMouseService?: MouseService } })._core
    ?.coreMouseService;
  for (let i = 0; i < Math.abs(lines); i++) {
    mouse?.triggerMouseEvent?.({
      ...pos,
      button: 4,
      action: lines < 0 ? 0 : 1,
      ctrl: false,
      alt: false,
      shift: false,
    });
  }
}
