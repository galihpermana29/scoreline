import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { orbitOfPose, rotate, worldToPitch, type CameraPose } from "../../shared/clip-camera3d";
import { round3 } from "../../shared/clip-edit";
import { PITCH_LENGTH, PITCH_SPOTS, PITCH_WIDTH, pitchMarkings, type Vec2 } from "../../shared/clip-pitch";
import { SHOT_VIEW_LIMITS, type ShotView } from "../../shared/clip-scene3d";
import type { PovPlan } from "../scene3d/runtime";

/**
 * A camera POV from above (ticket scl-7rb.14): the 105 x 68 pitch with the
 * players and the ball where they are when the POV's camera has arrived,
 * and that camera as an icon with its view cone. Drag the camera to where
 * it stands, the aim handle to what it looks at, a cone edge to zoom; the
 * height slider raises or lowers it. Every gesture hands back a `custom`
 * view (the scene format's ShotView) - the editor turns the POV into a
 * custom shot holding exactly it. A second, dashed cone (`ghost`) shows
 * where another shot would stand (hovering the shot grid).
 */

/** A camera seen from above: where it stands on the ground, what it looks at, its height, and its horizontal half-angle. */
type Footprint = { at: Vec2; target: Vec2; height: number; half: number };

const DEG = Math.PI / 180;
const MARGIN = 14;
/** How far beyond the pitch the panel ever reaches to show a far camera (metres). */
const REACH = 90;
const HEIGHT_RANGE: [number, number] = [0.3, 120];
/** The horizontal half-angle a cone edge may be dragged to (degrees). */
const HALF_RANGE: [number, number] = [2, 75];

const clampTo = (value: number, [lo, hi]: readonly [number, number]): number => Math.min(hi, Math.max(lo, value));

/** A pose's camera as a custom view: the orbit it sits on (looking at the grass), or one built from its ground heading when it looks at or above the horizon. */
export const viewOfPose = (pose: CameraPose): ShotView => {
  const orbit = orbitOfPose(pose);
  if (orbit !== null) return limitView({ target: orbit.target, distance: orbit.distance, height: orbit.height, angle: orbit.angle, fov: orbit.fov });
  const at = worldToPitch(pose.position);
  const forward = rotate(pose.quaternion, [0, 0, -1]);
  const length = Math.hypot(forward[0], forward[2]) || 1;
  const target: Vec2 = [at[0] + (forward[0] / length) * 30, at[1] + (forward[2] / length) * 30];
  return limitView({ target, distance: 30, height: Math.max(0.3, pose.position[1]), angle: Math.atan2(at[0] - target[0], at[1] - target[1]) / DEG, fov: pose.fov });
};

/** A view inside the scene format's bounds, rounded the way a saved shot stores it. */
export const limitView = (view: ShotView): ShotView => {
  const limits = SHOT_VIEW_LIMITS;
  const angle = ((((view.angle + 180) % 360) + 360) % 360) - 180;
  return {
    target: [round3(clampTo(view.target[0], limits.target.x)), round3(clampTo(view.target[1], limits.target.y))],
    distance: round3(clampTo(view.distance, limits.distance)),
    height: round3(clampTo(view.height, limits.height)),
    angle: round3(angle),
    fov: round3(clampTo(view.fov, limits.fov)),
  };
};

const footprintOf = (view: ShotView, aspect: number): Footprint => {
  const a = view.angle * DEG;
  return {
    at: [view.target[0] + Math.sin(a) * view.distance, view.target[1] + Math.cos(a) * view.distance],
    target: view.target,
    height: view.height,
    half: Math.atan(Math.tan((view.fov / 2) * DEG) * aspect),
  };
};

/** The view a camera standing at `at` looking at `target` has (the rest kept). */
const viewFrom = (base: ShotView, at: Vec2, target: Vec2): ShotView => ({
  ...base,
  target,
  distance: Math.max(SHOT_VIEW_LIMITS.distance[0], Math.hypot(at[0] - target[0], at[1] - target[1])),
  angle: Math.atan2(at[0] - target[0], at[1] - target[1]) / DEG,
});

/** The cone's outline: from the camera out along both edges, as far as a bit past what it looks at. */
const conePoints = (print: Footprint): { left: Vec2; right: Vec2; length: number; heading: number } => {
  const dx = print.target[0] - print.at[0];
  const dy = print.target[1] - print.at[1];
  const length = Math.max(12, Math.hypot(dx, dy) * 1.25);
  const heading = Math.atan2(dy, dx);
  const edge = (side: number): Vec2 => [print.at[0] + Math.cos(heading + side * print.half) * length, print.at[1] + Math.sin(heading + side * print.half) * length];
  return { left: edge(-1), right: edge(1), length, heading };
};

/** The panel's box in metres: the pitch with a margin, grown to hold the camera (up to REACH beyond the pitch). */
const boxOf = (points: readonly Vec2[]): { x: number; y: number; w: number; h: number } => {
  let minX = -MARGIN;
  let maxX = PITCH_LENGTH + MARGIN;
  let minY = -MARGIN;
  let maxY = PITCH_WIDTH + MARGIN;
  for (const [x, y] of points) {
    minX = Math.min(minX, clampTo(x - 6, [-REACH, PITCH_LENGTH + REACH]));
    maxX = Math.max(maxX, clampTo(x + 6, [-REACH, PITCH_LENGTH + REACH]));
    minY = Math.min(minY, clampTo(y - 6, [-REACH, PITCH_WIDTH + REACH]));
    maxY = Math.max(maxY, clampTo(y + 6, [-REACH, PITCH_WIDTH + REACH]));
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
};

const path = (points: readonly Vec2[]): string => points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${round3(x)} ${round3(y)}`).join(" ");

/** Slider position (0..1) to a height in metres, finer near the ground. */
const heightOf = (value: number): number => HEIGHT_RANGE[0] * (HEIGHT_RANGE[1] / HEIGHT_RANGE[0]) ** value;
const sliderOf = (height: number): number => Math.log(clampTo(height, HEIGHT_RANGE) / HEIGHT_RANGE[0]) / Math.log(HEIGHT_RANGE[1] / HEIGHT_RANGE[0]);

type Grab = { kind: "body" | "aim" | "edge"; start: ShotView; pointerId: number };

export const PovCone = ({
  plan,
  view,
  ghost,
  aspect,
  focus,
  onChange,
  onStart,
}: {
  /** The POV's camera and who stands where when it has arrived; null while the moment is not ready. */
  plan: PovPlan | null;
  /** The POV's camera as a custom view (a custom shot's own view, else read off its pose). */
  view: ShotView | null;
  /** Another shot's camera to show dashed (the shot grid's hovered framing). */
  ghost: ShotView | null;
  aspect: number;
  /** The track the POV frames (ringed). */
  focus: number | null;
  /** A gesture moved the camera: `done` on the gesture's end (save), else a live step (preview). */
  onChange: (view: ShotView, done: boolean) => void;
  /** A gesture is about to change the camera (the panel brings the preview to this POV's arrival). */
  onStart?: () => void;
}) => {
  const svgRef = useRef<SVGSVGElement>(null);
  const grab = useRef<Grab | null>(null);
  // The view while a gesture runs (drawn at once, before the editor has re-planned the POV).
  const [live, setLive] = useState<ShotView | null>(null);
  const viewKey = JSON.stringify(view);
  useEffect(() => {
    if (grab.current === null) setLive(null);
  }, [viewKey]);
  const shown = live ?? view;
  const print = shown === null ? null : footprintOf(shown, aspect);
  const ghostPrint = ghost === null ? null : footprintOf(ghost, aspect);
  // The box only grows with what is shown when no gesture runs (a box that moved under the pointer would fight the drag).
  const [box, setBox] = useState(() => boxOf([]));
  useEffect(() => {
    if (grab.current !== null) return;
    const points: Vec2[] = [];
    if (print !== null) points.push(print.at);
    if (ghostPrint !== null) points.push(ghostPrint.at);
    const next = boxOf(points);
    setBox((current) => (current.x === next.x && current.y === next.y && current.w === next.w && current.h === next.h ? current : next));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [print?.at[0], print?.at[1], ghostPrint?.at[0], ghostPrint?.at[1], live === null]);

  const toPitch = (event: { clientX: number; clientY: number }): Vec2 | null => {
    const svg = svgRef.current;
    const matrix = svg?.getScreenCTM();
    if (svg === null || svg === undefined || matrix === null || matrix === undefined) return null;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    return [point.x, point.y];
  };

  const begin = (kind: Grab["kind"]) => (event: ReactPointerEvent<SVGElement>) => {
    if (event.button !== 0 || shown === null) return;
    event.preventDefault();
    event.stopPropagation();
    onStart?.();
    grab.current = { kind, start: shown, pointerId: event.pointerId };
    svgRef.current?.setPointerCapture(event.pointerId);
  };
  const viewAt = (event: { clientX: number; clientY: number }): ShotView | null => {
    const current = grab.current;
    const point = toPitch(event);
    if (current === null || point === null) return null;
    const start = footprintOf(current.start, aspect);
    if (current.kind === "body") return limitView(viewFrom(current.start, point, current.start.target));
    if (current.kind === "aim") return limitView(viewFrom(current.start, start.at, point));
    // A cone edge: its angle off the line of sight is the new half-angle.
    const heading = Math.atan2(start.target[1] - start.at[1], start.target[0] - start.at[0]);
    const pointer = Math.atan2(point[1] - start.at[1], point[0] - start.at[0]);
    const off = Math.abs(((((pointer - heading) / DEG + 180) % 360) + 360) % 360 - 180);
    const half = clampTo(off, HALF_RANGE) * DEG;
    return limitView({ ...current.start, fov: (2 * Math.atan(Math.tan(half) / aspect)) / DEG });
  };
  const onMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (grab.current === null || event.pointerId !== grab.current.pointerId) return;
    const next = viewAt(event);
    if (next === null) return;
    setLive(next);
    onChange(next, false);
  };
  const onUp = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (grab.current === null || event.pointerId !== grab.current.pointerId) return;
    const next = viewAt(event);
    const moved = next !== null && JSON.stringify(next) !== JSON.stringify(grab.current.start);
    grab.current = null;
    if (next !== null && moved) {
      setLive(next);
      onChange(next, true);
    } else setLive(null);
  };

  const cone = print === null ? null : conePoints(print);
  const ghostCone = ghostPrint === null ? null : conePoints(ghostPrint);
  const icon = print === null || cone === null ? null : { x: print.at[0], y: print.at[1], rotate: (cone.heading / DEG).toFixed(2) };
  // The edge handle sits on the right-hand edge, part of the way out.
  const edgeHandle: Vec2 | null =
    print === null || cone === null ? null : [print.at[0] + Math.cos(cone.heading + print.half) * cone.length * 0.8, print.at[1] + Math.sin(cone.heading + print.half) * cone.length * 0.8];

  return (
    <div className="ce-cone">
      <svg
        ref={svgRef}
        className={grab.current !== null ? "ce-cone-pitch is-dragging" : "ce-cone-pitch"}
        viewBox={`${round3(box.x)} ${round3(box.y)} ${round3(box.w)} ${round3(box.h)}`}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={
          print === null
            ? "The pitch from above"
            : `The camera from above: standing at ${Math.round(print.at[0])}, ${Math.round(print.at[1])} m, ${Math.round(print.height)} m up, looking at ${Math.round(print.target[0])}, ${Math.round(print.target[1])} m`
        }
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      >
        <rect className="ce-cone-surround" x={box.x} y={box.y} width={box.w} height={box.h} />
        <rect className="ce-cone-grass" x={0} y={0} width={PITCH_LENGTH} height={PITCH_WIDTH} />
        {pitchMarkings().map((line, index) => (
          <path key={index} className="ce-cone-line" d={path(line)} />
        ))}
        {PITCH_SPOTS.map(([x, y], index) => (
          <circle key={index} className="ce-cone-spot" cx={x} cy={y} r={0.45} />
        ))}
        <rect className="ce-cone-goal" x={-2} y={PITCH_WIDTH / 2 - 3.66} width={2} height={7.32} />
        <rect className="ce-cone-goal" x={PITCH_LENGTH} y={PITCH_WIDTH / 2 - 3.66} width={2} height={7.32} />
        {ghostPrint !== null && ghostCone !== null ? (
          <g className="ce-cone-ghost" aria-hidden>
            <path d={`${path([ghostPrint.at, ghostCone.left])} ${path([ghostPrint.at, ghostCone.right])}`} />
            <circle cx={ghostPrint.at[0]} cy={ghostPrint.at[1]} r={1.6} />
          </g>
        ) : null}
        {print !== null && cone !== null ? (
          <path className="ce-cone-fill" d={`${path([print.at, cone.left, cone.right])} Z`} onPointerDown={begin("body")} />
        ) : null}
        {plan?.people.map((person) => (
          <g key={person.id} className={person.id === focus ? "ce-cone-person is-focus" : "ce-cone-person"}>
            {person.id === focus ? <circle className="ce-cone-focus" cx={person.at[0]} cy={person.at[1]} r={2.4} /> : null}
            <circle cx={person.at[0]} cy={person.at[1]} r={1.05} style={{ fill: person.colour }} />
          </g>
        ))}
        {plan?.ball !== null && plan?.ball !== undefined ? <circle className="ce-cone-ball" cx={plan.ball[0]} cy={plan.ball[1]} r={0.75} /> : null}
        {print !== null && cone !== null && icon !== null && edgeHandle !== null ? (
          <>
            <path className="ce-cone-edge" d={path([print.at, cone.left])} />
            <path className="ce-cone-edge" d={path([print.at, cone.right])} />
            <path className="ce-cone-sight" d={path([print.at, print.target])} />
            <circle className="ce-cone-handle is-edge" cx={edgeHandle[0]} cy={edgeHandle[1]} r={1.8} onPointerDown={begin("edge")}>
              <title>Drag to zoom (the lens: {Math.round(shown?.fov ?? 0)}°)</title>
            </circle>
            <g className="ce-cone-aim" onPointerDown={begin("aim")}>
              <circle cx={print.target[0]} cy={print.target[1]} r={2.4} />
              <path d={`M${print.target[0] - 1.2} ${print.target[1]} H${print.target[0] + 1.2} M${print.target[0]} ${print.target[1] - 1.2} V${print.target[1] + 1.2}`} />
              <title>Drag to change what the camera looks at</title>
            </g>
            <g className="ce-cone-camera" transform={`translate(${round3(icon.x)} ${round3(icon.y)}) rotate(${icon.rotate})`} onPointerDown={begin("body")}>
              <rect x={-3.4} y={-2.1} width={4.4} height={4.2} rx={0.8} />
              <path d="M1 -1.3 L3.4 -2.4 L3.4 2.4 L1 1.3 Z" />
              <title>Drag to move the camera</title>
            </g>
          </>
        ) : null}
      </svg>
      {shown !== null ? (
        <div className="ce-cone-height">
          <label className="ce-field">
            <span className="ce-field-label">Height</span>
            <span className="ce-field-control">
              <input
                type="range"
                className="ce-range"
                aria-label="Camera height"
                min={0}
                max={1}
                step={0.001}
                value={sliderOf(shown.height)}
                onPointerDown={() => onStart?.()}
                onKeyDown={(event) => {
                  if (event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End") onStart?.();
                }}
                onChange={(event) => {
                  const next = limitView({ ...shown, height: heightOf(Number(event.target.value)) });
                  grab.current = null;
                  setLive(next);
                  onChange(next, false);
                }}
                onPointerUp={() => {
                  if (live !== null) onChange(live, true);
                }}
                onKeyUp={() => {
                  if (live !== null) onChange(live, true);
                }}
              />
              <span className="ce-help ce-cone-value">{shown.height < 10 ? shown.height.toFixed(1) : Math.round(shown.height)} m</span>
            </span>
          </label>
          <p className="ce-help ce-cone-readout">
            {Math.round(Math.hypot(shown.distance, shown.height))} m from what it looks at · lens {Math.round(shown.fov)}°
          </p>
        </div>
      ) : null}
    </div>
  );
};
