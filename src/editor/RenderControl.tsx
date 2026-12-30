import { useCallback, useEffect, useRef, useState } from "react";
import { pipelineAction, type ClipPlan } from "../../shared/clip-plan";
import { latestResolution } from "../../shared/clip-render-options";
import type { RunRequest } from "../../shared/clip-run";
import type { TimeRange } from "../../shared/clip-tracking";
import { VIDEO_NAME, changedWords, editedWatchUrl, fetchPlan, fetchRenderStatus, type RenderStatus } from "../api/clips";
import { startRun, stopRun } from "../api/run";
import { fetchDirectStatus, fetchTrackStatus, type MacWorker } from "../api/scene3d";
import { Icon } from "../components/icons";
import { RenderDialog } from "./RenderDialog";
import { runLabel, RUN_TITLE } from "./RunSteps";
import type { RunView } from "./useRun";

/**
 * The editor's one button (tickets scl-lvy.8, scl-hyt.5): "Make 3D" while a
 * 3D moment was never made, "Update video" when something the video is drawn
 * from changed since, "Render" for a clip without either. It saves the clip
 * edit and opens the dialog, whose Start hands the ticked work to a run on
 * the server: Track, the agent, then one render. The run's step shows here
 * and in the dialog, after a reload too, while editing stays open. When done,
 * the video is one click away (it also lists in the Clips screen). The button
 * speaks of the video rendered last; the dialog shows the state of both.
 */

const POLL_MS = 800;
/** Changes made elsewhere (the agent, Track, another tab) show without a save here. */
const IDLE_POLL_MS = 5000;

export const RenderControl = ({
  clipId,
  flush,
  savedTick,
  plan,
  clipRun,
  onCalibrate,
}: {
  clipId: string;
  flush: () => Promise<boolean>;
  savedTick: number;
  /** What the clip's 3D moments need, as the editor last read it. */
  plan: ClipPlan;
  clipRun: RunView;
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
  const { run, take } = clipRun;
  useEffect(refresh, [refresh, savedTick, run?.state]);
  const going = run?.state === "running";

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
  /** The choices, or the run's steps. */
  const [open, setOpen] = useState<"choices" | "run" | null>(null);
  const [mac, setMac] = useState<MacWorker | null>(null);
  const [agentProblem, setAgentProblem] = useState<string | null>(null);
  /** The dialog's own view: read only after the open edit is saved, so its choices fit what will be rendered. */
  const [offered, setOffered] = useState<{ status: RenderStatus; plan: ClipPlan } | null>(null);
  const opening = useRef(0);
  const openDialog = async () => {
    const mine = ++opening.current;
    setOpen("choices");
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
    else {
      setOffered({ status: answer[0], plan: answer[1] });
      if (answer[1].moments.length === 0) return;
      // Asked beside the plan, not before it: whether the agent can run takes the server a moment to find out.
      void fetchTrackStatus(clipId).then(({ mac: worker }) => alive.current && setMac(worker), () => undefined);
      void fetchDirectStatus(clipId).then((agent) => alive.current && setAgentProblem(agent.available ? null : (agent.unavailable ?? "its command cannot be run on this server.")), () => undefined);
    }
  };
  const closeDialog = () => {
    opening.current += 1;
    setOpen(null);
    setError(null);
  };

  // Work started elsewhere (another tab, the Clips screen) takes the button's place, and the choices' with it.
  useEffect(() => {
    if (running || going) setOpen((current) => (current === "choices" ? null : current));
  }, [running, going]);

  const begin = async (request: RunRequest) => {
    if (starting || running || going) return;
    setStarting(true);
    setError(null);
    try {
      if (!(await flush())) {
        setError("Not started: the last change could not be saved. Try again.");
        return;
      }
      const started = await startRun(clipId, request);
      if (alive.current) {
        setOpen("run");
        take(started);
      }
    } catch (failure) {
      if (alive.current) setError(failure instanceof Error ? failure.message : "It could not start.");
    } finally {
      if (alive.current) setStarting(false);
    }
  };

  const stop = () => {
    setError(null);
    stopRun(clipId).then(
      (stopped) => alive.current && take(stopped),
      (failure: unknown) => alive.current && setError(failure instanceof Error ? failure.message : "It could not be stopped."),
    );
  };

  const latest = status === null ? null : latestResolution(status.videos);
  const video = status === null || latest === null ? null : status.videos[latest];
  const action = pipelineAction(plan.moments, video?.stale ?? null);
  const dialog =
    open !== null && (open === "choices" || run !== null) ? (
      <RenderDialog
        clipId={clipId}
        title={action === "Up to date" || action === "Render" ? "Render video" : action}
        status={offered?.status ?? null}
        plan={offered?.plan ?? null}
        mac={mac}
        agentProblem={agentProblem}
        run={open === "run" ? run : null}
        problem={error}
        busy={starting}
        onStart={(request) => void begin(request)}
        onStop={stop}
        onAgain={() => void openDialog()}
        onClose={closeDialog}
        onCalibrate={(moment) => {
          closeDialog();
          onCalibrate(moment);
        }}
      />
    ) : null;

  if (run !== null && going) {
    const progress = run.steps.find((step) => step.state === "running")?.progress ?? null;
    return (
      <span className="ce-render">
        <button type="button" className="ce-run-chip" onClick={() => setOpen("run")} title="Show the steps, or stop">
          <span className={`ce-render-bar${progress === null ? " is-busy" : ""}`} aria-hidden>
            <span style={{ width: progress === null ? "100%" : `${Math.round(progress * 100)}%` }} />
          </span>
          {runLabel(run)}
        </button>
        {dialog}
      </span>
    );
  }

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

  const failed = status?.state === "failed" && run === null ? status.message : null;
  // An ended run stays in view while it still says something: it ended early, or went on with a warning.
  const told = run !== null && (run.state !== "done" || run.steps.some((step) => step.warning !== null)) && (video === null || run.state === "done" || Date.parse(video.renderedAt) < Date.parse(run.finishedAt ?? run.startedAt)) ? run : null;
  return (
    <span className="ce-render">
      {video !== null && latest !== null ? (
        <a className="ce-render-watch" href={editedWatchUrl(clipId, latest, video.renderedAt)} target="_blank" rel="noreferrer" title={video.stale ? `This video is out of date: ${changedWords(video.changed)} changed after it was rendered` : `Open the ${VIDEO_NAME[latest]}`}>
          <Icon name="play" size={12} />
          {latest === "draft" ? "Draft video" : "Edited video"}{video.stale ? " (out of date)" : ""}
        </a>
      ) : null}
      {failed !== null ? (
        <span className="ce-render-error" role="alert" title={failed}>
          Render failed
        </span>
      ) : null}
      {told !== null ? (
        <button type="button" className={`ce-run-chip ${told.state === "failed" ? "is-error" : "is-warning"}`} onClick={() => setOpen("run")} title={told.message ?? "Finished with a warning"}>
          {told.state === "done" ? "Finished with a warning" : RUN_TITLE[told.state]}
        </button>
      ) : null}
      <button
        type="button"
        className={`ce-render-button${action === "Update video" ? " is-stale" : action === "Up to date" ? " is-done" : ""}`}
        onClick={() => void openDialog()}
        title={video?.stale === true ? `Out of date: ${changedWords(video.changed)} changed after the last render` : "Track, direct and render what this clip needs"}
      >
        {action === "Up to date" ? <Icon name="check" size={14} /> : null}
        {action === "Update video" ? <span className="ce-render-dot" aria-hidden /> : null}
        {action}
      </button>
      {dialog}
    </span>
  );
};
