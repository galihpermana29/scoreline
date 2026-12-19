import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { MIN_TRIM_SECONDS, round3, type ClipEdit, type TimeEffect } from "../../shared/clip-edit";
import { shiftItemTime, type Selection } from "./editState";
import { KIND_LABEL } from "./tools";

/**
 * The editor's timeline, in SOURCE seconds across the whole clip: the
 * ruler with the trim (shaded outside, draggable ends) and the playhead,
 * a row each for camera keyframes, time effects (freezes, slow stretches),
 * 3D moments and notes, and one lane per drawing - its bar from `from` to `to` with
 * its keyframes as diamonds. Everything drags; a drag is one undo step.
 */

type Props = {
  doc: ClipEdit;
  duration: number;
  now: number;
  selection: Selection;
  change: (doc: ClipEdit, options?: { selection?: Selection; coalesce?: string }) => void;
  select: (selection: Selection) => void;
  seal: () => void;
  seek: (source: number) => void;
};

type Drag =
  | { type: "scrub" }
  | { type: "trim"; edge: "start" | "end"; key: string }
  | { type: "bar"; id: string; edge: "from" | "to" | "body"; startT: number; base: ClipEdit; key: string; moved: boolean }
  | { type: "key"; id: string; index: number; key: string; moved: boolean; t: number }
  | { type: "camera"; index: number; key: string; moved: boolean; t: number }
  | { type: "effect"; index: number; edge: "from" | "to" | "body"; startT: number; base: TimeEffect; key: string; moved: boolean; t: number }
  | { type: "note"; index: number; key: string; moved: boolean; t: number };

const LABEL_W = 132;
let serial = 0;

const formatTime = (seconds: number): string => {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}.${Math.floor((seconds - whole) * 10)}`;
};

export const Timeline = ({ doc, duration, now, selection, change, select, seal, seek }: Props) => {
  const trackRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const drag = useRef<Drag | null>(null);

  useLayoutEffect(() => {
    const element = trackRef.current;
    if (element === null) return;
    // Measured synchronously too: some embedded browsers never deliver observer callbacks.
    const measure = () => setWidth(Math.max(100, element.clientWidth));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  const total = Math.max(duration, 0.1);
  const x = (t: number) => (t / total) * width;
  const timeAt = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (rect === undefined) return 0;
    const t = ((clientX - rect.left) / rect.width) * total;
    const clamped = Math.max(0, Math.min(total, t));
    // Snap to the playhead within 6px.
    return Math.abs(x(clamped) - x(now)) <= 6 ? now : round3(clamped);
  };

  const onDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    const t = timeAt(event.clientX);
    const key = `tl-${++serial}`;
    const data = (name: string) => target.closest<HTMLElement>(`[data-${name}]`)?.dataset[name] ?? null;
    const trim = data("trim");
    const bar = data("bar");
    const keyframe = data("kf");
    const camera = data("cam");
    const effect = data("effect");
    const note = data("note");
    const edge = (data("edge") ?? "body") as "from" | "to" | "body";
    if (trim === "start" || trim === "end") drag.current = { type: "trim", edge: trim, key };
    else if (keyframe !== null) {
      const [id = "", index = "0"] = keyframe.split("|");
      drag.current = { type: "key", id, index: Number(index), key, moved: false, t };
      select({ kind: "item", id });
    } else if (bar !== null) {
      drag.current = { type: "bar", id: bar, edge, startT: t, base: doc, key, moved: false };
      select({ kind: "item", id: bar });
    } else if (camera !== null) {
      drag.current = { type: "camera", index: Number(camera), key, moved: false, t };
      select({ kind: "camera", index: Number(camera) });
    } else if (effect !== null) {
      const base = doc.time[Number(effect)];
      if (base === undefined) return;
      drag.current = { type: "effect", index: Number(effect), edge, startT: t, base, key, moved: false, t };
      select({ kind: "time", index: Number(effect) });
    } else if (note !== null) {
      drag.current = { type: "note", index: Number(note), key, moved: false, t };
      select({ kind: "note", index: Number(note) });
    } else if (target.closest("[data-ruler]") !== null || target.closest("[data-lane-bg]") !== null) {
      drag.current = { type: "scrub" };
      seek(t);
    } else return;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null) return;
    const t = timeAt(event.clientX);
    switch (current.type) {
      case "scrub":
        seek(t);
        return;
      case "trim": {
        const trim =
          current.edge === "start"
            ? { start: Math.min(t, doc.trim.end - MIN_TRIM_SECONDS), end: doc.trim.end }
            : { start: doc.trim.start, end: Math.max(t, doc.trim.start + MIN_TRIM_SECONDS) };
        change({ ...doc, trim: { start: round3(Math.max(0, trim.start)), end: round3(Math.min(total, trim.end)) } }, { coalesce: current.key });
        seek(current.edge === "start" ? trim.start : trim.end);
        return;
      }
      case "bar": {
        const base = current.base.items.find((item) => item.id === current.id);
        if (base === undefined) return;
        current.moved = true;
        const delta = t - current.startT;
        const next =
          current.edge === "body"
            ? shiftItemTime(base, delta, total)
            : current.edge === "from"
              ? { ...base, from: round3(Math.min(t, base.to)) }
              : { ...base, to: round3(Math.max(t, base.from)) };
        change({ ...doc, items: doc.items.map((item) => (item.id === current.id ? next : item)) }, { coalesce: current.key });
        return;
      }
      case "key": {
        if (Math.abs(t - current.t) < 0.01 && !current.moved) return;
        current.moved = true;
        const item = doc.items.find((candidate) => candidate.id === current.id);
        if (item === undefined) return;
        const keys = item.keyframes;
        const lower = (keys[current.index - 1]?.t ?? -1) + 0.02;
        const upper = (keys[current.index + 1]?.t ?? total + 1) - 0.02;
        const nextT = round3(Math.max(0, Math.min(total, Math.max(lower, Math.min(upper, t)))));
        change(
          {
            ...doc,
            items: doc.items.map((candidate) =>
              candidate.id === current.id
                ? { ...candidate, keyframes: keys.map((key, index) => (index === current.index ? { ...key, t: nextT } : key)) }
                : candidate,
            ),
          },
          { coalesce: current.key },
        );
        seek(nextT);
        return;
      }
      case "camera": {
        if (Math.abs(t - current.t) < 0.01 && !current.moved) return;
        current.moved = true;
        const lower = (doc.camera[current.index - 1]?.t ?? -1) + 0.02;
        const upper = (doc.camera[current.index + 1]?.t ?? total + 1) - 0.02;
        const nextT = round3(Math.max(0, Math.min(total, Math.max(lower, Math.min(upper, t)))));
        change({ ...doc, camera: doc.camera.map((key, index) => (index === current.index ? { ...key, t: nextT } : key)) }, { coalesce: current.key });
        seek(nextT);
        return;
      }
      case "effect": {
        if (Math.abs(t - current.t) < 0.01 && !current.moved) return;
        current.moved = true;
        const base = current.base;
        const delta = t - current.startT;
        let next: TimeEffect;
        if (base.kind === "freeze") next = { ...base, at: round3(Math.max(0, Math.min(total, base.at + delta))) };
        else if (current.edge === "from") next = { ...base, from: round3(Math.max(0, Math.min(base.to - (base.kind === "3d" ? 1 : 0.1), t))) };
        else if (current.edge === "to") next = { ...base, to: round3(Math.min(total, Math.max(base.from + (base.kind === "3d" ? 1 : 0.1), t))) };
        else {
          const span = base.to - base.from;
          const from = Math.max(0, Math.min(total - span, base.from + delta));
          next = { ...base, from: round3(from), to: round3(from + span) };
        }
        change({ ...doc, time: doc.time.map((effect, index) => (index === current.index ? next : effect)) }, { coalesce: current.key });
        return;
      }
      case "note": {
        if (Math.abs(t - current.t) < 0.01 && !current.moved) return;
        current.moved = true;
        change({ ...doc, notes: doc.notes.map((note, index) => (index === current.index ? { ...note, t } : note)) }, { coalesce: current.key });
        return;
      }
    }
  };

  const onUp = () => {
    const current = drag.current;
    drag.current = null;
    if (current === null) return;
    // A click (no drag) on a time marker puts the playhead on it.
    if ("moved" in current && !current.moved) {
      if (current.type === "key") {
        const t = doc.items.find((item) => item.id === current.id)?.keyframes[current.index]?.t;
        if (t !== undefined) seek(t);
      } else if (current.type === "camera") {
        const t = doc.camera[current.index]?.t;
        if (t !== undefined) seek(t);
      } else if (current.type === "note") {
        const t = doc.notes[current.index]?.t;
        if (t !== undefined) seek(t);
      } else if (current.type === "effect") {
        const effect = doc.time[current.index];
        if (effect !== undefined) seek(effect.kind === "freeze" ? effect.at : effect.from);
      }
    }
    seal();
  };

  const ticks: number[] = [];
  const step = total > 120 ? 10 : total > 30 ? 5 : total > 10 ? 2 : 1;
  for (let t = 0; t <= total + 1e-6; t += step) ticks.push(t);

  const isSelected = (kind: NonNullable<Selection>["kind"], match: (value: NonNullable<Selection>) => boolean) =>
    selection !== null && selection.kind === kind && match(selection);

  return (
    <div className="ce-timeline" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
      <div className="ce-tl-row is-ruler">
        <div className="ce-tl-label">
          <span className="ce-tl-time">{formatTime(now)}</span>
        </div>
        <div className="ce-tl-track" ref={trackRef} data-ruler>
          {ticks.map((t) => (
            <span key={t} className="ce-tl-tick" style={{ left: x(t) }}>
              {formatTime(t).replace(/\.\d$/, "")}
            </span>
          ))}
          <span className="ce-tl-out" style={{ left: 0, width: x(doc.trim.start) }} />
          <span className="ce-tl-out" style={{ left: x(doc.trim.end), width: Math.max(0, width - x(doc.trim.end)) }} />
          <span className="ce-tl-trim is-start" data-trim="start" style={{ left: x(doc.trim.start) }} title="Trim in (I)" />
          <span className="ce-tl-trim is-end" data-trim="end" style={{ left: x(doc.trim.end) }} title="Trim out (O)" />
        </div>
      </div>

      <div className="ce-tl-row">
        <div className="ce-tl-label">Camera</div>
        <div className="ce-tl-track" data-lane-bg>
          {doc.camera.length >= 2 ? (
            <span
              className="ce-tl-span is-camera"
              style={{ left: x(doc.camera[0]!.t), width: x(doc.camera[doc.camera.length - 1]!.t) - x(doc.camera[0]!.t) }}
            />
          ) : null}
          {doc.camera.map((key, index) => (
            <span
              key={index}
              data-cam={index}
              className={`ce-tl-diamond is-camera${isSelected("camera", (value) => value.kind === "camera" && value.index === index) ? " is-selected" : ""}`}
              style={{ left: x(key.t) }}
              title={`Camera ${Math.round((1 / key.w) * 100) / 100}x at ${formatTime(key.t)}`}
            />
          ))}
        </div>
      </div>

      <div className="ce-tl-row">
        <div className="ce-tl-label">Freeze · slow</div>
        <div className="ce-tl-track" data-lane-bg>
          {doc.time.map((effect, index) => {
            const selected = isSelected("time", (value) => value.kind === "time" && value.index === index);
            if (effect.kind === "freeze")
              return (
                <span
                  key={index}
                  data-effect={index}
                  className={`ce-tl-freeze${selected ? " is-selected" : ""}`}
                  style={{ left: x(effect.at) }}
                  title={`Freeze ${effect.hold}s at ${formatTime(effect.at)}`}
                >
                  ❚❚ {effect.hold}s
                </span>
              );
            if (effect.kind === "3d") return null;
            return (
              <span
                key={index}
                data-effect={index}
                className={`ce-tl-slow${selected ? " is-selected" : ""}`}
                style={{ left: x(effect.from), width: Math.max(6, x(effect.to) - x(effect.from)) }}
                title={`Slow ${effect.rate}x`}
              >
                <span className="ce-tl-edge is-from" data-effect={index} data-edge="from" />
                {effect.rate}x
                <span className="ce-tl-edge is-to" data-effect={index} data-edge="to" />
              </span>
            );
          })}
        </div>
      </div>

      <div className="ce-tl-row">
        <div className="ce-tl-label">3D</div>
        <div className="ce-tl-track" data-lane-bg>
          {doc.time.map((effect, index) => {
            if (effect.kind !== "3d") return null;
            const selected = isSelected("time", (value) => value.kind === "time" && value.index === index);
            return (
              <span
                key={index}
                data-effect={index}
                className={`ce-tl-slow is-3d${selected ? " is-selected" : ""}`}
                style={{ left: x(effect.from), width: Math.max(6, x(effect.to) - x(effect.from)) }}
                title={`3D moment ${formatTime(effect.from)} to ${formatTime(effect.to)}`}
              >
                <span className="ce-tl-edge is-from" data-effect={index} data-edge="from" />
                3D
                <span className="ce-tl-edge is-to" data-effect={index} data-edge="to" />
              </span>
            );
          })}
        </div>
      </div>

      <div className="ce-tl-row">
        <div className="ce-tl-label">Notes</div>
        <div className="ce-tl-track" data-lane-bg>
          {doc.notes.map((note, index) => (
            <span
              key={index}
              data-note={index}
              className={`ce-tl-note${isSelected("note", (value) => value.kind === "note" && value.index === index) ? " is-selected" : ""}`}
              style={{ left: x(note.t) }}
              title={note.text}
            >
              {note.tags[0] ?? (note.text.trim() === "" ? "Note" : note.text.trim().slice(0, 18))}
            </span>
          ))}
        </div>
      </div>

      <div className="ce-tl-items">
        {doc.items.length === 0 ? (
          <div className="ce-tl-row is-empty">
            <div className="ce-tl-label">Drawings</div>
            <div className="ce-tl-track" data-lane-bg>
              <span className="ce-tl-hint">Pick a tool and draw on the picture; each drawing gets a bar here.</span>
            </div>
          </div>
        ) : (
          doc.items.map((item) => {
            const selected = isSelected("item", (value) => value.kind === "item" && value.id === item.id);
            return (
              <div key={item.id} className={`ce-tl-row is-item${selected ? " is-selected" : ""}`}>
                <div className="ce-tl-label" onPointerDown={() => select({ kind: "item", id: item.id })}>
                  <span className="ce-tl-swatch" style={{ background: item.style.color }} />
                  <span className="ce-tl-name">{item.text?.trim() ? item.text.trim().split("\n")[0] : KIND_LABEL[item.kind]}</span>
                </div>
                <div className="ce-tl-track" data-lane-bg>
                  <span
                    data-bar={item.id}
                    className="ce-tl-bar"
                    style={{ left: x(item.from), width: Math.max(4, x(item.to) - x(item.from)), ["--bar" as string]: item.style.color }}
                  >
                    <span className="ce-tl-edge is-from" data-bar={item.id} data-edge="from" />
                    <span className="ce-tl-edge is-to" data-bar={item.id} data-edge="to" />
                  </span>
                  {item.keyframes.length > 1
                    ? item.keyframes.map((key, index) => (
                        <span
                          key={index}
                          data-kf={`${item.id}|${index}`}
                          className="ce-tl-diamond"
                          style={{ left: x(key.t) }}
                          title={`Keyframe at ${formatTime(key.t)}`}
                        />
                      ))
                    : null}
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="ce-tl-playhead" style={{ left: LABEL_W + x(now) }} aria-hidden />
    </div>
  );
};

export { formatTime };
