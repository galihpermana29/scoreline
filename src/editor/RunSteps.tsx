import type { ClipRun, RunStep, RunStepState } from "../../shared/clip-run";
import { formatTime } from "./Timeline";

/** A run's steps as the dialog lists them (ticket scl-hyt.5): how far each is, how it went, and what to know about it. */

const STATE_LABEL: Record<RunStepState, string> = { waiting: "Waiting", running: "Working", done: "Done", skipped: "Skipped", failed: "Failed", stopped: "Stopped" };

const KIND_LABEL: Record<RunStep["kind"], string> = { track: "Track", direct: "Agent", render: "Render" };

const percentOf = (step: RunStep): string => (step.progress === null ? "" : `${Math.round(step.progress * 100)}%`);

/** The active step in the top bar: "Track 43%". */
export const runLabel = (run: ClipRun): string => {
  if (run.stopping) return "Stopping...";
  const at = run.steps.findIndex((step) => step.state === "running");
  const step = run.steps[at];
  if (step === undefined) return "Starting...";
  return [`Step ${at + 1} of ${run.steps.length}`, `${KIND_LABEL[step.kind]} ${percentOf(step)}`.trim()].join(" · ");
};

export const RUN_TITLE: Record<ClipRun["state"], string> = {
  running: "Working on it",
  done: "Finished",
  failed: "It did not finish",
  stopped: "Stopped",
  interrupted: "Interrupted",
};

const Step = ({ step, over }: { step: RunStep; over: boolean }) => (
  <li>
    <span className="ce-plan-name">{KIND_LABEL[step.kind]}</span>
    <span className={`ce-plan-state is-run-${step.state}`}>{over && step.state === "waiting" ? "Not run" : step.state === "running" && step.progress !== null ? percentOf(step) : STATE_LABEL[step.state]}</span>
    <span className="ce-plan-reason">
      {step.state === "running" ? (
        <span className={`ce-render-bar${step.progress === null ? " is-busy" : ""}`} aria-hidden>
          <span style={{ width: step.progress === null ? "100%" : percentOf(step) }} />
        </span>
      ) : null}
      {step.stage ?? step.note}
      {step.warning !== null ? <span className="ce-run-warning">{step.warning}</span> : null}
    </span>
  </li>
);

export const RunSteps = ({ run }: { run: ClipRun }) => {
  const over = run.state !== "running";
  const groups: { title: string; steps: RunStep[] }[] = [];
  for (const step of run.steps) {
    const title = step.moment === null ? `${run.render?.resolution === "draft" ? "Draft" : "Full-resolution"} video` : `${formatTime(step.moment.from)} to ${formatTime(step.moment.to)}`;
    const last = groups[groups.length - 1];
    if (last?.title === title) last.steps.push(step);
    else groups.push({ title, steps: [step] });
  }
  return (
    <section className="ce-plan" aria-label="Steps">
      <ul className="ce-plan-moments">
        {groups.map(({ title, steps }) => (
          <li key={title} className="ce-plan-moment">
            <div className="ce-plan-head">
              <strong>{title}</strong>
            </div>
            <ul className="ce-plan-steps">
              {steps.map((step) => (
                <Step key={step.kind} step={step} over={over} />
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  );
};
