import { useEffect, useRef, useState } from "react";
import { editedVideoUrl, fetchRenderStatus, startRender, type RenderStatus } from "../api/clips";
import { Icon } from "../components/icons";

/**
 * The editor's Render button (ticket scl-lvy.8): saves the clip edit, asks
 * the server to render it into the edited video, and shows the progress.
 * When done, the edited video is one click away (it also lists in the
 * Clips screen with an Edited badge); when the clip edit changes after a
 * render, the button offers to render again.
 */

const POLL_MS = 800;

export const RenderControl = ({ clipId, flush, savedTick }: { clipId: string; flush: () => Promise<boolean>; savedTick: number }) => {
  const [status, setStatus] = useState<RenderStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  // The server's view, on open and after every save (a save makes a finished render stale).
  useEffect(() => {
    let cancelled = false;
    fetchRenderStatus(clipId).then(
      (next) => {
        if (!cancelled) setStatus(next);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [clipId, savedTick]);

  const running = status?.state === "running";
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      fetchRenderStatus(clipId).then(
        (next) => {
          if (alive.current) setStatus(next);
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [clipId, running]);

  const render = async () => {
    if (starting || running) return;
    setStarting(true);
    setError(null);
    try {
      if (!(await flush())) {
        setError("Save the clip edit first: it has a problem (see the save status).");
        return;
      }
      setStatus(await startRender(clipId));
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
  const label = starting ? "Saving..." : done !== null ? (done.stale ? "Render again" : "Rendered") : failed !== null ? "Render again" : "Render";
  return (
    <span className="ce-render">
      {done !== null ? (
        <a className="ce-render-watch" href={editedVideoUrl(clipId)} target="_blank" rel="noreferrer" title={done.stale ? "The edit changed since this render" : "Open the edited video"}>
          <Icon name="play" size={12} />
          Edited video{done.stale ? " (older)" : ""}
        </a>
      ) : null}
      {error !== null || failed !== null ? (
        <span className="ce-render-error" role="alert" title={error ?? failed ?? ""}>
          {error ?? "Render failed"}
        </span>
      ) : null}
      <button
        type="button"
        className={`ce-render-button${done !== null && !done.stale ? " is-done" : ""}`}
        onClick={() => void render()}
        disabled={starting}
        title="Render the clip edit into an edited video in the Clip library"
      >
        {done !== null && !done.stale ? <Icon name="check" size={14} /> : null}
        {label}
      </button>
    </span>
  );
};
