import * as React from "react";
import { children, isContainer, dropZone, type LayoutNode } from "../layout/index.ts";
import { Workspace } from "../model/workspace.ts";

function containsPane(node: LayoutNode, paneId: string): boolean {
  if (!isContainer(node)) return node.id === paneId;
  for (const c of children(node)) {
    if (!c.hidden && containsPane(c, paneId)) return true;
  }
  return false;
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
}: {
  node: LayoutNode;
  w: Workspace;
  tab: string;
  machine: string;
  leaf: (n: LayoutNode, hiddenByZoom: boolean) => React.ReactNode;
  zoomedPane: string | null;
  activePane?: string;
  hiddenByZoom?: boolean;
}) {
  const [over, O] = React.useState("");
  const el = React.useRef<HTMLDivElement>(null);
  const vertical = n.type === "column";
  const s = n.size;
  const isZoomActive = !!zoomedPane;
  if (n.hidden) return null;
  if (!isContainer(n)) {
    const isHidden = hiddenByZoom || (isZoomActive && n.id !== zoomedPane);
    const isZoomTarget = isZoomActive && n.id === zoomedPane;
    const style: React.CSSProperties = isHidden
      ? { display: "none" }
      : {
          flex: isZoomTarget
            ? "1 1 0"
            : s?.px !== undefined
              ? `0 0 ${s.px}px`
              : `${s?.weight ?? 1} 1 0`,
        };
    return (
      <section
        data-hd-node={isHidden ? undefined : n.id}
        data-active={activePane === n.id ? "true" : undefined}
        data-zoom-hidden={isHidden ? "true" : undefined}
        className={`hd-node hd-leaf${over ? " hd-drop-" + over : ""}`}
        style={style}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("herdr/pane")) return;
          e.preventDefault();
          const z = dropZone(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
          O(z ?? "center");
        }}
        onDragLeave={() => O("")}
        onDrop={(e) => {
          const pane = e.dataTransfer.getData("herdr/pane");
          if (!pane) return;
          e.preventDefault();
          O("");
          const edge = dropZone(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
          if (isZoomActive || edge === undefined || pane === n.id) return;
          void w
            .commit({ type: "pane.drag", pane, target: n.id, edge }, machine)
            .catch((e) => w.report(e));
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
          : s?.px !== undefined
            ? `0 0 ${s.px}px`
            : `${s?.weight ?? 1} 1 0`,
        flexDirection: vertical ? "column" : "row",
      };
  let list = children(n).filter((c) => !c.hidden);
  if (n.type === "stack")
    list = list.filter((c) => c === (list.find((x) => x.id === n.active) ?? list[0]));
  return (
    <div
      ref={el}
      data-hd-node={branchHidden ? undefined : n.id}
      data-zoom-hidden={branchHidden ? "true" : undefined}
      className="hd-node hd-split"
      style={style}
    >
      {list.map((c, i) => (
        <React.Fragment key={c.id || i}>
          {i > 0 && n.resizable !== false && !isZoomActive && (
            <div
              tabIndex={0}
              role="separator"
              aria-label={`Resize ${list[i - 1].id} / ${c.id}`}
              aria-orientation={vertical ? "horizontal" : "vertical"}
              className={"hd-divider " + (vertical ? "hd-horizontal" : "")}
              onPointerDown={(e) => {
                const divider = e.currentTarget;
                const prevEl = divider.previousElementSibling as HTMLElement | null;
                const nextEl = divider.nextElementSibling as HTMLElement | null;
                if (!prevEl || !nextEl) return;
                e.preventDefault();
                divider.setPointerCapture(e.pointerId);
                const startPos = vertical ? e.clientY : e.clientX;
                const aRect = prevEl.getBoundingClientRect();
                const bRect = nextEl.getBoundingClientRect();
                const firstPx = vertical ? aRect.height : aRect.width;
                const secondPx = vertical ? bRect.height : bRect.width;
                const total = firstPx + secondPx;
                const origPrevFlex = prevEl.style.flex;
                const origNextFlex = nextEl.style.flex;
                const prevId = list[i - 1].id;
                const nextId = c.id;
                let latestDelta = 0;
                let dragFrame = 0;
                const applyPreview = () => {
                  dragFrame = 0;
                  if (total > 48) {
                    const nextFirst = Math.max(24, Math.min(total - 24, firstPx + latestDelta));
                    prevEl.style.flex = `0 0 ${nextFirst}px`;
                    nextEl.style.flex = `0 0 ${total - nextFirst}px`;
                  }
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
                  window.removeEventListener("pointermove", onMove);
                  window.removeEventListener("pointerup", onUp);
                  window.removeEventListener("pointercancel", onCancel);
                };
                const restore = () => {
                  prevEl.style.flex = origPrevFlex;
                  nextEl.style.flex = origNextFlex;
                };
                const onCancel = () => {
                  cleanup();
                  restore();
                };
                const onUp = (ev: PointerEvent) => {
                  cleanup();
                  const delta = (vertical ? ev.clientY : ev.clientX) - startPos;
                  restore();
                  if (Math.abs(delta) < 1) return;
                  void w
                    .commit(
                      {
                        type: "pane.resize",
                        tab,
                        container: n.id,
                        first: prevId,
                        second: nextId,
                        firstPx,
                        secondPx,
                        deltaPx: delta,
                      },
                      machine,
                    )
                    .catch((err) => w.report(err));
                };
                window.addEventListener("pointermove", onMove);
                window.addEventListener("pointerup", onUp);
                window.addEventListener("pointercancel", onCancel);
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
          />
        </React.Fragment>
      ))}
    </div>
  );
});
