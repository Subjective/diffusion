// Sticky scopes: the functions and classes a line is in stay pinned under the file header while their body
// scrolls by, like an editor's sticky scroll.

export interface Scope {
  /** The line that opens it, 1-based. */
  line: number;
  end: number;
  text: string;
}
export interface FileScopes {
  new: Scope[];
  old: Scope[];
}
export type Side = keyof FileScopes;

/** Scopes `line` is inside, past their first line, outermost first. */
export function enclosing(scopes: Scope[], line: number): Scope[] {
  return scopes.filter((s) => s.line < line && line <= s.end);
}

/** The scopes to pin, given the line showing at the top edge of each pinned row (`under(k)` for row k).
 *  Row k pins the k-th scope that line is in, while the rows above it still pin that line's outer scopes. */
export function pinned(scopes: Scope[], under: (depth: number) => number | null, max: number): Scope[] {
  const out: Scope[] = [];
  for (let k = 0; k < max; k++) {
    const line = under(k);
    if (line == null) break;
    const enc = enclosing(scopes, line);
    if (enc.length <= k || out.some((s, j) => enc[j] !== s)) break;
    out.push(enc[k]);
  }
  return out;
}
