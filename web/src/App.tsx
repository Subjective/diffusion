import { CircleAlert, GitPullRequest } from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Anchor, type Question, useChat } from "./chat";
import { AskPopup } from "./components/AskPopup";
import { type ChatLinkProps, ChatPanel } from "./components/ChatPanel";
import type { AskComment } from "./components/Comments";
import { DiffPane, DiffRail } from "./components/DiffPane";
import { GuidePane } from "./components/GuidePane";
import { Home } from "./components/Home";
import { ic } from "./components/icons";
import { MapPane } from "./components/MapPane";
import { NotePeek } from "./components/NotePeek";
import { useQuestionBadges } from "./components/QuestionBadges";
import { useThreadAsk } from "./components/Threads";
import { TopBar } from "./components/TopBar";
import { refsTarget, useHunkIndex, useStepLinking } from "./lib/linking";
import { usePaneWidths } from "./lib/panes";
import { type HunkIndex, rowKey } from "./lib/refs";
import { useAsk } from "./lib/useAsk";
import { useReview } from "./review";
import { STATIC } from "./static";
import { useApp } from "./store";
import type { Step } from "./types";
import { useUI } from "./ui";

const POLL_MS = 2500;

/** Row keys an anchored question covers. */
export function questionRows(q: Question, idx: HunkIndex): { keys: string[]; files: string[] } {
  const a = q.anchor;
  if (!a) return { keys: [], files: [] };
  if (a.refs?.length) return refsTarget(a.refs, idx);
  if (a.pfrom == null || a.pto == null) return { keys: [], files: [a.file] };
  // The diff's rows in the range, and every line in it: notes on expanded context or in a file tab are on lines
  // the hunks don't have.
  const pos = new Set<number>();
  for (const rows of idx.rows.values())
    for (const r of rows) if (r.file === a.file && r.pos >= a.pfrom && r.pos <= a.pto) pos.add(r.pos);
  for (let n = Math.ceil(a.pfrom); n <= a.pto; n++) pos.add(n);
  const keys = [...pos].sort((x, y) => x - y).map((n) => rowKey(a.file, n));
  return { keys, files: [a.file] };
}

export function App() {
  const { theme, chatOpen, pr, error, loading, url, load, toggleChat } = useApp();
  const hasMap = useApp((s) => !!s.guide?.views?.length);
  const map = useUI((s) => s.mode === "map") && hasMap;
  const onGitHub = useReview((s) => !!s.state?.available && !s.state.error);
  const conv = useUI((s) => s.mode === "pr") && onGitHub;
  const noDiff = useUI((s) => !s.diffOpen);
  const panes = usePaneWidths(chatOpen, map);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: load the target from the link once, on mount.
  useEffect(() => {
    if (url && !pr) void load();
  }, []);

  // New guide versions (a resubmit, an edit from chat) show up without a reload.
  const loaded = !!pr;
  useEffect(() => {
    if (!loaded || STATIC) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void useApp.getState().refresh();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [loaded]);

  const files = useApp((s) => s.files);
  const skippable = useApp((s) => s.guide?.skippable);
  useEffect(() => {
    if (!pr) return;
    const skip = new Set([...files.filter((f) => f.skip).map((f) => f.path), ...(skippable?.map((s) => s.file) ?? [])]);
    useUI
      .getState()
      .init(
        `${pr.owner}/${pr.repo}#${pr.number}@${pr.head_sha.slice(0, 12)}`,
        Object.fromEntries([...skip].map((p) => [p, true])),
      );
    useChat.getState().reset(pr.url);
  }, [pr, files, skippable]);

  const link = useStepLinking();
  const idx = useHunkIndex();

  // Step dots anywhere in the diff link back to their step.
  const onOver = (e: React.MouseEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>(".diffpane [data-step]");
    const id = el ? Number(el.dataset.step) : null;
    const sub = el?.dataset.sub ? Number(el.dataset.sub) : null;
    const ui = useUI.getState();
    if ((id !== ui.hoverStep || sub !== ui.hoverSub) && (id != null || (e.target as HTMLElement).closest(".diffpane")))
      link.hover(id, sub);
  };
  const onClick = (e: React.MouseEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>(".diffpane [data-step]");
    if (!el) return;
    e.stopPropagation();
    const id = Number(el.dataset.step);
    const sub = el.dataset.sub ? Number(el.dataset.sub) : null;
    link.focus(id, sub);
    const sel = sub == null ? `.step[data-step="${id}"]` : `.sub[data-step="${id}"][data-sub="${sub}"]`;
    document.querySelector(sel)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };

  // Question ⇄ lines linking
  const [hoverQ, setHoverQ] = useState<string | null>(null);
  const [flashQ, setFlashQ] = useState<{ id: string; n: number } | null>(null);
  const onHoverQ = useCallback(
    (id: string | null) => {
      setHoverQ(id);
      const q = id ? useChat.getState().chat.questions.find((x) => x.id === id) : null;
      useUI.getState().setHover(q ? questionRows(q, idx).keys : []);
    },
    [idx],
  );
  const onFocusQ = useCallback(
    (q: Question) => {
      const t = questionRows(q, idx);
      useUI.getState().focus(t.keys, t.files);
    },
    [idx],
  );
  const { ask, close, open, edit } = useAsk();
  /** A line note waiting to be sent reopens in the popup it was written in, to edit. */
  const editQ = useCallback(
    (id: string, el: Element | null) => {
      const q = useChat.getState().chat.questions.find((x) => x.id === id);
      if (!q?.anchor || q.status !== "staged") return false;
      const r = (el ?? document.querySelector(`[data-q="${id}"]`))?.getBoundingClientRect();
      setHoverQ(null);
      edit(q.id, q.text, q.anchor, questionRows(q, idx).keys, r?.left ?? innerWidth / 2, r?.bottom ?? innerHeight / 2);
      return true;
    },
    [edit, idx],
  );
  const revealQ = useCallback(
    (id: string) => {
      if (editQ(id, document.querySelector(`.qb[data-q="${id}"]`))) return;
      toggleChat(true);
      setFlashQ((f) => ({ id, n: (f?.n ?? 0) + 1 }));
      requestAnimationFrame(() =>
        document
          .querySelector(`[data-ans="${id}"], .q-row[data-q="${id}"]`)
          ?.scrollIntoView({ block: "center", behavior: "smooth" }),
      );
    },
    [toggleChat, editQ],
  );
  const chatLink: ChatLinkProps = { onHoverQ, onFocusQ, onEditQ: editQ, hoverQ, flashQ };
  const badges = useQuestionBadges(hoverQ, onHoverQ, revealQ);
  const askComment: AskComment = useCallback(
    (c, keys, at) => {
      const rows = keys
        .map((k) => document.querySelector<HTMLElement>(`tr.ln[data-rk="${CSS.escape(k)}"]`))
        .filter((r): r is HTMLElement => !!r);
      open(rows, at.x, at.y, { comment: `${c.title}. ${c.text}`, commentTitle: c.title });
    },
    [open],
  );

  // Ask the agent about a GitHub thread: the line popup on its lines, with the conversation attached.
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    useThreadAsk.setState({
      ask: (t, x, y) => {
        if (t.start == null || t.end == null) return;
        const attr = t.side === "old" ? "data-old" : "data-new";
        const rows: HTMLElement[] = [];
        for (let n = t.start; n <= t.end; n++) {
          const r = document.querySelector<HTMLElement>(`tr.ln[data-file="${CSS.escape(t.path)}"][${attr}="${n}"]`);
          if (r) rows.push(r);
        }
        const first = t.comments[0];
        const text = t.comments.map((c) => `${c.author}: ${c.body}`).join("\n\n");
        openRef.current(rows, x, y, {
          comment: `GitHub review thread.\n\n${text}`,
          commentTitle: `${first.author}: ${first.body.split("\n")[0]}`,
        });
      },
    });
    return () => useThreadAsk.setState({ ask: null });
  }, []);

  const askStep = useCallback(
    (s: Step) => {
      toggleChat(true);
      useChat.getState().ask(`Walk me through step ${s.id}.`, {
        file: "",
        start: 0,
        end: 0,
        side: "new",
        code: "",
        step: s.id,
        stepTitle: s.title,
        stepKind: s.kind,
        refs: s.refs,
      });
    },
    [toggleChat],
  );
  // On a GitHub PR you can see as yourself, the line popup can also write review comments.
  const reviewable = useReview((s) => !!s.state?.available && !s.state.error && !!s.state.viewer);
  const toGithub = useMemo(() => {
    const comment = (body: string, a: Anchor) => ({ path: a.file, side: a.side, start: a.start, end: a.end, body });
    return {
      onPending: (text: string, a: Anchor) => useReview.getState().addPending(comment(text, a)),
      onComment: (text: string, a: Anchor) => void useReview.getState().commentNow(comment(text, a)),
    };
  }, []);
  return (
    <>
      <TopBar />
      {error && (
        <div className="banner err" role="alert">
          {ic(CircleAlert, 15)}
          <span>{error}</span>
        </div>
      )}
      {!pr ? (
        url || loading ? (
          <main className="landing">
            <div className="landing-i">
              {loading ? <span className="spin">{ic(GitPullRequest, 22)}</span> : ic(GitPullRequest, 22)}
            </div>
          </main>
        ) : (
          <Home />
        )
      ) : (
        <main
          className={`app${chatOpen ? "" : " no-chat"}${noDiff ? " no-diff" : ""}`}
          id="app"
          style={{ "--chat-w": `${panes.chat}px`, "--guide-w": `${panes.guide}px` } as CSSProperties}
          onMouseOver={onOver}
          onClickCapture={onClick}
        >
          {map ? (
            <MapPane onWidth={panes.setGuide} />
          ) : (
            <GuidePane onAskStep={STATIC ? undefined : askStep} onWidth={panes.setGuide} conversation={conv} />
          )}
          <DiffPane extras={badges} onAskComment={askComment} />
          {noDiff && <DiffRail />}
          {STATIC ? null : chatOpen ? (
            <ChatPanel onWidth={panes.setChat} link={chatLink} />
          ) : (
            <aside className="chat" />
          )}
        </main>
      )}
      {!STATIC && (
        <AskPopup
          state={ask}
          onClose={close}
          onAsk={(text, a) => {
            useChat.getState().ask(text, a);
            useApp.getState().toggleChat(true);
          }}
          onStage={(text, a) => {
            useChat.getState().stage(text, a);
            useApp.getState().toggleChat(true);
          }}
          onEdit={(id, text) => useChat.getState().editStaged(id, text)}
          github={reviewable ? toGithub : undefined}
        />
      )}
      {!ask && <NotePeek id={hoverQ} />}
    </>
  );
}
