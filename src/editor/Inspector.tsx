import { useEffect, useRef, useState, type ReactNode } from "react";
import { PovPanel, SHOT_LABELS } from "./PovPanel";
import { BallPartPanel, BallSpanPanel, BallSummary, type BallApi } from "./BallPanel";
import type { Range } from "./povs";
import type { FreeCamera } from "./freeCamera";
import type { Moments3d } from "../scene3d/runtime";
import { airPeakOf } from "../../shared/clip-air";
import { groundMappingAt } from "../../shared/clip-ground";
import { MAX_NOTE } from "../../shared/clip-note";
import { MissingList } from "./MissingPlayers";
import { momentPlanOf, type ClipPlan } from "../../shared/clip-plan";
import { hasPitchCamera } from "../../shared/clip-tracking";
import { hasStory, sceneFor, storyRange, storySpansMoment, type CameraShot, type Identity, type MomentScene, type MomentStyle, type PlayerStyle, type Scene3d, type SceneLook } from "../../shared/clip-scene3d";
import { identityAtTime } from "../../shared/clip-scene3d-state";
import type { TrackRole } from "../../shared/clip-tracking";
import {
  fetchDirectStatus,
  fetchTrackStatus,
  startDirect,
  startTrack,
  stopTrack,
  type DirectStatus,
  type MacWorker,
  type TrackStatus,
  type TrackWhere,
} from "../api/scene3d";
import { browsePath } from "../lib/router";
import {
  AIR_PEAK_RANGE,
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
import { PRESET_LABEL, type PitchCalibration, type PitchCamera } from "../../shared/clip-pitch";
import { moveAround, PIN_POINTS, rollBy, stanceOf, startingCamera, STARTING_VIEW_LABEL, STARTING_VIEWS, zoomAt, type StartingView } from "../../shared/clip-pitch-camera";
import { calibrationCamera, withCamera, type CalibrationUi } from "./calibrate";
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
  withAir,
  withoutCalibration,
  type Selection,
} from "./editState";
import { formatTime } from "./Timeline";
import { activeFormat, FORMAT_RATIOS, outputSize, RATIO_USE, type BallPass, type CropKey, type CropMove, type CropPin, type FollowPath, type FormatRatio, type FrameMode } from "../../shared/clip-format";
import { fetchBallPassStatus, startBallPass, stopBallPass, type BallPassStatus } from "../api/ballPass";
import { withCropMove, withFrameMode, withRatio } from "./crop";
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
  /** The 3D moments as the preview draws them (the Shot list's thumbnails and targets). */
  moments3d: Moments3d;
  /** What each 3D moment needs, as the server judges the saved documents. */
  plan: ClipPlan;
  /** The one-press run is working on this clip: Track and the agent wait for it. */
  runGoing: boolean;
  /** A tracking run finished: the 3D moments reload their tracking. */
  onTracked: () => void;
  /** The director agent saved a moment's scene entry: the scene (and tracking) reload. */
  onDirected: () => void;
  /** Sets a 3D moment's look or players in its scene entry (made when missing); answers why it did not save, or null. */
  styleMoment: (moment: { from: number; to: number }, style: MomentStyle) => Promise<string | null>;
  /** Rewrites a 3D moment's track identities from the latest saved entry; answers why it did not save, or null. */
  writeIdentities: (moment: { from: number; to: number }, update: (identities: Identity[]) => Identity[]) => Promise<string | null>;
  /** The clip picture's width over its height (the calibration's camera is lined up on it). */
  aspect: number;
  /** The calibration tool's pin mode and pins. */
  calibrationUi: CalibrationUi;
  setCalibrationUi: (ui: CalibrationUi) => void;
  /** The 3D preview's orbit mode (a custom shot re-opens and re-captures its angle there). */
  freeCamera: FreeCamera;
  /** The 3D moments' camera POVs (their scene entries' shots, ticket scl-7rb.14). */
  povs: PovApi;
  /** The 3D moments' ball corrections (ticket scl-7rb.15). */
  ball: BallApi;
  /** The edited video's format (ticket scl-7rb.21). */
  format: FormatApi;
};

/** What the Inspector needs for the Format section and a crop key's panel. */
export type FormatApi = {
  /** The automatic path the frame follows (null: nothing says where the ball is). */
  follow: FollowPath | null;
  ballPass: BallPass | null;
  /** A ball pass finished: the editor reloads it. */
  onBallPassed: () => void;
  /** Keys (Manual) or pins (Follow ball) the frame at the playhead. */
  add: () => void;
  /** The keys or pins of the frame mode in use, in time order. */
  entries: (CropPin | CropKey)[];
  /** The clip's own pixel size. */
  source: { width: number; height: number };
};

/** What the Inspector does with camera POVs; `moment` is a 3D moment's index in the clip edit's `time`. */
export type PovApi = {
  /** A moment's POVs in time order. */
  of: (moment: number) => CameraShot[];
  /** The moment's range as the 3D draws it (inside the trim). */
  range: (moment: number) => Range | null;
  write: (moment: number, shots: CameraShot[], options: { persist: boolean; select?: number | null }) => Promise<string | null>;
  /** Selects a POV and puts the playhead where its camera has arrived. */
  open: (moment: number, index: number) => void;
  /** Puts the playhead where a POV's camera has arrived, without changing the selection. */
  align: (moment: number, index: number) => void;
  /** Adds a POV at the playhead (inside the 3D moment under it). */
  add: () => void;
  remove: (moment: number, index: number) => void;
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

export const Segmented = <T extends string | number>({
  value,
  options,
  onChange,
  fill = false,
  label,
}: {
  value: T;
  options: readonly { value: T; label: string; disabled?: boolean; title?: string }[];
  onChange: (value: T) => void;
  /** Spans the whole panel width, the options sharing it equally. */
  fill?: boolean;
  /** The group's accessible name when no visible field label names it. */
  label?: string;
}) => (
  <span className={fill ? "ce-segmented is-fill" : "ce-segmented"} role="radiogroup" aria-label={label}>
    {options.map((option) => (
      <button
        key={String(option.value)}
        type="button"
        role="radio"
        aria-checked={option.value === value}
        className={option.value === value ? "is-on" : ""}
        disabled={option.disabled}
        title={option.title}
        onClick={() => onChange(option.value)}
      >
        {option.label}
      </button>
    ))}
  </span>
);

export const Toggle = ({ on, onChange, label, disabled = false }: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) => (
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
  if (selection?.kind === "pov") {
    const shots = props.povs.of(selection.moment);
    const range = props.povs.range(selection.moment);
    if (shots[selection.index] !== undefined && range !== null) return <PovInspector {...props} moment={selection.moment} index={selection.index} shots={shots} range={range} />;
    if (doc.time[selection.moment]?.kind === "3d") return <TimePanel {...props} index={selection.moment} />;
  }
  if (selection?.kind === "ball" || selection?.kind === "ball-span") {
    const common = {
      moment: selection.moment,
      ball: props.ball,
      moments3d: props.moments3d,
      seek: props.seek,
      select: props.select,
      head: (title: string, onDelete?: () => void) => (
        <PanelHead
          title={title}
          onDelete={onDelete}
          extra={
            <button type="button" className="ce-mini" onClick={() => props.select({ kind: "time", index: selection.moment })} title="The 3D moment this ball belongs to">
              3D moment
            </button>
          }
        />
      ),
    };
    const panel =
      selection.kind === "ball" ? (
        <BallPartPanel {...common} part={selection.part} index={selection.index} />
      ) : (
        <BallSpanPanel {...common} from={selection.from} to={selection.to} />
      );
    if (props.ball.range(selection.moment) !== null) return panel;
  }
  if (selection?.kind === "pitch") {
    const calibration = calibrationOf(doc, selection.ref);
    if (calibration !== undefined) return <PitchPanel {...props} calibration={calibration} calRef={selection.ref} />;
  }
  if (selection?.kind === "crop" && activeFormat(doc) !== null) return <CropPanel {...props} index={selection.index} />;
  return <EditPanel {...props} />;
};

/** A selected camera POV: its view cone on the pitch from above, its framing, target, move and time. */
const PovInspector = (props: Props & { moment: number; index: number; shots: CameraShot[]; range: Range }) => {
  const { doc, moment, index, shots, range, scene, moments3d, aspect, povs, seek, freeCamera, select } = props;
  const effect = doc.time[moment]!;
  const shot = shots[index]!;
  return (
    <div className="ce-panel">
      <PanelHead
        title={`Camera POV ${index + 1} of ${shots.length}`}
        onDelete={() => povs.remove(moment, index)}
        extra={
          <button type="button" className="ce-mini" onClick={() => select({ kind: "time", index: moment })} title="The 3D moment this POV belongs to">
            3D moment
          </button>
        }
      />
      <p className="ce-stat">
        {SHOT_LABELS[shot.shot]} · {shot.t.toFixed(2)} s
      </p>
      <PovPanel
        range={range}
        shots={shots}
        index={index}
        entry={effect.kind === "3d" ? sceneFor(scene, effect) : undefined}
        moments3d={moments3d}
        aspect={aspect}
        write={(next, options) => povs.write(moment, next, options)}
        open={(at) => povs.open(moment, at)}
        seek={seek}
        align={() => povs.align(moment, index)}
        freeCamera={freeCamera}
      />
    </div>
  );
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

const ItemPanel = ({ doc, item, now, duration, focusText, change, select, seal, seek, actions, aspect, moments3d }: Props & { item: EditItem }) => {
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
  const airPeak = airPeakOf(item, (t) => groundMappingAt(doc, moments3d.trackings(), t), aspect);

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

      {item.kind !== "magnifier" ? (
        <>
          <Field label="Note" hint={'What this shape means. "Ask the agent" reads it as an instruction about this shape.'}>
            <textarea
              rows={3}
              value={item.note ?? ""}
              placeholder="Optional, e.g. the winger's run: show his speed"
              maxLength={MAX_NOTE}
              onChange={(event) => set("note", (current) => ({ ...current, note: event.target.value === "" ? undefined : event.target.value }))}
              onBlur={seal}
            />
          </Field>
          <Field label="On screen" hint={item.noteOnScreen === true ? "The note shows as a label beside the shape, on the footage and in the 3D." : "The note stays for the agent only."}>
            <Toggle
              label="Show note on screen"
              on={item.noteOnScreen === true}
              disabled={(item.note ?? "").trim() === "" && item.noteOnScreen !== true}
              onChange={(on) =>
                change(
                  updateItem(doc, item.id, (current) => {
                    const { noteOnScreen: _drop, ...rest } = current;
                    return on ? { ...rest, noteOnScreen: true } : rest;
                  }),
                )
              }
            />
          </Field>
        </>
      ) : null}

      {PITCH_KINDS.has(item.kind) ? (
        <Field
          label="On pitch"
          hint={
            doc.pitch === undefined
              ? "Calibrate the pitch first: line its markings up with the footage."
              : item.air !== undefined
                ? "In the air: it does not lie on the grass."
                : item.plane === "pitch"
                  ? "Lies flat on the grass, in perspective."
                  : "Drawn flat on the picture."
          }
        >
          <Toggle
            label="On pitch"
            on={item.plane === "pitch"}
            disabled={item.air !== undefined || (doc.pitch === undefined && item.plane !== "pitch")}
            onChange={(on) => change(updateItem(doc, item.id, (current) => ({ ...current, plane: on ? "pitch" : "screen" })))}
          />
          {doc.pitch === undefined ? (
            <button
              type="button"
              className="ce-mini"
              onClick={() => {
                const added = addCalibrationAt(doc, now, aspect);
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
      {item.kind === "arrow" ? (
        <Field
          label="In the air"
          hint={
            doc.pitch === undefined
              ? "Calibrate the pitch first: the height is worked out from the camera."
              : item.air !== undefined
                ? "A lofted ball: both ends on the grass, the middle in the air, with a shadow in the 3D."
                : "For a lofted ball. Off: the arrow stays on the grass, so a bend goes sideways in the 3D."
          }
        >
          <Toggle
            label="In the air"
            on={item.air !== undefined}
            disabled={doc.pitch === undefined && item.air === undefined}
            onChange={(on) => change(updateItem(doc, item.id, (current) => withAir(current, on ? {} : null)))}
          />
        </Field>
      ) : null}
      {item.air !== undefined && airPeak !== null ? (
        <Field
          label="Peak"
          hint={item.air.peak === undefined ? "Follows the bend you draw." : "Set by hand: the bend no longer changes it."}
        >
          <Slider
            value={airPeak}
            min={AIR_PEAK_RANGE[0]}
            max={AIR_PEAK_RANGE[1]}
            step={0.1}
            onChange={(value) => set("air", (current) => withAir(current, { peak: value }))}
            onDone={seal}
            format={(value) => `${value.toFixed(1)} m`}
          />
          {item.air.peak !== undefined ? (
            <button type="button" className="ce-mini" title="Use the height of the drawn bend again" onClick={() => change(updateItem(doc, item.id, (current) => withAir(current, {})))}>
              Automatic
            </button>
          ) : null}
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

const RUN_GOING = "A run is working on this clip.";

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
const DirectorSection = ({ clipId, from, to, notes, blockedReason, onDirected }: { clipId: string; from: number; to: number; notes: number; blockedReason?: string | null; onDirected: () => void }) => {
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
        A Claude agent writes this moment's story: who is who, the passes and runs, the rings and lines, where the camera goes and what to slow down or freeze. It adds no words to the 3D: the only words there are your own notes shown on screen and your text shapes.
        {notes > 0 ? ` Its brief is the ${notes === 1 ? "note" : `${notes} notes`} inside this moment.` : " Add a note inside this moment to tell it what to explain."}
        {" "}It tracks the moment first when needed.
      </p>
      {unavailable ? (
        <p className="ce-help is-error" role="status">
          The agent is unavailable on this server: {status.unavailable ?? "its command cannot be run."}
        </p>
      ) : null}
      {blockedReason ? (
        <p className="ce-help is-warning" role="status">
          {blockedReason}
        </p>
      ) : null}
      {progress}
      {error !== null ? (
        <p className="ce-help is-error" role="alert">
          {error}
        </p>
      ) : null}
      <button type="button" className="ce-wide" disabled={running || unavailable || status === null || Boolean(blockedReason)} onClick={() => void ask()}>
        {running && mine ? "The agent is working..." : mine && job?.state === "done" ? "Ask the agent again" : "Ask the agent"}
      </button>
    </>
  );
};

const LOOK_OPTIONS: readonly { value: SceneLook; label: string }[] = [
  { value: "grey", label: "Dark grey" },
  { value: "grass", label: "Real grass" },
  { value: "studio", label: "Studio" },
];

const PLAYER_OPTIONS: readonly { value: PlayerStyle; label: string }[] = [
  { value: "solid", label: "Solid" },
  { value: "stick", label: "Stick" },
];

const LOOK_HELP: Record<SceneLook, string> = {
  grey: "A dark-grey analysis pitch, so the cut from the footage clearly reads as entering the 3D analysis.",
  grass: "Real grass in this clip's own colours and mowing stripes, measured from the footage.",
  studio: "The earlier dark-navy dashboard world.",
};

const sortIdentityWindows = (list: readonly Identity[]): Identity[] =>
  [...list].sort((a, b) => (a.from ?? -Infinity) - (b.from ?? -Infinity) || (a.to ?? Infinity) - (b.to ?? Infinity));
const sortIdentities = (list: readonly Identity[]): Identity[] => [...list].sort((a, b) => a.track - b.track || (a.from ?? -Infinity) - (b.from ?? -Infinity) || (a.to ?? Infinity) - (b.to ?? Infinity));
const identityWindowLabel = (identity: Identity): string => {
  if (identity.from === undefined && identity.to === undefined) return "All times";
  if (identity.from === undefined) return `Before ${identity.to!.toFixed(2)} s`;
  if (identity.to === undefined) return `From ${identity.from.toFixed(2)} s`;
  return `${identity.from.toFixed(2)} - ${identity.to.toFixed(2)} s`;
};
const roleLabel = (role: TrackRole | "", entry: MomentScene | undefined): string => {
  if (role === "") return "Auto (tracking)";
  if (role === "team-a") return entry?.teams?.["team-a"]?.name ? `Team A · ${entry.teams["team-a"].name}` : "Team A";
  if (role === "team-b") return entry?.teams?.["team-b"]?.name ? `Team B · ${entry.teams["team-b"].name}` : "Team B";
  if (role === "referee") return "Referee";
  if (role === "keeper") return "Keeper";
  return "Unknown";
};
const splitIdentityWindows = (list: readonly Identity[], track: number, cut: number, bounds: { from: number; to: number }, defaultRole: TrackRole): Identity[] => {
  const sorted = sortIdentityWindows(list);
  if (sorted.length === 0) {
    return [
      { track, team: defaultRole, from: bounds.from, to: cut },
      { track, team: defaultRole, from: cut, to: bounds.to },
    ];
  }
  const active = identityAtTime(sorted, cut);
  if (active === undefined) return sorted;
  const from = active.from ?? bounds.from;
  const to = active.to ?? bounds.to;
  if (cut <= from + 0.001 || cut >= to - 0.001) return sorted;
  const { from: _from, to: _to, ...fields } = active;
  const next = [...sorted];
  next.splice(sorted.indexOf(active), 1, { ...fields, from, to: cut }, { ...fields, from: cut, to });
  return sortIdentityWindows(next);
};

const IdentityCard = ({
  identity,
  entry,
  onSave,
  onRemove,
}: {
  identity: Identity;
  entry: MomentScene | undefined;
  onSave: (next: Identity) => void;
  onRemove: () => void;
}) => {
  const [team, setTeam] = useState<TrackRole | "">(identity.team ?? "");
  const [number, setNumber] = useState(identity.number ?? "");
  const [label, setLabel] = useState(identity.label ?? "");
  const [focus, setFocus] = useState(identity.focus === true);
  useEffect(() => {
    setTeam(identity.team ?? "");
    setNumber(identity.number ?? "");
    setLabel(identity.label ?? "");
    setFocus(identity.focus === true);
  }, [identity]);
  const build = (patch: { team?: TrackRole | ""; number?: string; label?: string; focus?: boolean } = {}): Identity => {
    const next: Identity = { track: identity.track };
    if (identity.from !== undefined) next.from = identity.from;
    if (identity.to !== undefined) next.to = identity.to;
    const nextTeam = patch.team ?? team;
    if (nextTeam !== "") next.team = nextTeam;
    const nextNumber = (patch.number ?? number).replace(/\D/g, "").slice(0, 3);
    if (nextNumber !== "") next.number = nextNumber;
    const nextLabel = (patch.label ?? label).trim();
    if (nextLabel !== "") next.label = nextLabel;
    if (patch.focus ?? focus) next.focus = true;
    return next;
  };
  const commit = (patch: { team?: TrackRole | ""; number?: string; label?: string; focus?: boolean } = {}) => onSave(build(patch));
  const roles: readonly (TrackRole | "")[] = ["", "team-a", "team-b", "referee", "keeper", "unknown"];
  return (
    <li className="ce-identity-card">
      <div className="ce-identity-head">
        <span className="ce-identity-range">{identityWindowLabel(identity)}</span>
        <button type="button" className="ce-mini is-destructive" onClick={onRemove}>
          Remove
        </button>
      </div>
      <div className="ce-identity-fields">
        <select
          className="ce-select"
          aria-label="Team or role"
          value={team}
          onChange={(event) => {
            const next = event.target.value as TrackRole | "";
            setTeam(next);
            onSave(build({ team: next }));
          }}
        >
          {roles.map((role) => (
            <option key={role} value={role}>
              {roleLabel(role, entry)}
            </option>
          ))}
        </select>
        <input
          className="ce-select ce-identity-number"
          aria-label="Shirt number"
          inputMode="numeric"
          placeholder="No."
          value={number}
          onChange={(event) => setNumber(event.target.value.replace(/\D/g, "").slice(0, 3))}
          onBlur={() => commit({ number })}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      </div>
      <div className="ce-identity-fields is-label">
        <input
          className="ce-select"
          aria-label="Player label"
          placeholder="Label"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          onBlur={() => commit({ label })}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <label className="ce-identity-focus">
          <input
            type="checkbox"
            checked={focus}
            onChange={(event) => {
              const next = event.target.checked;
              setFocus(next);
              onSave(build({ focus: next }));
            }}
          />
          Focus
        </label>
      </div>
    </li>
  );
};

const Moment3dPanel = ({ doc, index, duration, change, seal, actions, clipId, scene, plan, runGoing, onTracked, onDirected, styleMoment, writeIdentities, moments3d, now, povs, ball, seek }: Props & { index: number }) => {
  const effect = doc.time[index]!;
  const [status, setStatus] = useState<TrackStatus | null>(null);
  const [mac, setMac] = useState<MacWorker>({ connected: false, name: null });
  /** The person's "Run on" pick; null = the default (the Mac while a worker is connected, else the server). */
  const [runOnPick, setRunOnPick] = useState<TrackWhere | null>(null);
  const [identityPick, setIdentityPick] = useState<number | null>(null);
  /** A typed split time; null follows the playhead. */
  const [splitTime, setSplitTime] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [styleError, setStyleError] = useState<string | null>(null);
  const running = status?.state === "running";
  useEffect(() => {
    let cancelled = false;
    let wasRunning = false;
    const poll = () =>
      fetchTrackStatus(clipId).then(
        ({ status: next, mac: worker }) => {
          if (cancelled) return;
          setStatus(next);
          setMac(worker);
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
  // Judged on the saved clip edit: undefined for the moment a change takes to save.
  const steps = momentPlanOf(plan, effect);
  const needsCalibration = steps?.calibration.state === "needed";
  const needsTrack = steps?.tracking.state === "needed";
  const tracked = hasPitchCamera(plan.cameras, effect);
  // Mac only while a worker is connected: a pick of Mac falls back to Server when it goes away.
  const runOn: TrackWhere = runOnPick === "mac" ? (mac.connected ? "mac" : "server") : (runOnPick ?? (mac.connected ? "mac" : "server"));
  const track = async (where: TrackWhere = runOn) => {
    setError(null);
    const started = await startTrack(clipId, { from: effect.from, to: effect.to }, where);
    if (started.ok) setStatus(started.status);
    else setError(started.message);
  };
  const stop = async () => {
    setError(null);
    await stopTrack(clipId).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
  };
  const percent = running ? Math.round(status.progress * 100) : 0;
  // The story no longer covers the moment (the moment was moved or widened after it was told).
  const told = hasStory(entry) && !storySpansMoment(entry, effect) ? storyRange(entry) : null;
  const look = entry?.look ?? "grey";
  const players = entry?.players ?? "solid";
  const overlays = entry?.overlays ?? {};
  const style = (next: MomentStyle) => {
    setStyleError(null);
    void styleMoment({ from: effect.from, to: effect.to }, next).then(setStyleError);
  };
  const identityTracks = moments3d.identityTracks(effect.from, effect.to);
  const identityInfo = identityTracks.find((track) => track.track === identityPick) ?? identityTracks.find((track) => track.identities.length > 1) ?? identityTracks[0] ?? null;
  const identityList = sortIdentityWindows(identityInfo?.identities ?? []);
  const identityBounds = { from: entry?.from ?? effect.from, to: entry?.to ?? effect.to };
  const identityCut = round3(splitTime ?? now);
  const identityActive = identityInfo === null ? undefined : identityAtTime(identityList, identityCut);
  const canSplitIdentity =
    identityInfo !== null &&
    identityCut > identityBounds.from + 0.001 &&
    identityCut < identityBounds.to - 0.001 &&
    (identityList.length === 0 ||
      (identityActive !== undefined &&
        identityCut > (identityActive.from ?? identityBounds.from) + 0.001 &&
        identityCut < (identityActive.to ?? identityBounds.to) - 0.001));
  const editTrackIdentities = (track: number, update: (list: Identity[]) => Identity[]) => {
    setStyleError(null);
    void writeIdentities({ from: effect.from, to: effect.to }, (all) => sortIdentities([...all.filter((identity) => identity.track !== track), ...update(sortIdentityWindows(all.filter((identity) => identity.track === track)))]))
      .then(setStyleError);
  };
  const splitIdentity = () => {
    if (identityInfo === null || !canSplitIdentity) return;
    editTrackIdentities(identityInfo.track, (list) => splitIdentityWindows(list, identityInfo.track, identityCut, identityBounds, identityInfo.defaultRole));
  };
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
      <h3 className="ce-subhead">Look</h3>
      <Segmented<SceneLook> fill label="Pitch look" value={look} options={LOOK_OPTIONS} onChange={(value) => style({ look: value })} />
      <p className="ce-help">{LOOK_HELP[look]}</p>
      <Field label="Players">
        <Segmented<PlayerStyle> value={players} options={PLAYER_OPTIONS} onChange={(value) => style({ players: value })} />
      </Field>

      <h3 className="ce-subhead">Player identities</h3>
      {identityInfo === null ? (
        <p className="ce-help">
          {needsCalibration
            ? "The players have no pitch positions until this moment is calibrated and tracked."
            : "Track this moment first to edit the players' teams, shirts and identity splits."}
        </p>
      ) : (
        <div className="ce-identities">
          <Field label="Track">
            <select
              className="ce-select"
              aria-label="Track to edit"
              value={String(identityInfo.track)}
              onChange={(event) => setIdentityPick(Number(event.target.value))}
            >
              {identityTracks.map((track) => (
                <option key={track.track} value={track.track}>
                  #{track.track} · {track.label}
                </option>
              ))}
            </select>
          </Field>
          <p className="ce-help">
            Split at the playhead (or type an exact split time) when a track changes player, then set the team, shirt number and label on each side. A timed entry
            replaces the player's default identity during its window; marks, rings and ball stretches keep using the track id.
          </p>
          <Field label="Split at">
            <input
              className="ce-number"
              type="number"
              step={0.01}
              aria-label="Split time"
              value={identityCut}
              onChange={(event) => {
                const next = Number(event.target.value);
                setSplitTime(Number.isFinite(next) && event.target.value !== "" ? round3(next) : null);
              }}
            />
            <button type="button" className="ce-mini" disabled={splitTime === null} title="Use the playhead's time" onClick={() => setSplitTime(null)}>
              Playhead
            </button>
          </Field>
          {identityList.length > 0 ? (
            <ul className="ce-identity-list">
              {identityList.map((identity, index) => (
                <IdentityCard
                  key={`${identity.track}-${identity.from ?? "start"}-${identity.to ?? "end"}-${index}`}
                  identity={identity}
                  entry={entry}
                  onSave={(next) =>
                    editTrackIdentities(identityInfo.track, (list) => {
                      const changed = [...list];
                      if (changed[index] !== undefined) changed[index] = next;
                      return changed;
                    })
                  }
                  onRemove={() => editTrackIdentities(identityInfo.track, (list) => list.filter((_, at) => at !== index))}
                />
              ))}
            </ul>
          ) : (
            <p className="ce-help">No scene identity yet: this player wears their tracked team's kit. Split at the playhead to set one by hand.</p>
          )}
          <button
            type="button"
            className="ce-wide"
            disabled={!canSplitIdentity}
            title={
              canSplitIdentity
                ? `Split track ${identityInfo.track} at ${identityCut.toFixed(2)} s`
                : "Put the playhead (or Split at) inside the moment and inside this track's current identity window to split it"
            }
            onClick={splitIdentity}
          >
            Split at {identityCut.toFixed(2)} s
          </button>
          {identityList.length > 0 ? (
            <button type="button" className="ce-mini is-destructive" onClick={() => editTrackIdentities(identityInfo.track, () => [])}>
              Clear this track's identities
            </button>
          ) : null}
        </div>
      )}
      <h3 className="ce-subhead">3D overlays</h3>
      <Field label="Ball trail">
        <Toggle label="Ball trail" on={overlays.ballTrail === true} onChange={(on) => style({ overlays: { ...overlays, ballTrail: on } })} />
      </Field>
      <Field label="Player trails">
        <Toggle label="Player trails" on={overlays.playerTrails === true} onChange={(on) => style({ overlays: { ...overlays, playerTrails: on } })} />
      </Field>
      <Field label="Agent marks">
        <Toggle label="Agent marks" on={overlays.annotations === true} onChange={(on) => style({ overlays: { ...overlays, annotations: on } })} />
      </Field>
      <p className="ce-help">
        Your drawings always show. The ball's trail, the tracked player run lines and the scene's agent marks, rings and measurements stay hidden until switched on.
      </p>
      {styleError !== null ? (
        <p className="ce-help is-error" role="alert">
          {styleError}
        </p>
      ) : null}
      <PovSummary index={index} from={effect.from} to={effect.to} now={now} povs={povs} raw={entry?.camera?.length ?? 0} />
      <BallSummary moment={index} from={effect.from} to={effect.to} now={now} ball={ball} seek={seek} />
      <h3 className="ce-subhead">Tracking</h3>
      {running ? (
        <p className="ce-stat" role="status" aria-live="polite">
          <span className="ce-render-bar" aria-hidden>
            <span style={{ width: `${percent}%` }} />
          </span>{" "}
          Tracking {percent}% · {status.stage}
        </p>
      ) : (
        <p className={status?.state === "failed" ? "ce-help is-error" : needsCalibration || (needsTrack && tracked) ? "ce-help is-warning" : "ce-help"} role={status?.state === "failed" ? "alert" : undefined}>
          {status?.state === "failed"
            ? `The last tracking failed: ${status.message}`
            : steps === undefined
              ? "Checking what this moment needs..."
              : needsCalibration
                ? `${steps.calibration.reason} ${tracked ? steps.tracking.reason : "It plays as footage until then."}`
                : needsTrack
                  ? `${steps.tracking.reason} ${tracked ? "Track it again to bring its 3D up to date." : "It plays as footage until then (about a second of work per frame)."}`
                  : steps.tracking.reason}
        </p>
      )}
      {steps !== undefined && steps.missing.length > 0 ? (
        <div className="ce-help is-warning">
          <MissingList missing={steps.missing} />
          The story names them, and the last tracking could not follow them. Ask the agent to fit the story to the tracking, or track the moment again.
        </div>
      ) : null}
      {error !== null ? (
        <p className="ce-help is-error" role="alert">
          {error}
        </p>
      ) : null}
      {runGoing ? (
        <p className="ce-help" role="status">
          {RUN_GOING} Stop it from the button at the top.
        </p>
      ) : null}
      {running || runGoing ? null : (
        <>
          <Field label="Run on">
            <Segmented<TrackWhere>
              value={runOn}
              options={[
                { value: "server", label: "Server" },
                {
                  value: "mac",
                  label: "Mac",
                  disabled: !mac.connected,
                  title: mac.connected ? `The Mac track worker on ${mac.name ?? "the Mac"}` : "No Mac track worker is connected",
                },
              ]}
              onChange={setRunOnPick}
            />
          </Field>
          <p className="ce-help">
            {mac.connected
              ? `The Mac (${mac.name ?? "worker"}) is connected and much faster; the clip stays on the server.`
              : "Mac unavailable: no Mac track worker is connected. Start one on the Mac with npm run track:worker (the README's \"Track on the Mac\")."}
          </p>
        </>
      )}
      {runGoing ? null : running ? (
        <button type="button" className="ce-wide" onClick={() => void stop()}>
          Stop tracking
        </button>
      ) : (
        <button
          type="button"
          className="ce-wide"
          disabled={needsCalibration}
          title={needsCalibration ? "Set a pitch calibration on the footage inside this moment first" : undefined}
          onClick={() => void track()}
        >
          {tracked ? "Track this moment again" : "Track this moment"}
          {runOn === "mac" ? " on the Mac" : " on the server"}
        </button>
      )}
      {!running && !runGoing && status?.state === "failed" && status.where === "mac" && runOn === "mac" ? (
        <button type="button" className="ce-wide" onClick={() => void track("server")}>
          Track on the server instead
        </button>
      ) : null}
      <h3 className="ce-subhead">Scene</h3>
      <p className="ce-help">
        {!hasStory(entry)
          ? "No scene story yet: drawn with defaults (every tracked player, the ball and a default camera). Events, rings and measurements come from the clip's 3D scene (docs/clip-scene3d-format.md)."
          : `Scene entry: ${entry.events?.length ?? 0} events, ${entry.rings?.length ?? 0} rings, ${entry.measurements?.length ?? 0} measurements, ${entry.marks?.length ?? 0} marks.`}
      </p>
      {told !== null ? (
        <p className="ce-help is-warning" role="status">
          The scene was directed for {round3(told.from)}-{round3(told.to)} s, but this moment now runs {round3(effect.from)}-{round3(effect.to)} s: outside the directed part
          the camera holds the broadcast view and nothing is explained. Ask the agent again to direct the whole moment.
        </p>
      ) : null}
      <DirectorSection
        clipId={clipId}
        from={effect.from}
        to={effect.to}
        notes={doc.notes.filter((note) => note.t >= effect.from && note.t <= effect.to).length}
        blockedReason={runGoing ? RUN_GOING : needsCalibration ? `${steps.calibration.reason} Then ask the agent.` : null}
        onDirected={onDirected}
      />
      <a className="ce-wide" href={browsePath({ kind: "clip-3d", id: clipId })} target="_blank" rel="noreferrer">
        Open the 3D viewer
      </a>
    </div>
  );
};

/** A 3D moment's camera POVs in the moment panel: what they are, each one a button that opens it, and adding one at the playhead. */
const PovSummary = ({ index, from, to, now, povs, raw }: { index: number; from: number; to: number; now: number; povs: PovApi; raw: number }) => {
  const shots = povs.of(index);
  const inside = now >= from - 1e-6 && now <= to + 1e-6;
  return (
    <div className="ce-shots">
      <h3 className="ce-subhead">Camera POVs</h3>
      <p className="ce-help">
        {shots.length === 0
          ? raw > 0
            ? `The agent set this moment's camera with ${raw} raw camera key${raw === 1 ? "" : "s"}. Adding a POV replaces them with your POVs.`
            : "The 3D camera holds one analysis view. Add a POV at each beat to change the angle there: it sits on the Camera POV lane under the 3D bar, and selecting it shows its camera with a view cone on the pitch."
          : "Each POV sets the 3D camera from its time on. Drag a POV on the Camera POV lane to move it; select it to set its angle."}
      </p>
      {shots.length > 0 ? (
        <ol className="ce-shot-list">
          {shots.map((shot, at) => (
            <li key={`${shot.t}-${at}`} className="ce-shot">
              <div className="ce-shot-row">
                <button type="button" className="ce-shot-name" onClick={() => povs.open(index, at)}>
                  <span className="ce-shot-time">{shot.t.toFixed(2)} s</span>
                  <span>{SHOT_LABELS[shot.shot]}</span>
                </button>
                <button type="button" className="ce-mini is-destructive" aria-label={`Delete POV ${at + 1}`} onClick={() => povs.remove(index, at)}>
                  ✕
                </button>
              </div>
            </li>
          ))}
        </ol>
      ) : null}
      <button type="button" className="ce-wide" onClick={povs.add} disabled={!inside} title={inside ? undefined : "Put the playhead inside this 3D moment first"}>
        {inside ? `Add a POV at ${round3(Math.min(to, Math.max(from, now))).toFixed(2)} s` : "Add a POV at the playhead"}
      </button>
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

/**
 * The calibration panel (ticket scl-45d.5): how to line the pitch up, when
 * it was set, starting views, the camera controls for fine work, pins and
 * Reset. Every control moves the calibration's camera and stores it back
 * as four points, stamped with the moment on screen.
 */
const PitchPanel = ({ doc, calibration, calRef, now, change, select, seek, aspect, calibrationUi, setCalibrationUi }: Props & { calibration: PitchCalibration; calRef: number }) => {
  const onPitch = doc.items.filter((item) => item.plane === "pitch").length;
  const all = calibrationRefs(doc);
  const position = all.findIndex((entry) => entry.ref === calRef) + 1;
  const previous = position >= 2 ? all[position - 2]!.calibration : null;
  const [lastStart, setLastStart] = useState<StartingView>("centre-circle");
  const current = calibrationCamera(calibration, aspect);
  const stance = stanceOf(current.camera);
  /** Lines the calibration up with `camera`; false when the camera sees too little of the pitch to store. */
  const apply = (camera: PitchCamera | null, coalesce?: string): boolean => {
    if (camera === null) return false;
    const next = withCamera(doc, calRef, camera, now);
    if (next === null) return false;
    change(next, coalesce === undefined ? {} : { coalesce });
    return true;
  };
  const start = (view: StartingView) => {
    setLastStart(view);
    setCalibrationUi({ ...calibrationUi, pins: [] });
    apply(startingCamera(view, aspect));
  };
  const previousCamera = previous === null ? null : calibrationCamera(previous, aspect);
  const pinned = calibrationUi.pins.filter((index) => PIN_POINTS[index] !== undefined);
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
        Drag the pitch so its lines sit on the painted lines; scroll or pinch to zoom. Start from the view closest to the footage, then use the camera controls or pins
        for the last few pixels. When the yellow lines sit on the painted ones, drawings switched to On pitch lie flat on the grass. Where the camera pans, zooms or
        cuts away, add another calibration: each one applies from its moment until the next.
      </p>
      {current.source === "fitted" ? (
        <p className="ce-help">
          Set with four points by the earlier tool: it shows exactly as before, and moving it continues from the camera that matches it
          {current.gapPx >= 0.5 ? ` (within ${current.gapPx.toFixed(1)} px)` : ""}.
        </p>
      ) : current.source === "unfit" ? (
        <p className="ce-help is-warning">
          These four points do not match any real camera, so a move cannot continue from where the pitch is drawn: the first move starts from the centre circle view.
          Pick the starting view closest to the footage first.
        </p>
      ) : null}
      <Field label="Set at" hint={calibration.at === undefined ? "No moment yet: moving the pitch sets it to the playhead." : undefined}>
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
      <h3 className="ce-subhead">Start from</h3>
      <div className="ce-add-grid">
        {STARTING_VIEWS.map((view) => (
          <button key={view} type="button" onClick={() => start(view)}>
            {STARTING_VIEW_LABEL[view]}
          </button>
        ))}
        {previous !== null && previousCamera !== null ? (
          <button
            type="button"
            disabled={previousCamera.source === "unfit"}
            title={previousCamera.source === "unfit" ? "The previous calibration does not match a camera" : "The previous calibration's view"}
            onClick={() => {
              setCalibrationUi({ ...calibrationUi, pins: [] });
              apply(previousCamera.camera);
            }}
          >
            Previous calibration
          </button>
        ) : null}
      </div>
      <h3 className="ce-subhead">Camera</h3>
      <CameraControl
        label="Zoom"
        value={`${lensOf(current.camera.fov)} mm`}
        hint="Lens length, as on a full-frame camera: longer is closer"
        step={0.05}
        perPixel={0.004}
        apply={(amount, key) => apply(zoomAt(current.camera, Math.exp(amount), [0.5, 0.5]), key)}
      />
      <CameraControl
        label="Steepness"
        value={stance === null ? "-" : `${degrees(stance.steepness)}°`}
        hint="How steeply the camera looks down"
        step={1}
        perPixel={0.1}
        disabled={stance === null}
        apply={(amount, key) => apply(moveAround(current.camera, { steepness: amount }), key)}
      />
      <CameraControl
        label="Side"
        value={stance === null ? "-" : `${degrees(stance.turn)}°`}
        hint="Which way round the pitch the camera stands (the lines turn)"
        step={2}
        perPixel={0.2}
        disabled={stance === null}
        apply={(amount, key) => apply(moveAround(current.camera, { turn: amount }), key)}
      />
      <CameraControl
        label="Distance"
        value={stance === null ? "-" : `${stance.distance.toFixed(0)} m`}
        hint="Further away flattens the perspective (the picture keeps its size)"
        step={0.05}
        perPixel={0.003}
        disabled={stance === null}
        apply={(amount, key) => apply(moveAround(current.camera, { distance: Math.exp(amount) }), key)}
      />
      <CameraControl
        label="Roll"
        value={`${degrees(current.camera.roll)}°`}
        hint="Turns the picture round its middle"
        step={0.5}
        perPixel={0.05}
        apply={(amount, key) => apply(rollBy(current.camera, amount), key)}
      />
      <p className="ce-field-hint">Drag a value sideways, press − and +, or focus it and use the arrow keys (Shift: more). On the picture: Alt + arrows move the pitch, Alt + − and = zoom.</p>
      <h3 className="ce-subhead">Pins</h3>
      <Field label="Pin points">
        <Toggle label="Pin points" on={calibrationUi.pinMode} onChange={(on) => setCalibrationUi({ ...calibrationUi, pinMode: on })} />
      </Field>
      <p className="ce-help">
        {calibrationUi.pinMode
          ? "The pitch's corners, spots and box corners show as dots. Drag a dot onto that point in the footage: pinned dots hold while you place the next. Two pins also fix the zoom and roll, three or more the whole camera."
          : "For fine alignment: pin marking points you can see onto the footage, and the rest of the pitch follows."}
      </p>
      {pinned.length > 0 ? (
        <ul className="ce-pins">
          {pinned.map((index) => (
            <li key={index}>
              <span>{PIN_POINTS[index]!.label}</span>
              <button
                type="button"
                className="ce-mini"
                aria-label={`Unpin ${PIN_POINTS[index]!.label}`}
                onClick={() => setCalibrationUi({ ...calibrationUi, pins: calibrationUi.pins.filter((pin) => pin !== index) })}
              >
                Unpin
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <button type="button" className="ce-wide" onClick={() => start(lastStart)}>
        Reset to the {STARTING_VIEW_LABEL[lastStart].toLowerCase()} view
      </button>
      <p className="ce-stat">
        {onPitch === 0 ? "No drawing is on the pitch yet: select one and switch On pitch." : `${onPitch} drawing${onPitch === 1 ? "" : "s"} on the pitch.`}
      </p>
    </div>
  );
};

/** An angle to one decimal, never "-0.0". */
const degrees = (value: number): string => (Math.abs(value) < 0.05 ? 0 : value).toFixed(1);

/** The full-frame lens length (24 mm picture height) giving a vertical field of view, so Zoom reads bigger as it gets closer. */
const lensOf = (fov: number): string => {
  const mm = 12 / Math.tan((fov * Math.PI) / 360);
  return mm < 100 ? mm.toFixed(1) : mm.toFixed(0);
};

let controlSerial = 0;

/**
 * One camera value for fine work: drag it sideways (one undo step per
 * drag), press − or +, or focus it and use the arrow keys (one undo step
 * while focused). `apply` gets the change from the value at the start of
 * the gesture and returns false when the result cannot be stored.
 */
const CameraControl = ({
  label,
  value,
  hint,
  step,
  perPixel,
  disabled = false,
  apply,
}: {
  label: string;
  value: string;
  hint: string;
  step: number;
  perPixel: number;
  disabled?: boolean;
  apply: (amount: number, key?: string) => boolean;
}) => {
  // A drag applies its whole movement to the camera as it was when the drag began.
  const scrub = useRef<{ x: number; key: string; apply: (amount: number, key?: string) => boolean } | null>(null);
  const focusKey = useRef<string | null>(null);
  return (
    <div className={`ce-cam-control${disabled ? " is-disabled" : ""}`} title={hint}>
      <span className="ce-field-label">{label}</span>
      <button type="button" className="ce-mini" disabled={disabled} aria-label={`${label} less`} onClick={() => apply(-step)}>
        −
      </button>
      <span
        className="ce-cam-value"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={label}
        aria-valuetext={value}
        aria-disabled={disabled}
        onPointerDown={(event) => {
          if (disabled || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          scrub.current = { x: event.clientX, key: `control-${++controlSerial}`, apply };
        }}
        onPointerMove={(event) => {
          const current = scrub.current;
          if (current === null) return;
          current.apply((event.clientX - current.x) * perPixel, current.key);
        }}
        onPointerUp={() => (scrub.current = null)}
        onPointerCancel={() => (scrub.current = null)}
        onFocus={() => (focusKey.current = `control-${++controlSerial}`)}
        onBlur={() => (focusKey.current = null)}
        onKeyDown={(event) => {
          if (disabled) return;
          const direction = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowDown" ? -1 : 0;
          if (direction === 0) return;
          event.preventDefault();
          apply(direction * (event.shiftKey ? step : step / 5), focusKey.current ?? undefined);
        }}
      >
        {value}
      </span>
      <button type="button" className="ce-mini" disabled={disabled} aria-label={`${label} more`} onClick={() => apply(step)}>
        +
      </button>
    </div>
  );
};

const EditPanel = (props: Props) => {
  const { doc, now, duration, outputDuration, tool, change, select, seal, seek, actions, aspect } = props;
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
      <FormatSection {...props} />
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
        <p className="ce-help">Line the pitch's markings up with the footage, and rings, zones and arrows can lie flat on the grass in perspective.</p>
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
          const added = addCalibrationAt(doc, now, aspect);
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
        <dt>Scroll · + - · 0</dt>
        <dd>Zoom the picture about the pointer, fit it again</dd>
        <dt>Space-drag</dt>
        <dd>Pan the zoomed picture (or the middle button)</dd>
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

const RATIO_LABEL: Record<FormatRatio, string> = { original: "Original", "16:9": "16:9", "9:16": "9:16", "1:1": "1:1", "4:5": "4:5" };
const MOVE_LABEL: Record<CropMove, string> = { ease: "Ease", linear: "Even", cut: "Hold, cut" };
const BALL_PASS_POLL_MS = 1500;

/**
 * The edited video's format (ticket scl-7rb.21): the ratio it is cut to,
 * and for a social ratio whether its frame follows the ball or the person's
 * keys, plus the ball pass the follow reads.
 */
const FormatSection = ({ doc, change, select, clipId, aspect, format }: Props) => {
  const active = activeFormat(doc);
  const ratio = doc.format?.ratio ?? "original";
  const size = outputSize(ratio, format.source);
  return (
    <>
      <h3 className="ce-subhead">Format</h3>
      <Segmented<FormatRatio>
        fill
        label="Format"
        value={ratio}
        options={FORMAT_RATIOS.map((value) => ({ value, label: RATIO_LABEL[value], title: RATIO_USE[value] }))}
        onChange={(value) => change(withRatio(doc, value))}
      />
      <p className="ce-help">
        {ratio === "original"
          ? `The clip's own frame, ${format.source.width}x${format.source.height}.`
          : `${RATIO_USE[ratio]}: ${size.width}x${size.height}${size.upscale > 1.005 ? `, the crop enlarged ${size.upscale.toFixed(2)}x from the clip's ${size.crop.width}x${size.crop.height}` : ""}.`}
      </p>
      {active === null ? null : (
        <>
          <Field label="Frame">
            <Segmented<FrameMode>
              value={active.frame}
              options={[
                { value: "follow", label: "Follow ball", title: "The frame follows the ball by itself; pins hold it where you put it" },
                { value: "manual", label: "Manual", title: "The frame moves only between your keys (starts from the ball's path)" },
              ]}
              onChange={(value) => change(withFrameMode(doc, value, format.follow, aspect))}
            />
          </Field>
          <p className="ce-help">
            {active.frame === "follow"
              ? format.follow === null
                ? "Nothing says where the ball is yet: the frame holds in the middle. Run the ball pass below."
                : `The frame follows the ball${active.pins.length > 0 ? `, held by ${active.pins.length} pin${active.pins.length === 1 ? "" : "s"}` : ""}. Select the Frame lane and drag the picture to pin it at the playhead.`
              : `${active.keys.length} frame key${active.keys.length === 1 ? "" : "s"}: the frame moves only between them. Select the Frame lane and drag the picture to key it at the playhead.`}
          </p>
          <div className="ce-add-grid">
            <button type="button" onClick={() => select({ kind: "crop", index: null })}>
              Move the frame
            </button>
            <button type="button" onClick={format.add}>
              {active.frame === "manual" ? "Key it here" : "Pin it here"}
            </button>
          </div>
          <BallPassSection clipId={clipId} ballPass={format.ballPass} onBallPassed={format.onBallPassed} />
        </>
      )}
    </>
  );
};

/** The ball pass: the ball detector over the whole clip, on the server or the Mac. */
const BallPassSection = ({ clipId, ballPass, onBallPassed }: { clipId: string; ballPass: BallPass | null; onBallPassed: () => void }) => {
  const [status, setStatus] = useState<BallPassStatus | null>(null);
  const [mac, setMac] = useState<MacWorker>({ connected: false, name: null });
  const [runOnPick, setRunOnPick] = useState<TrackWhere | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let wasRunning = false;
    const poll = () =>
      fetchBallPassStatus(clipId).then(
        ({ status: next, mac: worker }) => {
          if (cancelled) return;
          setStatus(next);
          setMac(worker);
          if (wasRunning && next.state !== "running") onBallPassed();
          wasRunning = next.state === "running";
        },
        () => undefined,
      );
    void poll();
    const timer = window.setInterval(() => void poll(), BALL_PASS_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [clipId, onBallPassed]);
  const running = status?.state === "running";
  const runOn: TrackWhere = runOnPick === "mac" ? (mac.connected ? "mac" : "server") : (runOnPick ?? (mac.connected ? "mac" : "server"));
  const run = async (where: TrackWhere = runOn) => {
    setError(null);
    const started = await startBallPass(clipId, where);
    if (started.ok) setStatus(started.status);
    else setError(started.message);
  };
  const percent = running ? Math.round(status.progress * 100) : 0;
  const found = ballPass === null ? null : ballPass.samples.filter((sample) => sample.source === "detected").length;
  return (
    <>
      <h4 className="ce-subhead is-minor">Ball pass</h4>
      {running ? (
        <p className="ce-stat" role="status" aria-live="polite">
          <span className="ce-render-bar" aria-hidden>
            <span style={{ width: `${percent}%` }} />
          </span>{" "}
          Ball pass {percent}% · {status.stage}
        </p>
      ) : (
        <p className={status?.state === "failed" ? "ce-help is-error" : "ce-help"} role={status?.state === "failed" ? "alert" : undefined}>
          {status?.state === "failed"
            ? `The last ball pass failed: ${status.message}`
            : ballPass !== null && found !== null
              ? `The ball is found in ${found} of ${ballPass.analysis.frames} frames (${Math.round((found / Math.max(1, ballPass.analysis.frames)) * 100)}%); the tracking and your ball keys fill in the rest.`
              : "No ball pass yet: the frame follows only the 3D moments' tracking and your ball keys. The pass looks for the ball over the whole clip."}
        </p>
      )}
      {error !== null ? (
        <p className="ce-help is-error" role="alert">
          {error}
        </p>
      ) : null}
      {running ? (
        <button type="button" className="ce-wide" onClick={() => void stopBallPass(clipId).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))}>
          Stop the ball pass
        </button>
      ) : (
        <>
          <Field label="Run on">
            <Segmented<TrackWhere>
              value={runOn}
              options={[
                { value: "server", label: "Server" },
                { value: "mac", label: "Mac", disabled: !mac.connected, title: mac.connected ? `The Mac track worker on ${mac.name ?? "the Mac"}` : "No Mac track worker is connected" },
              ]}
              onChange={setRunOnPick}
            />
          </Field>
          <button type="button" className="ce-wide" onClick={() => void run()}>
            {ballPass === null ? "Find the ball" : "Find the ball again"}
            {runOn === "mac" ? " on the Mac" : " on the server"}
          </button>
        </>
      )}
    </>
  );
};

/** The crop frame selected (the Frame lane): one key or pin, or the frame itself. */
const CropPanel = ({ doc, index, change, select, seek, actions, format }: Props & { index: number | null }) => {
  const active = activeFormat(doc)!;
  const manual = active.frame === "manual";
  const entry = index === null ? undefined : format.entries[index];
  const title = entry === undefined ? "Frame" : manual ? "Frame key" : "Frame pin";
  return (
    <div className="ce-panel">
      <PanelHead title={title} onDelete={entry === undefined ? undefined : actions.remove} />
      <p className="ce-help">
        {entry === undefined
          ? `Drag the picture to move the frame: it ${manual ? "keys" : "pins"} the frame at the playhead. ${manual ? "Between keys the frame glides or cuts; it never moves by itself." : "Around a pin the frame eases back onto the ball within a second."}`
          : `At ${formatTime(entry.t)}. Drag the picture to move it${manual ? "" : "; the frame eases back onto the ball around it"}.`}
      </p>
      {entry !== undefined ? (
        <button type="button" className="ce-wide" onClick={() => seek(entry.t)}>
          Go to {formatTime(entry.t)}
        </button>
      ) : null}
      {entry !== undefined && manual && "move" in entry ? (
        <Field label="To the next">
          <Segmented<CropMove>
            value={(entry as CropKey).move}
            options={(["ease", "linear", "cut"] as const).map((value) => ({ value, label: MOVE_LABEL[value] }))}
            onChange={(value) => change(withCropMove(doc, index!, value))}
          />
        </Field>
      ) : null}
      <div className="ce-add-grid">
        <button type="button" onClick={format.add}>
          {manual ? "Key it at the playhead" : "Pin it at the playhead"}
        </button>
        <button type="button" onClick={() => select(null)}>
          Done
        </button>
      </div>
    </div>
  );
};
