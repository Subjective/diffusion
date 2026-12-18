import {
  ArrowLeftToLine,
  ArrowRightToLine,
  ChevronsDownUp,
  EyeOff,
  FolderTree,
  MessageCircle,
  PanelLeft,
  Route,
} from "lucide-react";
import { Fragment, type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { backStack, wordAtPoint } from "../lib/definition";
import { estimateRows, focusScrollTop, measureRows, mergeSpans } from "../lib/focus";
import { indexFiles, rowKey, rowsForRef } from "../lib/refs";
import { tip } from "../lib/tips";
import { usePopover } from "../lib/usePopover";
import { useReview } from "../review";
import { useApp } from "../store";
import type { FileDiff as FD, Guide, Ref, Thread } from "../types";
import { diffActivity, markDiffActivity, useUI } from "../ui";
import { type AskComment, commentRows } from "./Comments";
import { AskButton, type Dot, FileDiff, type Gutter } from "./FileDiff";
import { FileRail, fileInView, treeOrder } from "./FileRail";
import { ic } from "./icons";
import { StickyScopes } from "./StickyScopes";
import { FileView, TabBar } from "./Tabs";
import { checkThreads, pendingThreads, ThreadsPopover, threadLayout } from "./Threads";

/** Files in guide order: where a step (and within it, a substep) first cites them, then unreferenced, then
 * skippable. */
export function guideOrder(files: FD[], guide: Guide | null): FD[] {
  if (!guide) return files;
  const hunkFile = new Map(files.flatMap((f) => f.hunks.map((h) => [h.id, f.path] as const)));
  const rank = new Map<string, number>();
  let n = 0;
  for (const s of guide.steps) {
    for (const r of s.refs) {
      const p = hunkFile.get(r.hunk);
      if (p && !rank.has(p)) rank.set(p, n++);
    }
  }
  const skip = new Set(guide.skippable.map((s) => s.file));
  const score = (f: FD) => rank.get(f.path) ?? (skip.has(f.path) || f.skip ? 1e9 + 1 : 1e9);
  return files
    .map((f, i) => [f, i] as const)
    .sort((a, b) => score(a[0]) - score(b[0]) || a[1] - b[1])
    .map(([f]) => f);
}

/** What a closed diff shrinks to, beside the chat. */
export function DiffRail() {
  const count = useApp((s) => s.pr?.changed_files ?? 0);
  return (
    <button
      type="button"
      className="diff-rail"
      data-tip="Open the diff"
      onClick={() => useUI.getState().openDiff(true)}
    >
      {ic(ArrowLeftToLine, 15)}
      <span>
        Diff · {count} {count === 1 ? "file" : "files"}
      </span>
    </button>
  );
}

export function DiffPane({ extras, onAskComment }: { extras?: Gutter["extras"]; onAskComment: AskComment }) {
  const files = useApp((s) => s.files);
  const guide = useApp((s) => s.guide);
  // Each its own selector: hovering or pinning lines changes the store many times a second.
  const order = useUI((s) => s.order);
  const hideSkip = useUI((s) => s.hideSkip);
  const scrollTo = useUI((s) => s.scrollTo);
  const rail = useUI((s) => s.rail);
  const hideComments = useUI((s) => s.hideComments);
  const resolved = useUI((s) => s.resolved);
  const { setOrder, toggleHideSkip, collapseAll, toggleRail, toggleHideComments } = useUI.getState();
  const scroller = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const tab = useUI((s) => s.tab);

  const idx = useMemo(() => indexFiles(files), [files]);
  // A file is skippable when all of it is (a lockfile), not when the guide skips one hunk of it (an import).
  const skipFiles = useMemo(() => {
    const skipped = new Set(guide?.skippable.flatMap((s) => s.hunks) ?? []);
    const whole = (f: (typeof files)[number]) =>
      guide?.skippable.some((s) => s.file === f.path && !s.hunks.length) ||
      (f.hunks.length > 0 && f.hunks.every((h) => skipped.has(h.id)));
    return new Set(files.filter((f) => f.skip || whole(f)).map((f) => f.path));
  }, [files, guide]);

  const { dots, fileSteps } = useMemo(() => {
    const dots = new Map<string, Dot[]>();
    const fileSteps = new Map<string, number[]>();
    const mark = (refs: Ref[], dot: Dot) => {
      for (const r of refs) {
        const rows = rowsForRef(r, idx);
        if (!rows.length) continue;
        const k = rowKey(rows[0].file, rows[0].pos);
        const list = dots.get(k) ?? [];
        if (!list.some((d) => d.step === dot.step && d.sub === dot.sub)) dots.set(k, [...list, dot]);
        const fs = fileSteps.get(rows[0].file) ?? [];
        if (!fs.includes(dot.step)) fileSteps.set(rows[0].file, [...fs, dot.step]);
      }
    };
    for (const s of guide?.steps ?? []) {
      // Steps with substeps mark each substep (1.1, 1.2…); others mark the step.
      if (s.substeps?.length) for (const b of s.substeps) mark(b.refs, { step: s.id, sub: b.id });
      else mark(s.refs, { step: s.id, sub: null });
    }
    return { dots, fileSteps };
  }, [guide, idx]);

  const ordered = useMemo(() => {
    // Files the guide skips whole show as skippable. Made here, not while rendering, so each file keeps its identity.
    const marked = files.map((f) => (skipFiles.has(f.path) && !f.skip ? { ...f, skip: "trivial" as const } : f));
    if (order === "guide") return guideOrder(marked, guide);
    const at = new Map(treeOrder(files.map((f) => f.path)).map((p, i) => [p, i]));
    return marked.sort((a, b) => at.get(a.path)! - at.get(b.path)!);
  }, [files, guide, order, skipFiles]);

  useEffect(() => {
    if (!scrollTo) return;
    const p = scroller.current;
    if (!p) return;
    // Where the focused lines should sit, from where they are now.
    const target = () => {
      const first = p.querySelector<HTMLElement>(`tr[data-rk="${CSS.escape(scrollTo.keys[0])}"]`);
      if (!first) return null;
      const file = first.closest<HTMLElement>(".file");
      const header = file?.querySelector<HTMLElement>(".file-h")?.offsetHeight ?? 0;
      // Only the anchor file's lines need to be exact; the rest only tell whether the whole focus fits.
      const anchor = file?.dataset.path ?? "";
      const own = (k: string) => k.slice(0, k.lastIndexOf(":")) === anchor;
      const top = focusScrollTop(
        [
          ...measureRows(p, scrollTo.keys.filter(own)),
          ...estimateRows(
            p,
            scrollTo.keys.filter((k) => !own(k)),
          ),
        ],
        anchor,
        p.clientHeight,
        header,
        2 * first.offsetHeight,
      );
      return Math.min(top, p.scrollHeight - p.clientHeight);
    };
    // Off-screen files are laid out from estimated heights (content-visibility), so the lines move as the files
    // on the way render. Once the scroll settles, aim again, until it lands or the reviewer takes over.
    const started = Date.now();
    let frame = 0;
    let settle = 0;
    let tries = 0;
    const go = () => {
      const top = target();
      if (top == null || Math.abs(top - p.scrollTop) < 2) return stop();
      p.scrollTo({ top, behavior: tries++ ? "auto" : "smooth" });
    };
    const onScroll = () => {
      clearTimeout(settle);
      settle = window.setTimeout(() => (diffActivity.at > started || tries > 4 ? stop() : go()), 120);
    };
    const stop = () => {
      clearTimeout(settle);
      p.removeEventListener("scroll", onScroll);
    };
    p.addEventListener("scroll", onScroll, { passive: true });
    // wait a frame for expanded files to render
    frame = requestAnimationFrame(go);
    return () => {
      cancelAnimationFrame(frame);
      stop();
    };
  }, [scrollTo]);

  // Go to definition: ⌘/Ctrl-click a name. Holding the key underlines names; ⌘[ returns from a jump.
  useEffect(() => {
    const mod = (e: KeyboardEvent) => document.body.classList.toggle("nav-mod", e.metaKey || e.ctrlKey);
    const onKey = (e: KeyboardEvent) => {
      mod(e);
      if ((e.metaKey || e.ctrlKey) && e.key === "[" && backStack.length) {
        e.preventDefault();
        scroller.current?.scrollTo({ top: backStack.pop(), behavior: "smooth" });
      }
    };
    const off = () => document.body.classList.remove("nav-mod");
    addEventListener("keydown", onKey);
    addEventListener("keyup", mod);
    addEventListener("blur", off);
    return () => {
      removeEventListener("keydown", onKey);
      removeEventListener("keyup", mod);
      removeEventListener("blur", off);
    };
  }, []);
  const onNavClick = (e: React.MouseEvent) => {
    if (!(e.metaKey || e.ctrlKey)) return;
    const row = (e.target as HTMLElement).closest<HTMLElement>("tr.ln");
    if (!row || !(e.target as HTMLElement).closest(".src")) return;
    const symbol = wordAtPoint(e.clientX, e.clientY) ?? (e.target as HTMLElement).textContent?.trim();
    if (!symbol || !/^[A-Za-z_$][\w$]*$/.test(symbol)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey) getSelection()?.removeAllRanges();
    useUI.getState().setPeek({ rk: row.dataset.rk!, file: row.dataset.file!, symbol, refs: e.shiftKey });
  };

  // Track the file in view for the rail, once per frame while scrolling.
  useEffect(() => {
    const p = scroller.current;
    if (!p || !rail) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      setCurrent(fileInView(p));
    };
    const onScroll = () => {
      frame ||= requestAnimationFrame(update);
    };
    update();
    p.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      p.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [rail]);

  const pickFile = (path: string) => {
    useUI.getState().showTab(null);
    useUI.getState().toggleCollapsed(path, false);
    requestAnimationFrame(() => {
      const p = scroller.current;
      const f = p?.querySelector<HTMLElement>(`.file[data-path="${CSS.escape(path)}"]`);
      if (!p || !f) return;
      p.scrollTo({ top: p.scrollTop + f.getBoundingClientRect().top - p.getBoundingClientRect().top - 12 });
      setCurrent(path);
    });
  };

  const comments = guide?.comments ?? [];
  const open = comments.filter((c) => !resolved[c.title]).length;
  const review = useReview((s) => s.state);
  const hiddenFiles = useReview((s) => s.hiddenFiles);
  const pending = useReview((s) => s.pending);
  const threads = review?.threads ?? NO_THREADS;
  // GitHub's threads, your pending comments, and failing checks' notes, all on the diff alike.
  const onDiff = useMemo(
    () => [...threads, ...pendingThreads(pending, review?.viewer ?? ""), ...checkThreads(review?.checks?.list ?? [])],
    [threads, pending, review],
  );
  const layout = useMemo(
    () => (hideComments || !onDiff.length ? null : threadLayout(onDiff, idx, hiddenFiles)),
    [onDiff, idx, hiddenFiles, hideComments],
  );
  const fileThreads = useMemo(
    () => (hideComments ? [] : onDiff.filter((t) => !hiddenFiles.includes(t.path))),
    [onDiff, hiddenFiles, hideComments],
  );
  const after = useMemo(() => {
    const own = hideComments ? undefined : commentRows(guide?.comments ?? [], idx, resolved, onAskComment);
    return layout ? mergeRows(own, layout.after) : own;
  }, [guide, idx, resolved, hideComments, onAskComment, layout]);
  const gutter: Gutter = useMemo(
    () => ({ dots, extras, after, ranged: layout?.ranged, top: layout?.top }),
    [dots, extras, after, layout],
  );
  const allCollapsed = useUI((s) => files.length > 0 && files.every((f) => s.collapsed[f.path]));

  return (
    <section
      className="diffpane"
      id="diffPane"
      onWheel={markDiffActivity}
      onTouchMove={markDiffActivity}
      onMouseDown={markDiffActivity}
      onKeyDown={markDiffActivity}
    >
      <AskButton />
      <div className="toolbar">
        <button type="button" className={`icon-btn sm${rail ? " on" : ""}`} {...tip("Files")} onClick={toggleRail}>
          {ic(PanelLeft, 15)}
        </button>
        <TabBar />
        <span className="grow" />
        {tab == null && (
          <>
            <button
              type="button"
              className="icon-btn sm"
              {...tip(order === "guide" ? "Guide order" : "File order")}
              onClick={() => setOrder(order === "guide" ? "alpha" : "guide")}
            >
              {ic(order === "guide" ? Route : FolderTree, 15)}
            </button>
            <button
              type="button"
              className={`icon-btn sm${hideSkip ? " on" : ""}`}
              {...tip("Hide skippable")}
              onClick={toggleHideSkip}
            >
              {ic(EyeOff, 15)}
            </button>
            {review?.available && !review.error ? (
              <ThreadsButton
                onJump={(t, keys) => {
                  if (hideComments) toggleHideComments();
                  if (hiddenFiles.includes(t.path)) useReview.getState().toggleFile(t.path);
                  useReview.getState().expand(t.id);
                  if (keys.length) useUI.getState().focus(keys, [t.path]);
                  else pickFile(t.path);
                }}
                idx={idx}
              />
            ) : (
              comments.length > 0 && (
                <button
                  type="button"
                  className={`icon-btn sm cmt-tg${hideComments ? "" : " on"}`}
                  {...tip(hideComments ? "Show comments" : "Hide comments")}
                  onClick={toggleHideComments}
                >
                  {ic(MessageCircle, 15)}
                  {open > 0 && <span>{open}</span>}
                </button>
              )
            )}
            <button
              type="button"
              className="icon-btn sm"
              {...tip(allCollapsed ? "Expand all" : "Collapse all")}
              onClick={() => collapseAll(!allCollapsed, [...skipFiles])}
            >
              {ic(ChevronsDownUp, 15)}
            </button>
          </>
        )}
        <button
          type="button"
          className="icon-btn sm"
          {...tip("Collapse the diff")}
          onClick={() => useUI.getState().openDiff(false)}
        >
          {ic(ArrowRightToLine, 15)}
        </button>
      </div>
      <div className="diff-body">
        {rail && (
          <FileRail
            files={ordered}
            order={order}
            skip={skipFiles}
            fileSteps={fileSteps}
            current={tab ?? current}
            onPick={pickFile}
          />
        )}
        {tab != null && (
          <FileView
            key={tab}
            path={tab}
            dots={dots}
            extras={extras}
            onNav={onNavClick}
            onShowInDiff={pickFile}
            threads={fileThreads}
          />
        )}
        {/* Kept mounted behind a file tab, so the diff keeps its place. */}
        <div className="diffwrap" hidden={tab != null}>
          <div className="diff-scroll" ref={scroller} onClickCapture={onNavClick}>
            <StickyScopes scroller={scroller} />
            <div className={`files${hideSkip ? " hide-skip" : ""}`}>
              {ordered.map((f) => (
                <FileDiff key={f.path} file={f} steps={fileSteps.get(f.path) ?? NO_STEPS} gutter={gutter} />
              ))}
            </div>
          </div>
          <ScrollMarks pane={scroller} />
        </div>
      </div>
    </section>
  );
}

const NO_THREADS: Thread[] = [];
// One empty list for files outside every step, so they don't re-render each time the diff pane does.
const NO_STEPS: number[] = [];
const NO_MARKS: { top: number; height: number }[] = [];

/** Two sets of rows under lines, as one: both kinds under a line that has both. */
function mergeRows(a: Map<string, ReactNode> | undefined, b: Map<string, ReactNode>): Map<string, ReactNode> {
  if (!a?.size) return b;
  const out = new Map(a);
  for (const [k, v] of b)
    out.set(
      k,
      out.has(k) ? (
        <>
          <Fragment key="a">{out.get(k)}</Fragment>
          <Fragment key="b">{v}</Fragment>
        </>
      ) : (
        v
      ),
    );
  return out;
}

/** The comments button on a GitHub PR: the open count, and every thread and pending comment in a popover. */
function ThreadsButton({
  idx,
  onJump,
}: {
  idx: ReturnType<typeof indexFiles>;
  onJump: Parameters<typeof ThreadsPopover>[0]["onJump"];
}) {
  const state = useReview((s) => s.state);
  const pending = useReview((s) => s.pending);
  const [open, setOpen, ref] = usePopover();
  // Your pending comments first, then GitHub's: everything on the PR in one list.
  const threads = useMemo(
    () => [...pendingThreads(pending, state?.viewer ?? ""), ...(state?.threads ?? [])],
    [pending, state],
  );
  const n = threads.filter((t) => !t.resolved).length;
  return (
    <div className="th-anchor" ref={ref}>
      <button
        type="button"
        className={`icon-btn sm cmt-tg${open ? " on" : ""}`}
        {...tip("Comments")}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {ic(MessageCircle, 15)}
        {n > 0 && <span>{n}</span>}
      </button>
      {open && (
        <ThreadsPopover
          threads={threads}
          viewer={state?.viewer ?? ""}
          idx={idx}
          onJump={(t, keys) => {
            setOpen(false);
            onJump(t, keys);
          }}
        />
      )}
    </div>
  );
}

/** Ticks on the scrollbar for the hovered lines (else the pinned ones), so highlights off screen (or in other files) are easy to find. */
function ScrollMarks({ pane }: { pane: RefObject<HTMLElement | null> }) {
  const pin = useUI((s) => s.pinRows);
  const hover = useUI((s) => s.hoverRows);
  const [marks, setMarks] = useState<{ top: number; height: number }[]>([]);

  useEffect(() => {
    const p = pane.current;
    if (!p) return;
    const rows = hover.size ? hover : pin;
    if (!rows.size) return setMarks(NO_MARKS);
    const measure = () => {
      const h = p.scrollHeight;
      const spans = h > p.clientHeight ? mergeSpans(estimateRows(p, rows), 24) : [];
      setMarks(spans.map((s) => ({ top: s.top / h, height: (s.bottom - s.top) / h })));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // Files resize as they render on the way past (content-visibility), many times a second while scrolling, so
    // re-measure once things settle rather than on every resize.
    let timer = 0;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(measure, 150);
    });
    ro.observe(p);
    const files = p.querySelector(".files");
    if (files) ro.observe(files);
    return () => {
      clearTimeout(timer);
      ro.disconnect();
    };
  }, [pane, pin, hover]);

  if (!marks.length) return null;
  return (
    <div className="scroll-marks" aria-hidden>
      {marks.map((m) => (
        <span key={m.top} style={{ top: `${m.top * 100}%`, height: `max(3px, ${m.height * 100}%)` }} />
      ))}
    </div>
  );
}
