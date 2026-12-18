import dagre from "@dagrejs/dagre";
import type { Arrow, Block, View } from "../types";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface PlacedBlock extends Block, Box {}
export interface PlacedArrow extends Arrow {
  /** Its index in the view's arrows. */
  i: number;
  points: { x: number; y: number }[];
  labelPos?: { x: number; y: number };
}
export interface Layout {
  blocks: PlacedBlock[];
  arrows: PlacedArrow[];
  width: number;
  height: number;
}

export type Size = { w: number; h: number };

const BOX_H = 36;
const CHAR_W = 7.2; // 12.5px, about
const PAD = 28;
const BADGE = 26; // step number
const REGION_LABEL = 22; // room above a region's boxes for its name
const LINE_H = 18; // a line of a block's text

/** Markdown marks the reader doesn't see, for sizing and plain SVG text. */
export const plain = (md: string) => md.replace(/`|\*\*|__/g, "");
/** Whether a box shows its text: always on the map, never on the mini map. */
export const isRich = (b: Block, compact = false) => !compact && b.kind === "box" && !!b.text?.trim();
/** A rich box's width grows with how much it says. */
export function richWidth(b: Block) {
  const words = (b.text ?? "").split(/\s+/).filter(Boolean).length;
  return words <= 16 ? 220 : words <= 32 ? 260 : 300;
}
export const boxWidth = (b: Block) => Math.round(PAD + (b.step != null ? BADGE : 0) + plain(b.label).length * CHAR_W);

/** A box's size when it hasn't been measured (tests, or before the DOM has it). */
export function estimate(b: Block, compact = false): Size {
  if (!isRich(b, compact)) return { w: boxWidth(b), h: BOX_H };
  const w = richWidth(b);
  const perLine = Math.floor((w - 28) / 6.4);
  const lines = (b.text ?? "").split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(plain(l).length / perLine)), 0);
  return { w, h: 30 + 10 + lines * LINE_H + 22 };
}

export interface LayoutOptions {
  /** Measured box sizes by id; missing or empty ones are estimated. */
  sizes?: Map<string, Size>;
  /** Titles only, as on the mini map. */
  compact?: boolean;
}

/** Layered layout, top-to-bottom or left-to-right; regions are dagre clusters around their boxes. Coordinates are
 *  top-left for blocks, absolute for arrow points. */
export function layoutView(view: View, { sizes, compact = false }: LayoutOptions = {}): Layout {
  const g = new dagre.graphlib.Graph({ multigraph: true, compound: true });
  const right = view.direction === "right";
  const rich = view.blocks.some((b) => isRich(b, compact));
  g.setGraph({
    rankdir: right ? "LR" : "TB",
    nodesep: rich ? 36 : 28,
    ranksep: right ? 96 : rich ? 64 : 56,
    edgesep: 12,
    marginx: 16,
    marginy: 16 + REGION_LABEL,
  });
  g.setDefaultEdgeLabel(() => ({}));
  const regions = new Set(view.blocks.filter((b) => b.kind === "region").map((b) => b.id));
  for (const b of view.blocks) {
    if (b.kind === "region") g.setNode(b.id, { paddingTop: REGION_LABEL + 10, paddingBottom: 14, paddingX: 14 });
    else {
      const m = sizes?.get(b.id);
      const { w, h } = m?.w && m.h ? m : estimate(b, compact);
      g.setNode(b.id, { width: w, height: h });
    }
  }
  for (const b of view.blocks) if (b.parent && regions.has(b.parent)) g.setParent(b.id, b.parent);
  view.arrows.forEach((a, i) => {
    // dagre can't route edges to clusters; arrows to a region are drawn but don't shape the layout.
    if (a.from === a.to || regions.has(a.from) || regions.has(a.to)) return;
    g.setEdge(
      a.from,
      a.to,
      { width: a.label ? plain(a.label).length * 6.6 + 8 : 0, height: a.label ? 14 : 0, labelpos: "c" },
      String(i),
    );
  });
  // A region with no boxes would have no size.
  for (const r of regions) if (!g.children(r)?.length) g.setNode(r, { width: 120, height: BOX_H });
  dagre.layout(g);

  const blocks: PlacedBlock[] = view.blocks.map((b) => {
    const d = g.node(b.id);
    if (b.kind === "region" && g.children(b.id)?.length) {
      // dagre fits clusters tightly; make room for the region's name above its boxes.
      return {
        ...b,
        x: d.x - d.width / 2,
        y: d.y - d.height / 2 - REGION_LABEL,
        w: d.width,
        h: d.height + REGION_LABEL,
      };
    }
    return { ...b, x: d.x - d.width / 2, y: d.y - d.height / 2, w: d.width, h: d.height };
  });
  const at = new Map(blocks.map((b) => [b.id, b]));
  const arrows: PlacedArrow[] = [];
  view.arrows.forEach((a, i) => {
    const d = g.edge({ v: a.from, w: a.to, name: String(i) });
    if (d) {
      arrows.push({ ...a, i, points: d.points, labelPos: a.label && d.x != null ? { x: d.x, y: d.y } : undefined });
      return;
    }
    const s = at.get(a.from);
    const t = at.get(a.to);
    if (s && t && s !== t) arrows.push({ ...a, i, points: straight(s, t) });
  });
  const graph = g.graph();
  const grow = clearRegionLabels(blocks, arrows);
  return { blocks, arrows, width: graph.width ?? 0, height: (graph.height ?? 0) + grow };
}

/** dagre packs clusters as tight as their boxes, so a region's name, drawn above them, can run into whatever sits
 *  just above it. Push everything from that region's top down until it clears. Returns how far the view grew. */
function clearRegionLabels(blocks: PlacedBlock[], arrows: PlacedArrow[], gap = 12): number {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const inside = (b: PlacedBlock, r: PlacedBlock) => {
    for (let p = b.parent; p; p = byId.get(p)?.parent) if (p === r.id) return true;
    return false;
  };
  let grew = 0;
  for (const r of [...blocks].filter((b) => b.kind === "region").sort((a, b) => a.y - b.y)) {
    let need = 0;
    for (const o of blocks) {
      if (o === r || inside(o, r) || inside(r, o)) continue;
      if (o.x >= r.x + r.w || o.x + o.w <= r.x || o.y >= r.y) continue;
      need = Math.max(need, o.y + o.h + gap - r.y);
    }
    if (need <= 0) continue;
    const cut = r.y;
    for (const b of blocks) if (b.y >= cut) b.y += need;
    for (const a of arrows) {
      a.points = a.points.map((p) => (p.y >= cut ? { x: p.x, y: p.y + need } : p));
      if (a.labelPos && a.labelPos.y >= cut) a.labelPos = { x: a.labelPos.x, y: a.labelPos.y + need };
    }
    // A region beside it that the cut runs through keeps its boxes inside.
    for (const o of blocks) {
      if (o.kind !== "region" || o.y >= cut) continue;
      const kids = blocks.filter((b) => b.y >= cut && inside(b, o));
      if (kids.length) o.h = Math.max(o.h, Math.max(...kids.map((b) => b.y + b.h)) + 14 - o.y);
    }
    grew += need;
  }
  return grew;
}

/** A straight arrow between two boxes' edges, for arrows dagre didn't route. */
function straight(s: Box, t: Box) {
  const c = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  const a = c(s);
  const b = c(t);
  const clip = (from: { x: number; y: number }, to: { x: number; y: number }, box: Box) => {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const k = Math.min(Math.abs(box.w / 2 / (dx || 1e-9)), Math.abs(box.h / 2 / (dy || 1e-9)));
    return { x: from.x + dx * k, y: from.y + dy * k };
  };
  return [clip(a, b, s), clip(b, a, t)];
}

/** The box around some blocks, with a margin. */
export function boundsOf(blocks: Box[], margin = 0): Box {
  if (!blocks.length) return { x: 0, y: 0, w: 1, h: 1 };
  const x0 = Math.min(...blocks.map((b) => b.x));
  const y0 = Math.min(...blocks.map((b) => b.y));
  const x1 = Math.max(...blocks.map((b) => b.x + b.w));
  const y1 = Math.max(...blocks.map((b) => b.y + b.h));
  return { x: x0 - margin, y: y0 - margin, w: x1 - x0 + 2 * margin, h: y1 - y0 + 2 * margin };
}

/** Smooth path through dagre's control points. */
export function edgePath(points: { x: number; y: number }[]): string {
  if (!points.length) return "";
  if (points.length < 3)
    return `M${points[0].x},${points[0].y} L${points[points.length - 1].x},${points[points.length - 1].y}`;
  let d = `M${points[0].x},${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i],
      q = points[i + 1];
    const mx = (p.x + q.x) / 2,
      my = (p.y + q.y) / 2;
    d += ` Q${p.x},${p.y} ${i === points.length - 2 ? `${q.x},${q.y}` : `${mx},${my}`}`;
  }
  return d;
}
