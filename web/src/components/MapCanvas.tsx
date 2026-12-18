import { forwardRef, type ReactNode, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  edgePath,
  isRich,
  type Layout,
  layoutView,
  type PlacedArrow,
  type PlacedBlock,
  plain,
  richWidth,
  type Size,
} from "../lib/layout";
import { Inline, Note } from "../lib/md";
import { type HunkIndex, rowsForRef } from "../lib/refs";
import type { Block, View } from "../types";

export type Change = "added" | "removed" | "changed" | "context";

/** What a block's refs did, from the diff: never written by the agent. No refs means unchanged context. */
export function changeOf(b: Block, idx: HunkIndex): Change {
  const types = new Set(b.refs.flatMap((r) => rowsForRef(r, idx)).map((r) => r.type));
  if (!types.size) return "context";
  types.delete("ctx");
  if (types.size === 1 && types.has("add")) return "added";
  if (types.size === 1 && types.has("del")) return "removed";
  return "changed";
}

/** Lines a block's refs add and delete. */
function countsOf(b: Block, idx: HunkIndex) {
  const rows = new Set(b.refs.flatMap((r) => rowsForRef(r, idx)));
  let add = 0;
  let del = 0;
  for (const r of rows) {
    if (r.type === "add") add++;
    else if (r.type === "del") del++;
  }
  return { add, del };
}

/** A box's face: step number and title, then (on the map) its text and the lines it changes. Rendered once off
 *  screen to measure, then inside the SVG at that size. */
function Node({ b, compact, idx }: { b: Block; compact: boolean; idx: HunkIndex }) {
  const rich = isRich(b, compact);
  const n = rich ? countsOf(b, idx) : null;
  return (
    <div
      className={`m-node${rich ? " rich" : ""}${b.color ? ` c-${b.color}` : ""}`}
      style={rich ? { width: richWidth(b) } : undefined}
    >
      <div className="m-node-h">
        {b.step != null && <span className="num">{b.step}</span>}
        <span className="m-title">
          <Inline text={b.label} />
        </span>
      </div>
      {rich && (
        <div className="m-node-b">
          <Note text={b.text ?? ""} />
        </div>
      )}
      {n && (n.add > 0 || n.del > 0) && (
        <div className="m-node-f">
          {n.add > 0 && <span className="a">+{n.add}</span>}
          {n.del > 0 && <span className="d">−{n.del}</span>}
        </div>
      )}
    </div>
  );
}

/** Lays a view out with its boxes at the size the browser draws them. Returns the layout (null until measured)
 *  and an invisible element to render beside the canvas, which holds the boxes being measured. */
export function useViewLayout(view: View | undefined, idx: HunkIndex, compact = false): [Layout | null, ReactNode] {
  const ref = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState<{ view: View; compact: boolean; at: Map<string, Size> } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!view || !el) return;
    const at = new Map<string, Size>();
    for (const n of el.querySelectorAll<HTMLElement>("[data-id]"))
      at.set(n.dataset.id ?? "", { w: Math.ceil(n.offsetWidth), h: Math.ceil(n.offsetHeight) });
    setSizes({ view, compact, at });
  }, [view, compact]);
  const layout = useMemo(
    () =>
      view && sizes?.view === view && sizes.compact === compact ? layoutView(view, { sizes: sizes.at, compact }) : null,
    [view, sizes, compact],
  );
  const measure = view ? (
    <div className="map-measure" ref={ref} aria-hidden>
      {view.blocks
        .filter((b) => b.kind === "box")
        .map((b) => (
          <div key={b.id} data-id={b.id}>
            <Node b={b} compact={compact} idx={idx} />
          </div>
        ))}
    </div>
  ) : null;
  return [layout, measure];
}

/** Lights the blocks of one legend color. */
export const colorLit = (view: View, color: string) =>
  new Set(view.blocks.filter((b) => b.color === color).map((b) => b.id));

export const arrowId = (a: PlacedArrow) => `arrow:${a.i}`;

export interface MapCanvasProps {
  layout: Layout;
  idx: HunkIndex;
  /** Titles only, as on the mini map. */
  compact?: boolean;
  /** Blocks the current scene lights; the rest dim. Null lights everything. */
  lit?: Set<string> | null;
  /** The block (or `arrow:i`) whose lines are pinned in the diff. */
  on?: string | null;
  hover?: string | null;
  className?: string;
  viewBox?: string;
  onEnter?: (b: PlacedBlock, el: SVGGElement) => void;
  onLeave?: () => void;
  onPick?: (b: PlacedBlock) => void;
  /** Arrows that cite code can be hovered and picked like boxes. */
  onArrowEnter?: (a: PlacedArrow, el: SVGGElement) => void;
  onArrowPick?: (a: PlacedArrow) => void;
}

/** A view drawn as SVG: regions, arrows, then boxes with their step number and what changed. */
export const MapCanvas = forwardRef<SVGSVGElement, MapCanvasProps>(function MapCanvas(
  {
    layout,
    idx,
    compact = false,
    lit = null,
    on = null,
    hover = null,
    className = "",
    viewBox,
    onEnter,
    onLeave,
    onPick,
    onArrowEnter,
    onArrowPick,
  },
  ref,
) {
  const uid = useId().replace(/:/g, "");
  const isLit = (id: string) => !lit || lit.has(id);
  const marker = (k: string) => (
    <marker
      key={k}
      id={`m${k}${uid}`}
      viewBox="0 0 10 10"
      refX="9"
      refY="5"
      markerWidth="6"
      markerHeight="6"
      orient="auto-start-reverse"
    >
      <path className={`mk ${k}`} d="M0 1 L9 5 L0 9z" />
    </marker>
  );
  const cls = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");
  return (
    <svg
      ref={ref}
      className={`map-svg${lit ? " dim" : ""} ${className}`}
      viewBox={viewBox ?? `0 0 ${Math.max(layout.width, 1)} ${Math.max(layout.height, 1)}`}
      preserveAspectRatio="xMidYMid meet"
    >
      <defs>
        {["call", "data", "event", "error"].map(marker)}
        <marker
          id={`mon${uid}`}
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path className="mk on" d="M0 1 L9 5 L0 9z" />
        </marker>
      </defs>
      {layout.blocks
        .filter((b) => b.kind === "region")
        .map((b) => (
          <g key={b.id} className={cls("m-region", b.color && `c-${b.color}`, isLit(b.id) && "lit")} data-id={b.id}>
            <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={14} />
            <text x={b.x + 14} y={b.y + 20}>
              {plain(b.label)}
            </text>
          </g>
        ))}
      {layout.arrows.map((a) => {
        const id = arrowId(a);
        const linked = !compact && !!a.refs?.length && !!onArrowEnter;
        const hot = linked && (on === id || hover === id);
        const code = !!a.label?.includes("`");
        return (
          <g
            key={a.i}
            className={cls("m-arrow", a.kind, isLit(a.from) && isLit(a.to) && "lit", linked && "linked", hot && "hot")}
            data-id={id}
            onMouseEnter={linked ? (e) => onArrowEnter?.(a, e.currentTarget) : undefined}
            onMouseLeave={linked ? () => onLeave?.() : undefined}
            onClick={linked ? () => onArrowPick?.(a) : undefined}
          >
            <path d={edgePath(a.points)} markerEnd={`url(#m${hot ? "on" : a.kind}${uid})`} />
            {linked && <path className="hit" d={edgePath(a.points)} />}
            {a.label && a.labelPos && (
              <rect
                className="lbg"
                x={a.labelPos.x - (plain(a.label).length * 6.6 + 8) / 2}
                y={a.labelPos.y - 7}
                width={plain(a.label).length * 6.6 + 8}
                height={14}
                rx={3}
              />
            )}
            {a.label && a.labelPos && (
              <text className={code ? "code" : undefined} x={a.labelPos.x} y={a.labelPos.y + 4} textAnchor="middle">
                {plain(a.label)}
              </text>
            )}
          </g>
        );
      })}
      {layout.blocks
        .filter((b) => b.kind === "box")
        .map((b) => {
          const change = changeOf(b, idx);
          const rich = isRich(b, compact);
          return (
            <g
              key={b.id}
              className={cls("m-box", change, isLit(b.id) && "lit", on === b.id && "on", hover === b.id && "hover")}
              data-id={b.id}
              onMouseEnter={(e) => onEnter?.(b, e.currentTarget)}
              onMouseLeave={() => onLeave?.()}
              onClick={() => onPick?.(b)}
            >
              <title>{plain(b.label)}</title>
              <foreignObject x={b.x} y={b.y} width={b.w} height={b.h}>
                <Node b={b} compact={compact} idx={idx} />
              </foreignObject>
              {!rich && (change === "added" || change === "changed" || change === "removed") && (
                <g className={`chg ${change}`}>
                  <circle cx={b.x + b.w} cy={b.y} r={7.5} />
                  <text x={b.x + b.w} y={b.y + (change === "changed" ? 2.4 : 3.5)}>
                    {change === "added" ? "+" : change === "removed" ? "−" : "●"}
                  </text>
                </g>
              )}
            </g>
          );
        })}
    </svg>
  );
});
