// A static export: one HTML file with the review's data embedded, so it opens with no server (a PR artifact, a
// file on disk). The API calls the review page makes are answered from that data; chat, comments and the home page
// are left out.

interface Snapshot {
  url: string;
  /** API responses by path and query, as the page asks for them. */
  api: Record<string, unknown>;
  /** Definitions and references by symbol, then by the file asked from ("" for any). */
  definitions: Record<string, Record<string, unknown[]>>;
  references: Record<string, Record<string, unknown[]>>;
  /** Shiki grammars for the languages in the diff. */
  grammars: Record<string, unknown[]>;
}

declare global {
  interface Window {
    __DIFFUSION_STATIC__?: Snapshot;
  }
}

const snap = typeof window !== "undefined" ? window.__DIFFUSION_STATIC__ : undefined;
export const STATIC = !!snap;
export const staticGrammars = snap?.grammars ?? {};
export const staticUrl = snap?.url;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function answer(input: string): Response {
  const s = snap!;
  const u = new URL(input, "http://x");
  const q = u.searchParams;
  const key = (...names: string[]) => `${u.pathname}?${names.map((n) => `${n}=${q.get(n) ?? ""}`).join("&")}`;
  switch (u.pathname) {
    case "/api/pr":
    case "/api/guides":
    case "/api/tree":
      return json(s.api[u.pathname]);
    case "/api/guide":
      return json(s.api[key("v")] ?? s.api["/api/pr"]);
    case "/api/review":
      return json({ available: false });
    case "/api/file":
    case "/api/scopes": {
      const hit = s.api[key("path")];
      return hit ? json(hit) : json({ detail: "Not included in this export" }, 404);
    }
    case "/api/definition":
    case "/api/references": {
      const table = u.pathname === "/api/definition" ? s.definitions : s.references;
      const sym = q.get("symbol") ?? "";
      const by = table[sym] ?? {};
      return json({ symbol: sym, matches: by[q.get("path") ?? ""] ?? by[""] ?? [] });
    }
    case "/api/around": {
      // The peek's preview: the lines with a few either side, cut from the file's text.
      const path = q.get("path") ?? "";
      const file = s.api[`/api/file?path=${path}`] as { text: string } | undefined;
      if (!file) return json({ detail: "Not included in this export" }, 404);
      const line = Number(q.get("line"));
      const end = Math.max(line, Number(q.get("end") ?? 0));
      const lines = file.text.split("\n");
      // As the engine cuts it: six lines either side, and at most 80 of a long definition.
      const first = Math.max(1, line - 6);
      const last = Math.min(lines.length, Math.max(Math.min(end, line + 80), line + 12));
      return json({ path, first, text: lines.slice(first - 1, last).join("\n") });
    }
    default:
      return json({ detail: "Not available in a static export" }, 404);
  }
}

if (snap) {
  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return href.startsWith("/api/") ? answer(href) : real(input, init);
  };
  document.documentElement.classList.add("static");
}
