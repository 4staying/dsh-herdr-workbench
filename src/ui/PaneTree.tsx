import * as React from "react";
import { children, isContainer, dropZone, type LayoutNode } from "../layout/index.ts";
import { Workspace } from "../model/workspace.ts";
export function NodeView({
  node: n,
  w,
  tab,
  leaf,
  zoom,
  activePane,
}: {
  node: LayoutNode;
  w: Workspace;
  tab: string;
  leaf: (n: LayoutNode) => React.ReactNode;
  zoom: boolean;
  activePane?: string;
}) {
  const [over, O] = React.useState(""),
    [position, P] = React.useState<number | null>(null);
  const el = React.useRef<HTMLDivElement>(null);
  const vertical = n.type === "column";
  const s = n.size;
  const style: React.CSSProperties = {
    flex:
      zoom && !isContainer(n)
        ? "1 1 0"
        : s?.px !== undefined
          ? `0 0 ${s.px}px`
          : `${s?.weight ?? 1} 1 0`,
  };
  // Containers choose their axis; a pane leaf is always a column (header over
  // the terminal). Setting the axis on every node made the leaf a row.
  if (isContainer(n)) style.flexDirection = vertical ? "column" : "row";
  if (n.hidden) return null;
  if (!isContainer(n))
    return (
      <section
        data-hd-node={n.id}
        data-active={activePane === n.id ? "true" : undefined}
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
          if (zoom || edge === undefined || pane === n.id) return;
          void w.commit({ type: "pane.drag", pane, target: n.id, edge }).catch((e) => w.report(e));
        }}
      >
        {leaf(n)}
      </section>
    );
  let list = children(n).filter((c) => !c.hidden);
  if (n.type === "stack")
    list = list.filter((c) => c === (list.find((x) => x.id === n.active) ?? list[0]));
  return (
    <div ref={el} data-hd-node={n.id} className="hd-node hd-split" style={style}>
      {list.map((c, i) => (
        <React.Fragment key={c.id || i}>
          {i > 0 && n.resizable !== false && (
            <div
              tabIndex={0}
              role="separator"
              aria-label={`Resize ${list[i - 1].id} / ${c.id}`}
              aria-orientation={vertical ? "horizontal" : "vertical"}
              className={"hd-divider " + (vertical ? "hd-horizontal" : "")}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                P(vertical ? e.clientY : e.clientX);
              }}
              onPointerCancel={() => P(null)}
              onPointerUp={(e) => {
                if (position === null) return;
                const delta = (vertical ? e.clientY : e.clientX) - position;
                P(null);
                if (Math.abs(delta) < 1) return;
                const prevEl = e.currentTarget.previousElementSibling,
                  nextEl = e.currentTarget.nextElementSibling;
                if (!prevEl || !nextEl) return;
                const a = prevEl.getBoundingClientRect(),
                  b = nextEl.getBoundingClientRect();
                void w
                  .commit({
                    type: "pane.resize",
                    tab,
                    container: n.id,
                    first: list[i - 1].id,
                    second: c.id,
                    firstPx: vertical ? a.height : a.width,
                    secondPx: vertical ? b.height : b.width,
                    deltaPx: delta,
                  })
                  .catch((e) => w.report(e));
              }}
            />
          )}
          <NodeView node={c} {...{ w, tab, leaf, zoom, activePane }} />
        </React.Fragment>
      ))}
    </div>
  );
}
