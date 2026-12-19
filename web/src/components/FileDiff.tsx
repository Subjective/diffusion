import {
  ChevronDown,
  ChevronUp,
  Circle,
  CircleCheck,
  FileCode,
  FoldVertical,
  MessageCircle,
  UnfoldVertical,
} from "lucide-react";
import { Fragment, memo, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type Gap, gapsOf, type Reveal, STEP, shownLines } from "../lib/expand";
import { highlightHunk, type LineTokens, langFor } from "../lib/highlight";
import { rowKey, rowsOfHunk } from "../lib/refs";
import { tip } from "../lib/tips";
import { type FileLines, useFileLines } from "../lib/useFileLines";
import { STATIC } from "../static";
import type { FileDiff as FD, Hunk } from "../types";
import { useUI } from "../ui";
import { Counts } from "./Counts";
import { ic, SKIP_ICON } from "./icons";
import { PeekRow } from "./Peek";

export interface Dot {
  step: number;
  sub: number | null;
}

export interface Gutter {
  /** Step/substep dots by row key. */
  dots: Map<string, Dot[]>;
  /** Extra per-row content (question badges), by row key. */
  extras?: Map<string, ReactNode>;
  /** Rows rendered under a line (comments, GitHub threads), by row key. */
  after?: Map<string, ReactNode>;
  /** Rows an open GitHub thread covers, marked in the gutter. */
  ranged?: Set<string>;
  /** File-level GitHub threads, under each file's header. */
  top?: Map<string, ReactNode>;
}

interface Props {
  file: FD;
  steps: number[];
  gutter: Gutter;
}

export const FileDiff = memo(function FileDiff({ file, steps, gutter }: Props) {
  const collapsed = useUI((s) => !!s.collapsed[file.path]);
  const viewed = useUI((s) => !!s.viewed[file.path]);
  const toggleCollapsed = useUI((s) => s.toggleCollapsed);
  const toggleViewed = useUI((s) => s.toggleViewed);
  const dir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/") + 1) : "";
  const base = file.path.slice(dir.length);
  const Lead = file.skip ? SKIP_ICON[file.skip] : FileCode;
  const lang = langFor(file.path);

  // Unchanged lines around hunks, fetched on first expand. `full` shows every gap in full.
  const expandable = !file.binary && file.status !== "deleted" && file.hunks.length > 0;
  const gaps = useMemo(() => gapsOf(file.hunks, file.status === "added"), [file.hunks, file.status]);
  const [reveal, setReveal] = useState<Record<number, Reveal>>({});
  const [full, setFull] = useState(false);
  const text = useFileLines(file.path, lang);
  const revealOf = (i: number): Reveal => (full ? ALL : (reveal[i] ?? NONE));
  const expand = (i: number, dir: Dir) => {
    text.request();
    setReveal((r) => {
      const cur = r[i] ?? NONE;
      const next =
        dir === "all" ? ALL : dir === "down" ? { ...cur, top: cur.top + STEP } : { ...cur, bottom: cur.bottom + STEP };
      return { ...r, [i]: next };
    });
  };
  const gapProps = (i: number) => ({
    gap: gaps[i],
    index: i,
    count: gaps.length,
    rev: revealOf(i),
    text: text.file,
    error: text.error,
    onExpand: expand,
    path: file.path,
    gutter,
  });
  const hasHidden = gaps.some((g) => g.end == null || g.end >= g.start);

  return (
    <section
      className={`file${file.skip ? " skip" : ""}${collapsed ? " collapsed" : ""}`}
      data-path={file.path}
      style={{
        containIntrinsicSize: `auto ${estimateHeight(file, collapsed)}px`,
      }}
    >
      <div className="file-h" onClick={() => toggleCollapsed(file.path)}>
        <span className="chev">{ic(ChevronDown, 14)}</span>
        {ic(Lead, 14)}
        <span className="path" title={file.old_path ? `${file.old_path} → ${file.path}` : file.path}>
          <span className="dir">{dir}</span>
          {base}
        </span>
        <Counts file={file} />
        <span className="badges">
          {steps.map((s) => (
            <span key={s} className="dot sm" data-step={s}>
              {s}
            </span>
          ))}
        </span>
        <span className="grow" />
        {expandable && hasHidden && (
          <button
            type="button"
            className={`icon-btn sm${full ? " on" : ""}`}
            {...tip(full ? "Show changes only" : "Show full file")}
            onClick={(e) => {
              e.stopPropagation();
              if (full) setReveal({});
              else text.request();
              setFull(!full);
            }}
          >
            {ic(full ? FoldVertical : UnfoldVertical, 15)}
          </button>
        )}
        <button
          type="button"
          className={`icon-btn sm viewed${viewed ? " on" : ""}`}
          {...tip("Viewed")}
          onClick={(e) => {
            e.stopPropagation();
            toggleViewed(file.path);
          }}
        >
          {ic(viewed ? CircleCheck : Circle, 15)}
        </button>
      </div>
      {!collapsed && gutter.top?.has(file.path) && <div className="file-th">{gutter.top.get(file.path)}</div>}
      {!collapsed && (
        <div className="file-b">
          {file.binary ? (
            <div className="file-note">Binary file</div>
          ) : !file.hunks.length ? (
            <div className="file-note">
              {file.status === "renamed" ? `Renamed from ${file.old_path}` : "No changes"}
            </div>
          ) : (
            <HScroll>
              <table className="diff">
                <tbody>
                  {file.hunks.map((h, i) => (
                    <Fragment key={h.id}>
                      {expandable ? <GapRows {...gapProps(i)} hunk={h} /> : <HunkHeader hunk={h} />}
                      <HunkRows hunk={h} lang={lang} gutter={gutter} />
                    </Fragment>
                  ))}
                  {expandable && <GapRows {...gapProps(gaps.length - 1)} />}
                </tbody>
              </table>
            </HScroll>
          )}
        </div>
      )}
    </section>
  );
});

/** A file's height before it first renders, for content-visibility: header, then a header row and lines per
 *  hunk. Jumps re-aim once they land, so this only needs to be close. */
function estimateHeight(file: FD, collapsed: boolean): number {
  const header = 43;
  if (collapsed) return header;
  return header + file.hunks.reduce((n, h) => n + 26 + 20 * h.lines.length, 0);
}

/** Scrolls long lines sideways. Its scrollbar sticks to the bottom of the pane while the file is in view, not just the file's end. */
function HScroll({ children }: { children: ReactNode }) {
  const body = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0); // content width when it overflows, else 0
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.scrollWidth > el.clientWidth ? el.scrollWidth : 0));
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, []);
  const sync = (from: HTMLDivElement | null, to: HTMLDivElement | null) => {
    if (from && to && to.scrollLeft !== from.scrollLeft) to.scrollLeft = from.scrollLeft;
  };
  return (
    <>
      <div className={`hscroll${width > 0 ? " wide" : ""}`} ref={body} onScroll={() => sync(body.current, bar.current)}>
        {children}
      </div>
      {width > 0 && (
        <div className="hbar" ref={bar} onScroll={() => sync(bar.current, body.current)} aria-hidden>
          <div style={{ width }} />
        </div>
      )}
    </>
  );
}

function HunkRows({ hunk, lang, gutter }: { hunk: Hunk; lang: string | null; gutter: Gutter }) {
  const [tokens, setTokens] = useState<Map<number, LineTokens> | null>(null);
  useEffect(() => {
    if (!lang) return;
    let live = true;
    highlightHunk(hunk, lang).then(
      (t) => live && setTokens(t),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [hunk, lang]);

  const rows = rowsOfHunk(hunk);
  return (
    <>
      {hunk.lines.map((ln, i) => {
        const r = rows[i];
        const key = rowKey(hunk.file, r.pos);
        return (
          <DiffRow
            key={i}
            rk={key}
            type={ln.type}
            old={ln.old}
            nw={ln.new}
            text={ln.text}
            tokens={tokens?.get(i)}
            dots={gutter.dots.get(key)}
            extra={gutter.extras?.get(key)}
            after={gutter.after?.get(key)}
            ranged={gutter.ranged?.has(key)}
            file={hunk.file}
            pos={r.pos}
          />
        );
      })}
    </>
  );
}

const NONE: Reveal = { top: 0, bottom: 0 };
const ALL: Reveal = { top: Number.POSITIVE_INFINITY, bottom: 0 };
type Dir = "up" | "down" | "all";

const headerText = (h: Hunk) => (
  <>
    @@ -{h.old_start},{h.old_len} +{h.new_start},{h.new_len} @@ <span>{h.symbol}</span>
  </>
);

function HunkHeader({ hunk }: { hunk: Hunk }) {
  return (
    <tr className="hh" data-hunk={hunk.id}>
      <td colSpan={4}>
        <div className="hh-t">{headerText(hunk)}</div>
      </td>
    </tr>
  );
}

interface GapProps {
  gap: Gap;
  index: number;
  count: number;
  rev: Reveal;
  text: FileLines | null;
  error: string | null;
  onExpand(i: number, dir: Dir): void;
  path: string;
  gutter: Gutter;
  /** The hunk after this gap; absent for the trailing gap. */
  hunk?: Hunk;
}

/** Revealed lines below the previous hunk, the expander, then lines above the next hunk. The row opens the whole
 *  gap; on long gaps, arrows reveal 20 lines at a time from either side. */
function GapRows({ gap, index, count, rev, text, error, onExpand, path, gutter, hunk }: GapProps) {
  const shown = shownLines(gap, text ? rev : NONE, text?.lines.length ?? null);
  const lead = index === 0;
  const tail = index === count - 1;
  // Nothing hidden: hunks run together. A file's first hunk keeps its header for orientation.
  if (shown.hidden === 0 && gap.end != null && gap.end < gap.start)
    return lead && hunk ? <HunkHeader hunk={hunk} /> : null;

  const ctx = (n: number) => <ContextRow key={n} n={n} delta={gap.delta} path={path} text={text} gutter={gutter} />;
  const hidden = shown.hidden;
  const label = hidden == null ? "" : `${hidden}${tail ? " more" : ""} line${hidden === 1 ? "" : "s"}`;
  const step = (dir: Dir, icon: typeof ChevronUp) => (
    <button
      type="button"
      className="exp-btn"
      {...tip(`Show ${STEP} lines`)}
      onClick={(e) => {
        e.stopPropagation();
        onExpand(index, dir);
      }}
    >
      {ic(icon, 15)}
    </button>
  );
  return (
    <>
      {shown.top.map(ctx)}
      {hidden !== 0 && (
        <tr
          className={`hh gap${error ? " err" : ""}`}
          data-hunk={hunk?.id}
          title={error ?? undefined}
          onClick={error ? undefined : () => onExpand(index, "all")}
        >
          <td colSpan={3} className="exp">
            {!error && (hidden == null || hidden > STEP) && (
              <>
                {!lead && step("down", ChevronDown)}
                {!tail && step("up", ChevronUp)}
              </>
            )}
          </td>
          <td>
            <div className="hh-t">
              <button type="button" className="exp-all" disabled={!!error}>
                {ic(UnfoldVertical, 14)}
                {label}
              </button>
              {hunk?.symbol && <span className="sym">{hunk.symbol}</span>}
            </div>
          </td>
        </tr>
      )}
      {shown.bottom.map(ctx)}
    </>
  );
}

function ContextRow({
  n,
  delta,
  path,
  text,
  gutter,
}: {
  n: number;
  delta: number;
  path: string;
  text: FileLines | null;
  gutter: Gutter;
}) {
  const key = rowKey(path, n);
  return (
    <DiffRow
      rk={key}
      type="ctx"
      old={n + delta}
      nw={n}
      text={text?.lines[n - 1] ?? ""}
      tokens={text?.tokens[n - 1]}
      dots={gutter.dots.get(key)}
      extra={gutter.extras?.get(key)}
      file={path}
      pos={n}
    />
  );
}

const ASK_ICON = ic(MessageCircle, 12);

/** The ask button, in the line under the mouse. One button moves from line to line instead of one in every line:
 *  on a large diff those were a third of the page's elements, and of the work of every scrolled frame. */
export function AskButton() {
  const [cell, setCell] = useState<Element | null>(null);
  useEffect(() => {
    const over = (e: MouseEvent) => {
      // While dragging out a range, it stays on the line the drag started from.
      if (document.body.classList.contains("dragging")) return;
      const c = (e.target as Element).closest?.("tr.ln")?.querySelector(":scope > td.code");
      if (c) setCell(c);
    };
    document.addEventListener("mouseover", over);
    return () => document.removeEventListener("mouseover", over);
  }, []);
  return cell && !STATIC
    ? createPortal(
        <button type="button" className="ask-btn" {...tip("Ask")} tabIndex={-1}>
          {ASK_ICON}
        </button>,
        cell,
      )
    : null;
}

interface RowProps {
  rk: string;
  type: "add" | "del" | "ctx";
  old: number | null;
  nw: number | null;
  text: string;
  tokens?: LineTokens;
  dots?: Dot[];
  extra?: ReactNode;
  after?: ReactNode;
  /** An open GitHub thread covers this line. */
  ranged?: boolean;
  file: string;
  pos: number;
  /** Lines were deleted just above this one (a file tab marks where, without showing them). */
  cut?: boolean;
}

export const DiffRow = memo(function DiffRow({
  rk,
  type,
  old,
  nw,
  text,
  tokens,
  dots,
  extra,
  after,
  ranged,
  file,
  pos,
  cut,
}: RowProps) {
  // Selectors return strings, so a store change re-renders only the rows whose look it changes.
  const look = useUI((s) => {
    const flash = s.flash.keys.has(rk) ? s.flash.n : 0;
    return `${s.hoverRows.has(rk) ? " hl" : ""}${s.pinRows.has(rk) ? " pin" : ""}${flash ? ` flash f${flash % 2}` : ""}`;
  });
  // Step numbers ("3", "3.1") show only for the selected step or substep.
  const nums = useUI((s) =>
    dots && s.pinStep != null
      ? dots
          .filter((d) => d.step === s.pinStep && (s.pinSub == null || d.sub === s.pinSub))
          .map((d) => (d.sub == null ? `${d.step}` : `${d.step}.${d.sub}`))
          .join(" ")
      : "",
  );
  const peek = useUI((s) => (s.peek?.rk === rk ? s.peek : null));
  const cls = ["ln", type, extra && "qd", cut && "cut", ranged && "rng"].filter(Boolean).join(" ") + look;
  const sign = type === "add" ? "+" : type === "del" ? "−" : "";
  return (
    <>
      <tr
        className={cls}
        data-rk={rk}
        data-file={file}
        data-pos={pos}
        data-new={nw ?? undefined}
        data-old={old ?? undefined}
      >
        <td className="mark">
          {nums
            ? nums.split(" ").map((n) => {
                const [step, sub] = n.split(".");
                return (
                  <span
                    key={n}
                    className={`dot${sub ? " sub-dot" : ""}`}
                    data-step={step}
                    data-sub={sub}
                    title={`Step ${n}`}
                  >
                    {n}
                  </span>
                );
              })
            : null}
        </td>
        <td className="no">{old ?? ""}</td>
        <td className="no">{nw ?? ""}</td>
        <td className="code">
          <span className="sg">{sign}</span>
          <span className="src">
            {tokens
              ? tokens.map((t, i) =>
                  t.color ? (
                    <span key={i} style={{ color: t.color }}>
                      {t.content}
                    </span>
                  ) : (
                    t.content
                  ),
                )
              : text || " "}
          </span>
          {extra}
        </td>
      </tr>
      {after}
      {peek && <PeekRow peek={peek} />}
    </>
  );
});
