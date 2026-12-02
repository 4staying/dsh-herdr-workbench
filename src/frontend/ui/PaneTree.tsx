import * as React from "react";
import { children, isContainer, type LayoutNode } from "../layout/index.ts";
import {
  clearActivePaneDrag,
  computeResizePreview,
  dropZoneToEdge,
  getActivePaneDrag,
  resolvePaneDropTarget,
  type ActivePaneDrag,
  type DropZoneVisual,
} from "../model/pane-drag.ts";
import { Workspace } from "../model/workspace.ts";

function containsPane(node: LayoutNode, paneId: string): boolean {
  if (!isContainer(node)) return node.id === paneId;
  for (const c of children(node)) {
    if (!c.hidden && containsPane(c, paneId)) return true;
  }
  return false;
}

interface ActiveResizePreview {
  token: number;
  active: boolean;
  baseNode: LayoutNode;
  firstId: string;
  secondId: string;
  firstFlex: string;
  secondFlex: string;
}

function parseTransferredDrag(
  dataTransfer: DataTransfer,
  fallbackTab: string,
  fallbackMachine: string,
): ActivePaneDrag | null {
  const active = getActivePaneDrag();
  if (active) return active;
  const rawJson = dataTransfer.getData("application/x-herdr-pane");
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as Partial<ActivePaneDrag>;
      if (
        typeof parsed.paneId === "string" &&
        typeof parsed.tabId === "string" &&
        typeof parsed.machine === "string"
      ) {
        return { paneId: parsed.paneId, tabId: parsed.tabId, machine: parsed.machine };
      }
    } catch {}
  }
  const paneId = dataTransfer.getData("herdr/pane");
  if (paneId) return { paneId, tabId: fallbackTab, machine: fallbackMachine };
  return null;
}

function setDocumentResizing(axis: "col" | "row" | null) {
  if (typeof document === "undefined") return;
  if (axis) document.documentElement.dataset.hdResizing = axis;
  else delete document.documentElement.dataset.hdResizing;
}

export const NodeView = React.memo(function NodeView({
  node: n,
  w,
  tab,
  machine,
  leaf,
  zoomedPane,
  activePane,
  hiddenByZoom = false,
  flexOverride,
}: {
  node: LayoutNode;
  w: Workspace;
  tab: string;
  machine: string;
  leaf: (n: LayoutNode, hiddenByZoom: boolean) => React.ReactNode;
  zoomedPane: string | null;
  activePane?: string;
  hiddenByZoom?: boolean;
  flexOverride?: string;
}) {
  const [over, setOver] = React.useState<DropZoneVisual | "">("");
  const [resizingIndex, setResizingIndex] = React.useState<number | null>(null);
  const [, bumpPreview] = React.useReducer((x: number) => x + 1, 0);
  const previewRef = React.useRef<ActiveResizePreview | null>(null);
  const previewTokenRef = React.useRef(0);
  const activeCleanupRef = React.useRef<(() => void) | null>(null);
  const el = React.useRef<HTMLDivElement>(null);
  const vertical = n.type === "column";
  const s = n.size;
  const isZoomActive = !!zoomedPane;

  // Clear any settled pending preview once the committed layout node arrives.
  if (previewRef.current && !previewRef.current.active && previewRef.current.baseNode !== n) {
    previewRef.current = null;
  }

  // Ensure drag highlights clear even if the user cancels with Escape or drops outside.
  React.useEffect(() => {
    if (!over) return;
    const clear = () => {
      setOver("");
      clearActivePaneDrag();
    };
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
    };
  }, [over]);

  // Ensure active divider pointer listeners and cursor lock clean up on unmount.
  React.useEffect(() => {
    return () => {
      activeCleanupRef.current?.();
      activeCleanupRef.current = null;
    };
  }, []);

  if (n.hidden) return null;
  if (!isContainer(n)) {
    const isHidden = hiddenByZoom || (isZoomActive && n.id !== zoomedPane);
    const isZoomTarget = isZoomActive && n.id === zoomedPane;
    const style: React.CSSProperties = isHidden
      ? { display: "none" }
      : {
          flex: isZoomTarget
            ? "1 1 0"
            : (flexOverride ?? (s?.px !== undefined ? `0 0 ${s.px}px` : `${s?.weight ?? 1} 1 0`)),
        };
    const targetInfo: ActivePaneDrag = { paneId: n.id, tabId: tab, machine };
    return (
      <section
        data-hd-node={isHidden ? undefined : n.id}
        data-active={activePane === n.id ? "true" : undefined}
        data-zoom-hidden={isHidden ? "true" : undefined}
        className={`hd-node hd-leaf${over ? " hd-drop-" + over : ""}`}
        style={style}
        onDragOver={(e) => {
          const active = getActivePaneDrag();
          const hasMime =
            e.dataTransfer.types.includes("herdr/pane") ||
            e.dataTransfer.types.includes("application/x-herdr-pane");
          if (!active && !hasMime) return;
          const dragged = active ?? { paneId: "__external__", tabId: tab, machine };
          const zone = resolvePaneDropTarget(
            dragged,
            targetInfo,
            e.currentTarget.getBoundingClientRect(),
            e.clientX,
            e.clientY,
            isZoomActive,
          );
          if (!zone) {
            if (over) setOver("");
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "move";
          if (over !== zone) setOver(zone);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          if (over) setOver("");
        }}
        onDrop={(e) => {
          const dragged = parseTransferredDrag(e.dataTransfer, tab, machine);
          if (!dragged) return;
          const zone = resolvePaneDropTarget(
            dragged,
            targetInfo,
            e.currentTarget.getBoundingClientRect(),
            e.clientX,
            e.clientY,
            isZoomActive,
          );
          setOver("");
          clearActivePaneDrag();
          if (!zone) return;
          e.preventDefault();
          e.stopPropagation();
          void w
            .commit(
              {
                type: "pane.drag",
                pane: dragged.paneId,
                target: n.id,
                edge: dropZoneToEdge(zone),
              },
              machine,
            )
            .catch((err) => w.report(err));
        }}
      >
        {leaf(n, isHidden)}
      </section>
    );
  }

  const branchHidden = hiddenByZoom || (isZoomActive && !containsPane(n, zoomedPane!));
  const style: React.CSSProperties = branchHidden
    ? { display: "none" }
    : {
        flex: isZoomActive
          ? "1 1 0"
          : (flexOverride ?? (s?.px !== undefined ? `0 0 ${s.px}px` : `${s?.weight ?? 1} 1 0`)),
        flexDirection: vertical ? "column" : "row",
      };
  let list = children(n).filter((c) => !c.hidden);
  if (n.type === "stack")
    list = list.filter((c) => c === (list.find((x) => x.id === n.active) ?? list[0]));

  const activePreview = previewRef.current;

  const commitDividerResize = (
    firstNode: LayoutNode,
    secondNode: LayoutNode,
    firstPx: number,
    secondPx: number,
    deltaPx: number,
    keepPreviewToken?: number,
  ) => {
    const computed = computeResizePreview({
      first: firstNode,
      second: secondNode,
      firstPx,
      secondPx,
      deltaPx,
    });
    if (!computed || Math.abs(computed.clampedDeltaPx) < 0.5) {
      if (keepPreviewToken !== undefined && previewRef.current?.token === keepPreviewToken) {
        previewRef.current = null;
        bumpPreview();
      }
      return;
    }
    const token = keepPreviewToken ?? ++previewTokenRef.current;
    previewRef.current = {
      token,
      active: false,
      baseNode: n,
      firstId: firstNode.id,
      secondId: secondNode.id,
      firstFlex: computed.firstFlex,
      secondFlex: computed.secondFlex,
    };
    bumpPreview();
    void w
      .commit(
        {
          type: "pane.resize",
          tab,
          container: n.id,
          first: firstNode.id,
          second: secondNode.id,
          firstPx,
          secondPx,
          deltaPx: computed.clampedDeltaPx,
        },
        machine,
      )
      .catch((err) => {
        w.report(err);
      })
      .finally(() => {
        if (previewRef.current?.token === token) {
          previewRef.current = null;
          bumpPreview();
        }
      });
  };

  return (
    <div
      ref={el}
      data-hd-node={branchHidden ? undefined : n.id}
      data-zoom-hidden={branchHidden ? "true" : undefined}
      className="hd-node hd-split"
      style={style}
    >
      {list.map((c, i) => {
        const childFlexOverride =
          activePreview && !isZoomActive
            ? c.id === activePreview.firstId
              ? activePreview.firstFlex
              : c.id === activePreview.secondId
                ? activePreview.secondFlex
                : undefined
            : undefined;
        const prevNode = i > 0 ? list[i - 1]! : null;
        return (
          <React.Fragment key={c.id || i}>
            {i > 0 && prevNode && n.resizable !== false && !isZoomActive && (
              <div
                tabIndex={0}
                role="separator"
                aria-label={`Resize ${prevNode.id} / ${c.id}`}
                aria-orientation={vertical ? "horizontal" : "vertical"}
                data-resizing={resizingIndex === i ? "true" : undefined}
                className={"hd-divider " + (vertical ? "hd-horizontal" : "")}
                onDoubleClick={(e) => {
                  const divider = e.currentTarget;
                  const prevEl = divider.previousElementSibling as HTMLElement | null;
                  const nextEl = divider.nextElementSibling as HTMLElement | null;
                  if (!prevEl || !nextEl) return;
                  const aRect = prevEl.getBoundingClientRect();
                  const bRect = nextEl.getBoundingClientRect();
                  const firstPx = vertical ? aRect.height : aRect.width;
                  const secondPx = vertical ? bRect.height : bRect.width;
                  const targetFirst = (firstPx + secondPx) / 2;
                  commitDividerResize(prevNode, c, firstPx, secondPx, targetFirst - firstPx);
                }}
                onKeyDown={(e) => {
                  const step = e.shiftKey ? 80 : 32;
                  let delta = 0;
                  if (!vertical && e.key === "ArrowLeft") delta = -step;
                  else if (!vertical && e.key === "ArrowRight") delta = step;
                  else if (vertical && e.key === "ArrowUp") delta = -step;
                  else if (vertical && e.key === "ArrowDown") delta = step;
                  if (!delta) return;
                  e.preventDefault();
                  const divider = e.currentTarget;
                  const prevEl = divider.previousElementSibling as HTMLElement | null;
                  const nextEl = divider.nextElementSibling as HTMLElement | null;
                  if (!prevEl || !nextEl) return;
                  const aRect = prevEl.getBoundingClientRect();
                  const bRect = nextEl.getBoundingClientRect();
                  const firstPx = vertical ? aRect.height : aRect.width;
                  const secondPx = vertical ? bRect.height : bRect.width;
                  commitDividerResize(prevNode, c, firstPx, secondPx, delta);
                }}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  const divider = e.currentTarget;
                  const prevEl = divider.previousElementSibling as HTMLElement | null;
                  const nextEl = divider.nextElementSibling as HTMLElement | null;
                  if (!prevEl || !nextEl) return;
                  e.preventDefault();
                  try {
                    divider.setPointerCapture(e.pointerId);
                  } catch {}
                  const startPos = vertical ? e.clientY : e.clientX;
                  const aRect = prevEl.getBoundingClientRect();
                  const bRect = nextEl.getBoundingClientRect();
                  const firstPx = vertical ? aRect.height : aRect.width;
                  const secondPx = vertical ? bRect.height : bRect.width;
                  const origPrevFlex = prevEl.style.flex;
                  const origNextFlex = nextEl.style.flex;
                  const token = ++previewTokenRef.current;
                  let latestDelta = 0;
                  let dragFrame = 0;
                  let settled = false;

                  setResizingIndex(i);
                  setDocumentResizing(vertical ? "row" : "col");

                  const applyPreview = () => {
                    dragFrame = 0;
                    const res = computeResizePreview({
                      first: prevNode,
                      second: c,
                      firstPx,
                      secondPx,
                      deltaPx: latestDelta,
                    });
                    if (!res) return;
                    previewRef.current = {
                      token,
                      active: true,
                      baseNode: n,
                      firstId: prevNode.id,
                      secondId: c.id,
                      firstFlex: res.firstFlex,
                      secondFlex: res.secondFlex,
                    };
                    prevEl.style.flex = res.firstFlex;
                    nextEl.style.flex = res.secondFlex;
                  };

                  const onMove = (ev: PointerEvent) => {
                    latestDelta = (vertical ? ev.clientY : ev.clientX) - startPos;
                    if (!dragFrame) dragFrame = requestAnimationFrame(applyPreview);
                  };

                  const cleanup = () => {
                    if (dragFrame) {
                      cancelAnimationFrame(dragFrame);
                      dragFrame = 0;
                    }
                    try {
                      if (divider.hasPointerCapture(e.pointerId)) {
                        divider.releasePointerCapture(e.pointerId);
                      }
                    } catch {}
                    window.removeEventListener("pointermove", onMove);
                    window.removeEventListener("pointerup", onUp);
                    window.removeEventListener("pointercancel", onCancel);
                    divider.removeEventListener("lostpointercapture", onLostCapture);
                    setDocumentResizing(null);
                    setResizingIndex((cur) => (cur === i ? null : cur));
                    if (activeCleanupRef.current === cleanup) activeCleanupRef.current = null;
                  };

                  const restore = () => {
                    const hadPreview = previewRef.current?.token === token;
                    if (hadPreview) {
                      previewRef.current = null;
                    }
                    prevEl.style.flex = origPrevFlex;
                    nextEl.style.flex = origNextFlex;
                    if (hadPreview) bumpPreview();
                  };

                  const onCancel = () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    restore();
                  };

                  const onLostCapture = () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    if (Math.abs(latestDelta) >= 1) {
                      commitDividerResize(prevNode, c, firstPx, secondPx, latestDelta, token);
                    } else {
                      restore();
                    }
                  };

                  const onUp = (ev: PointerEvent) => {
                    if (settled) return;
                    settled = true;
                    const delta = (vertical ? ev.clientY : ev.clientX) - startPos;
                    latestDelta = delta;
                    if (dragFrame) {
                      cancelAnimationFrame(dragFrame);
                      dragFrame = 0;
                    }
                    cleanup();
                    if (Math.abs(delta) < 1) {
                      restore();
                      return;
                    }
                    // Apply final preview immediately and keep it active until commit settles (zero snap-back!).
                    const finalRes = computeResizePreview({
                      first: prevNode,
                      second: c,
                      firstPx,
                      secondPx,
                      deltaPx: delta,
                    });
                    if (!finalRes || Math.abs(finalRes.clampedDeltaPx) < 0.5) {
                      restore();
                      return;
                    }
                    prevEl.style.flex = finalRes.firstFlex;
                    nextEl.style.flex = finalRes.secondFlex;
                    commitDividerResize(prevNode, c, firstPx, secondPx, delta, token);
                  };

                  activeCleanupRef.current?.();
                  activeCleanupRef.current = cleanup;
                  window.addEventListener("pointermove", onMove);
                  window.addEventListener("pointerup", onUp);
                  window.addEventListener("pointercancel", onCancel);
                  divider.addEventListener("lostpointercapture", onLostCapture);
                }}
              />
            )}
            <NodeView
              node={c}
              w={w}
              tab={tab}
              machine={machine}
              leaf={leaf}
              zoomedPane={zoomedPane}
              activePane={activePane}
              hiddenByZoom={branchHidden}
              flexOverride={childFlexOverride}
            />
          </React.Fragment>
        );
      })}
    </div>
  );
});
