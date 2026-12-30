import { useCallback, useEffect, useRef, useState } from "react";
import type { ClipPlan } from "../../shared/clip-plan";
import type { TimeRange } from "../../shared/clip-tracking";
import { VIDEO_NAME, changedWords, editedWatchUrl, fetchPlan, fetchRenderStatus, startRender, type RenderStatus } from "../api/clips";
import { Icon } from "../components/icons";
import { RenderDialog, type RenderChoice } from "./RenderDialog";

/**
 * The editor's Render button (ticket scl-lvy.8): opens the render dialog
 * (ticket scl-hyt.3), saves the clip edit, asks the server to render it into
 * the chosen video, and shows the progress. When done, that video is one
 * click away (it also lists in the Clips screen). The button speaks of the
 * video rendered last; the dialog shows the state of both, and what each 3D
 * moment needs (ticket scl-hyt.4). When anything the video is drawn from
 * changes after a render - the clip edit, the 3D scene and its cameras, the
 * tracking, the ball pass - the button says so and offers to render again
 * (ticket scl-7rb.24).
 */

const POLL_MS = 800;
/** Changes made elsewhere (the agent, Track, another tab) show without a save here. */
const IDLE_POLL_MS = 5000;

export const RenderControl = ({
  clipId,
  flush,
  savedTick,
  onCalibrate,
}: {
  clipId: string;
  flush: () => Promise<boolean>;
  savedTick: number;
  /** Opens the calibration tool inside a 3D moment. */
  onCalibrate: (moment: TimeRange) => void;
}) => {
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

  // ---------- the dialog ----------
  const [open, setOpen] = useState(false);
  /** The dialog's own view: read only after the open edit is saved, so its choices fit what will be rendered. */
  const [offered, setOffered] = useState<{ status: RenderStatus; plan: ClipPlan } | null>(null);
  const opening = useRef(0);
  const openDialog = async () => {
    const mine = ++opening.current;
    setOpen(true);
    setOffered(null);
    setError(null);
    const saved = await flush().catch(() => false);
    if (!alive.current || mine !== opening.current) return;
    if (!saved) {
      setError("The last change could not be saved, so it cannot be rendered yet. Close this and try again.");
      return;
    }
    const answer = await Promise.all([fetchRenderStatus(clipId), fetchPlan(clipId)]).catch(() => null);
    if (!alive.current || mine !== opening.current) return;
    if (answer === null || answer[0].options === null) setError(answer === null ? "The server did not answer. Close this and try again." : "The server cannot read this clip's video.");
    else setOffered({ status: answer[0], plan: answer[1] });
  };
  const closeDialog = () => {
    opening.current += 1;
    setOpen(false);
    setError(null);
  };

  // A render started elsewhere (another tab, the Clips screen) takes the button's place, and the dialog's with it.
  useEffect(() => {
    if (running) setOpen(false);
  }, [running]);

  const render = async ({ resolution, fps3d }: RenderChoice) => {
    if (starting || running) return;
    setStarting(true);
    setError(null);
    try {
      if (!(await flush())) {
        setError("Not rendered: the last change could not be saved. Try again.");
        return;
      }
      const started = await startRender(clipId, resolution, fps3d);
      applied.current = asked.current;
      if (alive.current) {
        setStatus(started);
        setOpen(false);
      }
    } catch (failure) {
      if (alive.current) setError(failure instanceof Error ? failure.message : "The render could not start.");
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
        Rendering {status.resolution === "draft" ? "draft " : ""}{percent}%
      </span>
    );
  }

  const done = status?.state === "done" ? status : null;
  const failed = status?.state === "failed" ? status.message : null;
  const label = done !== null ? (done.stale ? "Render again (changes since last render)" : "Rendered") : failed !== null ? "Render again" : "Render";
  return (
    <span className="ce-render">
      {done !== null ? (
        <a className="ce-render-watch" href={editedWatchUrl(clipId, done.resolution, done.renderedAt)} target="_blank" rel="noreferrer" title={done.stale ? `This video is out of date: ${changedWords(done.changed)} changed after it was rendered` : `Open the ${VIDEO_NAME[done.resolution]}`}>
          <Icon name="play" size={12} />
          {done.resolution === "draft" ? "Draft video" : "Edited video"}{done.stale ? " (out of date)" : ""}
        </a>
      ) : null}
      {failed !== null ? (
        <span className="ce-render-error" role="alert" title={failed}>
          Render failed
        </span>
      ) : null}
      <button
        type="button"
        className={`ce-render-button${done === null ? "" : done.stale ? " is-stale" : " is-done"}`}
        onClick={() => void openDialog()}
        title={done?.stale === true ? `Out of date: ${changedWords(done.changed)} changed after the last render` : "Render the clip edit into a full-resolution or draft video in the Clip library"}
      >
        {done !== null && !done.stale ? <Icon name="check" size={14} /> : null}
        {done?.stale === true ? <span className="ce-render-dot" aria-hidden /> : null}
        {label}
      </button>
      {open ? (
        <RenderDialog
          clipId={clipId}
          status={offered?.status ?? null}
          plan={offered?.plan ?? null}
          problem={error}
          busy={starting}
          onStart={(choice) => void render(choice)}
          onClose={closeDialog}
          onCalibrate={(moment) => {
            closeDialog();
            onCalibrate(moment);
          }}
        />
      ) : null}
    </span>
  );
};
