import asyncio
import json

import httpx
import pytest

from diffusion.agent import DoneEvent, TextEvent, ToolEvent
from diffusion.app import Deps, create_app
from diffusion.config import Config
from diffusion.github import GitHubError, PRMeta, PRRef
from diffusion.hunks import parse_diff
from diffusion.pipeline import Prepared
from diffusion.store import Store

URL = "https://github.com/acme/web/pull/7"


def parse_sse(text):
    out = []
    for block in text.strip().split("\n\n"):
        lines = dict(line.split(": ", 1) for line in block.splitlines())
        out.append((lines["event"], json.loads(lines["data"])))
    return out


def guide_for(prep, tldr="t"):
    """A draft that covers every changed file whole, as an agent would cite it."""
    files = [f.path for f in prep.index.files]
    return {
        "label": "Everything",
        "tldr": tldr,
        "steps": [{"title": "All", "kind": "core", "summary": "s", "refs": [{"file": f} for f in files]}],
    }


def submit(deps, prep, raw, source="agent", **meta):
    from diffusion.validate import check

    draft, g = check(raw, prep.index)
    record = {
        **g.model_dump(by_alias=True),
        "meta": {"head_sha": prep.meta.head_sha, "source": source, **meta},
    }
    return deps.store.save_guide(
        prep.meta.ref.key, prep.meta.head_sha, record, draft.model_dump(by_alias=True), prep.meta.summary()
    )


@pytest.fixture
def setup(upstream, checkout, tmp_path):
    meta = PRMeta(PRRef("github.com", "acme", "web", 7), "T", "", "jy", "main", "feature",
                  upstream.base_sha, upstream.head_sha, 1, 1, 1)  # fmt: skip
    prep = Prepared(meta, checkout, parse_diff(checkout.diff()))
    cfg = Config(cache_dir=tmp_path / "c")
    runners: dict = {}
    deps = Deps(cfg, lambda h: runners["chat"], lambda cfg, url: prep, Store(cfg.cache_dir))
    client = httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app(deps)), base_url="http://t")
    return client, runners, deps, prep


async def test_pr_endpoint_returns_files_and_hunks(setup):
    client, *_ = setup
    r = await client.get("/api/pr", params={"url": URL})
    assert r.status_code == 200
    body = r.json()
    assert body["pr"]["number"] == 7 and body["guide"] is None
    by = {f["path"]: f for f in body["files"]}
    assert by["package-lock.json"]["skip"] == "lockfile"
    assert by["src/auth/session.ts"]["skip"] is None
    assert by["src/auth/session.ts"]["hunks"][0]["id"].startswith("H")


async def test_file_endpoint_serves_any_tracked_file_at_head(setup):
    client, *_ = setup
    r = await client.get("/api/file", params={"url": URL, "path": "src/auth/types.ts"})
    assert r.status_code == 200
    assert r.json()["text"].count("expiresAt") == 1
    # files outside the diff open in tabs; paths the head doesn't track don't
    tree = (await client.get("/api/tree", params={"url": URL})).json()["files"]
    assert "src/auth/types.ts" in tree and tree == sorted(tree)
    other = next(f for f in tree if f.endswith((".ts", ".json", ".md")) and f != "src/auth/types.ts")
    assert (await client.get("/api/file", params={"url": URL, "path": other})).status_code == 200
    for bad in ("nope.md", "../etc/passwd", "HEAD"):
        assert (await client.get("/api/file", params={"url": URL, "path": bad})).status_code == 404


async def test_definition_endpoint_finds_imported_definitions(setup):
    client, *_ = setup
    r = await client.get(
        "/api/definition", params={"url": URL, "symbol": "refreshTokens", "path": "src/auth/session.ts"}
    )
    assert r.status_code == 200
    m = r.json()["matches"][0]
    assert m["path"] == "src/api/client.ts"
    assert m["text"].startswith("export async function refreshTokens")
    r = await client.get("/api/definition", params={"url": URL, "symbol": "a b", "path": "x"})
    assert r.status_code == 400


async def test_scopes_endpoint_gives_both_sides(setup):
    client, *_ = setup
    r = await client.get("/api/scopes", params={"url": URL, "path": "src/auth/session.ts"})
    assert r.status_code == 200
    body = r.json()
    assert body["new"][0] == {"line": 4, "end": 25, "text": "export class SessionManager {"}
    assert {"line": 13, "end": 15, "text": "  private schedule(at: number) {"} in body["new"]
    assert body["old"][0]["line"] == 3 and body["old"][0]["end"] == 13
    r = await client.get("/api/scopes", params={"url": URL, "path": "src/auth/types.ts", "old_path": "x"})
    assert r.json()["old"] == []
    assert (await client.get("/api/scopes", params={"url": URL, "path": "nope.ts"})).status_code == 404


async def test_bad_url_is_400(setup):
    client, *_ = setup
    r = await client.get("/api/pr", params={"url": "nope"})
    assert r.status_code == 400


async def test_guide_versions(setup):
    client, _, deps, prep = setup
    assert (await client.get("/api/guides", params={"url": URL})).json()["versions"] == []
    assert submit(deps, prep, guide_for(prep, "one")) == 1
    assert submit(deps, prep, guide_for(prep, "two"), source="chat") == 2

    body = (await client.get("/api/pr", params={"url": URL})).json()
    assert body["guide"]["tldr"] == "two" and body["guide"]["version"] == 2
    assert [(v["version"], v["source"], v["label"]) for v in body["versions"]] == [
        (1, "agent", "Everything"),
        (2, "chat", "Everything"),
    ]
    assert body["guide"]["uncovered"] == []
    first = (await client.get("/api/pr", params={"url": URL, "v": 1})).json()["guide"]
    assert first["tldr"] == "one"
    assert (await client.get("/api/guide", params={"url": URL, "v": 1})).json()["tldr"] == "one"
    assert (await client.get("/api/guide", params={"url": URL, "v": 9})).status_code == 404
    polled = (await client.get("/api/guides", params={"url": URL})).json()
    assert polled["head_sha"] == prep.meta.head_sha and len(polled["versions"]) == 2


async def test_targets_list_what_was_reviewed(setup):
    client, _, deps, prep = setup
    assert (await client.get("/api/targets")).json() == []
    submit(deps, prep, guide_for(prep))
    submit(deps, prep, guide_for(prep))
    deps.store.save_chat(prep.meta.ref.key, {"id": "c1", "turns": [{}], "updated_at": 4e9})
    deps.store.save_chat(
        prep.meta.ref.key, {"id": "c2", "turns": [], "updated_at": 5e9}
    )  # never asked anything
    [t] = (await client.get("/api/targets")).json()
    assert (t["url"], t["title"], t["head_ref"], t["label"]) == (URL, "T", "feature", "Everything")
    assert (t["versions"], t["chats"], t["updated_at"]) == (2, 1, 4e9)


async def test_polling_after_a_push_does_not_re_prepare(setup):
    """After a push with no new guide yet, the latest guide is for the old head; polls mustn't prepare again."""
    import dataclasses

    client, _, deps, prep = setup
    submit(deps, prep, guide_for(prep))
    pushed = dataclasses.replace(prep, meta=dataclasses.replace(prep.meta, head_sha="f" * 40))
    calls = []

    def prepare(cfg, url):
        calls.append(url)
        return pushed

    deps.prepare = prepare
    assert (await client.get("/api/pr", params={"url": URL})).json()["pr"]["head_sha"] == "f" * 40
    for _ in range(3):
        assert (await client.get("/api/guides", params={"url": URL})).status_code == 200
    assert len(calls) == 1


async def test_health_marks_the_app(setup):
    client, *_ = setup
    h = (await client.get("/api/health")).json()
    assert h["ok"] and h["app"] == "diffusion"


async def test_chat_answer_can_edit_the_guide(setup):
    client, runners, deps, prep = setup
    from diffusion.agent import TextEvent

    submit(deps, prep, guide_for(prep, "before"), harness="codex", session="th_1")
    seen = []
    edited = json.dumps({**guide_for(prep, "after"), "label": ""})

    async def runner(req):
        seen.append(req)
        yield TextEvent(f"Done, I split it.\n```diffusion-guide\n{edited}\n```\n")
        yield DoneEvent(1, 0.0, False, "fork-1")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL})).json()["id"]
    r = await client.post(
        f"/api/chats/{cid}/turn", json={"url": URL, "version": 1, "questions": [{"n": 1, "text": "Split it"}]}
    )
    evs = parse_sse(r.text)
    assert ("guide", {"n": 1, "version": 2}) in evs and evs[-1][0] == "done"
    text = "".join(d["text"] for e, d in evs if e == "delta")
    assert "diffusion-guide" not in text and text.startswith("Done")
    # the guide's codex session is forked, not written into
    assert seen[0].resume == "th_1" and seen[0].fork is True

    g = (await client.get("/api/pr", params={"url": URL})).json()
    assert g["guide"]["tldr"] == "after" and g["guide"]["label"] == "Edited in chat"
    assert g["guide"]["meta"]["source"] == "chat" and g["guide"]["meta"]["chat"] == cid
    stored = (await client.get(f"/api/chats/{cid}", params={"url": URL})).json()
    assert stored["turns"][0]["guide_version"] == 2 and stored["session_id"] == "fork-1"


async def test_chat_bad_guide_block_is_explained_not_saved(setup):
    client, runners, deps, prep = setup
    from diffusion.agent import TextEvent

    async def runner(req):
        yield TextEvent('ok\n```diffusion-guide\n{"steps": 3}\n```')
        yield DoneEvent(1, 0.0, False, "s")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL})).json()["id"]
    evs = parse_sse(
        (
            await client.post(
                f"/api/chats/{cid}/turn", json={"url": URL, "questions": [{"n": 1, "text": "x"}]}
            )
        ).text
    )
    assert "wasn't saved" in "".join(d["text"] for e, d in evs if e == "delta")
    assert (await client.get("/api/guides", params={"url": URL})).json()["versions"] == []


async def test_guide_chat_continues_the_guide_session(setup):
    client, runners, deps, prep = setup
    from diffusion.agent import TextEvent

    submit(deps, prep, guide_for(prep), harness="codex", session="th_1")
    seen = []

    async def runner(req):
        seen.append((req.resume, req.fork, req.adopt))
        yield TextEvent("ok")
        yield DoneEvent(1, 0.0, False, "th_1")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL, "kind": "guide"})).json()["id"]
    # one guide chat per target
    assert (await client.post("/api/chats", json={"url": URL, "kind": "guide"})).json()["id"] == cid
    for text in ("a", "b"):
        r = await client.post(
            f"/api/chats/{cid}/turn", json={"url": URL, "questions": [{"n": 1, "text": text}]}
        )
        assert parse_sse(r.text)[-1][0] == "done"
    # added to, never forked; only the first turn brings the chat's instructions
    assert seen == [("th_1", False, True), ("th_1", False, False)]
    listed = (await client.get("/api/chats", params={"url": URL})).json()
    assert [(c["id"], c["kind"], c["harness"]) for c in listed] == [(cid, "guide", "codex")]


async def test_a_chat_no_session_decides_runs_on_the_agent_shown(setup):
    # A guide written by hand: the reviewer's default agent, which the UI shows, is the one that answers.
    client, runners, deps, prep = setup
    from diffusion.agent import TextEvent

    submit(deps, prep, guide_for(prep))

    async def runner(req):
        yield TextEvent("ok")
        yield DoneEvent(1, 0.0, False, "th_9")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL})).json()["id"]
    body = {"url": URL, "questions": [{"n": 1, "text": "a"}], "harness": "codex"}
    assert parse_sse((await client.post(f"/api/chats/{cid}/turn", json=body)).text)[-1][0] == "done"
    listed = (await client.get("/api/chats", params={"url": URL})).json()
    assert [c["harness"] for c in listed] == ["codex"]


async def test_guide_chat_is_stored_by_its_first_turn(setup):
    # The UI shows the guide chat from GET without creating it, so asking in it must work straight away.
    client, runners, deps, prep = setup
    from diffusion.agent import TextEvent

    submit(deps, prep, guide_for(prep), harness="codex", session="th_1")

    async def runner(req):
        yield TextEvent("ok")
        yield DoneEvent(1, 0.0, False, "th_1")

    runners["chat"] = runner
    r = await client.post("/api/chats/guide/turn", json={"url": URL, "questions": [{"n": 1, "text": "hi"}]})
    assert r.status_code == 200
    assert parse_sse(r.text)[-1][0] == "done"
    assert [c["id"] for c in (await client.get("/api/chats", params={"url": URL})).json()] == ["guide"]


async def test_guide_chat_without_a_session_says_so(setup):
    client, runners, deps, prep = setup
    submit(deps, prep, guide_for(prep), harness="cursor", session="c1")
    runners["chat"] = None
    cid = (await client.post("/api/chats", json={"url": URL, "kind": "guide"})).json()["id"]
    evs = parse_sse(
        (
            await client.post(
                f"/api/chats/{cid}/turn", json={"url": URL, "questions": [{"n": 1, "text": "x"}]}
            )
        ).text
    )
    assert evs[-1][0] == "error" and "can't be continued" in evs[-1][1]["message"]


async def test_fork_failure_falls_back_to_a_fresh_session(setup):
    client, runners, deps, prep = setup
    from diffusion.agent import TextEvent

    submit(deps, prep, guide_for(prep), harness="claude-code", session="gone", cwd="/nope")
    seen = []

    async def runner(req):
        seen.append((req.resume, req.fork))
        if req.fork:
            yield DoneEvent(0, None, True, None, "No conversation found")
            return
        yield TextEvent("hi")
        yield DoneEvent(1, 0.0, False, "fresh")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL})).json()["id"]
    evs = parse_sse(
        (
            await client.post(
                f"/api/chats/{cid}/turn", json={"url": URL, "questions": [{"n": 1, "text": "x"}]}
            )
        ).text
    )
    assert evs[-1][0] == "done" and seen == [("gone", True), (None, False)]


async def test_chat_lifecycle(setup):
    client, runners, deps, prep = setup
    seen = []

    async def chat_runner(req):
        seen.append(req)
        yield ToolEvent("Grep", "Grep end")
        from diffusion.agent import TextEvent

        if "## Q2" in req.prompt:
            yield TextEvent("### Q1\nfirst\n### Q2\nsecond")
        else:
            yield TextEvent("only answer")
        yield DoneEvent(1, 0.0, False, f"sess-{len(seen)}")

    runners["chat"] = chat_runner
    assert (await client.get("/api/chats", params={"url": URL})).json() == []
    chat = (await client.post("/api/chats", json={"url": URL})).json()
    cid = chat["id"]
    assert (await client.get("/api/chats", params={"url": URL})).json() == []  # empty chats hidden

    anchor = {"file": "src/auth/types.ts", "start": 4, "end": 4, "code": "  expiresAt: number;"}
    r = await client.post(f"/api/chats/{cid}/turn", json={"url": URL, "questions": [
        {"n": 1, "text": "Why?", "anchor": anchor}, {"n": 2, "text": "Overall?"}]})  # fmt: skip
    evs = parse_sse(r.text)
    assert [e for e, _ in evs] == ["tool", "delta", "delta", "done"]
    assert {d["n"]: d["text"] for e, d in evs if e == "delta"} == {1: "first\n", 2: "second"}

    r2 = await client.post(
        f"/api/chats/{cid}/turn", json={"url": URL, "questions": [{"n": 3, "text": "More?"}]}
    )
    evs2 = parse_sse(r2.text)
    assert evs2[-1][0] == "done"
    assert seen[0].resume is None and seen[1].resume == "sess-1"

    stored = (await client.get(f"/api/chats/{cid}", params={"url": URL})).json()
    assert [t["answers"] for t in stored["turns"]] == [{"1": "first\n", "2": "second"}, {"3": "only answer"}]
    assert stored["turns"][0]["questions"][0]["anchor"]["file"] == "src/auth/types.ts"
    assert stored["session_id"] == "sess-2"

    listing = (await client.get("/api/chats", params={"url": URL})).json()
    assert listing == [{**listing[0], "id": cid, "title": "Why?", "questions": 3, "anchored": 1}]

    other = (await client.post("/api/chats", json={"url": URL})).json()
    assert other["session_id"] is None and other["id"] != cid


async def test_chat_errors(setup):
    client, runners, deps, _ = setup
    assert (
        await client.post("/api/chats/nope/turn", json={"url": URL, "questions": [{"n": 1, "text": "x"}]})
    ).status_code == 404
    cid = (await client.post("/api/chats", json={"url": URL})).json()["id"]
    dup = [{"n": 1, "text": "a"}, {"n": 1, "text": "b"}]
    assert (
        await client.post(f"/api/chats/{cid}/turn", json={"url": URL, "questions": dup})
    ).status_code == 400

    async def failing(req):
        from diffusion.agent import TextEvent

        yield TextEvent("partial")
        yield DoneEvent(1, None, True, None, "boom")

    runners["chat"] = failing
    evs = parse_sse(
        (
            await client.post(
                f"/api/chats/{cid}/turn", json={"url": URL, "questions": [{"n": 1, "text": "x"}]}
            )
        ).text
    )
    assert evs[-1] == ("error", {"message": "boom"})
    t = (await client.get(f"/api/chats/{cid}", params={"url": URL})).json()["turns"][0]
    assert t["status"] == "error" and t["answers"]["1"] == "partial"


async def test_thinking_streams_and_is_kept_with_the_turn(setup):
    client, runners, deps, _ = setup
    from diffusion.agent import TextEvent, ThinkingEvent

    async def runner(req):
        yield ThinkingEvent("Look at ")
        yield ThinkingEvent("the timer.")
        yield ToolEvent("Read", "Read session.ts")
        yield TextEvent("ans")
        yield DoneEvent(1, 0, False, "s")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL})).json()["id"]
    body = {"url": URL, "questions": [{"n": 0, "text": "x"}]}
    evs = parse_sse((await client.post(f"/api/chats/{cid}/turn", json=body)).text)
    assert [e for e, _ in evs] == ["thinking", "thinking", "tool", "delta", "done"]
    assert "seconds" in evs[-1][1]
    t = (await client.get(f"/api/chats/{cid}", params={"url": URL})).json()["turns"][0]
    assert t["trace"] == [{"think": "Look at the timer."}, {"tool": "Read session.ts"}] and t["seconds"] >= 0


async def test_failed_tool_calls_are_marked_in_the_trace(setup):
    client, runners, deps, _ = setup
    from diffusion.agent import TextEvent, ToolFailedEvent

    async def runner(req):
        yield ToolEvent("mcp__x__post_message", "post_message", "tu_1")
        yield ToolFailedEvent("tu_1")
        yield ToolEvent("Read", "Read session.ts", "tu_2")
        yield TextEvent("ans")
        yield DoneEvent(1, 0, False, "s")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL})).json()["id"]
    body = {"url": URL, "questions": [{"n": 0, "text": "x"}]}
    evs = parse_sse((await client.post(f"/api/chats/{cid}/turn", json=body)).text)
    assert ("tool_failed", {"id": "tu_1"}) in evs
    t = (await client.get(f"/api/chats/{cid}", params={"url": URL})).json()["turns"][0]
    assert t["trace"] == [
        {"tool": "post_message", "id": "tu_1", "failed": True},
        {"tool": "Read session.ts", "id": "tu_2"},
    ]


async def test_overlapping_turns_serialize_and_both_persist(setup):
    client, runners, deps, _ = setup
    from diffusion.agent import TextEvent

    gate = asyncio.Event()
    resumes = []

    async def runner(req):
        resumes.append(req.resume)
        if "A" in req.prompt:
            await gate.wait()
        yield TextEvent("ans")
        yield DoneEvent(1, 0, False, f"sess-{len(resumes)}")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL})).json()["id"]

    def turn(text):
        body = {"url": URL, "questions": [{"n": 0, "text": text}]}
        return client.post(f"/api/chats/{cid}/turn", json=body)

    a = asyncio.create_task(turn("A"))
    await asyncio.sleep(0.05)
    b = asyncio.create_task(turn("B"))
    await asyncio.sleep(0.05)
    assert resumes == [None]  # B waits for A
    gate.set()
    await asyncio.gather(a, b)
    assert resumes == [None, "sess-1"]  # B continues A's session
    stored = (await client.get(f"/api/chats/{cid}", params={"url": URL})).json()
    assert [t["questions"][0]["text"] for t in stored["turns"]] == ["A", "B"]
    assert all(t["status"] == "done" for t in stored["turns"]) and stored["session_id"] == "sess-2"


async def test_local_target_end_to_end(tmp_path):
    """Real prepare of a local branch, a guide saved for it, served over HTTP."""
    from sample import build_sample_repo

    from diffusion.pipeline import local_target, prepare

    repo = tmp_path / "sample"
    build_sample_repo(repo)
    target = local_target(repo, "main", "feature")
    cfg = Config(cache_dir=tmp_path / "c")
    deps = Deps(cfg, lambda h: None, prepare, Store(cfg.cache_dir))  # type: ignore[arg-type]
    client = httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app(deps)), base_url="http://t")

    pr = (await client.get("/api/pr", params={"url": target})).json()
    assert pr["pr"]["local"] is True and pr["pr"]["url"] == target and pr["guide"] is None
    prep = prepare(cfg, target)
    submit(deps, prep, guide_for(prep, "local!"))
    g = (await client.get("/api/pr", params={"url": target})).json()["guide"]
    assert g["tldr"] == "local!" and g["uncovered"] == []


async def test_guide_chat_history_is_the_sessions_transcript(setup, tmp_path, monkeypatch):
    client, runners, deps, prep = setup
    import json

    from diffusion.agent import TextEvent

    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "claude"))
    submit(deps, prep, guide_for(prep), harness="claude-code", session="s1")
    path = tmp_path / "claude/projects/-repo/s1.jsonl"
    path.parent.mkdir(parents=True)

    def log(*entries):
        with path.open("a") as f:
            f.writelines(json.dumps(e) + "\n" for e in entries)

    def said(role, text):
        return {
            "type": role,
            "message": {
                "role": role,
                "content": text if role == "user" else [{"type": "text", "text": text}],
            },
        }

    log(said("user", "write the guide"), said("assistant", "written"))
    # before anything is asked here, the guide chat already shows the conversation that wrote the guide
    got = (await client.get("/api/chats/guide", params={"url": URL})).json()
    assert [(t["questions"][0]["text"], t["answers"]["0"]) for t in got["turns"]] == [
        ("write the guide", "written")
    ]
    assert got["harness"] == "claude-code"

    async def runner(req):
        log(said("user", req.prompt), said("assistant", "ok"))
        yield TextEvent("ok")
        yield DoneEvent(1, 0.0, False, "s1")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL, "kind": "guide"})).json()["id"]
    await client.post(f"/api/chats/{cid}/turn", json={"url": URL, "questions": [{"n": 1, "text": "why?"}]})
    log(said("user", "from the terminal"), said("assistant", "sure"))
    got = (await client.get(f"/api/chats/{cid}", params={"url": URL})).json()
    assert [t["questions"][0]["text"] for t in got["turns"]] == [
        "write the guide",
        "why?",
        "from the terminal",
    ]
    assert got["turns"][1]["answers"] == {"1": "ok"}  # Diffusion's own record of its turn


async def test_guide_chat_asks_the_reviewer_before_tools_its_settings_dont_allow(setup):
    client, runners, deps, prep = setup
    import asyncio

    from diffusion.agent import TextEvent

    submit(deps, prep, guide_for(prep), harness="claude-code", session="s1")
    seen = []

    async def runner(req):
        seen.append(req.mode)
        ok = await req.approve("Bash", "Ran rm -rf build", {"command": "rm -rf build"})
        no = await req.approve("Edit", "Edit a.ts", {"file_path": "a.ts"})
        ok, no = ok == "allow", no == "allow"
        yield TextEvent(f"{ok} {no}")
        yield DoneEvent(1, 0.0, False, "s1")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL, "kind": "guide"})).json()["id"]
    body = {"url": URL, "questions": [{"n": 1, "text": "clean up"}], "mode": "default"}
    waiting = (
        client._transport.app.state.approvals
    )  # the SSE stream is buffered here, so answer from the side

    async def reviewer():
        for allow in (True, False):
            while not waiting:
                await asyncio.sleep(0.01)
            (aid,) = list(waiting)
            r = await client.post(
                f"/api/chats/{cid}/approve", json={"id": aid, "decision": "allow" if allow else "deny"}
            )
            assert r.status_code == 200
            while aid in waiting:
                await asyncio.sleep(0.01)

    r, _ = await asyncio.wait_for(
        asyncio.gather(client.post(f"/api/chats/{cid}/turn", json=body), reviewer()), timeout=10
    )
    events = parse_sse(r.text)
    asked = [d for e, d in events if e == "approval"]
    assert [(a["tool"], a["summary"], a["input"]) for a in asked] == [
        ("Bash", "Ran rm -rf build", {"command": "rm -rf build"}),
        ("Edit", "Edit a.ts", {"file_path": "a.ts"}),
    ]
    assert ("delta", {"n": 1, "text": "True False"}) in events and seen == ["default"]
    assert (
        await client.post(f"/api/chats/{cid}/approve", json={"id": "nope", "decision": "allow"})
    ).status_code == 404


async def test_switching_mode_mid_turn_reaches_the_session_and_lets_waiting_asks_through(setup):
    client, runners, deps, prep = setup
    from diffusion.agent import TextEvent

    submit(deps, prep, guide_for(prep), harness="claude-code", session="s1")

    got = []

    async def runner(req):
        said = await req.approve("Bash", "Ran npm test", {"command": "npm test"})
        got.append((said, req.modes.get_nowait()))
        yield TextEvent("ok")
        yield DoneEvent(1, 0.0, False, "s1")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL, "kind": "guide"})).json()["id"]
    body = {"url": URL, "questions": [{"n": 1, "text": "test it"}], "mode": "default"}
    waiting = client._transport.app.state.approvals

    async def reviewer():
        while not waiting:
            await asyncio.sleep(0.01)
        (aid,) = list(waiting)
        # Accept edits doesn't cover a command; Auto does
        r = await client.post(f"/api/chats/{cid}/mode", json={"mode": "acceptEdits"})
        assert r.json() == {"ok": True, "answered": []}
        r = await client.post(f"/api/chats/{cid}/mode", json={"mode": "auto"})
        assert r.json() == {"ok": True, "answered": [aid]}

    await asyncio.wait_for(
        asyncio.gather(client.post(f"/api/chats/{cid}/turn", json=body), reviewer()), timeout=10
    )
    assert got == [("allow", "acceptEdits")]
    assert (await client.post(f"/api/chats/{cid}/mode", json={"mode": "auto"})).json()["ok"] is False


def test_each_agent_runs_in_its_own_modes():
    from diffusion.agent import mode_for

    assert mode_for("claude-code", "plan") == "plan"
    assert mode_for("claude-code", "full-access") == "default"  # not one of Claude Code's
    assert mode_for("codex", "full-access") == "full-access"
    assert mode_for("codex", "default") == "auto"  # Codex's default
    assert mode_for("cursor", "auto") == "read-only"


async def test_forks_run_in_the_mode_asked(setup):
    client, runners, deps, prep = setup
    from diffusion.agent import TextEvent

    seen = []

    async def runner(req):
        seen.append((req.mode, req.native))
        yield TextEvent("ok")
        yield DoneEvent(1, 0.0, False, "s")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL})).json()["id"]
    body = {"url": URL, "questions": [{"n": 1, "text": "x"}], "mode": "auto"}
    await client.post(f"/api/chats/{cid}/turn", json=body)
    assert seen == [("auto", True)]


async def test_stop_ends_a_running_turn_and_closes_the_agent(setup):
    client, runners, deps, prep = setup
    import asyncio

    from diffusion.agent import TextEvent

    submit(deps, prep, guide_for(prep), harness="claude-code", session="s1")
    started, closed = asyncio.Event(), []

    async def runner(req):
        try:
            yield TextEvent("partial")
            started.set()
            await asyncio.sleep(30)  # still working when stopped
            yield TextEvent(" never")
        finally:
            closed.append(True)

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL, "kind": "guide"})).json()["id"]
    body = {"url": URL, "questions": [{"n": 1, "text": "long job"}]}

    async def stopper():
        await started.wait()
        assert (await client.post(f"/api/chats/{cid}/stop")).json() == {"ok": True}

    r, _ = await asyncio.wait_for(
        asyncio.gather(client.post(f"/api/chats/{cid}/turn", json=body), stopper()), timeout=10
    )
    events = parse_sse(r.text)
    assert ("delta", {"n": 1, "text": "partial"}) in events
    assert events[-1][0] == "done" and events[-1][1]["stopped"] is True
    assert closed == [True]
    turn = deps.store.load_chat(prep.meta.ref.key, "guide")["turns"][-1]
    assert turn["status"] == "done" and turn["stopped"] is True
    # nothing running: stopping again is a no-op
    assert (await client.post(f"/api/chats/{cid}/stop")).json() == {"ok": False}


async def test_a_command_in_the_guide_session_goes_as_typed(setup):
    client, runners, deps, prep = setup
    from diffusion.agent import TextEvent

    submit(deps, prep, guide_for(prep), harness="claude-code", session="s1")
    prompts = []

    async def runner(req):
        prompts.append(req.prompt)
        yield TextEvent("ok")
        yield DoneEvent(1, 0.0, False, "s1")

    runners["chat"] = runner
    for text in ("/code-review auth", "why?"):
        await client.post("/api/chats/guide/turn", json={"url": URL, "questions": [{"n": 1, "text": text}]})
    assert prompts[0] == "/code-review auth"
    assert prompts[1] != "why?" and "why?" in prompts[1]  # a question keeps the chat's wrapping


async def test_steer_sends_questions_into_the_running_turn(setup):
    client, runners, deps, prep = setup
    import asyncio

    from diffusion.agent import SteeredEvent, TextEvent

    submit(deps, prep, guide_for(prep), harness="claude-code", session="s1")
    started = asyncio.Event()

    async def runner(req):
        yield TextEvent("first part")
        started.set()
        text, accepted = await req.steer.get()  # the runner takes it in at its next step
        accepted.set_result(True)
        assert text.startswith("also check the timer")
        yield SteeredEvent(text)
        yield TextEvent("steered part")
        yield DoneEvent(2, 0.0, False, "s1")

    runners["chat"] = runner
    cid = (await client.post("/api/chats", json={"url": URL, "kind": "guide"})).json()["id"]
    body = {"url": URL, "questions": [{"n": 1, "text": "long job"}]}

    async def steerer():
        await started.wait()
        steer = {"questions": [{"n": 2, "text": "also check the timer"}]}
        assert (await client.post(f"/api/chats/{cid}/steer", json=steer)).json() == {"ok": True}

    r, _ = await asyncio.wait_for(
        asyncio.gather(client.post(f"/api/chats/{cid}/turn", json=body), steerer()), timeout=10
    )
    events = parse_sse(r.text)
    assert ("steered", {"ns": [2]}) in events
    assert ("delta", {"n": 2, "text": "steered part"}) in events
    assert events[-1][0] == "done" and events[-1][1]["ns"] == [1, 2]
    turn = deps.store.load_chat(prep.meta.ref.key, "guide")["turns"][-1]
    assert [q["text"] for q in turn["questions"]] == ["long job", "also check the timer"]
    assert turn["answers"] == {"1": "first part", "2": "steered part"}
    # nothing running: the client stops and sends instead
    assert (
        await client.post(f"/api/chats/{cid}/steer", json={"questions": [{"n": 3, "text": "x"}]})
    ).json() == {"ok": False}


async def test_editing_a_sent_message_rewinds_the_session_to_just_before_it(setup, monkeypatch, tmp_path):
    client, runners, deps, prep = setup
    import json as _json

    import diffusion.app as app_mod
    from diffusion.agent import TextEvent

    submit(deps, prep, guide_for(prep), harness="claude-code", session="s1")
    seen = []
    ids = iter(["u1", "u2", "u3"])

    async def runner(req):
        seen.append((req.resume_at, req.restore_files))
        yield TextEvent("ok")
        yield DoneEvent(1, 0.0, False, "s1", prompt_id=next(ids))

    runners["chat"] = runner
    for text in ("first?", "second?"):
        r = await client.post(
            "/api/chats/guide/turn", json={"url": URL, "questions": [{"n": 0, "text": text}]}
        )
    assert parse_sse(r.text)[-1][1]["uuid"] == "u2"
    # the session's transcript: u2 follows the answer to u1 (a1)
    transcript = tmp_path / "s1.jsonl"
    transcript.write_text("\n".join(_json.dumps(e) for e in [
        {"type": "user", "uuid": "u1", "parentUuid": None, "message": {"role": "user", "content": "first?"}},
        {"type": "assistant", "uuid": "a1", "parentUuid": "u1", "message": {"role": "assistant", "content": []}},
        {"type": "user", "uuid": "u2", "parentUuid": "a1", "message": {"role": "user", "content": "second?"}},
    ]))  # fmt: skip
    monkeypatch.setattr(app_mod, "find_transcript", lambda harness, session: transcript)
    body = {
        "url": URL,
        "questions": [{"n": 0, "text": "second, better?"}],
        "rewind": {"uuid": "u2", "code": True},
    }
    r = await client.post("/api/chats/guide/turn", json=body)
    assert parse_sse(r.text)[-1][0] == "done"
    assert seen[-1] == ("a1", "u2")  # resumed just before it, with the files put back as they were then
    turns = deps.store.load_chat(prep.meta.ref.key, "guide")["turns"]
    assert [t["questions"][0]["text"] for t in turns] == ["first?", "second, better?"]
    # the first message can't be edited: there's nothing before it to go back to
    body["rewind"] = {"uuid": "u1"}
    r = await client.post("/api/chats/guide/turn", json=body)
    assert parse_sse(r.text)[-1][0] == "error"


def test_editing_a_steered_message_cuts_its_turn_there():
    from diffusion.app import cut_from

    turns = [
        {
            "uuid": "u1",
            "questions": [
                {"n": 0, "text": "first?"},
                {"n": -1, "text": "and this?", "steered": 1, "uuid": "s1"},
            ],
            "answers": {"0": "a", "-1": "b"},
            "trace": [{"tool": "Read a"}, {"steered": 1}, {"tool": "Read b"}],
        },
        {"uuid": "u2", "questions": [{"n": 0, "text": "later"}], "answers": {"0": "c"}, "trace": []},
    ]
    cut_from(turns, "s1")
    assert len(turns) == 1 and [q["text"] for q in turns[0]["questions"]] == ["first?"]
    assert turns[0]["answers"] == {"0": "a"} and turns[0]["trace"] == [{"tool": "Read a"}]
    cut_from(turns, "u1")
    assert turns == []


async def test_inbox_lists_prs_with_their_guides_and_caches(setup):
    client, _, deps, prep = setup
    calls = []

    def inbox():
        calls.append(1)
        return {"login": "jy", "prs": [{"url": URL, "number": 7}, {"url": URL[:-1] + "8", "number": 8}]}

    deps.inbox = inbox
    submit(deps, prep, guide_for(prep))
    body = (await client.get("/api/inbox")).json()
    assert body["login"] == "jy" and body["error"] is None
    assert [(p["number"], p["guides"]) for p in body["prs"]] == [(7, 1), (8, 0)]
    await client.get("/api/inbox")
    assert len(calls) == 1  # reused within the minute
    await client.get("/api/inbox", params={"refresh": True})
    assert len(calls) == 2


async def test_inbox_reports_a_missing_gh_as_an_error(setup):
    client, _, deps, _ = setup

    def inbox():
        raise GitHubError("Install the GitHub CLI")

    deps.inbox = inbox
    body = (await client.get("/api/inbox")).json()
    assert body == {"login": "", "prs": [], "error": "Install the GitHub CLI"}


async def test_review_state_is_cached_and_local_targets_have_none(setup):
    client, _, deps, _ = setup
    calls = []

    def review_state(ref):
        calls.append(ref.number)
        return {
            "viewer": "jy",
            "threads": [],
            "reviewers": [],
            "checks": {"state": "none", "failing": 0, "list": []},
        }

    deps.review_state = review_state
    body = (await client.get("/api/review", params={"url": URL})).json()
    assert body["available"] and body["viewer"] == "jy"
    await client.get("/api/review", params={"url": URL})
    assert calls == [7]
    await client.get("/api/review", params={"url": URL, "refresh": True})
    assert calls == [7, 7]
    local = (await client.get("/api/review", params={"url": "local:/tmp/x#main..dev"})).json()
    assert local == {"available": False}


async def test_review_actions_go_to_github_and_return_fresh_state(setup):
    client, _, deps, _ = setup
    done, states = [], iter(["before", "after"])
    deps.review_state = lambda ref: {"viewer": next(states), "threads": [], "reviewers": []}

    def write(ref, action):
        if action.get("event") == "approve":
            raise GitHubError("GitHub said: Can not approve your own pull request")
        done.append((ref.number, action["kind"]))

    deps.review_write = write
    assert (await client.get("/api/review", params={"url": URL})).json()["viewer"] == "before"
    r = await client.post("/api/review", json={"url": URL, "action": {"kind": "resolve", "thread": "T1"}})
    assert done == [(7, "resolve")] and r.json()["viewer"] == "after"  # the cache was skipped
    r = await client.post("/api/review", json={"url": URL, "action": {"kind": "submit", "event": "approve"}})
    assert r.status_code == 400 and "approve your own" in r.json()["detail"]
    r = await client.post(
        "/api/review", json={"url": "local:/tmp/x#main..dev", "action": {"kind": "resolve"}}
    )
    assert r.status_code == 400


async def test_generate_runs_the_review_command_in_the_background_and_reports_progress(setup):
    client, runners, deps, prep = setup
    seen, release = [], asyncio.Event()

    async def agent(req):
        seen.append((req.prompt, req.cwd))
        yield ToolEvent("Read", "Read a.ts")
        await release.wait()
        yield DoneEvent(turns=2, cost_usd=None, is_error=False, session_id="s1")

    runners["chat"] = agent
    deps.inbox = lambda: {"login": "jy", "prs": [{"url": URL, "title": "T"}]}
    job = (await client.post("/api/generate", json={"url": URL})).json()
    assert job["state"] == "running"
    await asyncio.sleep(0)
    assert seen == [(f"/diffusion:review {URL}", prep.checkout.worktree)]
    # asking again while it runs doesn't start another
    assert (await client.post("/api/generate", json={"url": URL})).json()["state"] == "running"
    now = (await client.get("/api/generate", params={"url": URL})).json()
    assert now["doing"] == "Read a.ts"
    assert (await client.get("/api/inbox")).json()["prs"][0]["generating"]["state"] == "running"
    deps.store.saved_at = lambda key: 9e12  # the agent submitted its review
    release.set()
    for _ in range(20):
        await asyncio.sleep(0)
    assert (await client.get("/api/generate", params={"url": URL})).json()["state"] == "done"
    assert len(seen) == 1


async def test_a_review_being_written_asks_in_the_mode_picked(setup):
    client, runners, deps, _ = setup
    said = []

    async def agent(req):
        said.append((req.mode, await req.approve("Bash", "Run npm test", {"command": "npm test"})))
        yield DoneEvent(turns=1, cost_usd=None, is_error=False, session_id="s1")

    runners["chat"] = agent
    deps.store.saved_at = lambda key: 9e12
    await client.post("/api/generate", json={"url": URL, "mode": "acceptEdits"})
    for _ in range(5):
        await asyncio.sleep(0)
    asks = (await client.get("/api/generate", params={"url": URL})).json()["asks"]
    assert [(a["tool"], a["summary"]) for a in asks] == [("Bash", "Run npm test")]
    r = await client.post("/api/generate/mode", json={"url": URL, "mode": "auto"})
    assert r.json() == {"answered": [asks[0]["id"]]}
    for _ in range(20):
        await asyncio.sleep(0)
    job = (await client.get("/api/generate", params={"url": URL})).json()
    assert said == [("acceptEdits", "allow")] and job["state"] == "done" and job["asks"] == []
    r = await client.post("/api/generate/approve", json={"id": asks[0]["id"], "decision": "allow"})
    assert r.status_code == 404


async def test_codex_can_write_the_review(setup):
    client, runners, deps, _ = setup
    seen = []

    async def agent(req):
        seen.append(req.prompt)
        yield DoneEvent(turns=1, cost_usd=None, is_error=False, session_id="th_1")

    runners["chat"] = agent
    deps.store.saved_at = lambda key: 9e12
    job = (await client.post("/api/generate", json={"url": URL, "harness": "codex"})).json()
    assert job["harness"] == "codex"
    for _ in range(5):
        await asyncio.sleep(0)
    assert seen == [f"$diffusion:review {URL}"]
    assert (await client.get("/api/generate/harnesses")).json()["harnesses"][0] == "claude-code"


async def test_a_run_that_submits_nothing_shows_as_failed(setup):
    client, runners, _, _ = setup

    async def agent(req):
        yield TextEvent("I couldn't read the diff.")
        yield DoneEvent(turns=2, cost_usd=None, is_error=False, session_id="s1")

    runners["chat"] = agent
    await client.post("/api/generate", json={"url": URL})
    for _ in range(20):
        await asyncio.sleep(0)
    job = (await client.get("/api/generate", params={"url": URL})).json()
    assert job["state"] == "failed" and job["error"] == "It finished without submitting a review."
    assert job["text"] == "I couldn't read the diff."


async def test_a_review_being_written_can_be_stopped(setup):
    client, runners, deps, _ = setup
    seen = []

    async def agent(req):
        seen.append(req.prompt)
        yield TextEvent("Looking at the diff")
        await asyncio.Event().wait()  # runs until stopped
        yield DoneEvent(turns=1, cost_usd=None, is_error=False, session_id="s1")

    runners["chat"] = agent
    job = (await client.post("/api/generate", json={"url": URL, "focus": "the retry loop"})).json()
    assert job["state"] == "running"
    for _ in range(5):
        await asyncio.sleep(0)
    assert seen == [f"/diffusion:review {URL} the retry loop"]
    assert (await client.get("/api/generate", params={"url": URL})).json()["text"] == "Looking at the diff"
    stopped = (await client.post("/api/generate/stop", json={"url": URL})).json()
    assert stopped["state"] == "stopped"
