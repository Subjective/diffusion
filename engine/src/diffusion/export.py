"""A review as one self-contained HTML file: the UI's static build with the guide, the diff and everything
go-to-definition needs embedded, so it opens with no server (a PR artifact, a file to send)."""

from __future__ import annotations

import base64
import json
import re
from collections import defaultdict
from pathlib import Path, PurePosixPath

from fastapi.testclient import TestClient

from .app import create_app

WORD = re.compile(r"[A-Za-z_$][\w$]*")
# Files beyond the diff (where its names are defined or used) stop being added past this much text.
MAX_EXTRA_CHARS = 4_000_000


def static_dist() -> Path:
    here = Path(__file__).resolve()
    for d in (here.parent / "web-static", here.parents[3] / "web" / "dist-static"):
        if (d / "index.html").is_file():
            return d
    raise FileNotFoundError("No static UI build: run `npm run build:static` in web/")


def _lang(path: str, ext: dict[str, str]) -> str | None:
    name = PurePosixPath(path).name.lower()
    if name in ("dockerfile", "makefile"):
        return "docker" if name == "dockerfile" else "make"
    return ext.get(name.rsplit(".", 1)[-1]) if "." in name else None


def snapshot(target: str, version: int | None = None) -> dict:
    """The API answers the review page asks for, taken from the running app's own endpoints."""
    client = TestClient(create_app())

    def get(endpoint: str, **q) -> dict | None:
        """An endpoint's answer, or None where it has none (a binary or huge file, say)."""
        r = client.get(endpoint, params={"url": target, **q})
        if r.status_code >= 400:
            return None
        return r.json()

    pr = get("/api/pr", **({"v": version} if version else {}))
    guide = pr and pr.get("guide")
    if not pr or not guide:
        raise ValueError("No guide for this target yet: write one and run `diffusion submit`.")
    guide.pop("comments", None)
    shown = [v for v in pr["versions"] if v["version"] == guide["version"]]
    pr["versions"] = shown
    api: dict[str, object] = {
        "/api/pr": pr,
        "/api/guides": {"head_sha": pr["pr"]["head_sha"], "versions": shown},
        f"/api/guide?v={guide['version']}": guide,
    }

    texts: dict[str, str] = {}
    changed = [f for f in pr["files"] if f["status"] != "deleted"]
    for f in pr["files"]:
        old = {"old_path": f["old_path"]} if f.get("old_path") else {}
        if scopes := get("/api/scopes", path=f["path"], **old):
            api[f"/api/scopes?path={f['path']}"] = scopes
    for f in changed:
        if hit := get("/api/file", path=f["path"]):
            texts[f["path"]] = hit["text"]

    # Go to definition and find references, for every name in the changed files that's defined somewhere.
    definitions: dict[str, dict[str, list]] = defaultdict(dict)
    references: dict[str, dict[str, list]] = {}
    extra: set[str] = set()
    for path, text in texts.items():
        for name in sorted(set(WORD.findall(text))):
            found = (get("/api/definition", symbol=name, path=path) or {}).get("matches")
            if not found:
                continue
            definitions[name][path] = found
            extra.update(m["path"] for m in found)
            if name not in references:
                refs = (get("/api/references", symbol=name, path=path) or {}).get("matches", [])
                references[name] = {"": refs}
                extra.update(r["path"] for r in refs)
    for by in definitions.values():
        by[""] = next(iter(by.values()))

    # The files those point into, for the peek's preview and opening them in a tab.
    size = 0
    for path in sorted(extra - set(texts), key=lambda p: (p.count("/"), p)):
        if size > MAX_EXTRA_CHARS:
            break
        if hit := get("/api/file", path=path):
            texts[path] = hit["text"]
            size += len(hit["text"])
    for path, text in texts.items():
        api[f"/api/file?path={path}"] = {"path": path, "text": text}
    api["/api/tree"] = {"files": sorted(texts)}

    ext = json.loads((static_dist() / "grammars" / "index.json").read_text())
    langs = {lang for p in texts if (lang := _lang(p, ext))}
    grammars = {}
    for lang in langs:
        g = static_dist() / "grammars" / f"{lang}.json"
        if g.is_file():
            grammars[lang] = json.loads(g.read_text())

    return {
        "url": target,
        "api": api,
        "definitions": definitions,
        "references": references,
        "grammars": grammars,
    }


def render(snap: dict) -> str:
    """The static build's index.html with its script, stylesheet, icon and the snapshot inlined."""
    dist = static_dist()
    html = (dist / "index.html").read_text()

    def asset(href: str) -> str:
        return (dist / href.lstrip("/")).read_text()

    def script(m: re.Match) -> str:
        js = asset(m["src"]).replace("</script", "<\\/script")
        return f'<script type="module">{js}</script>'

    def style(m: re.Match) -> str:
        return f"<style>{asset(m['href'])}</style>"

    def icon(m: re.Match) -> str:
        svg = base64.b64encode((dist / m["href"].lstrip("/")).read_bytes()).decode()
        return f'<link rel="icon" type="image/svg+xml" href="data:image/svg+xml;base64,{svg}" />'

    data = json.dumps(snap, separators=(",", ":")).replace("<", "\\u003c")
    title = snap["api"]["/api/pr"]["pr"].get("title") or "Diffusion"
    # The data first: the inlined script may itself contain "</head>".
    html = html.replace("</head>", f"<script>window.__DIFFUSION_STATIC__={data}</script>\n  </head>", 1)
    html = html.replace("<title>Diffusion</title>", f"<title>{_escape(title)}</title>", 1)
    html = re.sub(r'<link rel="icon"[^>]*href="(?P<href>[^"]+)"[^>]*>', icon, html)
    html = re.sub(r'<script type="module"[^>]*src="(?P<src>[^"]+)"></script>', script, html)
    html = re.sub(r'<link rel="stylesheet"[^>]*href="(?P<href>[^"]+)"[^>]*>', style, html)
    return html


def _escape(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
