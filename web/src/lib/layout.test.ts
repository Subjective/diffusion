import type { View } from "../types";
import { boundsOf, boxWidth, edgePath, layoutView } from "./layout";

const view: View = {
  id: 1,
  title: "Overview",
  layout: "flow",
  blocks: [
    { id: "session", label: "session.ts", kind: "region", refs: [] },
    { id: "start", label: "start()", kind: "box", parent: "session", step: 1, refs: [] },
    { id: "sched", label: "scheduleRefresh()", kind: "box", parent: "session", step: 2, refs: [] },
    { id: "refresh", label: "refresh()", kind: "box", parent: "session", step: 2, refs: [] },
    { id: "end", label: "end()", kind: "box", refs: [] },
  ],
  arrows: [
    { from: "start", to: "sched", label: null, kind: "call" },
    { from: "sched", to: "refresh", label: "timer", kind: "event" },
    { from: "refresh", to: "end", label: "err", kind: "error" },
    { from: "end", to: "session", label: null, kind: "data" },
  ],
  scenes: [],
};

test("layout ranks boxes top-to-bottom, wraps regions around their boxes, and routes arrows", () => {
  const l = layoutView(view);
  const at = Object.fromEntries(l.blocks.map((b) => [b.id, b]));
  expect(at.start.y).toBeLessThan(at.sched.y);
  expect(at.sched.y).toBeLessThan(at.refresh.y);
  expect(at.refresh.y).toBeLessThan(at.end.y);
  for (const id of ["start", "sched", "refresh"]) {
    const b = at[id];
    const r = at.session;
    expect(b.x >= r.x && b.y >= r.y + 20 && b.x + b.w <= r.x + r.w && b.y + b.h <= r.y + r.h).toBe(true);
  }
  expect(at.end.y).toBeGreaterThanOrEqual(at.session.y + at.session.h);
  expect(l.arrows).toHaveLength(4); // the arrow to a region is drawn straight
  expect(l.arrows.every((a) => a.points.length >= 2)).toBe(true);
  expect(l.arrows.find((a) => a.label === "err")!.labelPos).toBeDefined();
  expect(at.sched.w).toBe(boxWidth(view.blocks[2]));
  expect(boundsOf(l.blocks).w).toBeLessThanOrEqual(l.width);
});

test("edge path", () => {
  expect(
    edgePath([
      { x: 0, y: 0 },
      { x: 0, y: 10 },
    ]),
  ).toBe("M0,0 L0,10");
  expect(
    edgePath([
      { x: 0, y: 0 },
      { x: 5, y: 5 },
      { x: 10, y: 10 },
    ]),
  ).toMatch(/^M0,0 Q5,5 10,10$/);
});

test("rich boxes take their measured size, estimate without one, and `right` runs the flow across", () => {
  const rich: View = {
    ...view,
    direction: "right",
    blocks: view.blocks.map((b) =>
      b.id === "start" ? { ...b, text: "Arms the **timer**.\n- once\n- per session" } : b,
    ),
  };
  const sizes = new Map([["start", { w: 240, h: 90 }]]);
  const at = Object.fromEntries(layoutView(rich, { sizes }).blocks.map((b) => [b.id, b]));
  expect([at.start.w, at.start.h]).toEqual([240, 90]);
  expect(at.start.x).toBeLessThan(at.sched.x);
  const est = Object.fromEntries(layoutView(rich).blocks.map((b) => [b.id, b]));
  expect(est.start.h).toBeGreaterThan(36);
  const compact = Object.fromEntries(layoutView(rich, { compact: true }).blocks.map((b) => [b.id, b]));
  expect(compact.start.h).toBe(36);
});

test("a region's name never runs into what sits above it", () => {
  const v: View = {
    id: 1,
    title: "Stacked",
    layout: "flow",
    direction: "right",
    blocks: [
      { id: "app", label: "app", kind: "region", refs: [] },
      { id: "tests", label: "tests", kind: "region", refs: [] },
      ...["a", "b", "c"].map((id) => ({ id, label: `${id}()`, kind: "box" as const, parent: "app", refs: [] })),
      { id: "t", label: "t()", kind: "box", parent: "tests", refs: [] },
    ],
    arrows: [
      { from: "a", to: "b", kind: "call" },
      { from: "a", to: "c", kind: "call" },
    ],
    scenes: [],
  };
  const l = layoutView(v);
  const regions = l.blocks.filter((b) => b.kind === "region");
  const [r, s] = regions;
  const apart = r.x >= s.x + s.w || s.x >= r.x + r.w || r.y >= s.y + s.h || s.y >= r.y + r.h;
  expect(apart).toBe(true);
  for (const b of l.blocks.filter((b) => b.kind === "box")) {
    const p = l.blocks.find((x) => x.id === b.parent)!;
    expect(b.y >= p.y + 20 && b.y + b.h <= p.y + p.h).toBe(true);
  }
});
