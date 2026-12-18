import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FileCode,
  Maximize,
  Minus,
  Plus,
  UnfoldVertical,
} from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { easeInOut, easeOut, fromTrackpad, lerpVB, type VB, zoomVB } from "../lib/camera";
import { type FileRow, fileRows, STEP } from "../lib/expand";
import { highlightHunk, type LineTokens, langFor } from "../lib/highlight";
import { type Box, boundsOf, type PlacedArrow, type PlacedBlock, plain } from "../lib/layout";
import { refsOf, refsTarget, useHunkIndex } from "../lib/linking";
import { Inline } from "../lib/md";
import { MAP_W, startResize } from "../lib/panes";
import { type HunkIndex, rowsForRef } from "../lib/refs";
import { storage } from "../lib/storage";
import { tip } from "../lib/tips";
import { useFileLines } from "../lib/useFileLines";
import { useApp } from "../store";
import type { Block, Ref, Scene } from "../types";
import { useUI } from "../ui";
import { ic } from "./icons";
import { arrowId, colorLit, MapCanvas, useViewLayout } from "./MapCanvas";

const reduceMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The map: a view of the change in the guide pane's place. j/k (or ←/→) walk its scenes with an animated camera,
 *  h/l step through the lit blocks' lines in the diff, and hovering a block peeks at every range it cites. */
export function MapPane({ onWidth }: { onWidth?: (w: number) => void }) {
  return (
    <div className="guide-wrap">
      <MapBody />
      {onWidth && (
        <div
          className="resizer right"
          onDoubleClick={() => {
            onWidth(MAP_W);
            storage.set("rv-map-w", MAP_W);
          }}
          onMouseDown={(e) => {
            const left = e.currentTarget.parentElement?.getBoundingClientRect().left ?? 0;
            startResize(e, (x) => x - left, onWidth, "rv-map-w");
          }}
        />
      )}
    </div>
  );
}

interface Stop extends Scene {
  overview?: boolean;
}

function MapBody() {
  const guide = useApp((s) => s.guide);
  const idx = useHunkIndex();
  const views = guide?.views ?? [];
  const [vi, setVi] = useState(0);
  const view = views[Math.min(vi, views.length - 1)];
  const [layout, measure] = useViewLayout(view, idx);
  // The first stop frames the whole view; the agent's scenes follow.
  const stops: Stop[] = useMemo(
    () =>
      view
        ? [
            {
              title: view.title,
              text: vi === 0 ? (guide?.tldr ?? "") : "",
              blocks: view.blocks.map((b) => b.id),
              overview: true,
            },
            ...view.scenes,
          ]
        : [],
    [view, vi, guide?.tldr],
  );
  const [at, setAt] = useState(0);
  const stop = stops[Math.min(at, stops.length - 1)];
  const [on, setOn] = useState<string | null>(null);
  /** A legend color the pointer is on, which lights its blocks. */
  const [color, setColor] = useState<string | null>(null);
  const [peek, setPeek] = useState<{
    id: string;
    label: string;
    refs: Ref[];
    x: number;
    y: number;
    below: boolean;
    max: number;
  } | null>(null);
  // The peek lingers a moment after the pointer leaves its block, so the pointer can cross the gap onto it.
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hold = () => clearTimeout(closing.current);
  useEffect(() => () => clearTimeout(closing.current), []);
  const hl = useRef<{ targets: { keys: string[]; files: string[] }[]; i: number | null }>({ targets: [], i: null });

  const pane = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const vb = useRef<VB | null>(null);
  /** Where the camera is easing to, while it moves; wheel zooms add to it so fast notches stay smooth. */
  const goal = useRef<VB | null>(null);
  /** Whether the reader has panned or zoomed since the camera last framed the stop. */
  const moved = useRef(false);
  const raf = useRef(0);

  const setVB = useCallback((v: VB) => {
    vb.current = v;
    svg.current?.setAttribute("viewBox", v.join(" "));
  }, []);
  const halt = useCallback(() => {
    cancelAnimationFrame(raf.current);
    goal.current = null;
  }, []);
  /** The viewBox that shows `box` in the part of the pane the scene card doesn't cover. */
  const frame = useCallback((box: Box): VB | null => {
    const p = pane.current;
    if (!p?.clientWidth) return null;
    const W = p.clientWidth;
    const H = p.clientHeight;
    const left = 20;
    const right = 60;
    const top = 56;
    const bottom = (card.current?.offsetHeight ?? 0) + 32;
    const aw = Math.max(40, W - left - right);
    const ah = Math.max(40, H - top - bottom);
    const s = Math.min(aw / box.w, ah / box.h, 1.1);
    return [box.x - left / s - (aw / s - box.w) / 2, box.y - top / s - (ah / s - box.h) / 2, W / s, H / s];
  }, []);
  /** Ease the camera to `to` over `ms`, or jump there when there's nowhere to ease from. */
  const camera = useCallback(
    (to: VB | null, ms = 650, ease = easeInOut) => {
      if (!to) return;
      halt();
      const from = vb.current;
      if (!ms || !from || reduceMotion()) return setVB(to);
      goal.current = to;
      const t0 = performance.now();
      const tick = (now: number) => {
        const t = Math.min(1, (now - t0) / ms);
        setVB(lerpVB(from, to, ease(t)));
        if (t < 1) raf.current = requestAnimationFrame(tick);
        else goal.current = null;
      };
      raf.current = requestAnimationFrame(tick);
    },
    [setVB, halt],
  );
  const stopBox = useCallback(
    (s: Stop | undefined) =>
      layout
        ? boundsOf(
            layout.blocks.filter((b) => !s || s.blocks.includes(b.id)),
            28,
          )
        : null,
    [layout],
  );
  const frameStop = useCallback(
    (ms?: number) => {
      const b = stopBox(stop);
      if (!b) return;
      moved.current = false;
      camera(frame(b), ms);
    },
    [stop, stopBox, camera, frame],
  );
  const frameNow = useRef(frameStop);
  frameNow.current = frameStop;

  // A view opens on the scene for the step pinned in the steps, if it has one, else on its overview.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the view changes.
  useEffect(() => {
    const step = useUI.getState().pinStep;
    const i = step == null ? 0 : stops.findIndex((s) => !s.overview && s.step === step);
    setAt(Math.max(0, i));
    setOn(null);
    if (i > 0) pin(refsOfBlocks(stops[i].blocks));
  }, [view]);
  // Leaving the map on a step's scene pins that step for the steps view.
  const here = useRef({ stop, idx });
  here.current = { stop, idx };
  useEffect(
    () => () => {
      const { stop: last, idx: hunks } = here.current;
      const step = last?.step;
      const g = useApp.getState().guide;
      if (step == null || !g?.steps.some((s) => s.id === step)) return;
      const t = refsTarget(refsOf(g, step), hunks);
      useUI.setState({ pinStep: step, pinSub: null, pinRows: new Set(t.keys), refAt: null });
    },
    [],
  );
  // Frame the stop, easing from wherever the camera is; the first paint just lands there.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-frame only when the stop changes.
  useLayoutEffect(() => {
    frameStop(vb.current ? undefined : 0);
  }, [stop, layout]);
  // When the pane resizes (the diff opens beside it, or a splitter drags), keep what's on screen where it is,
  // then ease to a fresh framing of the stop unless the reader has moved the camera themselves.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the pane mounts with the first layout.
  useEffect(() => {
    const p = pane.current;
    if (!p || typeof ResizeObserver === "undefined") return;
    let size = [p.clientWidth, p.clientHeight];
    let later = 0;
    const ro = new ResizeObserver(() => {
      const [w, h] = [p.clientWidth, p.clientHeight];
      const v = vb.current;
      if (!w || !h || (w === size[0] && h === size[1])) return;
      if (v && size[0] && size[1]) {
        halt();
        setVB([v[0], v[1], (v[2] * w) / size[0], (v[3] * h) / size[1]]);
      }
      size = [w, h];
      clearTimeout(later);
      if (!moved.current) later = window.setTimeout(() => frameNow.current(vb.current ? 450 : 0), 120);
    });
    ro.observe(p);
    return () => {
      ro.disconnect();
      clearTimeout(later);
    };
  }, [halt, setVB, !layout]);

  const refsOfBlocks = useCallback(
    (ids: string[]): Ref[] => {
      const out: Ref[] = [];
      for (const b of view?.blocks ?? [])
        if (ids.includes(b.id)) for (const r of b.refs) if (!out.includes(r)) out.push(r);
      return out;
    },
    [view],
  );
  /** Pin lines in the diff, and let h/l walk them one ref at a time. */
  const pin = useCallback(
    (refs: Ref[]) => {
      const t = refsTarget(refs, idx);
      hl.current = { targets: refs.map((r) => refsTarget([r], idx)).filter((x) => x.keys.length), i: null };
      if (t.keys.length) useUI.getState().focus(t.keys, t.files, null, null, true);
      else useUI.getState().clearPin();
    },
    [idx],
  );
  const go = useCallback(
    (i: number) => {
      const n = Math.max(0, Math.min(stops.length - 1, i));
      if (n === at) return;
      setAt(n);
      setOn(null);
      setPeek(null);
      if (stops[n].overview) {
        hl.current = { targets: [], i: null };
        useUI.getState().clearPin();
      } else pin(refsOfBlocks(stops[n].blocks));
    },
    [at, stops, pin, refsOfBlocks],
  );
  // Clicking a box opens the diff beside the map at its lines.
  const pick = (b: Block) => {
    setPeek(null);
    setOn(b.id);
    if (b.refs.length) useUI.getState().openDiff(true);
    pin(b.refs);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (/input|textarea|select/i.test((document.activeElement as HTMLElement)?.tagName ?? "")) return;
      if (e.key === "Escape") {
        setOn(null);
        useUI.getState().clearPin();
      } else if (e.key === "j" || e.key === "ArrowRight") go(at + 1);
      else if (e.key === "k" || e.key === "ArrowLeft") go(at - 1);
      else if (e.key === "h" || e.key === "l") {
        const { targets, i } = hl.current;
        if (!targets.length) return;
        const n = Math.max(
          0,
          Math.min(targets.length - 1, (i ?? (e.key === "l" ? -1 : targets.length)) + (e.key === "l" ? 1 : -1)),
        );
        if (n === i) return;
        hl.current.i = n;
        useUI.getState().showRef(n, targets[n].keys, targets[n].files);
      } else return;
      e.preventDefault();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [go, at]);

  // A mouse wheel zooms about the pointer, a trackpad pinch zooms (it arrives as a wheel event with ctrlKey), and
  // two fingers on a trackpad pan. Dragging anywhere pans.
  const trackpad = useRef({ on: false, t: 0 });
  useEffect(() => {
    const p = pane.current;
    if (!p) return;
    const onWheel = (e: WheelEvent) => {
      const v = vb.current;
      if (!v || (e.target as Element).closest(".map-peek")) return;
      e.preventDefault();
      setPeek(null);
      moved.current = true;
      // A gesture keeps the device it started with, so a trackpad's momentum never turns into zooming.
      const g = trackpad.current;
      const now = performance.now();
      g.on = (now - g.t < 300 && g.on) || fromTrackpad(e as WheelEvent & { wheelDeltaY?: number });
      g.t = now;
      const r = p.getBoundingClientRect();
      const fx = (e.clientX - r.left) / r.width;
      const fy = (e.clientY - r.top) / r.height;
      // A pinch is a ctrl-wheel with small pixel deltas, whatever the device check says; ctrl + a mouse wheel
      // notch is far bigger and eases like any other notch below.
      if (e.ctrlKey && e.deltaMode === 0 && Math.abs(e.deltaY) < 50) {
        halt();
        return setVB(zoomVB(v, Math.exp(e.deltaY * 0.01), fx, fy, ...zoomRange()));
      }
      if (g.on && !e.metaKey) {
        halt();
        return setVB([v[0] + (e.deltaX * v[2]) / r.width, v[1] + (e.deltaY * v[3]) / r.height, v[2], v[3]]);
      }
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * r.height : e.deltaY;
      zoomBy(Math.exp(Math.max(-250, Math.min(250, dy)) * 0.0018), fx, fy, 200);
    };
    // Safari reports a pinch as gesture events instead of ctrl-wheels.
    let scale = 1;
    const onGesture = (e: Event) => {
      const ge = e as Event & { scale: number; clientX: number; clientY: number };
      const v = vb.current;
      e.preventDefault();
      if (e.type === "gesturestart") scale = 1;
      if (!v || !ge.scale) return;
      halt();
      moved.current = true;
      const r = p.getBoundingClientRect();
      setVB(
        zoomVB(v, scale / ge.scale, (ge.clientX - r.left) / r.width, (ge.clientY - r.top) / r.height, ...zoomRange()),
      );
      scale = ge.scale;
    };
    p.addEventListener("wheel", onWheel, { passive: false });
    for (const t of ["gesturestart", "gesturechange"]) p.addEventListener(t, onGesture, { passive: false });
    return () => {
      p.removeEventListener("wheel", onWheel);
      for (const t of ["gesturestart", "gesturechange"]) p.removeEventListener(t, onGesture);
    };
  });
  /** How far the camera may zoom: from a tenth of the view's width (close) to four times it, or three pane-widths
   *  of a small view on a big screen (far). */
  const zoomRange = (): [number, number] => {
    const w = Math.max(layout?.width ?? 0, layout?.height ?? 0, 400);
    return [w / 10, Math.max(w * 4, (pane.current?.clientWidth ?? 0) * 3)];
  };
  /** Zoom by `k` about a point given as fractions of the pane, easing over `ms`. */
  const zoomBy = (k: number, fx = 0.5, fy = 0.5, ms = 260) => {
    const from = goal.current ?? vb.current;
    if (!from) return;
    moved.current = true;
    camera(zoomVB(from, k, fx, fy, ...zoomRange()), ms, easeOut);
  };
  const drag = useRef<{ x: number; y: number; v: VB; id: number; on: boolean } | null>(null);
  const dragged = useRef(false);
  const endDrag = () => {
    if (drag.current?.on) {
      dragged.current = true;
      setTimeout(() => {
        dragged.current = false;
      });
    }
    drag.current = null;
    document.body.classList.remove("map-panning");
  };

  /** Hovering a box, or an arrow that cites code, lights its lines in the diff and peeks at them. */
  const enterRefs = (id: string, label: string, refs: Ref[], el: SVGGElement) => {
    hold();
    const keys = refsTarget(refs, idx).keys;
    useUI.getState().setHover(keys);
    const p = pane.current?.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (!p || !refs.length) return setPeek(null);
    const below = r.bottom - p.top < p.height * 0.55;
    const y = below ? r.bottom - p.top + 10 : p.bottom - r.top + 10;
    setPeek({
      id,
      label,
      refs,
      x: Math.max(12, Math.min(r.left - p.left, p.width - 492)),
      y,
      below,
      max: Math.min(440, p.height - y - 12),
    });
  };
  const enter = (b: PlacedBlock, el: SVGGElement) => enterRefs(b.id, plain(b.label), b.refs, el);
  const enterArrow = (a: PlacedArrow, el: SVGGElement) =>
    enterRefs(arrowId(a), plain(a.label ?? `${a.from} → ${a.to}`), a.refs ?? [], el);
  const pickArrow = (a: PlacedArrow) => {
    setPeek(null);
    setOn(arrowId(a));
    useUI.getState().openDiff(true);
    pin(a.refs ?? []);
  };
  const close = () => {
    useUI.getState().setHover([]);
    setPeek(null);
  };
  const leave = () => {
    hold();
    closing.current = setTimeout(close, 250);
  };

  if (!view || !layout || !stop) return <aside className="guide map">{measure}</aside>;
  const lit = color ? colorLit(view, color) : stop.overview ? null : new Set(stop.blocks);
  const legend = Object.entries(view.legend ?? {});
  return (
    <aside
      className="guide map"
      ref={pane}
      onMouseDown={(e) => {
        // Pressing the map never starts a text selection; it still takes focus from an input, like a click would.
        if ((e.target as Element).closest(".map-float, .map-peek")) return;
        e.preventDefault();
        (document.activeElement as HTMLElement | null)?.blur?.();
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || (e.target as Element).closest(".map-float, .map-peek") || !vb.current) return;
        drag.current = { x: e.clientX, y: e.clientY, v: vb.current, id: e.pointerId, on: false };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        const p = pane.current;
        if (!d || !p) return;
        // A press on a box only becomes a drag once it moves a few pixels, so clicks still pick the box.
        if (!d.on) {
          if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return;
          d.on = true;
          halt();
          d.v = vb.current ?? d.v;
          d.x = e.clientX;
          d.y = e.clientY;
          moved.current = true;
          setPeek(null);
          document.body.classList.add("map-panning");
          p.setPointerCapture?.(d.id);
        }
        const r = p.getBoundingClientRect();
        setVB([
          d.v[0] - ((e.clientX - d.x) / r.width) * d.v[2],
          d.v[1] - ((e.clientY - d.y) / r.height) * d.v[3],
          d.v[2],
          d.v[3],
        ]);
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onClickCapture={(e) => {
        if (dragged.current) e.stopPropagation();
      }}
    >
      {measure}
      <MapCanvas
        ref={svg}
        layout={layout}
        idx={idx}
        lit={lit}
        on={on}
        hover={peek?.id ?? null}
        viewBox={vb.current?.join(" ")}
        onEnter={enter}
        onLeave={leave}
        onPick={pick}
        onArrowEnter={enterArrow}
        onArrowPick={pickArrow}
      />
      {legend.length > 0 && (
        <div className="map-float map-legend" onMouseLeave={() => setColor(null)}>
          {legend.map(([c, label]) => (
            <button type="button" key={c} className={`c-${c}`} onMouseEnter={() => setColor(c)}>
              <i />
              {label}
            </button>
          ))}
        </div>
      )}
      {views.length > 1 && (
        <div className="map-float map-tabs" role="tablist">
          {views.map((v, i) => (
            <button
              type="button"
              key={v.id}
              role="tab"
              aria-selected={v === view}
              className={v === view ? "on" : ""}
              onClick={() => setVi(i)}
            >
              {v.title}
            </button>
          ))}
        </div>
      )}
      <div className="map-float map-zoom">
        <button type="button" className="icon-btn sm" {...tip("Zoom in")} onClick={() => zoomBy(0.75)}>
          {ic(Plus, 15)}
        </button>
        <button type="button" className="icon-btn sm" {...tip("Zoom out")} onClick={() => zoomBy(1 / 0.75)}>
          {ic(Minus, 15)}
        </button>
        <button type="button" className="icon-btn sm" {...tip("Fit")} onClick={() => frameStop()}>
          {ic(Maximize, 15)}
        </button>
      </div>
      <div className="map-float map-card" ref={card}>
        {stops.length > 1 && (
          <div className="map-card-h">
            <span className="map-count">
              {at}/{stops.length - 1}
            </span>
            <span className="progress">
              <i style={{ width: `${(at / (stops.length - 1)) * 100}%` }} />
            </span>
            <span className="grow" />
            <button
              type="button"
              className="icon-btn sm"
              {...tip("Previous (k or ←)")}
              disabled={at === 0}
              onClick={() => go(at - 1)}
            >
              {ic(ChevronLeft, 15)}
            </button>
            <button
              type="button"
              className="icon-btn sm"
              {...tip("Next (j or →)")}
              disabled={at === stops.length - 1}
              onClick={() => go(at + 1)}
            >
              {ic(ChevronRight, 15)}
            </button>
          </div>
        )}
        <div className="map-card-b" key={`${vi}:${at}`}>
          <div className="map-card-t">
            {stop.step != null && <span className="dot">{stop.step}</span>}
            {stop.title}
          </div>
          {stop.text && (
            <p className="map-card-s">
              <Inline text={stop.text} />
            </p>
          )}
        </div>
      </div>
      {peek && (
        <div
          className="map-peek"
          style={
            {
              left: peek.x,
              "--peek-max": `${peek.max}px`,
              ...(peek.below ? { top: peek.y } : { bottom: peek.y }),
            } as unknown as CSSProperties
          }
          onMouseEnter={hold}
          onMouseLeave={leave}
        >
          <RefsPeek label={peek.label} refs={peek.refs} idx={idx} />
        </div>
      )}
    </aside>
  );
}

/** Every range a block or arrow cites, with its lines from the diff, like the go-to-definition peek. */
function RefsPeek({ label, refs, idx }: { label: string; refs: Ref[]; idx: HunkIndex }) {
  const tokens = useHunkTokens(refs, idx);
  return (
    <div className="peek" role="dialog" aria-label={label}>
      {refs.map((r, k) => (
        <RefPeek key={k} r={r} next={k > 0} idx={idx} tokens={tokens} />
      ))}
    </div>
  );
}

/** One cited range, with expanders that reveal the rest of its file above and below, like the diff's gaps. */
function RefPeek({
  r,
  next,
  idx,
  tokens,
}: {
  r: Ref;
  next: boolean;
  idx: HunkIndex;
  tokens: Map<string, Map<number, LineTokens>>;
}) {
  const h = idx.byId.get(r.hunk);
  const path = h?.file ?? "";
  const file = useApp((s) => s.files.find((f) => f.path === path));
  // An added or deleted file is all hunk, so its rows need no file text.
  const whole = file?.status === "deleted" || file?.status === "added";
  const text = useFileLines(path, langFor(path));
  const [more, setMore] = useState({ up: 0, down: 0 });

  // The whole file's diff once its text is in (a deleted file is all hunk), and where the cited lines sit in it.
  const all = useMemo(
    () => (file && (whole || text.file) ? fileRows(file.hunks, text.file?.lines ?? []) : null),
    [file, whole, text.file],
  );
  const cited = useMemo(() => {
    const rows = idx.rows.get(r.hunk) ?? [];
    const keep = new Set(rowsForRef(r, idx));
    return rows.flatMap((row, i) => (keep.has(row) && h ? [{ ...h.lines[i], hunk: h.id, i }] : []));
  }, [r, idx, h]);
  const at = useMemo(() => {
    if (!all || !cited.length) return null;
    const a = all.findIndex((x) => x.hunk === r.hunk && x.i === cited[0].i);
    const b = all.findIndex((x) => x.hunk === r.hunk && x.i === cited[cited.length - 1].i);
    return a < 0 || b < 0 ? null : { a, b };
  }, [all, cited, r.hunk]);

  const rows: FileRow[] = all && at ? all.slice(Math.max(0, at.a - more.up), at.b + more.down + 1) : cited;
  const above = all && at ? Math.max(0, at.a - more.up) : first(cited) > 1 ? null : 0;
  const below = all && at ? Math.max(0, all.length - 1 - at.b - more.down) : null;
  const nums = cited.map((l) => l.new ?? l.old).filter((n): n is number => n != null);
  // The file loads with the peek, so each expander can say how much it hides.
  const { request } = text;
  useEffect(() => {
    if (!whole) request();
  }, [whole, request]);
  const expand = (dir: "up" | "down", n: number) => setMore((m) => ({ ...m, [dir]: m[dir] + n }));
  /** Like the diff's gap rows: a chevron reveals 20 lines next to the range, the label the rest of the file. */
  const expander = (dir: "up" | "down", hidden: number | null) => {
    if (hidden === 0) return null;
    const label = hidden == null ? "" : `${hidden}${dir === "down" ? " more" : ""} line${hidden === 1 ? "" : "s"}`;
    return (
      <tr
        className={`hh gap${text.error ? " err" : ""}`}
        title={text.error ?? undefined}
        onClick={text.error ? undefined : () => expand(dir, Number.POSITIVE_INFINITY)}
      >
        <td className="no exp">
          {!text.error && (hidden == null || hidden > STEP) && (
            <button
              type="button"
              className="exp-btn"
              {...tip(`Show ${STEP} lines`)}
              onClick={(e) => {
                e.stopPropagation();
                expand(dir, STEP);
              }}
            >
              {ic(dir === "up" ? ChevronUp : ChevronDown, 15)}
            </button>
          )}
        </td>
        <td className="src">
          <button type="button" className="exp-all" disabled={!!text.error}>
            {ic(UnfoldVertical, 14)}
            {label}
          </button>
        </td>
      </tr>
    );
  };
  const paintRow = (row: FileRow) => {
    const t = row.hunk != null && row.i != null ? tokens.get(row.hunk)?.get(row.i) : undefined;
    return paint(t ?? (row.new != null ? text.file?.tokens[row.new - 1] : undefined), row.text);
  };

  return (
    <div>
      <div className={`peek-h${next ? " next" : ""}`}>
        {ic(FileCode, 14)}
        <span className="path" title={path}>
          <span className="dir">{path.slice(0, path.lastIndexOf("/") + 1)}</span>
          {path.slice(path.lastIndexOf("/") + 1)}
        </span>
        {nums.length > 0 && (
          <span className="ln">
            {Math.min(...nums)}
            {Math.max(...nums) !== Math.min(...nums) && `–${Math.max(...nums)}`}
          </span>
        )}
      </div>
      <div className="peek-b">
        <table>
          <tbody>
            {expander("up", above)}
            {rows.map((row, k) => (
              <tr key={`${row.old}:${row.new}:${k}`} className={row.type}>
                <td className="no">{row.new ?? row.old}</td>
                <td className="src">{paintRow(row)}</td>
              </tr>
            ))}
            {expander("down", below)}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** The first line a range shows, on either side; 1 or less means nothing sits above it. */
const first = (rows: FileRow[]) => {
  const r = rows[0];
  return r ? (r.new ?? r.old ?? 1) : 1;
};

/** Syntax tokens for each cited hunk, keyed by hunk id, filled in as they arrive. */
function useHunkTokens(refs: Ref[], idx: HunkIndex): Map<string, Map<number, LineTokens>> {
  const [tokens, setTokens] = useState(() => new Map<string, Map<number, LineTokens>>());
  useEffect(() => {
    let live = true;
    setTokens(new Map());
    for (const id of new Set(refs.map((r) => r.hunk))) {
      const h = idx.byId.get(id);
      const lang = h && langFor(h.file);
      if (!h || !lang) continue;
      highlightHunk(h, lang).then(
        (t) => live && setTokens((m) => new Map(m).set(id, t)),
        () => {},
      );
    }
    return () => {
      live = false;
    };
  }, [refs, idx]);
  return tokens;
}

function paint(tokens: LineTokens | undefined, text: string) {
  if (!tokens) return text || " ";
  return tokens.map((t, j) =>
    t.color ? (
      <span key={j} style={{ color: t.color }}>
        {t.content}
      </span>
    ) : (
      t.content
    ),
  );
}
