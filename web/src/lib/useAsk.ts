// Drag/select-to-ask controller: owns the bubble drag, text-selection detection, and ask-popup placement.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Anchor } from "../chat";
import type { AskState } from "../components/AskPopup";
import { STATIC } from "../static";
import { anchorFromRows, rangeText, rowInfo, rowsBetween, selectionRows } from "./selection";

function clearSel() {
  for (const r of document.querySelectorAll<HTMLElement>("tr.sel")) r.classList.remove("sel");
}

function setSel(rows: HTMLElement[], on: boolean) {
  for (const r of rows) r.classList.toggle("sel", on);
}

export function useAsk() {
  const [ask, setAsk] = useState<AskState | null>(null);
  const drag = useRef<{
    origin: HTMLElement;
    all: HTMLElement[];
    end: HTMLElement;
    tip: HTMLElement;
    sel: HTMLElement[];
    x: number;
    y: number;
    timer: number;
  } | null>(null);

  // Stable callbacks: the diff's comment rows and question badges depend on them, and a new one each render would
  // re-render every file whenever the popup opens or closes.
  const open = useCallback((rows: HTMLElement[], x: number, y: number, extra?: Partial<Anchor>) => {
    const info = rows.map(rowInfo).filter((r): r is NonNullable<typeof r> => !!r);
    const anchor = anchorFromRows(info);
    if (!anchor) return;
    clearSel();
    setSel(rows, true);
    setAsk({ anchor: { ...anchor, ...extra }, x, y });
  }, []);
  const close = useCallback(() => {
    clearSel();
    setAsk(null);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: listeners attach once; open/close only touch the DOM and state setters.
  useEffect(() => {
    if (STATIC) return;
    // Listen on the document: the diff pane mounts only after the PR loads.
    const inDiff = (e: Event) => !!(e.target as HTMLElement | null)?.closest?.(".diffpane");
    const pane = () => document.querySelector<HTMLElement>(".diff-scroll");

    const paint = (x: number, y: number) => {
      const d = drag.current!;
      d.x = x;
      d.y = y;
      const r = document.elementFromPoint(x, y)?.closest<HTMLElement>("tr.ln");
      if (r && d.all.includes(r)) d.end = r;
      setSel(d.sel, false);
      d.sel = rowsBetween(d.origin, d.end);
      setSel(d.sel, true);
      const info = d.sel.map(rowInfo).filter((i): i is NonNullable<typeof i> => !!i);
      const nums = info.map((i) => (i.type === "del" ? i.old : i.new)).filter((n): n is number => n != null);
      d.tip.textContent = nums.length ? rangeText(Math.min(...nums), Math.max(...nums)) : "";
      d.tip.style.left = `${x + 14}px`;
      d.tip.style.top = `${y - 10}px`;
    };
    const autoscroll = () => {
      const d = drag.current;
      const p = pane();
      if (!d || !p) return;
      const b = p.getBoundingClientRect();
      const dy = d.y < b.top + 66 ? -14 : d.y > b.bottom - 40 ? 14 : 0;
      if (dy) {
        p.scrollTop += dy;
        paint(d.x, d.y);
      }
    };
    const end = () => {
      const d = drag.current;
      if (!d) return;
      clearInterval(d.timer);
      d.tip.remove();
      d.origin.classList.remove("drag-origin");
      document.body.classList.remove("dragging");
      drag.current = null;
    };

    const onDown = (e: MouseEvent) => {
      if (!inDiff(e)) return;
      const btn = (e.target as HTMLElement).closest(".ask-btn");
      if (!btn || e.button !== 0) return;
      e.preventDefault();
      close();
      getSelection()?.removeAllRanges();
      const origin = btn.closest<HTMLElement>("tr.ln")!;
      const table = origin.closest("table")!;
      const tip = document.body.appendChild(Object.assign(document.createElement("div"), { className: "drag-tip" }));
      drag.current = {
        origin,
        all: [...table.querySelectorAll<HTMLElement>("tr.ln")],
        end: origin,
        tip,
        sel: [],
        x: e.clientX,
        y: e.clientY,
        timer: 0,
      };
      document.body.classList.add("dragging");
      origin.classList.add("drag-origin");
      paint(e.clientX, e.clientY);
      drag.current.timer = setInterval(autoscroll, 16) as unknown as number;
    };
    const onMove = (e: MouseEvent) => drag.current && paint(e.clientX, e.clientY);
    const onUp = (e: MouseEvent) => {
      const d = drag.current;
      if (!d) return;
      const rows = d.sel.length ? d.sel : [d.origin];
      end();
      open(rows, e.clientX, e.clientY);
    };
    const onMouseUp = (e: MouseEvent) => {
      // ⌘-click is go to definition, and ⇧ with it would otherwise extend a selection.
      if (drag.current || !inDiff(e) || e.metaKey || e.ctrlKey) return;
      setTimeout(() => {
        const rows = selectionRows(getSelection());
        if (rows) open(rows, e.clientX, e.clientY);
      }, 0);
    };

    document.addEventListener("mousedown", onDown);
    addEventListener("mousemove", onMove);
    addEventListener("mouseup", onUp);
    document.addEventListener("mouseup", onMouseUp);
    return () => {
      document.removeEventListener("mousedown", onDown);
      removeEventListener("mousemove", onMove);
      removeEventListener("mouseup", onUp);
      document.removeEventListener("mouseup", onMouseUp);
      end();
    };
  }, []);

  /** Reopen a line note to edit it: the same popup, on its lines, with its text. */
  const edit = useCallback((id: string, text: string, anchor: Anchor, keys: string[], x: number, y: number) => {
    clearSel();
    setSel(
      keys.flatMap((k) => [...document.querySelectorAll<HTMLElement>(`tr.ln[data-rk="${CSS.escape(k)}"]`)]),
      true,
    );
    setAsk({ anchor, x, y, edit: { id, text } });
  }, []);
  return { ask, close, open, edit };
}
