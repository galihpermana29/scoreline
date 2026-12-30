/**
 * The edited video's notes (ticket scl-7rb.16, docs/clip-edited-notes-format.md):
 * a JSON document that travels with `<id>.edited.mp4` and tells a later
 * reader - usually another agent working on the downloaded video - what the
 * edit put into it: every drawing with its note, the free-standing notes,
 * freezes, slow stretches, zoom keys, and each 3D moment with its camera,
 * story and the director agent's summary.
 *
 * Built by the render from the EXACT clip edit, 3D scene and tracking it
 * drew, so the notes always describe their video; times are EDITED-VIDEO
 * seconds through the render's own mapping (shared/clip-timeline.ts), with
 * the source seconds beside them. Visibility comes from the render's own
 * rules (shared/clip-scene.ts `itemOpacity` for the footage,
 * shared/clip-scene3d-state.ts for the 3D), sampled at every output frame
 * exactly as the render composes them.
 *
 * Every item says who made it: `person` (the clip edit, or a person's pick
 * in the editor) or `agent` (written by "Ask the agent"); `default` marks a
 * value nobody set. Nothing is invented: only what the documents hold, plus
 * the times the render derived from them.
 *
 * Pure data and pure functions only: imported by the server's render.
 */

import { cameraAt, pointsAt, round3, round4, type ClipEdit, type EditItem, type Point } from "./clip-edit.js";
import type { Vec2 } from "./clip-pitch.js";
import { itemOpacity } from "./clip-scene.js";
import {
  SAME_INSTANT,
  sceneFor,
  type Beats,
  type CameraShot,
  type MomentScene,
  type Scene3d,
} from "./clip-scene3d.js";
import { airPeakOf } from "./clip-air.js";
import { groundDrawingOpacity, groundDrawings, mappingFor, type GroundDrawing } from "./clip-drawings3d.js";
import { prepareMoment, type Prepared } from "./clip-scene3d-state.js";
import { buildTimeline, momentAtOutput, outputAtSource, type Timeline, type TimelinePiece } from "./clip-timeline.js";
import { pitchCameraRanges, sliceTracking, type ClipTracking } from "./clip-tracking.js";
import { activeFormat, cropAt, outputSize, RATIO_USE, type FollowPath, type FormatRatio } from "./clip-format.js";
import type { Resolution } from "./clip-render-options.js";

/** 2: the 3D draw rate is one value of the whole video (`video.fps3d`), no longer a `renderFps` per 3D moment (ticket scl-hyt.3). */
export const EDITED_NOTES_VERSION = 2;

/** Who made an item: the person (the clip edit, the editor's pickers), the director agent, or nobody (a default). */
export type Author = "person" | "agent" | "default";

/** A stretch of the edited video, in its seconds: from the first frame showing it to the end of the last (exclusive). */
export type Span = { from: number; to: number };

/**
 * The documents an edited video is drawn from, each as a fingerprint of what
 * the render read (null: there was none, or this edit does not use it). The
 * Clip library compares them with the documents as they are now to know
 * whether the edited video is out of date (ticket scl-7rb.24).
 */
export type RenderDocument = "edit" | "scene3d" | "tracking" | "ballPass";
export type RenderInputs = Record<RenderDocument, string | null>;

/** What the render knows about the clip and its edited video. */
export type NotesClip = {
  id: string;
  /** The person's own title for the clip (ticket scl-7rb.23). */
  title?: string;
  match: { home: string; away: string; sport: string; titleOnly: boolean; competition: { name: string } | null };
  channel: { label: string | null };
  clip: { startAt: string; endAt: string; durationSeconds: number };
};

/** `fps` is the video's own frame rate (the clip's); `fps3d` how often its 3D moments were drawn, null when it plays none. */
export type NotesVideo = { file: string; resolution: Resolution; sizeBytes: number; width: number; height: number; fps: number; fps3d: number | null; renderedAt: string };

export type DrawingPoints = { t: number; source: number; points: Point[] };

export type NotesDrawing = {
  author: "person";
  id: string;
  kind: EditItem["kind"];
  colour: string;
  plane: EditItem["plane"];
  /** An arrow in the air: its highest point in metres, and whether the person set it or it follows the drawn bend. Left out for anything else. */
  air?: { peak: number; author: "person" | "default" };
  text: string | null;
  note: string | null;
  noteOnScreen: boolean;
  source: { from: number; to: number };
  /** On the footage: each stretch it shows, with its picture points (0..1 of the edited video's frame) at the stretch's start, each keyframe inside it and its end. */
  footage: (Span & { points: DrawingPoints[] })[];
  /** Inside 3D moments: each stretch it shows on the 3D pitch, with its points in pitch metres; or why it does not. */
  threeD: ({ moment: number } & (({ shown: true } & Span & { pitch: { t: number; source: number; points: Vec2[] }[] }) | { shown: false; reason: string }))[];
};

type Range = { from: number; to: number };

const EPSILON = 1e-6;

const t3 = (value: number): number => round3(value);
const p4 = ([x, y]: Point | Vec2): [number, number] => [round4(x), round4(y)];

/** The spans of frames where `shown(i)` holds, from frame times at `fps` (end = last frame's time + one frame). */
const spansOf = (frames: readonly number[], fps: number, shown: (index: number) => boolean): Span[] => {
  const spans: Span[] = [];
  let start: number | null = null;
  let last = 0;
  for (let index = 0; index < frames.length; index += 1) {
    if (shown(index)) {
      if (start === null) start = frames[index]!;
      last = frames[index]!;
    } else if (start !== null) {
      spans.push({ from: t3(start), to: t3(last + 1 / fps) });
      start = null;
    }
  }
  if (start !== null) spans.push({ from: t3(start), to: t3(last + 1 / fps) });
  return spans;
};

/** Every edited-video time at which a 3D moment's scene clock reaches `t` (its play, a freeze there, a replay). */
const sceneTimes = (piece: Extract<TimelinePiece, { kind: "3d" }>, t: number): number[] => {
  const out: number[] = [];
  for (const beat of piece.beats.beats) {
    if (beat.kind === "play" && t >= beat.srcFrom - EPSILON && t <= beat.srcTo + EPSILON) out.push(piece.outFrom + beat.outFrom + (Math.min(Math.max(t, beat.srcFrom), beat.srcTo) - beat.srcFrom) / beat.rate);
    else if (beat.kind === "hold" && Math.abs(beat.at - t) <= SAME_INSTANT) out.push(piece.outFrom + beat.outFrom);
  }
  return [...new Set(out.map(t3))].sort((a, b) => a - b);
};

/** The beats of a 3D moment in edited-video seconds. */
const beatsOut = (piece: Extract<TimelinePiece, { kind: "3d" }>, beats: Beats) =>
  beats.beats.map((beat) => ({
    kind: beat.kind,
    from: t3(piece.outFrom + beat.outFrom),
    to: t3(piece.outFrom + beat.outTo),
    label: beat.label,
    ...(beat.kind === "play" ? { source: { from: t3(beat.srcFrom), to: t3(beat.srcTo) }, rate: beat.rate, replay: beat.replay } : { source: t3(beat.at) }),
  }));

/** A drawing's picture points mapped into the edited video's frame (the edit's zoom applied, and a cropped format's crop frame). */
const framePoints = (edit: ClipEdit, item: EditItem, source: number, crop: (source: number) => ReturnType<typeof cameraAt> | null): Point[] => {
  const camera = crop(source) ?? cameraAt(edit, source);
  return pointsAt(item, source).map(([x, y]) => p4([(x - camera.x) / camera.w, (y - camera.y) / camera.h]));
};

/** Who made a shot: a person's POV lane, a hand-set angle, else the agent. */
const shotAuthor = (entry: MomentScene, shot: CameraShot): Author => (entry.shotsBy === "person" || shot.shot === "custom" ? "person" : "agent");

/** Whether an entry holds anything the director agent wrote (beyond a person's look, players, shots and ball). */
const directed = (entry: MomentScene | undefined): boolean =>
  entry !== undefined &&
  Object.keys(entry).some((key) => {
    if (["from", "to", "look", "players", "renderFps", "grass", "shots", "shotsBy", "ballBy"].includes(key)) return key === "shots" && entry.shotsBy !== "person";
    if (key === "corrections") {
      const fields = Object.keys(entry.corrections ?? {});
      return fields.some((field) => !(entry.ballBy === "person" && ["ball", "ballWith", "ballAir"].includes(field)));
    }
    return true;
  });

/**
 * The notes of an edited video. `edit` and `scene` are the documents the
 * render drew, `tracking` the clip's tracking as it read it (null when the
 * clip was never tracked).
 */
export const buildEditedNotes = (args: {
  clip: NotesClip;
  video: NotesVideo;
  edit: ClipEdit;
  scene: Scene3d | null;
  tracking: ClipTracking | null;
  /** The footage's own size (a cropped format's video differs) and the crop frame's follow path the render used (ticket scl-7rb.21). */
  source?: { width: number; height: number };
  follow?: FollowPath | null;
  /** What the render read, so a later change to any of it shows as out of date (ticket scl-7rb.24). */
  inputs?: RenderInputs | null;
}) => {
  const { clip, video, edit, scene, tracking } = args;
  const source = args.source ?? { width: video.width, height: video.height };
  const sourceAspect = source.width / source.height;
  const format = activeFormat(edit);
  // How much the picture was enlarged for this video's own size (below 1: made smaller, as a draft usually is).
  const enlarged = (ratio: FormatRatio): number => Math.round((video.height / outputSize(ratio, source).crop.height) * 100) / 100;
  const crop = (at: number) => cropAt(edit, args.follow ?? null, sourceAspect, at);
  const timeline: Timeline = buildTimeline(edit, scene, pitchCameraRanges(tracking));
  const fps = video.fps;
  const totalFrames = Math.max(1, Math.round(timeline.duration * fps));
  const frameTimes = Array.from({ length: totalFrames }, (_, index) => index / fps);
  const moments = frameTimes.map((output) => momentAtOutput(timeline, output));
  const pieces = timeline.pieces.filter((piece): piece is Extract<TimelinePiece, { kind: "3d" }> => piece.kind === "3d");

  // The 3D moments as the render prepares them (its tracking slices, its scene entries).
  const prepared = new Map<number, { piece: (typeof pieces)[number]; entry: MomentScene | undefined; prepared: Prepared; slice: ClipTracking | null }>();
  for (const piece of pieces) {
    const range: Range = { from: piece.from, to: piece.to };
    const slice = tracking === null ? null : sliceTracking(tracking, piece.from, piece.to);
    const entry = sceneFor(scene, range);
    prepared.set(piece.index, {
      piece,
      entry,
      slice,
      prepared: prepareMoment({ range, entry, tracking: slice, edit, aspect: sourceAspect, fps, insetLabel: "", grass: null }),
    });
  }
  // The footage overlay is drawn wherever the 3D picture is not fully opaque; the 3D wherever it shows at all.
  const footageShown = (index: number): boolean => moments[index]!.three === undefined || moments[index]!.three!.at.alpha < 1;
  const threeShown = (index: number, moment: number): boolean => moments[index]!.three?.index === moment && moments[index]!.three!.at.alpha > 0;
  const firstOut = (source: number): number | null =>
    source < timeline.trim.start - EPSILON || source > timeline.trim.end + EPSILON ? null : t3(outputAtSource(timeline, source, "first"));

  // ---------- drawings ----------
  const drawings: NotesDrawing[] = edit.items.map((item) => {
    const footage = spansOf(frameTimes, fps, (index) => footageShown(index) && itemOpacity(item, timeline, moments[index]!) > 0).map((span) => {
      // Points at the span's start, at each keyframe inside it, and at its end.
      const firstIndex = Math.round(span.from * fps);
      const lastIndex = Math.max(firstIndex, Math.round(span.to * fps) - 1);
      const sources = [moments[firstIndex]!.source, ...item.keyframes.map((key) => key.t), moments[lastIndex]!.source];
      const outputs = [moments[firstIndex]!.output, ...item.keyframes.map((key) => outputAtSource(timeline, key.t, "first")), moments[lastIndex]!.output];
      const points: DrawingPoints[] = [];
      for (let k = 0; k < sources.length; k += 1) {
        const output = outputs[k]!;
        if (output < span.from - EPSILON || output > span.to + EPSILON) continue;
        const source = sources[k]!;
        if (points.some((entry) => Math.abs(entry.t - t3(output)) < 0.0005 && Math.abs(entry.source - t3(source)) < 0.0005)) continue;
        points.push({ t: t3(output), source: t3(source), points: framePoints(edit, item, source, crop) });
      }
      points.sort((a, b) => a.t - b.t);
      return { ...span, points };
    });
    const threeD: NotesDrawing["threeD"] = [];
    for (const piece of pieces) {
      if (item.to < piece.from - EPSILON || item.from > piece.to + EPSILON) continue;
      const { entry, prepared: moment } = prepared.get(piece.index)!;
      const carried = moment.drawings.find((drawing) => drawing.id === item.id);
      if (carried === undefined) {
        const hidden = (entry?.hideDrawings ?? []).includes(item.id);
        const skipped = groundDrawings(edit, piece, mappingFor(edit, prepared.get(piece.index)!.slice), sourceAspect).skipped.find((entry2) => entry2.id === item.id);
        const reason = hidden
          ? "the 3D scene hides it (hideDrawings)"
          : (skipped?.reason ?? "it does not show inside this moment");
        threeD.push({ moment: piece.index, shown: false, reason });
        continue;
      }
      for (const span of spansOf(frameTimes, fps, (index) => threeShown(index, piece.index) && groundDrawingOpacity(carried, moments[index]!.three!.at, moment.drawingTimes) > 0)) {
        threeD.push({ moment: piece.index, shown: true, ...span, pitch: groundKeys(carried, piece) });
      }
      if (!threeD.some((entry2) => entry2.moment === piece.index)) threeD.push({ moment: piece.index, shown: false, reason: "its time does not come up in the 3D play" });
    }
    const peak = airPeakOf(item, mappingFor(edit, tracking), sourceAspect);
    const note = (item.note ?? "").trim();
    const text = (item.text ?? "").trim();
    return {
      author: "person" as const,
      id: item.id,
      kind: item.kind,
      colour: item.style.color,
      plane: item.plane,
      ...(peak === null ? {} : { air: { peak: round3(peak), author: item.air?.peak === undefined ? ("default" as const) : ("person" as const) } }),
      text: text === "" ? null : text,
      note: note === "" ? null : note,
      noteOnScreen: note !== "" && item.noteOnScreen === true,
      source: { from: t3(item.from), to: t3(item.to) },
      footage,
      threeD,
    };
  });

  // ---------- the clip edit's time effects, zoom keys and notes ----------
  type NotesFreeze = { author: "person"; source: number; hold: number; from: number | null; to: number | null; inside3d: number | null };
  const freezes = edit.time.flatMap((effect, order): NotesFreeze[] => {
    if (effect.kind !== "freeze") return [];
    const piece = pieces.find((candidate) => effect.at > candidate.from + EPSILON && effect.at < candidate.to - EPSILON);
    if (piece !== undefined) {
      const beat = piece.beats.beats.find((candidate) => candidate.kind === "hold" && Math.abs(candidate.at - effect.at) <= SAME_INSTANT);
      return [
        {
          author: "person",
          source: t3(effect.at),
          hold: effect.hold,
          // Several freezes at one instant hold together: this is their shared hold.
          from: beat === undefined ? null : t3(piece.outFrom + beat.outFrom),
          to: beat === undefined ? null : t3(piece.outFrom + beat.outTo),
          inside3d: piece.index,
        },
      ];
    }
    // Footage holds at one instant follow each other in document order.
    const same = edit.time.filter((other, index) => other.kind === "freeze" && index < order && Math.abs(other.at - effect.at) <= 0.0005).length;
    const holds = timeline.pieces.filter((candidate): candidate is Extract<TimelinePiece, { kind: "hold" }> => candidate.kind === "hold" && Math.abs(candidate.at - effect.at) <= 0.0005);
    const hold = holds[same];
    return [{ author: "person", source: t3(effect.at), hold: effect.hold, from: hold === undefined ? null : t3(hold.outFrom), to: hold === undefined ? null : t3(hold.outTo), inside3d: null }];
  });
  const slow = edit.time.flatMap((effect) => {
    if (effect.kind !== "slow") return [];
    const from = Math.max(effect.from, timeline.trim.start);
    const to = Math.min(effect.to, timeline.trim.end);
    const inVideo = to - from > EPSILON;
    return [
      {
        author: "person" as const,
        rate: effect.rate,
        source: { from: t3(effect.from), to: t3(effect.to) },
        from: inVideo ? t3(outputAtSource(timeline, from, "first")) : null,
        to: inVideo ? t3(outputAtSource(timeline, to, "last")) : null,
      },
    ];
  });
  const camera = [...edit.camera]
    .sort((a, b) => a.t - b.t)
    .map((key) => ({ author: "person" as const, t: firstOut(key.t), source: t3(key.t), x: round4(key.x), y: round4(key.y), w: round4(key.w), ease: key.ease }));
  const notes = [...edit.notes]
    .sort((a, b) => a.t - b.t)
    .map((note) => ({ author: "person" as const, t: firstOut(note.t), source: t3(note.t), text: note.text, tags: note.tags }));

  // ---------- 3D moments ----------
  const moments3d = pieces.map((piece) => {
    const { entry, prepared: moment, slice } = prepared.get(piece.index)!;
    const span = (from: number, to: number): Span[] =>
      spansOf(frameTimes, fps, (index) => {
        const three = moments[index]!.three;
        return three?.index === piece.index && three.at.alpha > 0 && three.at.scene >= from - SAME_INSTANT && three.at.scene <= to + SAME_INSTANT;
      });
    const agent = <T extends object>(list: readonly T[] | undefined, timed: (item: T) => object) => (list ?? []).map((item) => ({ author: "agent" as const, ...item, ...timed(item) }));
    // `from`/`to` become edited-video seconds (the first and last frame showing it); the scene's own seconds move to `source`.
    const ranged = (item: { from: number; to: number }) => {
      const shows = span(item.from, item.to);
      return { from: shows[0]?.from ?? null, to: shows[shows.length - 1]?.to ?? null, shows, source: { from: t3(item.from), to: t3(item.to) } };
    };
    // `t` becomes the first edited-video second the scene reaches it; `times` lists every one (a replay shows it again).
    const instant = (item: { t: number }) => {
      const times = sceneTimes(piece, item.t);
      return { t: times[0] ?? null, times, source: t3(item.t) };
    };
    const shots = (entry?.shots ?? []).map((shot) => {
      const move = moment.moves.find((candidate) => candidate.shot === shot);
      return {
        author: shotAuthor(entry!, shot),
        ...shot,
        t: sceneTimes(piece, shot.t)[0] ?? null,
        source: t3(shot.t),
        move: move === undefined ? null : { kind: move.kind, from: t3(piece.outFrom + move.start), to: t3(piece.outFrom + move.end) },
      };
    });
    const ball = entry?.corrections;
    const ballAuthor: Author = entry?.ballBy === "person" ? "person" : "agent";
    // The scene's own pacing: where each slow stretch, freeze and replay plays in the edited video.
    const pacing = (entry?.pacing ?? []).map((pace) => {
      const shows = piece.beats.beats
        .filter((beat) =>
          pace.kind === "freeze"
            ? beat.kind === "hold" && Math.abs(beat.at - pace.at) <= SAME_INSTANT
            : beat.kind === "play" && beat.replay === (pace.kind === "replay") && beat.srcFrom < pace.to - EPSILON && beat.srcTo > pace.from + EPSILON && beat.rate === pace.rate,
        )
        .map((beat) => ({ from: t3(piece.outFrom + beat.outFrom), to: t3(piece.outFrom + beat.outTo) }));
      return {
        author: "agent" as const,
        kind: pace.kind,
        ...(pace.kind === "freeze" ? { hold: pace.hold, source: t3(pace.at) } : { rate: pace.rate, source: { from: t3(pace.from), to: t3(pace.to) } }),
        label: pace.label ?? null,
        from: shows[0]?.from ?? null,
        to: shows[shows.length - 1]?.to ?? null,
        shows,
      };
    });
    return {
      index: piece.index,
      author: "person" as const,
      from: t3(piece.outFrom),
      to: t3(piece.outTo),
      source: { from: t3(piece.from), to: t3(piece.to) },
      /** The scene entry drawn here covers this stretch of source seconds (null: none, the defaults played). */
      entry: entry === undefined ? null : { from: t3(entry.from), to: t3(entry.to) },
      tracked: slice !== null && slice.frames.length > 0,
      directedByAgent: directed(entry),
      look: { value: entry?.look ?? "grey", author: entry?.look === undefined ? ("default" as const) : ("person" as const) },
      players: { value: entry?.players ?? "solid", author: entry?.players === undefined ? ("default" as const) : ("person" as const) },
      grass: entry?.grass === undefined ? null : { author: "person" as const, ...entry.grass },
      beats: beatsOut(piece, piece.beats),
      // The 3D draws no words of the agent's (ticket scl-7rb.18): an entry's own title, header and callouts never show, so they are not listed.
      title: null,
      header: null,
      panel: { value: entry?.panel === true, author: entry?.panel === undefined ? ("default" as const) : ("agent" as const) },
      inset: { value: entry?.inset !== false, author: entry?.inset === undefined ? ("default" as const) : ("agent" as const) },
      // Which optional 3D overlays were on: the agent's rings, measurements and marks only draw when `annotations` is true,
      // tracked run lines when `playerTrails` is true, and the ball's trail when `ballTrail` is true.
      overlays: {
        ballTrail: entry?.overlays?.ballTrail === true,
        playerTrails: entry?.overlays?.playerTrails === true,
        annotations: entry?.overlays?.annotations === true,
      },
      teams: entry?.teams === undefined ? null : { author: "agent" as const, ...entry.teams },
      identities: agent(entry?.identities, () => ({})),
      camera: {
        shots,
        keys: (entry?.camera ?? []).map((key) => ({ author: "agent" as const, ...key, ...instant(key) })),
        transition: entry?.transition === undefined ? null : { author: "agent" as const, ...entry.transition },
        default: (entry?.shots?.length ?? 0) === 0 && (entry?.camera?.length ?? 0) === 0 ? "no shots or keys: the 3D holds the broadcast camera's angle" : null,
      },
      events: agent(entry?.events, instant),
      callouts: [],
      rings: agent(entry?.rings, ranged),
      measurements: agent(entry?.measurements, ranged),
      metrics: agent(entry?.metrics, ranged),
      marks: agent(entry?.marks, ranged),
      pacing,
      hideDrawings: entry?.hideDrawings === undefined ? null : { author: "agent" as const, ids: entry.hideDrawings },
      corrections: {
        merge: ball?.merge === undefined ? null : { author: "agent" as const, pairs: ball.merge },
        hide: ball?.hide === undefined ? null : { author: "agent" as const, tracks: ball.hide },
      },
      ball: {
        keys: (ball?.ball ?? []).map((key) => ({ author: ballAuthor, ...key, ...instant(key) })),
        withPlayer: (ball?.ballWith ?? []).map((range) => ({ author: ballAuthor, ...range, ...ranged(range) })),
        inAir: (ball?.ballAir ?? []).map((range) => ({ author: ballAuthor, ...range, ...ranged(range) })),
      },
      summary: entry?.summary === undefined ? null : { author: "agent" as const, text: entry!.summary! },
    };
  });

  return {
    version: EDITED_NOTES_VERSION,
    about:
      "What the person (and the director agent) put into this edited video. Times are seconds of the edited video (t, from, to; a span ends where its last frame ends); `source` is the original clip's seconds. Picture points are 0..1 of the video frame, x from the left and y from the top; 3D points are pitch metres on 105 x 68 (x from the left goal line, y from the far touchline). author: person = set in the editor, agent = written by the director agent, default = nobody set it. Format: docs/clip-edited-notes-format.md.",
    video: {
      file: video.file,
      resolution: video.resolution,
      sizeBytes: video.sizeBytes,
      durationSeconds: t3(timeline.duration),
      width: video.width,
      height: video.height,
      fps: video.fps,
      fps3d: video.fps3d,
      renderedAt: video.renderedAt,
      // The frame the video was cut to: the clip's own, or a social ratio whose crop frame followed the ball or the person's keys.
      format:
        format === null
          ? { ratio: "original" as const, use: RATIO_USE.original, frame: null, upscale: enlarged("original") }
          : { ratio: format.ratio, use: RATIO_USE[format.ratio], frame: format.frame, upscale: enlarged(format.ratio) },
    },
    clip: {
      id: clip.id,
      // The person's name for the clip (ticket scl-7rb.23), null when they gave none.
      title: clip.title ?? null,
      match: {
        // A title-only listing (a race, a card) has its title in `home` and no away side.
        home: clip.match.home,
        away: clip.match.titleOnly ? null : clip.match.away,
        sport: clip.match.sport,
        competition: clip.match.competition?.name ?? null,
      },
      channel: clip.channel.label,
      recorded: { from: clip.clip.startAt, to: clip.clip.endAt },
      durationSeconds: clip.clip.durationSeconds,
    },
    inputs: args.inputs ?? null,
    trim: { source: { from: t3(timeline.trim.start), to: t3(timeline.trim.end) } },
    notes,
    drawings,
    freezes,
    slow,
    camera,
    moments3d,
  };
};

export type EditedNotes = ReturnType<typeof buildEditedNotes>;

/** A ground drawing's keys in pitch metres, each at its edited-video time inside the moment. */
const groundKeys = (drawing: GroundDrawing, piece: Extract<TimelinePiece, { kind: "3d" }>) =>
  drawing.keys.map((key) => {
    const source = Math.min(piece.to, Math.max(piece.from, key.t));
    return { t: sceneTimes(piece, source)[0] ?? t3(piece.outFrom), source: t3(key.t), points: key.points.map(p4) };
  });
