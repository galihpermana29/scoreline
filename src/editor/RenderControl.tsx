import { useCallback, useEffect, useRef, useState } from "react";
import { changedWords, editedWatchUrl, fetchRenderStatus, startRender, type RenderStatus } from "../api/clips";
import { Icon } from "../components/icons";

/**
 * The editor's Render button (ticket scl-lvy.8): saves the clip edit, asks
 * the server to render it into the edited video, and shows the progress.
 * When done, the edited video is one click away (it also lists in the
 * Clips screen with an Edited badge). When anything the video is drawn from
 * changes after a render - the clip edit, the 3D scene and its cameras, the
 * tracking, the ball pass - the button says so and offers to render again
 * (ticket scl-7rb.24).
 */

const POLL_MS = 800;
/** Changes made elsewhere (the agent, Track, another tab) show without a save here. */
const IDLE_POLL_MS = 5000;

export const RenderControl = ({ clipId, flush, savedTick }: { clipId: string; flush: () => Promise<boolean>; savedTick: number }) => {
  const [status, setStatus] = useState<RenderStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // Answers apply in the order asked: a slow one from before a render started must not hide it.
  const asked = useRef(0);
  const applied = useRef(0);
  const refresh = useCallback(() => {
    const mine = ++asked.current;
    fetchRenderStatus(clipId).then(
      (next) => {
        if (!alive.current || mine <= applied.current) return;
        applied.current = mine;
        setStatus(next);
      },
      () => undefined,
    );
  }, [clipId]);

  // The server's view, on open and after every save (a save makes a finished render out of date).
  useEffect(refresh, [refresh, savedTick]);

  const running = status?.state === "running";
  useEffect(() => {
    const timer = window.setInterval(
      () => {
        if (running || document.visibilityState === "visible") refresh();
      },
      running ? POLL_MS : IDLE_POLL_MS,
    );
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [refresh, running]);

  const render = async () => {
    if (starting || running) return;
    setStarting(true);
    setError(null);
    try {
      if (!(await flush())) {
        setError("Not rendered: the last change could not be saved. Try again.");
        return;
      }
      const started = await startRender(clipId);
      applied.current = asked.current;
      if (alive.current) setStatus(started);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The render could not start.");
    } finally {
      if (alive.current) setStarting(false);
    }
  };

  if (status?.state === "running") {
    const percent = Math.round(status.progress * 100);
    return (
      <span className="ce-render is-running" role="status" aria-live="polite">
        <span className="ce-render-bar" aria-hidden>
          <span style={{ width: `${percent}%` }} />
        </span>
        Rendering {percent}%
      </span>
    );
  }

  const done = status?.state === "done" ? status : null;
  const failed = status?.state === "failed" ? status.message : null;
  const label = starting ? "Saving..." : done !== null ? (done.stale ? "Render again (changes since last render)" : "Rendered") : failed !== null ? "Render again" : "Render";
  return (
    <span className="ce-render">
      {done !== null ? (
        <a className="ce-render-watch" href={editedWatchUrl(clipId, done.renderedAt)} target="_blank" rel="noreferrer" title={done.stale ? `This video is out of date: ${changedWords(done.changed)} changed after it was rendered` : "Open the edited video"}>
          <Icon name="play" size={12} />
          Edited video{done.stale ? " (out of date)" : ""}
        </a>
      ) : null}
      {error !== null || failed !== null ? (
        <span className="ce-render-error" role="alert" title={error ?? failed ?? ""}>
          {error ?? "Render failed"}
        </span>
      ) : null}
      <button
        type="button"
        className={`ce-render-button${done === null ? "" : done.stale ? " is-stale" : " is-done"}`}
        onClick={() => void render()}
        disabled={starting}
        title={done?.stale === true ? `Out of date: ${changedWords(done.changed)} changed after the last render` : "Render the clip edit into an edited video in the Clip library"}
      >
        {done !== null && !done.stale ? <Icon name="check" size={14} /> : null}
        {done?.stale === true && !starting ? <span className="ce-render-dot" aria-hidden /> : null}
        {label}
      </button>
    </span>
  );
};
