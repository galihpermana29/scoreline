import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DRAFT_SHORT_SIDE, type Fps3d, type RenderOptions, type Resolution } from "../../shared/clip-render-options";
import type { ClipPlan, MomentPlan, PlanStep, StepState } from "../../shared/clip-plan";
import type { TimeRange } from "../../shared/clip-tracking";
import { editedWatchUrl, type RenderStatus } from "../api/clips";
import { Icon } from "../components/icons";
import { isBackKey } from "../lib/tvnav";
import { Segmented } from "./Inspector";
import { MissingList } from "./MissingPlayers";
import { formatTime } from "./Timeline";

/**
 * The render dialog (ticket scl-hyt.3): which of the clip's two videos to
 * make - full resolution, or the 720p Draft video - and how often its 3D is
 * drawn. It opens on what was used last on this clip, which the server reads
 * from the videos themselves, so every browser opens on the same choices.
 *
 * Above them it lists the clip's 3D moments and what each one needs (ticket
 * scl-hyt.4), exactly as the server's planner answers it (shared/clip-plan.ts).
 * Start only renders: Track and the agent run from each moment's own panel.
 */

export type RenderChoice = { resolution: Resolution; fps3d: Fps3d };

const FPS_OPTIONS: readonly { value: Fps3d; label: string }[] = [
  { value: 30, label: "30 fps" },
  { value: 50, label: "50 fps" },
];

const FOCUSABLE = "a[href], button:not(:disabled), input:not(:disabled)";

export const RenderDialog = ({
  clipId,
  status,
  plan,
  problem,
  busy,
  onStart,
  onClose,
  onCalibrate,
}: {
  clipId: string;
  /** The clip's render status read after the last save landed; null while it loads. */
  status: RenderStatus | null;
  /** What the clip's 3D moments and videos need, read together with the status. */
  plan: ClipPlan | null;
  /** Why the dialog cannot offer a render, or why the last Start failed. */
  problem: string | null;
  busy: boolean;
  onStart: (choice: RenderChoice) => void;
  onClose: () => void;
  /** Closes the dialog and opens the calibration tool inside a 3D moment. */
  onCalibrate: (moment: TimeRange) => void;
}) => {
  const options = status?.options ?? null;
  const [picked, setPicked] = useState<Resolution | null>(null);
  const [pickedFps, setPickedFps] = useState<Partial<Record<Resolution, Fps3d>>>({});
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
  const ready = options !== null;
  useEffect(() => {
    if (ready) start.current?.focus({ preventScroll: true });
  }, [ready]);

  const resolution: Resolution = options === null ? "full" : options.draft === null ? "full" : (picked ?? options.last.resolution);
  const fps3d = options === null ? 50 : (pickedFps[resolution] ?? options.last.fps3d[resolution]);

  return createPortal(
    <>
      <div className="clips-scrim is-confirm" onClick={() => close.current()} />
      <div ref={panel} className="clip-confirm ce-render-dialog" role="dialog" aria-modal="true" aria-labelledby="ce-render-title" tabIndex={-1}>
        <h2 id="ce-render-title">Render video</h2>
        {plan !== null && plan.moments.length > 0 ? <Moments moments={plan.moments} onCalibrate={onCalibrate} /> : null}
        {options !== null && status !== null && plan !== null ? (
          <Output clipId={clipId} options={options} status={status} plan={plan} resolution={resolution} fps3d={fps3d} onResolution={setPicked} onFps={(value) => setPickedFps((current) => ({ ...current, [resolution]: value }))} />
        ) : problem === null ? (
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
          <button ref={start} type="button" className="button-primary" onClick={() => onStart({ resolution, fps3d })} disabled={busy || options === null}>
            {busy ? "Starting..." : "Start"}
          </button>
        </div>
      </div>
    </>,
    document.body,
  );
};

const STEP_LABEL: Record<StepState, string> = { ready: "Ready", needed: "Needed", optional: "Optional", blocked: "Cannot run" };

const SHOWS: Record<MomentPlan["shows"], string> = { "3d": "Plays in 3D", footage: "Will appear as footage", outside: "Outside the trim" };

const Step = ({ name, step }: { name: string; step: PlanStep }) => (
  <li>
    <span className="ce-plan-name">{name}</span>
    <span className={`ce-plan-state is-${step.state}`}>{STEP_LABEL[step.state]}</span>
    <span className="ce-plan-reason">{step.reason}</span>
  </li>
);

const Moments = ({ moments, onCalibrate }: { moments: MomentPlan[]; onCalibrate: (moment: TimeRange) => void }) => {
  const waiting = moments.some((moment) => moment.shows !== "outside" && (moment.tracking.state === "needed" || moment.direction.state === "needed"));
  return (
    <section className="ce-plan" aria-labelledby="ce-plan-title">
      <h3 id="ce-plan-title">3D moments</h3>
      <ul className="ce-plan-moments">
        {moments.map((moment) => (
          <li key={moment.from} className="ce-plan-moment">
            <div className="ce-plan-head">
              <strong>
                {formatTime(moment.from)} to {formatTime(moment.to)}
              </strong>
              <span className={moment.shows === "footage" ? "is-footage" : undefined}>{SHOWS[moment.shows]}</span>
            </div>
            <ul className="ce-plan-steps">
              {moment.calibration.state === "needed" ? <Step name="Pitch" step={moment.calibration} /> : null}
              <Step name="Track" step={moment.tracking} />
              <Step name="Agent" step={moment.direction} />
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
      {waiting ? <p className="ce-render-hint">Start only renders. Run Track and the agent from the moment's own panel first.</p> : null}
    </section>
  );
};

const Output = ({
  clipId,
  options,
  status,
  plan,
  resolution,
  fps3d,
  onResolution,
  onFps,
}: {
  clipId: string;
  options: RenderOptions;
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
      {options.choosesFps3d ? (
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
