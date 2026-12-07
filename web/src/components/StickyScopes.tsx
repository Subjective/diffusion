// The functions and classes the top of the diff is in, pinned under the file header while their bodies scroll by.
// Lives inside the scroller as a zero-height sticky layer, so it moves with the scroll on the compositor and only
// re-renders when the pinned scopes change.
import { memo, type RefObject, useEffect, useRef, useState } from "react";
import { fetchScopes } from "../api";
import { highlightLines, type LineTokens, langFor } from "../lib/highlight";
import { type FileScopes, pinned, type Scope, type Side } from "../lib/scopes";
import { useApp } from "../store";
import { useUI } from "../ui";

const ROW = 20; // px, a diff line
const MAX = 4; // scopes pinned at once

interface Loaded {
  scopes: FileScopes;
  tokens: Map<Scope, LineTokens>;
}
const cache = new Map<string, Promise<Loaded>>();
const done = new Map<string, Loaded>();

function load(url: string, path: string, oldPath: string | null, onLoad: () => void): Loaded | null {
  const k = `${url}\n${path}`;
  const have = done.get(k);
  if (have) return have;
  if (!cache.has(k)) {
    const p = fetchScopes(url, path, oldPath).then(async (scopes) => {
      const tokens = new Map<Scope, LineTokens>();
      const lang = langFor(path);
      for (const side of ["new", "old"] as const) {
        const list = scopes[side];
        if (!lang || !list.length) continue;
        const toks = await highlightLines(
          list.map((s) => s.text),
          lang,
        ).catch(() => []);
        list.forEach((s, i) => {
          if (toks[i]) tokens.set(s, toks[i]);
        });
      }
      const out = { scopes, tokens };
      done.set(k, out);
      return out;
    });
    p.catch(() => {});
    cache.set(k, p);
  }
  cache.get(k)!.then(onLoad, () => {});
  return null;
}

interface Pin {
  path: string;
  side: Side;
  top: number;
  left: number;
  width: number;
  scopes: Scope[];
  /** How far the innermost one is pushed up as its scope ends. */
  shift: number;
}

const sib = (r: Element, dir: number) => (dir > 0 ? r.nextElementSibling : r.previousElementSibling);

/** The `side` line number of a row; for a row without one (a deleted line, a gap, a comment), the nearest row's
 *  that has one: the next for a gap or hunk header, else the one before. */
function lineOf(tr: HTMLElement, side: Side): number | null {
  const own = tr.dataset[side];
  if (own) return +own;
  for (const dir of tr.classList.contains("hh") ? [1, -1] : [-1, 1]) {
    for (let r = sib(tr, dir); r; r = sib(r, dir)) {
      const n = (r as HTMLElement).dataset?.[side];
      if (n && r.classList.contains("ln")) return +n;
    }
  }
  return null;
}

function measure(p: HTMLElement, layer: HTMLElement, get: (path: string) => Loaded | null): Pin | null {
  const pr = p.getBoundingClientRect();
  if (!pr.height) return null;
  const lr = layer.getBoundingClientRect();
  const f = document
    .elementsFromPoint(pr.left + pr.width / 2, pr.top + 1)
    .map((e) => e.closest<HTMLElement>(".file"))
    .find((e) => e && p.contains(e));
  const path = f?.dataset.path;
  const head = f?.querySelector(".file-h");
  if (!f || !path || !head || f.classList.contains("collapsed")) return null;
  const loaded = get(path);
  if (!loaded) return null;
  const fr = f.getBoundingClientRect();
  const hb = head.getBoundingClientRect().bottom;
  const rowAt = (k: number) => {
    for (const e of document.elementsFromPoint(fr.left + 120, hb + k * ROW + 1)) {
      const tr = e.closest<HTMLElement>("tr");
      if (tr && f.contains(tr)) return tr;
    }
    return null;
  };
  const first = rowAt(0);
  if (!first) return null;
  const side: Side = lineOf(first, "new") == null ? "old" : "new";
  const scopes = pinned(
    loaded.scopes[side],
    (k) => {
      const tr = rowAt(k);
      return tr && lineOf(tr, side);
    },
    MAX,
  );
  if (!scopes.length) return null;
  const last = scopes[scopes.length - 1];
  const end = f.querySelector(`tr.ln[data-${side}="${last.end}"]`);
  const shift = end ? Math.min(0, Math.round(end.getBoundingClientRect().bottom - (hb + scopes.length * ROW))) : 0;
  return {
    path,
    side,
    top: Math.round(hb - lr.top),
    left: Math.round(fr.left - lr.left + f.clientLeft),
    width: f.clientWidth,
    scopes,
    shift,
  };
}

const same = (a: Pin | null, b: Pin | null) =>
  a === b ||
  (!!a &&
    !!b &&
    a.path === b.path &&
    a.side === b.side &&
    a.top === b.top &&
    a.left === b.left &&
    a.width === b.width &&
    a.shift === b.shift &&
    a.scopes.length === b.scopes.length &&
    a.scopes.every((s, i) => s === b.scopes[i]));

export function StickyScopes({ scroller }: { scroller: RefObject<HTMLElement | null> }) {
  const url = useApp((s) => s.pr?.url ?? s.url);
  const [pin, setPin] = useState<Pin | null>(null);
  const layer = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const p = scroller.current;
    const l = layer.current;
    if (!p || !l) return;
    let frame = 0;
    const oldPaths = new Map(useApp.getState().files.map((f) => [f.path, f.old_path]));
    const get = (path: string) => load(url, path, oldPaths.get(path) ?? null, schedule);
    const update = () => {
      frame = 0;
      const next = measure(p, l, get);
      setPin((cur) => (same(cur, next) ? cur : next));
    };
    function schedule() {
      frame ||= requestAnimationFrame(update);
    }
    update();
    p.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(p);
    const files = p.querySelector(".files");
    if (files) ro.observe(files);
    return () => {
      p.removeEventListener("scroll", schedule);
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [scroller, url]);

  return (
    <div className="scopes-layer" ref={layer}>
      {pin && <Pinned pin={pin} scroller={scroller} url={url} />}
    </div>
  );
}

const Pinned = memo(function Pinned({
  pin,
  scroller,
  url,
}: {
  pin: Pin;
  scroller: RefObject<HTMLElement | null>;
  url: string;
}) {
  const tokens = done.get(`${url}\n${pin.path}`)?.tokens;
  // Back to where the scope opens, just under the scopes around it; a line the diff hides opens in a tab.
  const jump = (k: number, s: Scope) => {
    const p = scroller.current;
    const f = p?.querySelector(`.file[data-path="${CSS.escape(pin.path)}"]`);
    const row = f?.querySelector(`tr.ln[data-${pin.side}="${s.line}"]`);
    if (p && row) {
      const target = (p.querySelector(".scopes-layer")?.getBoundingClientRect().top ?? 0) + pin.top + k * ROW;
      p.scrollBy({ top: row.getBoundingClientRect().top - target, behavior: "smooth" });
    } else if (pin.side === "new") useUI.getState().openFile(pin.path, { line: s.line });
  };
  const n = pin.scopes.length;
  return (
    <div className="scopes" style={{ top: pin.top, left: pin.left, width: pin.width, height: n * ROW + pin.shift }}>
      <table className="diff">
        <tbody>
          {pin.scopes.map((s, k) => (
            <tr
              key={`${s.line}:${s.end}`}
              // Outer scopes paint over an inner one sliding up under them.
              style={{ zIndex: n - k, transform: k === n - 1 && pin.shift ? `translateY(${pin.shift}px)` : undefined }}
              onClick={() => jump(k, s)}
            >
              <td className="mark" />
              <td className="no">{pin.side === "old" ? s.line : ""}</td>
              <td className="no">{pin.side === "new" ? s.line : ""}</td>
              <td className="code">
                <span className="src">
                  {tokens?.get(s)?.map((t, i) =>
                    t.color ? (
                      <span key={i} style={{ color: t.color }}>
                        {t.content}
                      </span>
                    ) : (
                      t.content
                    ),
                  ) ?? s.text}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
});
