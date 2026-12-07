// Sticky scroll: while you read inside a class or function, its first line stays pinned under the file's header,
// one line per level of nesting, like an editor's sticky scroll. The scopes come with the file's text at the head,
// so a header pins even when the diff doesn't show it.
import { type RefObject, useEffect } from "react";
import { create } from "zustand";
import { useApp } from "../store";
import { highlightLines, type LineTokens, langFor } from "./highlight";
import { type FileText, loadText } from "./useFileLines";

/** Levels of nesting pinned at most, as in VS Code. */
export const MAX_PINNED = 5;
/** The file header's height: pinned lines start under it. */
const HEADER = 40;

export interface PinnedLine {
  n: number;
  text: string;
}
export interface Pinned {
  /** Which view and file the lines belong to: `${view}\n${path}`. */
  key: string;
  lines: PinnedLine[];
  /** Pixels the last line is pushed up by, as its scope's end scrolls under it. */
  shift: number;
}

export const usePinned = create<{ pinned: Pinned | null }>(() => ({ pinned: null }));

const texts = new Map<string, FileText | "loading">();

/** The enclosing scopes of `pos`, outermost first. `pos` is a row's place in the new file (a deletion's is between
 *  two lines), so a scope holds it when it starts above and hasn't ended. */
export function enclosing(scopes: [number, number][], pos: number): [number, number][] {
  return scopes.filter(([a, b]) => a < pos && pos <= b);
}

interface Probe {
  file: string;
  pos: number;
  row: HTMLElement;
}

/** The diff row at height `y` in `pane`, looking through the pinned lines; for a row that isn't code (a hunk
 *  header, a comment), the code row above it. */
function probe(pane: HTMLElement, x: number, y: number): Probe | null {
  for (const el of document.elementsFromPoint?.(x, y) ?? []) {
    if (el.closest(".scopes")) continue;
    if (!pane.contains(el)) return null;
    let tr: HTMLElement | null = el.closest("tr");
    if (!tr) return null;
    while (tr && !(tr.classList.contains("ln") && tr.dataset.file)) tr = tr.previousElementSibling as HTMLElement;
    if (!tr) return null;
    return { file: tr.dataset.file!, pos: Number(tr.dataset.pos), row: tr };
  }
  return null;
}

/** Keeps `usePinned` up to date while `pane` scrolls. `view` tells apart the diff and a file tab of the same file. */
export function useStickyScopes(pane: RefObject<HTMLElement | null>, view: string, active = true) {
  const url = useApp((s) => s.pr?.url ?? s.url);
  useEffect(() => {
    const p = pane.current;
    if (!p || !active) return;
    let frame = 0;
    let last = "";
    const publish = (pinned: Pinned | null) => {
      const s = JSON.stringify(pinned);
      if (s === last) return;
      last = s;
      usePinned.setState({ pinned });
    };
    const update = () => {
      frame = 0;
      const box = p.getBoundingClientRect();
      const x = box.left + Math.min(box.width - 24, 240);
      const y0 = box.top + HEADER;
      const first = probe(p, x, y0 + 1);
      if (!first) return publish(null);
      const { file } = first;
      const k = `${url}\n${file}`;
      const text = texts.get(k);
      if (text === undefined) {
        texts.set(k, "loading");
        loadText(url, file).then(
          (t) => {
            texts.set(k, t);
            schedule();
          },
          () => texts.delete(k),
        );
      }
      if (!text || text === "loading") return publish(null);
      const h = first.row.offsetHeight || 20;
      const headers: [number, number][] = [];
      for (let i = 0; i < MAX_PINNED; i++) {
        const at = i === 0 ? first : probe(p, x, y0 + i * h + 1);
        if (!at || at.file !== file) break;
        const chain = enclosing(text.scopes, at.pos);
        if (chain.length <= i || headers.some((s, j) => s !== chain[j])) break;
        headers.push(chain[i]);
      }
      if (!headers.length) return publish(null);
      // The innermost scope's last line pushes its header up as it scrolls under it.
      const end = p.querySelector<HTMLElement>(
        `tr.ln[data-file="${CSS.escape(file)}"][data-new="${headers[headers.length - 1][1]}"]`,
      );
      const floor = y0 + headers.length * h;
      const bottom = end?.getBoundingClientRect().bottom ?? floor;
      publish({
        key: `${view}\n${file}`,
        lines: headers.map(([a]) => ({ n: a, text: text.lines[a - 1] ?? "" })),
        shift: Math.round(Math.min(0, Math.max(-h, bottom - floor))),
      });
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(update);
    };
    update();
    p.addEventListener("scroll", schedule, { passive: true });
    // Rows render, expand and fold without a scroll.
    const ro = new ResizeObserver(schedule);
    ro.observe(p);
    if (p.firstElementChild) ro.observe(p.firstElementChild);
    return () => {
      p.removeEventListener("scroll", schedule);
      ro.disconnect();
      cancelAnimationFrame(frame);
      if (usePinned.getState().pinned?.key.startsWith(`${view}\n`)) usePinned.setState({ pinned: null });
    };
  }, [pane, view, url, active]);
}

const tokenCache = new Map<string, Promise<LineTokens | undefined>>();

/** One pinned line's tokens, highlighted on its own: a header line reads fine without what's above it. */
export function lineTokens(path: string, text: string): Promise<LineTokens | undefined> {
  const lang = langFor(path);
  if (!lang) return Promise.resolve(undefined);
  const k = `${lang}\n${text}`;
  let p = tokenCache.get(k);
  if (!p) {
    p = highlightLines([text], lang).then(
      (t) => t[0],
      () => undefined,
    );
    tokenCache.set(k, p);
  }
  return p;
}
