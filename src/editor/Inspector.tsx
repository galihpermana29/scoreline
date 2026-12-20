import { useEffect, useRef, useState, type ReactNode } from "react";
import { sceneFor, type Scene3d } from "../../shared/clip-scene3d";
import { fetchDirectStatus, fetchTrackStatus, startDirect, startTrack, tracksCover, type DirectStatus, type TrackStatus } from "../api/scene3d";
import { browsePath } from "../lib/router";
import {
  attachedAt,
  clampCamera,
  holdAt,
  MAX_FREEZE_HOLD,
  MIN_CAMERA_W,
  MIN_TRIM_SECONDS,
  PALETTE,
  PITCH_KINDS,
  round3,
  round4,
  SLOW_RATES,
  type ClipEdit,
  type Ease,
  type EditItem,
  type Point,
  type SlowRate,
  type Style,
} from "../../shared/clip-edit";
import {
  calibrationProblem,
  PITCH_PRESETS,
  pointLabels,
  PRESET_LABEL,
  PRESET_POINTS,
  starterCalibration,
  type PitchCalibration,
  type PitchPreset,
} from "../../shared/clip-pitch";
import {
  addCalibrationAt,
  addKeyframeAt,
  attachCandidate,
  attachedTo,
  attachItem,
  calibrationOf,
  calibrationRefAt,
  calibrationRefs,
  detachItem,
  duplicateItem,
  followersOf,
  moveFreeze,
  updateItem,
  withCalibration,
  withoutCalibration,
  type Selection,
} from "./editState";
import { formatTime } from "./Timeline";
import { KIND_LABEL, type Tool } from "./tools";

/**
 * The editor's right-hand panel: the properties of whatever is selected
 * (a drawing, a camera keyframe, a freeze or slow stretch, a note, the pitch
 * calibration), or the clip edit itself (trim, output length, pitch,
 * shortcuts) when nothing is.
 */

type Props = {
  doc: ClipEdit;
  selection: Selection;
  now: number;
  duration: number;
  outputDuration: number;
  tool: Tool;
  /** Bumped when a just-placed tag or text wants its words typed. */
  focusText: number;
  change: (doc: ClipEdit, options?: { selection?: Selection; coalesce?: string }) => void;
  select: (selection: Selection) => void;
  seal: () => void;
  seek: (source: number) => void;
  actions: { addCamera: () => void; addFreeze: () => void; addSlow: () => void; add3d: () => void; addNote: () => void; remove: () => void };
  clipId: string;
  /** The clip's 3D scene (null while loading). */
  scene: Scene3d | null;
  /** A tracking run finished: the 3D moments reload their tracking. */
  onTracked: () => void;
  /** The director agent saved a moment's scene entry: the scene (and tracking) reload. */
  onDirected: () => void;
};

const FILLABLE = new Set(["ellipse", "rect", "zone", "chain", "spotlight"]);

const Field = ({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) => (
  <label className="ce-field">
    <span className="ce-field-label">{label}</span>
    <span className="ce-field-control">{children}</span>
    {hint !== undefined ? <span className="ce-field-hint">{hint}</span> : null}
  </label>
);

const Slider = ({
  value,
  min,
  max,
  step,
  onChange,
  onDone,
  format,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  onDone: () => void;
  format?: (value: number) => string;
}) => (
  <>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(event) => onChange(Number(event.target.value))}
      onPointerUp={onDone}
      onKeyUp={onDone}
    />
    <span className="ce-value">{format ? format(value) : value}</span>
  </>
);

const Seconds = ({ value, onChange, onDone, min = 0, max }: { value: number; onChange: (value: number) => void; onDone: () => void; min?: number; max: number }) => (
  <input
    className="ce-number"
    type="number"
    min={min}
    max={max}
    step={0.1}
    value={round3(value)}
    onChange={(event) => {
      const next = Number(event.target.value);
      if (Number.isFinite(next)) onChange(Math.max(min, Math.min(max, next)));
    }}
    onBlur={onDone}
  />
);

const Segmented = <T extends string | number>({ value, options, onChange }: { value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void }) => (
  <span className="ce-segmented" role="radiogroup">
    {options.map((option) => (
      <button
        key={String(option.value)}
        type="button"
        role="radio"
        aria-checked={option.value === value}
        className={option.value === value ? "is-on" : ""}
        onClick={() => onChange(option.value)}
      >
        {option.label}
      </button>
    ))}
  </span>
);

const Toggle = ({ on, onChange, label, disabled = false }: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) => (
  <button
    type="button"
    role="switch"
    aria-checked={on}
    aria-label={label}
    disabled={disabled}
    className={`ce-switch${on ? " is-on" : ""}`}
    onClick={() => onChange(!on)}
  >
    <span />
  </button>
);

export const Swatches = ({ value, onChange }: { value: string; onChange: (color: string) => void }) => (
  <span className="ce-swatches">
    {PALETTE.map((color) => (
      <button
        key={color}
        type="button"
        className={`ce-swatch${color === value.toLowerCase() ? " is-on" : ""}`}
        style={{ background: color }}
        aria-label={`Colour ${color}`}
        onClick={() => onChange(color)}
      />
    ))}
    <input className="ce-swatch-custom" type="color" value={value} onChange={(event) => onChange(event.target.value)} aria-label="Custom colour" />
  </span>
);

export const Inspector = (props: Props) => {
  const { selection, doc } = props;
  if (selection?.kind === "item") {
    const item = doc.items.find((candidate) => candidate.id === selection.id);
    if (item !== undefined) return <ItemPanel {...props} item={item} />;
  }
  if (selection?.kind === "camera" && doc.camera[selection.index] !== undefined) return <CameraPanel {...props} index={selection.index} />;
  if (selection?.kind === "time" && doc.time[selection.index] !== undefined) return <TimePanel {...props} index={selection.index} />;
  if (selection?.kind === "note" && doc.notes[selection.index] !== undefined) return <NotePanel {...props} index={selection.index} />;
  if (selection?.kind === "pitch") {
    const calibration = calibrationOf(doc, selection.ref);
    if (calibration !== undefined) return <PitchPanel {...props} calibration={calibration} calRef={selection.ref} />;
  }
  return <EditPanel {...props} />;
};

const PanelHead = ({ title, onDelete, extra }: { title: string; onDelete?: () => void; extra?: ReactNode }) => (
  <header className="ce-panel-head">
    <h2>{title}</h2>
    <span className="ce-panel-actions">
      {extra}
      {onDelete !== undefined ? (
        <button type="button" className="ce-mini is-destructive" onClick={onDelete} title="Delete (Delete key)">
          Delete
        </button>
      ) : null}
    </span>
  </header>
);

const ItemPanel = ({ doc, item, now, duration, focusText, change, select, seal, seek, actions }: Props & { item: EditItem }) => {
  const textRef = useRef<HTMLTextAreaElement & HTMLInputElement>(null);
  useEffect(() => {
    if (focusText > 0) {
      textRef.current?.focus();
      textRef.current?.select();
    }
  }, [focusText]);

  const key = (field: string) => `item-${item.id}-${field}`;
  const set = (field: string, update: (item: EditItem) => EditItem) => change(updateItem(doc, item.id, update), { coalesce: key(field) });
  const setStyle = (field: keyof Style, value: Style[keyof Style]) => set(field, (current) => ({ ...current, style: { ...current.style, [field]: value } }));
  const needsText = item.kind === "tag" || item.kind === "text";
  const attached = attachedAt(doc, item);
  const candidate = attachCandidate(doc, item, now);
  const filled = item.style.fill !== null;

  /** Adds or removes a point on every keyframe (arrow bend, callout pointer). */
  const reshape = (field: string, update: (points: Point[]) => Point[]) =>
    set(field, (current) => ({ ...current, keyframes: current.keyframes.map((keyframe) => ({ ...keyframe, points: update(keyframe.points) })) }));

  return (
    <div className="ce-panel">
      <PanelHead
        title={KIND_LABEL[item.kind]}
        onDelete={actions.remove}
        extra={
          <button
            type="button"
            className="ce-mini"
            title="Duplicate (⌘D)"
            onClick={() => {
              const copy = duplicateItem(doc, item);
              change({ ...doc, items: [...doc.items, copy] }, { selection: { kind: "item", id: copy.id } });
            }}
          >
            Duplicate
          </button>
        }
      />

      <Field label={needsText ? (item.kind === "tag" ? "Name or number" : "Words") : "Label"}>
        {item.kind === "text" ? (
          <textarea
            ref={textRef}
            rows={3}
            value={item.text ?? ""}
            onChange={(event) => set("text", (current) => ({ ...current, text: event.target.value }))}
            onBlur={seal}
          />
        ) : (
          <input
            ref={textRef}
            type="text"
            value={item.text ?? ""}
            placeholder={needsText ? "" : "Optional"}
            maxLength={120}
            onChange={(event) => set("text", (current) => ({ ...current, text: event.target.value === "" && !needsText ? undefined : event.target.value }))}
            onBlur={seal}
          />
        )}
      </Field>

      <Field label="Colour">
        <Swatches value={item.style.color} onChange={(color) => setStyle("color", color)} />
      </Field>
      {item.kind !== "tag" ? (
        <>
          <Field label="Line">
            <Segmented
              value={item.style.dash ? "dash" : "solid"}
              options={[
                { value: "solid", label: "Solid · pass" },
                { value: "dash", label: "Dashed · run" },
              ]}
              onChange={(value) => setStyle("dash", value === "dash")}
            />
          </Field>
          <Field label="Width">
            <Slider value={item.style.width} min={1} max={20} step={1} onChange={(value) => setStyle("width", value)} onDone={seal} format={(value) => `${value}px`} />
          </Field>
        </>
      ) : null}
      {FILLABLE.has(item.kind) ? (
        <Field label="Fill">
          <Toggle
            label="Fill"
            on={filled}
            onChange={(on) => setStyle("fill", on ? item.style.color : null)}
          />
          {filled ? (
            <Slider
              value={item.style.fillOpacity}
              min={0.05}
              max={1}
              step={0.05}
              onChange={(value) => setStyle("fillOpacity", value)}
              onDone={seal}
              format={(value) => `${Math.round(value * 100)}%`}
            />
          ) : null}
        </Field>
      ) : null}
      <Field label="Opacity">
        <Slider value={item.style.opacity} min={0.1} max={1} step={0.05} onChange={(value) => setStyle("opacity", value)} onDone={seal} format={(value) => `${Math.round(value * 100)}%`} />
      </Field>
      <Field label="Fade">
        <Slider value={item.style.fade} min={0} max={2} step={0.1} onChange={(value) => setStyle("fade", value)} onDone={seal} format={(value) => `${value.toFixed(1)}s`} />
      </Field>

      {PITCH_KINDS.has(item.kind) ? (
        <Field
          label="On pitch"
          hint={
            doc.pitch === undefined
              ? "Calibrate the pitch first: four points on the pitch markings."
              : item.plane === "pitch"
                ? "Lies flat on the grass, in perspective."
                : "Drawn flat on the picture."
          }
        >
          <Toggle
            label="On pitch"
            on={item.plane === "pitch"}
            disabled={doc.pitch === undefined && item.plane !== "pitch"}
            onChange={(on) => change(updateItem(doc, item.id, (current) => ({ ...current, plane: on ? "pitch" : "screen" })))}
          />
          {doc.pitch === undefined ? (
            <button
              type="button"
              className="ce-mini"
              onClick={() => {
                const added = addCalibrationAt(doc, now);
                if (added !== null) change(added.doc, { selection: { kind: "pitch", ref: added.ref } });
              }}
            >
              Calibrate
            </button>
          ) : (
            <button type="button" className="ce-mini" onClick={() => select({ kind: "pitch", ref: calibrationRefAt(doc, now) ?? 0 })}>
              Calibration
            </button>
          )}
        </Field>
      ) : null}
      {item.kind === "arrow" ? (
        <Field label="Curved">
          <Toggle
            label="Curved"
            on={(item.keyframes[0]?.points.length ?? 2) === 3}
            onChange={(on) =>
              reshape("curve", (points) => {
                const [a, b, c] = points;
                if (a === undefined || b === undefined) return points;
                if (on && c === undefined) return [a, [round4((a[0] + b[0]) / 2 - (b[1] - a[1]) * 0.2), round4((a[1] + b[1]) / 2 + (b[0] - a[0]) * 0.2)], b];
                if (!on && c !== undefined) return [a, c];
                return points;
              })
            }
          />
        </Field>
      ) : null}
      {item.kind === "text" ? (
        <Field label="Pointer">
          <Toggle
            label="Pointer"
            on={(item.keyframes[0]?.points.length ?? 1) === 2}
            onChange={(on) =>
              reshape("pointer", (points) => {
                const [a] = points;
                if (a === undefined) return points;
                return on ? [a, [round4(Math.min(1, a[0] + 0.12)), round4(Math.min(1, a[1] + 0.14))]] : [a];
              })
            }
          />
        </Field>
      ) : null}
      {item.kind === "chain" ? (
        <Field label="Closed shape">
          <Toggle
            label="Closed shape"
            on={item.closed === true}
            onChange={(on) =>
              (item.keyframes[0]?.points.length ?? 0) >= 3 || !on
                ? set("closed", (current) => ({ ...current, closed: on, style: { ...current.style, fill: on ? (current.style.fill ?? current.style.color) : current.style.fill } }))
                : undefined
            }
          />
        </Field>
      ) : null}
      {item.kind === "spotlight" || item.kind === "magnifier" ? (
        <Field label="Size">
          <Slider
            value={item.radius ?? (item.kind === "magnifier" ? 0.09 : 0.035)}
            min={0.01}
            max={item.kind === "magnifier" ? 0.3 : 0.15}
            step={0.005}
            onChange={(value) => set("radius", (current) => ({ ...current, radius: value }))}
            onDone={seal}
            format={(value) => `${Math.round(value * 1000) / 10}%`}
          />
        </Field>
      ) : null}
      {item.kind === "spotlight" ? (
        <>
          <Field label="Beam">
            <Toggle label="Beam" on={item.beam === true} onChange={(on) => set("beam", (current) => ({ ...current, beam: on }))} />
          </Field>
          <Field label="Dim the rest">
            <Slider value={item.dim ?? 0} min={0} max={0.85} step={0.05} onChange={(value) => set("dim", (current) => ({ ...current, dim: value }))} onDone={seal} format={(value) => `${Math.round(value * 100)}%`} />
          </Field>
        </>
      ) : null}
      {item.kind === "magnifier" ? (
        <Field label="Enlarge">
          <Slider value={item.zoom ?? 2} min={1.5} max={4} step={0.25} onChange={(value) => set("zoom", (current) => ({ ...current, zoom: value }))} onDone={seal} format={(value) => `${value}x`} />
        </Field>
      ) : null}

      <h3 className="ce-subhead">Time</h3>
      {attached !== null ? (
        <div className="ce-attached">
          <p className="ce-attached-line">
            On the freeze at {attached.toFixed(1)} s for {holdAt(doc, attached).toFixed(1)} s
          </p>
          <p className="ce-help">It appears when the picture stops and is gone when play continues, and moves with the freeze.</p>
          <span className="ce-attached-actions">
            <button type="button" className="ce-mini" onClick={() => seek(attached)}>
              Go to freeze
            </button>
            <button type="button" className="ce-mini" onClick={() => change(detachItem(doc, item.id, duration))} title="Make it an ordinary drawing with its own time">
              Detach
            </button>
          </span>
        </div>
      ) : (
        <>
          {candidate !== null ? (
            <div className="ce-attached is-offer">
              <button type="button" className="ce-mini" onClick={() => change(attachItem(doc, item.id, candidate, duration))}>
                Attach to the freeze at {candidate.toFixed(1)} s
              </button>
              <p className="ce-help">Then it is on screen for exactly that freeze and moves with it.</p>
            </div>
          ) : null}
      <Field label="Appears">
        <Seconds value={item.from} max={item.to} onChange={(value) => set("from", (current) => ({ ...current, from: round3(value) }))} onDone={seal} />
        <button type="button" className="ce-mini" onClick={() => change(updateItem(doc, item.id, (current) => ({ ...current, from: round3(Math.min(now, current.to)) })))}>
          At playhead
        </button>
      </Field>
      <Field label="Disappears">
        <Seconds value={item.to} min={item.from} max={duration} onChange={(value) => set("to", (current) => ({ ...current, to: round3(value) }))} onDone={seal} />
        <button type="button" className="ce-mini" onClick={() => change(updateItem(doc, item.id, (current) => ({ ...current, to: round3(Math.max(now, current.from)) })))}>
          At playhead
        </button>
      </Field>
        </>
      )}

      <h3 className="ce-subhead">Motion</h3>
      <p className="ce-help">
        {item.keyframes.length === 1
          ? "A still drawing. Add a keyframe, then move the drawing at another time and it glides between them."
          : "Moving the drawing changes the keyframe at the playhead (or adds one there)."}
      </p>
      {item.keyframes.length > 1 ? (
        <ul className="ce-keys">
          {item.keyframes.map((keyframe, index) => (
            <li key={index} className={Math.abs(keyframe.t - now) < 0.02 ? "is-current" : ""}>
              <button type="button" className="ce-key-time" onClick={() => seek(keyframe.t)}>
                {formatTime(keyframe.t)}
              </button>
              {index < item.keyframes.length - 1 ? (
                <select
                  value={keyframe.ease}
                  aria-label="Glide to the next keyframe"
                  onChange={(event) =>
                    change(
                      updateItem(doc, item.id, (current) => ({
                        ...current,
                        keyframes: current.keyframes.map((key, keyIndex) => (keyIndex === index ? { ...key, ease: event.target.value as Ease } : key)),
                      })),
                    )
                  }
                >
                  <option value="ease">Eased</option>
                  <option value="linear">Linear</option>
                </select>
              ) : (
                <span className="ce-key-last">last</span>
              )}
              <button
                type="button"
                className="ce-mini is-destructive"
                aria-label="Remove keyframe"
                onClick={() =>
                  change(updateItem(doc, item.id, (current) => ({ ...current, keyframes: current.keyframes.filter((_, keyIndex) => keyIndex !== index) })))
                }
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <button type="button" className="ce-wide" onClick={() => change(updateItem(doc, item.id, (current) => addKeyframeAt(current, now)))}>
        Add keyframe at {formatTime(now)} <kbd>K</kbd>
      </button>
    </div>
  );
};

const CameraPanel = ({ doc, index, duration, change, seal, actions }: Props & { index: number }) => {
  const keyframe = doc.camera[index]!;
  const set = (field: string, next: Partial<{ x: number; y: number; w: number; t: number; ease: Ease }>) => {
    const rect = clampCamera({ x: next.x ?? keyframe.x, y: next.y ?? keyframe.y, w: next.w ?? keyframe.w });
    change(
      {
        ...doc,
        camera: doc.camera.map((key, keyIndex) =>
          keyIndex === index ? { ...key, ...next, x: round4(rect.x), y: round4(rect.y), w: round4(rect.w) } : key,
        ),
      },
      { coalesce: `camera-${index}-${field}` },
    );
  };
  const setZoom = (zoom: number) => {
    // Zoom around the rectangle's centre.
    const w = 1 / zoom;
    const cx = keyframe.x + keyframe.w / 2;
    const cy = keyframe.y + keyframe.w / 2;
    set("zoom", { w, x: cx - w / 2, y: cy - w / 2 });
  };
  return (
    <div className="ce-panel">
      <PanelHead title="Camera keyframe" onDelete={actions.remove} />
      <p className="ce-help">The visible part of the picture at this time. Drag the box on the picture to pan, its corner to zoom; the camera glides between keyframes.</p>
      <Field label="Time">
        <Seconds
          value={keyframe.t}
          max={duration}
          onChange={(value) => {
            const lower = (doc.camera[index - 1]?.t ?? -1) + 0.02;
            const upper = (doc.camera[index + 1]?.t ?? duration + 1) - 0.02;
            set("t", { t: round3(Math.max(lower, Math.min(upper, value))) });
          }}
          onDone={seal}
        />
      </Field>
      <Field label="Zoom">
        <Slider value={Math.round((1 / keyframe.w) * 100) / 100} min={1} max={1 / MIN_CAMERA_W} step={0.05} onChange={setZoom} onDone={seal} format={(value) => `${value.toFixed(2)}x`} />
      </Field>
      <Field label="Pan across">
        <Slider value={keyframe.x} min={0} max={Math.max(0, 1 - keyframe.w)} step={0.005} onChange={(value) => set("x", { x: value })} onDone={seal} format={(value) => `${Math.round(value * 100)}%`} />
      </Field>
      <Field label="Pan down">
        <Slider value={keyframe.y} min={0} max={Math.max(0, 1 - keyframe.w)} step={0.005} onChange={(value) => set("y", { y: value })} onDone={seal} format={(value) => `${Math.round(value * 100)}%`} />
      </Field>
      <Field label="Glide to next">
        <Segmented<Ease>
          value={keyframe.ease}
          options={[
            { value: "ease", label: "Eased" },
            { value: "linear", label: "Linear" },
          ]}
          onChange={(ease) => set("ease", { ease })}
        />
      </Field>
      <button type="button" className="ce-wide" onClick={() => set("full", { x: 0, y: 0, w: 1 })}>
        Whole frame
      </button>
    </div>
  );
};

const TRACK_POLL_MS = 1000;

const DIRECT_POLL_MS = 1500;

const elapsed = (since: string, now: number): string => {
  const seconds = Math.max(0, Math.round((now - Date.parse(since)) / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, "0")} s`;
};

/**
 * "Ask the agent" (ticket scl-99s.3): the director agent writes this 3D
 * moment's scene entry from the notes inside it, tracking the moment first
 * when it has no fresh tracking. One run at a time; the panel follows it.
 */
const DirectorSection = ({ clipId, from, to, notes, onDirected }: { clipId: string; from: number; to: number; notes: number; onDirected: () => void }) => {
  const [status, setStatus] = useState<DirectStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const job = status?.job;
  useEffect(() => {
    let cancelled = false;
    let wasRunning = false;
    const poll = () =>
      fetchDirectStatus(clipId).then(
        (next) => {
          if (cancelled) return;
          setStatus(next);
          setNow(Date.now());
          if (wasRunning && next.job.state !== "running") onDirected();
          wasRunning = next.job.state === "running";
        },
        () => undefined,
      );
    void poll();
    const timer = window.setInterval(() => void poll(), DIRECT_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [clipId, onDirected]);
  const mine = job !== undefined && job.state !== "idle" && Math.abs(job.range.from - from) < 1e-3 && Math.abs(job.range.to - to) < 1e-3;
  const ask = async () => {
    setError(null);
    const started = await startDirect(clipId, { from, to });
    if (started.ok) setStatus(started.status);
    else setError(started.message);
  };
  const unavailable = status !== null && !status.available;
  let progress: ReactNode = null;
  if (job?.state === "running" && mine) {
    progress = (
      <p className="ce-stat" role="status" aria-live="polite">
        <span className={`ce-render-bar${job.progress === null ? " is-busy" : ""}`} aria-hidden>
          <span style={{ width: job.progress === null ? "100%" : `${Math.round(job.progress * 100)}%` }} />
        </span>{" "}
        {job.stage}
        {job.phase === "directing" && job.steps > 0 ? ` · ${job.steps} steps` : ""} · {elapsed(job.startedAt, now)}
      </p>
    );
  } else if (job?.state === "running") {
    progress = (
      <p className="ce-help" role="status">
        The agent is directing another moment ({job.range.from}-{job.range.to} s); one run at a time.
      </p>
    );
  } else if (job?.state === "done" && mine) {
    progress = (
      <div className="ce-agent-summary" role="status">
        <p className="ce-stat">
          Directed in {Math.round(job.seconds)} s{job.costUsd !== null ? ` · $${job.costUsd.toFixed(2)}` : ""}
          {job.turns !== null ? ` · ${job.turns} turns` : ""}
        </p>
        <p className="ce-help">{job.summary}</p>
      </div>
    );
  } else if (job?.state === "failed" && mine) {
    progress = (
      <p className="ce-help is-error" role="alert">
        The agent did not finish: {job.message}
      </p>
    );
  }
  const running = job?.state === "running";
  return (
    <>
      <h3 className="ce-subhead">Director agent</h3>
      <p className="ce-help">
        A Claude agent writes this moment's story: who is who, the passes and runs, the callouts, the measurements, where the camera goes and what to slow down or freeze.
        {notes > 0 ? ` Its brief is the ${notes === 1 ? "note" : `${notes} notes`} inside this moment.` : " Add a note inside this moment to tell it what to explain."}
        {" "}It tracks the moment first when needed.
      </p>
      {unavailable ? (
        <p className="ce-help is-error" role="status">
          The agent is unavailable on this server: {status.unavailable ?? "its command cannot be run."}
        </p>
      ) : null}
      {progress}
      {error !== null ? (
        <p className="ce-help is-error" role="alert">
          {error}
        </p>
      ) : null}
      <button type="button" className="ce-wide" disabled={running || unavailable || status === null} onClick={() => void ask()}>
        {running && mine ? "The agent is working..." : mine && job?.state === "done" ? "Ask the agent again" : "Ask the agent"}
      </button>
    </>
  );
};

const Moment3dPanel = ({ doc, index, duration, change, seal, actions, clipId, scene, onTracked, onDirected }: Props & { index: number }) => {
  const effect = doc.time[index]!;
  const [status, setStatus] = useState<TrackStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = status?.state === "running";
  useEffect(() => {
    let cancelled = false;
    let wasRunning = false;
    const poll = () =>
      fetchTrackStatus(clipId).then(
        (next) => {
          if (cancelled) return;
          setStatus(next);
          if (wasRunning && next.state !== "running") onTracked();
          wasRunning = next.state === "running";
        },
        () => undefined,
      );
    void poll();
    const timer = window.setInterval(() => void poll(), TRACK_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [clipId, onTracked]);
  if (effect.kind !== "3d") return null;
  const replace = (field: string, next: typeof effect) =>
    change({ ...doc, time: doc.time.map((candidate, effectIndex) => (effectIndex === index ? next : candidate)) }, { coalesce: `time-${index}-${field}` });
  const entry = sceneFor(scene, effect);
  const covered = status?.state === "done" && tracksCover(status.ranges, effect.from, effect.to);
  const track = async () => {
    setError(null);
    const started = await startTrack(clipId, { from: effect.from, to: effect.to });
    if (started.ok) setStatus(started.status);
    else setError(started.message);
  };
  const percent = running ? Math.round(status.progress * 100) : 0;
  return (
    <div className="ce-panel">
      <PanelHead title="3D moment" onDelete={actions.remove} />
      <p className="ce-help">
        The edited video turns this stretch into a 3D replay: it fades into a 3D pitch with the camera lined up on the picture, flies to an analysis view, plays the moment
        with its players and ball, then flies back and fades out to the footage. Its sound is silent. A freeze at its start holds the footage with its drawings first, and the
        3D then starts on that same frozen instant; a freeze inside it holds the 3D play.
      </p>
      <Field label="From">
        <Seconds value={effect.from} max={effect.to - 1} onChange={(value) => replace("from", { ...effect, from: round3(value) })} onDone={seal} />
      </Field>
      <Field label="To">
        <Seconds value={effect.to} min={effect.from + 1} max={duration} onChange={(value) => replace("to", { ...effect, to: round3(value) })} onDone={seal} />
      </Field>
      <h3 className="ce-subhead">Tracking</h3>
      {running ? (
        <p className="ce-stat" role="status" aria-live="polite">
          <span className="ce-render-bar" aria-hidden>
            <span style={{ width: `${percent}%` }} />
          </span>{" "}
          Tracking {percent}% · {status.stage}
        </p>
      ) : (
        <p className="ce-help">
          {covered
            ? `Tracked${status?.state === "done" && status.stale ? " (the pitch calibration changed since)" : ""}: the players and ball of this moment are measured.`
            : status?.state === "failed"
              ? `The last tracking failed: ${status.message}`
              : "Not tracked yet: the 3D picture shows the pitch only until this moment is tracked (about a second of work per frame)."}
        </p>
      )}
      {error !== null ? (
        <p className="ce-help is-error" role="alert">
          {error}
        </p>
      ) : null}
      <button type="button" className="ce-wide" disabled={running} onClick={() => void track()}>
        {running ? "Tracking..." : covered ? "Track this moment again" : "Track this moment"}
      </button>
      <h3 className="ce-subhead">Scene</h3>
      <p className="ce-help">
        {entry === undefined
          ? "No scene entry: drawn with defaults (every tracked player, the ball and a default camera). Callouts, events and measurements come from the clip's 3D scene (docs/clip-scene3d-format.md)."
          : `Scene entry${entry.title !== undefined ? ` "${entry.title}"` : ""}: ${entry.callouts?.length ?? 0} callouts, ${entry.events?.length ?? 0} events, ${entry.measurements?.length ?? 0} measurements.`}
      </p>
      <DirectorSection
        clipId={clipId}
        from={effect.from}
        to={effect.to}
        notes={doc.notes.filter((note) => note.t >= effect.from && note.t <= effect.to).length}
        onDirected={onDirected}
      />
      <a className="ce-wide" href={browsePath({ kind: "clip-3d", id: clipId })} target="_blank" rel="noreferrer">
        Open the 3D viewer
      </a>
    </div>
  );
};

/** The drawings attached to a freeze, each a button that selects it. */
const FreezeDrawings = ({ doc, index, at, select }: { doc: ClipEdit; index: number; at: number; select: (selection: Selection) => void }) => {
  const items = attachedTo(doc, at);
  const shared = followersOf(doc, index).length === 0 && items.length > 0;
  return (
    <>
      <h3 className="ce-subhead">On this freeze</h3>
      {items.length === 0 ? (
        <p className="ce-help">No drawings yet. Draw on the picture with the playhead here and they stay for exactly this freeze.</p>
      ) : (
        <>
          <ul className="ce-freeze-items">
            {items.map((item) => (
              <li key={item.id}>
                <button type="button" className="ce-mini" onClick={() => select({ kind: "item", id: item.id })}>
                  <span className="ce-tl-swatch" style={{ background: item.style.color }} />
                  {item.text?.trim() ? item.text.trim().split("\n")[0] : KIND_LABEL[item.kind]}
                </button>
              </li>
            ))}
          </ul>
          {shared ? <p className="ce-help">Another freeze shares this moment: these drawings stay through both, and stay put when one of them moves.</p> : null}
        </>
      )}
    </>
  );
};

const TimePanel = (props: Props & { index: number }) => {
  const { doc, index, duration, change, seal, actions } = props;
  const effect = doc.time[index]!;
  if (effect.kind === "3d") return <Moment3dPanel {...props} />;
  const replace = (field: string, next: typeof effect) =>
    change({ ...doc, time: doc.time.map((candidate, effectIndex) => (effectIndex === index ? next : candidate)) }, { coalesce: `time-${index}-${field}` });
  if (effect.kind === "freeze")
    return (
      <div className="ce-panel">
        <PanelHead title="Freeze" onDelete={actions.remove} />
        <p className="ce-help">
          The picture holds at this moment, then play continues. Drawings made with the playhead here are attached to the freeze: on screen for exactly the hold, and they move with it.
        </p>
        <Field label="At">
          <Seconds
            value={effect.at}
            max={duration}
            onChange={(value) => change(moveFreeze(doc, index, value, duration), { coalesce: `time-${index}-at` })}
            onDone={seal}
          />
        </Field>
        <Field label="Hold">
          <Slider value={effect.hold} min={0.5} max={Math.min(10, MAX_FREEZE_HOLD)} step={0.5} onChange={(value) => replace("hold", { ...effect, hold: value })} onDone={seal} format={(value) => `${value}s`} />
        </Field>
        <FreezeDrawings doc={doc} index={index} at={effect.at} select={props.select} />
      </div>
    );
  return (
    <div className="ce-panel">
      <PanelHead title="Slow motion" onDelete={actions.remove} />
      <p className="ce-help">This stretch plays slower; it takes longer in the edited video.</p>
      <Field label="From">
        <Seconds value={effect.from} max={effect.to - 0.1} onChange={(value) => replace("from", { ...effect, from: round3(value) })} onDone={seal} />
      </Field>
      <Field label="To">
        <Seconds value={effect.to} min={effect.from + 0.1} max={duration} onChange={(value) => replace("to", { ...effect, to: round3(value) })} onDone={seal} />
      </Field>
      <Field label="Speed">
        <Segmented<SlowRate>
          value={effect.rate}
          options={SLOW_RATES.map((rate) => ({ value: rate, label: `${rate}x` }))}
          onChange={(rate) => replace("rate", { ...effect, rate })}
        />
      </Field>
    </div>
  );
};

const NotePanel = ({ doc, index, duration, focusText, change, seal, actions }: Props & { index: number }) => {
  const note = doc.notes[index]!;
  const textRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focusText > 0) textRef.current?.focus();
  }, [focusText]);
  const replace = (field: string, next: typeof note) =>
    change({ ...doc, notes: doc.notes.map((candidate, noteIndex) => (noteIndex === index ? next : candidate)) }, { coalesce: `note-${index}-${field}` });
  return (
    <div className="ce-panel">
      <PanelHead title="Note" onDelete={actions.remove} />
      <p className="ce-help">Not drawn on the video: what you meant here, written down for the analysis agent.</p>
      <Field label="At">
        <Seconds value={note.t} max={duration} onChange={(value) => replace("t", { ...note, t: round3(value) })} onDone={seal} />
      </Field>
      <Field label="Note">
        <textarea ref={textRef} rows={5} value={note.text} onChange={(event) => replace("text", { ...note, text: event.target.value })} onBlur={seal} />
      </Field>
      <Field label="Tags" hint="Comma separated, e.g. pressing trigger, overload left">
        <input
          type="text"
          defaultValue={note.tags.join(", ")}
          key={`${index}-${note.tags.join("|")}`}
          onBlur={(event) => {
            const tags = event.target.value
              .split(",")
              .map((tag) => tag.trim().slice(0, 60))
              .filter((tag) => tag !== "")
              .slice(0, 20);
            if (tags.join("|") !== note.tags.join("|")) change({ ...doc, notes: doc.notes.map((candidate, noteIndex) => (noteIndex === index ? { ...note, tags } : candidate)) });
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") (event.target as HTMLInputElement).blur();
          }}
        />
      </Field>
    </div>
  );
};

const PitchPanel = ({ doc, calibration, calRef, now, change, select, seek }: Props & { calibration: PitchCalibration; calRef: number }) => {
  const labels = pointLabels(calibration);
  const onPitch = doc.items.filter((item) => item.plane === "pitch").length;
  const all = calibrationRefs(doc);
  const position = all.findIndex((entry) => entry.ref === calRef) + 1;
  const setPreset = (preset: Exclude<PitchPreset, "custom">) => {
    const pitch = PRESET_POINTS[preset].map((point) => point.pitch);
    const kept: PitchCalibration = { ...calibration, preset, points: calibration.points.map((point, index) => ({ image: point.image, pitch: [pitch[index]![0], pitch[index]![1]] })) };
    // The dragged points stay where they are when they still make a pitch; otherwise the preset starts fresh.
    const fresh: PitchCalibration = calibration.at === undefined ? starterCalibration(preset) : { ...starterCalibration(preset), at: calibration.at };
    change(withCalibration(doc, calRef, calibrationProblem(kept) === null ? kept : fresh));
  };
  return (
    <div className="ce-panel">
      <PanelHead
        title={all.length > 1 ? `Pitch calibration ${position} of ${all.length}` : "Pitch calibration"}
        onDelete={() => change(withoutCalibration(doc, calRef), { selection: null })}
        extra={
          <button type="button" className="ce-mini" onClick={() => select(null)}>
            Done
          </button>
        }
      />
      <p className="ce-help">
        Drag the four numbered points onto the pitch markings they name, on the frame shown. The yellow lines are the pitch as the calibration sees it: when they
        sit on the painted lines, drawings switched to On pitch lie flat on the grass. Moving a point sets this calibration to the moment on screen. When the
        camera pans, zooms or cuts away, add another calibration where the view has changed: each one applies from its moment until the next.
      </p>
      <Field label="Set at" hint={calibration.at === undefined ? "No moment yet: move a point to set it to the playhead." : undefined}>
        {calibration.at === undefined ? (
          <span className="ce-stat">Clip start</span>
        ) : (
          <button type="button" className="ce-mini" onClick={() => seek(calibration.at!)}>
            {formatTime(calibration.at)}
          </button>
        )}
        {calibration.at === undefined || Math.abs(calibration.at - now) > 0.001 ? (
          <button type="button" className="ce-mini" onClick={() => seek(calibration.at ?? 0)}>
            Go there
          </button>
        ) : null}
      </Field>
      <Field label="Markings">
        <select
          value={calibration.preset}
          onChange={(event) => {
            const preset = event.target.value as PitchPreset;
            if (preset !== "custom") setPreset(preset);
          }}
        >
          {PITCH_PRESETS.filter((preset) => preset !== "custom" || calibration.preset === "custom").map((preset) => (
            <option key={preset} value={preset}>
              {PRESET_LABEL[preset]}
            </option>
          ))}
        </select>
      </Field>
      <ol className="ce-pitch-list">
        {labels.map((label, index) => (
          <li key={index}>
            <span className="ce-pitch-num">{index + 1}</span>
            {label}
          </li>
        ))}
      </ol>
      <p className="ce-stat">
        {onPitch === 0 ? "No drawing is on the pitch yet: select one and switch On pitch." : `${onPitch} drawing${onPitch === 1 ? "" : "s"} on the pitch.`}
      </p>
    </div>
  );
};

const EditPanel = ({ doc, now, duration, outputDuration, tool, change, select, seal, seek, actions }: Props) => {
  const setTrim = (field: "start" | "end", value: number) => {
    const trim = field === "start" ? { ...doc.trim, start: Math.min(value, doc.trim.end - MIN_TRIM_SECONDS) } : { ...doc.trim, end: Math.max(value, doc.trim.start + MIN_TRIM_SECONDS) };
    change({ ...doc, trim: { start: round3(Math.max(0, trim.start)), end: round3(Math.min(duration, trim.end)) } }, { coalesce: `trim-${field}` });
  };
  return (
    <div className="ce-panel">
      <PanelHead title="Clip edit" />
      <p className="ce-help">{tool.hint}</p>
      <h3 className="ce-subhead">Trim</h3>
      <Field label="Starts">
        <Seconds value={doc.trim.start} max={doc.trim.end - MIN_TRIM_SECONDS} onChange={(value) => setTrim("start", value)} onDone={seal} />
        <button type="button" className="ce-mini" onClick={() => setTrim("start", now)}>
          At playhead <kbd>I</kbd>
        </button>
      </Field>
      <Field label="Ends">
        <Seconds value={doc.trim.end} min={doc.trim.start + MIN_TRIM_SECONDS} max={duration} onChange={(value) => setTrim("end", value)} onDone={seal} />
        <button type="button" className="ce-mini" onClick={() => setTrim("end", now)}>
          At playhead <kbd>O</kbd>
        </button>
      </Field>
      <p className="ce-stat">
        Edited video <strong>{formatTime(outputDuration)}</strong> · clip {formatTime(duration)}
      </p>
      <h3 className="ce-subhead">Add at the playhead</h3>
      <div className="ce-add-grid">
        <button type="button" onClick={actions.addCamera}>
          Camera key <kbd>C</kbd>
        </button>
        <button type="button" onClick={actions.addFreeze}>
          Freeze <kbd>F</kbd>
        </button>
        <button type="button" onClick={actions.addSlow}>
          Slow motion <kbd>W</kbd>
        </button>
        <button type="button" onClick={actions.add3d}>
          3D moment <kbd>3</kbd>
        </button>
        <button type="button" onClick={actions.addNote}>
          Note <kbd>N</kbd>
        </button>
      </div>
      <h3 className="ce-subhead">Pitch</h3>
      {doc.pitch === undefined ? (
        <p className="ce-help">Mark four points on the pitch markings, and rings, zones and arrows can lie flat on the grass in perspective.</p>
      ) : (
        <>
          <p className="ce-help">
            {calibrationRefs(doc).length === 1
              ? `Calibrated on the ${PRESET_LABEL[doc.pitch.preset].toLowerCase()}.`
              : "Each calibration applies from its moment until the next one."}
          </p>
          <ul className="ce-calibrations">
            {calibrationRefs(doc).map(({ ref, calibration }) => (
              <li key={ref}>
                <button
                  type="button"
                  className="ce-mini"
                  onClick={() => {
                    select({ kind: "pitch", ref });
                    if (calibration.at !== undefined) seek(calibration.at);
                  }}
                >
                  {calibration.at === undefined ? "From the start" : formatTime(calibration.at)} · {PRESET_LABEL[calibration.preset]}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <button
        type="button"
        className="ce-wide"
        disabled={calibrationRefs(doc).some((entry) => entry.calibration.at !== undefined && Math.abs(entry.calibration.at - now) < 0.0005)}
        onClick={() => {
          const added = addCalibrationAt(doc, now);
          if (added !== null) change(added.doc, { selection: { kind: "pitch", ref: added.ref } });
        }}
      >
        {doc.pitch === undefined ? "Calibrate the pitch here" : "Add a calibration here"}
      </button>
      <h3 className="ce-subhead">Keys</h3>
      <dl className="ce-keys-help">
        <dt>Space</dt>
        <dd>Play or pause</dd>
        <dt>← →</dt>
        <dd>One frame (Shift: one second)</dd>
        <dt>⌘Z ⇧⌘Z</dt>
        <dd>Undo, redo</dd>
        <dt>⌘D · Delete</dt>
        <dd>Duplicate, delete the selection</dd>
        <dt>K</dt>
        <dd>Keyframe the selected drawing</dd>
        <dt>Esc</dt>
        <dd>Finish or cancel, then deselect</dd>
      </dl>
      <p className="ce-stat">
        {doc.items.length} drawing{doc.items.length === 1 ? "" : "s"} · {doc.camera.length} camera key{doc.camera.length === 1 ? "" : "s"} · {doc.time.length} time effect
        {doc.time.length === 1 ? "" : "s"} · {doc.notes.length} note{doc.notes.length === 1 ? "" : "s"}
      </p>
    </div>
  );
};
