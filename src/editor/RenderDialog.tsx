import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { DRAFT_SHORT_SIDE, type Fps3d, type RenderOptions, type Resolution } from "../../shared/clip-render-options";
import type { ClipPlan, MomentPlan, PlanStep, StepState } from "../../shared/clip-plan";
import type { TimeRange } from "../../shared/clip-tracking";
import type { ClipRun, RunRequest } from "../../shared/clip-run";
import { editedWatchUrl, type RenderStatus } from "../api/clips";
import type { MacWorker, TrackWhere } from "../api/scene3d";
import { Icon } from "../components/icons";
import { isBackKey } from "../lib/tvnav";
import { Segmented, Toggle } from "./Inspector";
import { MissingList } from "./MissingPlayers";
import { RUN_TITLE, RunSteps } from "./RunSteps";
import { formatTime } from "./Timeline";

/**
 * The render dialog (ticket scl-hyt.3): which of the clip's two videos to
 * make - full resolution, or the 720p Draft video - and how often its 3D is
 * drawn. It opens on what was used last on this clip, which the server reads
 * from the videos themselves, so every browser opens on the same choices.
 *
 * Above them it lists the clip's 3D moments and what each one needs (ticket
 * scl-hyt.4), exactly as the server's planner answers it (shared/clip-plan.ts).
 * Start does what is ticked there and then renders (ticket scl-hyt.5): the
 * ticks start on the needed work, the agent's only for a moment without a
 * story, because it costs money. While that run goes, and after one that did
 * not end well, the dialog shows its steps instead (`run`).
 */

const FPS_OPTIONS: readonly { value: Fps3d; label: string }[] = [
  { value: 30, label: "30 fps" },
  { value: 50, label: "50 fps" },
];

const FOCUSABLE = "a[href], button:not(:disabled), input:not(:disabled)";

export const RenderDialog = ({
  clipId,
  title,
  status,
  plan,
  mac,
  agentProblem,
  run,
  problem,
  busy,
  onStart,
  onStop,
  onAgain,
  onClose,
  onCalibrate,
}: {
  clipId: string;
  title: string;
  /** The clip's render status read after the last save landed; null while it loads. */
  status: RenderStatus | null;
  /** What the clip's 3D moments and videos need, read together with the status. */
  plan: ClipPlan | null;
  /** The Mac track worker, null until the server answered. */
  mac: MacWorker | null;
  /** Why the agent cannot run on this server, or null. */
  agentProblem: string | null;
  /** Shows this run's steps in place of the choices. */
  run: ClipRun | null;
  /** Why the dialog cannot offer a render, or why the last Start failed. */
  problem: string | null;
  busy: boolean;
  onStart: (request: RunRequest) => void;
  onStop: () => void;
  /** From an ended run back to the choices. */
  onAgain: () => void;
  onClose: () => void;
  /** Closes the dialog and opens the calibration tool inside a 3D moment. */
  onCalibrate: (moment: TimeRange) => void;
}) => {
  const options = status?.options ?? null;
  const [picked, setPicked] = useState<Resolution | null>(null);
  const [pickedFps, setPickedFps] = useState<Partial<Record<Resolution, Fps3d>>>({});
  /** The person's ticks, by moment; what they left alone follows the plan. */
  const [ticks, setTicks] = useState<Record<string, Partial<MomentTicks>>>({});
  const [wherePick, setWherePick] = useState<TrackWhere | null>(null);
  const [renders, setRenders] = useState(true);
  const panel = useRef<HTMLDivElement>(null);
  const start = useRef<HTMLButtonElement>(null);
  const close = useRef(onClose);
  close.current = busy ? () => undefined : onClose;

  // The dialog owns the keyboard: the editor's one-key shortcuts (Delete, Space, tools) must not reach the clip behind it.
  useEffect(() => {
    const opener = document.activeElement;
    const onKey = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (isBackKey(event)) {
        event.preventDefault();
        close.current();
        return;
      }
      if (event.key !== "Tab" || panel.current === null) return;
      const stops = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const at = stops.indexOf(document.activeElement as HTMLElement);
      const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : at === stops.length - 1 ? 0 : at + 1;
      event.preventDefault();
      stops[next]?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    panel.current?.focus({ preventScroll: true });
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  const ready = options !== null && run === null;
  useEffect(() => {
    if (ready) start.current?.focus({ preventScroll: true });
  }, [ready]);

  const resolution: Resolution = options === null ? "full" : options.draft === null ? "full" : (picked ?? options.last.resolution);
  const fps3d = options === null ? 50 : (pickedFps[resolution] ?? options.last.fps3d[resolution]);

  const rows = (plan?.moments ?? []).map((moment): MomentRow => {
    const can = moment.calibration.state === "ready";
    const own = ticks[keyOf(moment)] ?? {};
    // A moment outside the trim is in no video: its work waits until someone asks for it.
    const on = can && (own.on ?? moment.shows !== "outside");
    const canDirect = can && agentProblem === null;
    return { moment, can, canDirect, on, track: on && moment.tracking.state === "needed", direct: on && canDirect && (own.agent ?? moment.direction.state === "needed") };
  });
  const tracks = rows.some((row) => row.track);
  const where: TrackWhere = mac?.connected === true ? (wherePick ?? "mac") : "server";
  const work = rows.filter((row) => row.track || row.direct);
  const begin = () =>
    onStart({
      moments: work.map(({ moment, track, direct }) => ({ from: moment.from, to: moment.to, track, direct })),
      render: renders ? { resolution, fps3d } : null,
      where,
    });

  if (run !== null) {
    const going = run.state === "running";
    return createPortal(
      <>
        <div className="clips-scrim is-confirm" onClick={() => close.current()} />
        <div ref={panel} className="clip-confirm ce-render-dialog" role="dialog" aria-modal="true" aria-labelledby="ce-render-title" tabIndex={-1}>
          <h2 id="ce-render-title">{RUN_TITLE[run.state]}</h2>
          {going ? <p>You can close this and keep editing. The video shows the clip as it was at Start; later changes need another press.</p> : null}
          {run.message !== null ? <p className={run.state === "failed" ? "gate-error" : undefined} role="alert">{run.message}</p> : null}
          {!going && run.state !== "done" ? <p>What was finished is kept. The next Start does only the rest.</p> : null}
          <RunSteps run={run} />
          {problem !== null ? (
            <p className="gate-error" role="alert">
              {problem}
            </p>
          ) : null}
          <div className="clip-confirm-actions">
            {going ? (
              <button type="button" className="button-tinted" onClick={onStop} disabled={run.stopping}>
                {run.stopping ? "Stopping..." : "Stop"}
              </button>
            ) : run.state !== "done" ? (
              <button type="button" className="button-tinted" onClick={onAgain}>
                See what is left
              </button>
            ) : null}
            <button type="button" className="button-primary" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </>,
      document.body,
    );
  }

  return createPortal(
    <>
      <div className="clips-scrim is-confirm" onClick={() => close.current()} />
      <div ref={panel} className="clip-confirm ce-render-dialog" role="dialog" aria-modal="true" aria-labelledby="ce-render-title" tabIndex={-1}>
        <h2 id="ce-render-title">{title}</h2>
        {rows.length > 0 ? (
          <Moments rows={rows} agentProblem={agentProblem} onTick={(moment, tick) => setTicks((current) => ({ ...current, [keyOf(moment)]: { ...current[keyOf(moment)], ...tick } }))} onCalibrate={onCalibrate} />
        ) : null}
        {tracks ? (
          <div className="ce-render-fps">
            <span>Track on</span>
            <Segmented<TrackWhere>
              label="Track on"
              value={where}
              options={[
                { value: "mac", label: "Mac", disabled: mac?.connected !== true, title: mac?.connected === true ? `The track worker on ${mac.name ?? "the Mac"}` : "No Mac track worker is connected" },
                { value: "server", label: "Server" },
              ]}
              onChange={setWherePick}
            />
          </div>
        ) : null}
        {rows.length > 0 && options !== null ? (
          <div className="ce-render-fps">
            <span>Make the video at the end</span>
            <Toggle label="Make the video at the end" on={renders} onChange={setRenders} />
          </div>
        ) : null}
        {options !== null && status !== null && plan !== null && (renders || rows.length === 0) ? (
          <Output clipId={clipId} options={options} tracks={tracks} status={status} plan={plan} resolution={resolution} fps3d={fps3d} onResolution={setPicked} onFps={(value) => setPickedFps((current) => ({ ...current, [resolution]: value }))} />
        ) : problem === null && options === null ? (
          <p role="status">Saving your changes...</p>
        ) : null}
        {problem !== null ? (
          <p className="gate-error" role="alert">
            {problem}
          </p>
        ) : null}
        <div className="clip-confirm-actions">
          <button type="button" className="button-tinted" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button ref={start} type="button" className="button-primary" onClick={begin} disabled={busy || options === null || (work.length === 0 && !renders)}>
            {busy ? "Starting..." : "Start"}
          </button>
        </div>
      </div>
    </>,
    document.body,
  );
};

/** `on`: do this moment's needed work; `agent`: run the agent on it. */
type MomentTicks = { on: boolean; agent: boolean };

type MomentRow = {
  moment: MomentPlan;
  /** Whether anything can run for it (its pitch is calibrated), and the agent. */
  can: boolean;
  canDirect: boolean;
  on: boolean;
  /** What Start would do for it. */
  track: boolean;
  direct: boolean;
};

const keyOf = ({ from, to }: TimeRange): string => `${from}-${to}`;

const STEP_LABEL: Record<StepState, string> = { ready: "Ready", needed: "Needed", optional: "Optional", blocked: "Cannot run" };

const SHOWS: Record<MomentPlan["shows"], string> = { "3d": "Plays in 3D", footage: "Will appear as footage", outside: "Outside the trim" };

const Step = ({ name, step, tick }: { name: string; step: PlanStep; tick?: ReactNode }) => (
  <li>
    {tick ?? <span className="ce-plan-name">{name}</span>}
    <span className={`ce-plan-state is-${step.state}`}>{STEP_LABEL[step.state]}</span>
    <span className="ce-plan-reason">{step.reason}</span>
  </li>
);

const Moments = ({
  rows,
  agentProblem,
  onTick,
  onCalibrate,
}: {
  rows: MomentRow[];
  agentProblem: string | null;
  onTick: (moment: TimeRange, tick: Partial<MomentTicks>) => void;
  onCalibrate: (moment: TimeRange) => void;
}) => {
  const agents = rows.filter((row) => row.direct).length;
  return (
    <section className="ce-plan" aria-labelledby="ce-plan-title">
      <h3 id="ce-plan-title">3D moments</h3>
      <ul className="ce-plan-moments">
        {rows.map(({ moment, can, canDirect, on, track, direct }) => (
          <li key={moment.from} className="ce-plan-moment">
            <div className="ce-plan-head">
              <label className="ce-plan-tick">
                <input type="checkbox" checked={on} disabled={!can} onChange={(event) => onTick(moment, { on: event.target.checked })} />
                <strong>
                  {formatTime(moment.from)} to {formatTime(moment.to)}
                </strong>
              </label>
              <span className={moment.shows === "footage" && !track ? "is-footage" : undefined}>{moment.shows === "footage" && track ? "Will play in 3D" : SHOWS[moment.shows]}</span>
            </div>
            <ul className="ce-plan-steps">
              {moment.calibration.state === "needed" ? <Step name="Pitch" step={moment.calibration} /> : null}
              <Step name="Track" step={moment.tracking} />
              <Step
                name="Agent"
                step={moment.direction}
                tick={
                  <label className="ce-plan-tick ce-plan-name">
                    <input type="checkbox" checked={direct} disabled={!on || !canDirect} onChange={(event) => onTick(moment, { agent: event.target.checked })} />
                    Agent
                  </label>
                }
              />
            </ul>
            {moment.missing.length > 0 ? <MissingList missing={moment.missing} /> : null}
            {moment.calibration.state === "needed" ? (
              <button type="button" className="ce-plan-link" onClick={() => onCalibrate(moment)}>
                Calibrate this moment
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {agentProblem !== null ? <p className="ce-render-hint">The agent cannot run: {agentProblem}</p> : null}
      {agents > 0 ? <p className="ce-render-hint">Each agent run costs about $1 to $2.</p> : null}
    </section>
  );
};

const Output = ({
  clipId,
  options,
  tracks,
  status,
  plan,
  resolution,
  fps3d,
  onResolution,
  onFps,
}: {
  clipId: string;
  options: RenderOptions;
  /** A moment is tracked first, so it may play in 3D although none does yet. */
  tracks: boolean;
  status: RenderStatus;
  plan: ClipPlan;
  resolution: Resolution;
  fps3d: Fps3d;
  onResolution: (value: Resolution) => void;
  onFps: (value: Fps3d) => void;
}) => {
  const cards: { value: Resolution; name: string; size: { width: number; height: number } }[] = [
    { value: "full", name: "Full resolution", size: options.full },
    ...(options.draft === null ? [] : [{ value: "draft" as const, name: `Draft ${DRAFT_SHORT_SIDE}p`, size: options.draft }]),
  ];
  return (
    <>
      <div className="ce-render-cards" role="radiogroup" aria-label="Resolution">
        {cards.map(({ value, name, size }) => {
          const video = status.videos[value];
          // The chosen 3D rate counts for the video it is chosen for; the other keeps its own last one.
          const step = plan.render?.[value]?.[value === resolution ? fps3d : options.last.fps3d[value]];
          return (
            <div key={value} className={`ce-render-card${value === resolution ? " is-on" : ""}`}>
              <button type="button" role="radio" aria-checked={value === resolution} onClick={() => onResolution(value)}>
                <strong>{name}</strong>
                <span>
                  {size.width}x{size.height}
                </span>
                <span className={video !== null && step?.state === "needed" ? "is-stale" : undefined}>{step?.reason}</span>
              </button>
              {video !== null ? (
                <a href={editedWatchUrl(clipId, value, video.renderedAt)} target="_blank" rel="noreferrer" aria-label={`Watch the ${value === "draft" ? "draft" : "full-resolution"} video`}>
                  <Icon name="play" size={11} />
                  Watch
                </a>
              ) : null}
            </div>
          );
        })}
      </div>
      {options.draft === null ? <p className="ce-render-hint">This video is 720p or smaller already, so there is no draft.</p> : null}
      {options.choosesFps3d || (tracks && options.fps > 30.01) ? (
        <>
          <div className="ce-render-fps">
            <span>3D frame rate</span>
            <Segmented<Fps3d> label="3D frame rate" value={fps3d} options={FPS_OPTIONS} onChange={onFps} />
          </div>
          <p className="ce-render-hint">How often every 3D moment is drawn. 30 is faster to make, 50 moves more smoothly. The video itself stays at {Math.round(options.fps * 100) / 100} fps.</p>
        </>
      ) : null}
    </>
  );
};
