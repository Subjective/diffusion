import { useEffect, useState } from "react";
import type { LineTokens } from "../lib/highlight";
import { lineTokens, type PinnedLine, usePinned } from "../lib/scopes";
import { useUI } from "../ui";

/** The pinned headers of the scopes the top of `path` sits in. Sticks under the file's header; takes no room. */
export function ScopeStack({ view, path }: { view: string; path: string }) {
  const pinned = usePinned((s) => (s.pinned?.key === `${view}\n${path}` ? s.pinned : null));
  if (!pinned) return null;
  const last = pinned.lines.length - 1;
  return (
    <div className="scopes">
      <table className="diff">
        <tbody>
          {pinned.lines.map((l, i) => (
            <ScopeLine
              key={l.n}
              line={l}
              path={path}
              shift={i === last ? pinned.shift : 0}
              z={pinned.lines.length - i}
              onClick={(e) => jump(e.currentTarget, path, l.n, i)}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ScopeLine({
  line,
  path,
  shift,
  z,
  onClick,
}: {
  line: PinnedLine;
  path: string;
  shift: number;
  /** Outer lines draw over inner ones, so the last slides under the one above as it's pushed up. */
  z: number;
  onClick: (e: React.MouseEvent<HTMLTableRowElement>) => void;
}) {
  const [tokens, setTokens] = useState<LineTokens | undefined>();
  useEffect(() => {
    let live = true;
    lineTokens(path, line.text).then((t) => live && setTokens(t));
    return () => {
      live = false;
    };
  }, [path, line.text]);
  return (
    <tr
      className="ln ctx"
      style={{ zIndex: z, transform: shift ? `translateY(${shift}px)` : undefined }}
      onClick={onClick}
    >
      <td className="mark" />
      <td className="no" />
      <td className="no">{line.n}</td>
      <td className="code">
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
            : line.text}
        </span>
      </td>
    </tr>
  );
}

/** Scroll the header's line up to where it's pinned, or, when the diff doesn't show it, open the file there. */
function jump(from: HTMLElement, path: string, n: number, depth: number) {
  const pane = from.closest<HTMLElement>(".diff-scroll, .file-scroll");
  const row = pane?.querySelector<HTMLElement>(`tr.ln[data-file="${CSS.escape(path)}"][data-new="${n}"]`);
  if (!pane || !row) return useUI.getState().openFile(path, { line: n });
  const top = from.closest(".scopes")!.getBoundingClientRect().top;
  pane.scrollBy({ top: row.getBoundingClientRect().top - top - depth * row.offsetHeight, behavior: "smooth" });
}
