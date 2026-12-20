import { momentAtOutput, outputAtSource, type Moment, type Timeline, type TimelinePiece } from "../../shared/clip-timeline";

/**
 * The editor's playback clock (one view, ticket scl-45d.4): the playhead is
 * a time of the OUTPUT timeline (shared/clip-timeline.ts), so playing plays
 * exactly what the render produces - trim, freezes holding, slow stretches,
 * 3D moments - and pausing stops on a frame of that same output, where the
 * person draws.
 *
 * One <video> serves it: inside a play piece the output time is derived
 * from the video's own currentTime (so drawings stay locked to the
 * picture), a freeze pauses the video on its frame for the hold, a slow
 * stretch lowers the playback rate, and a 3D moment runs on the wall clock
 * like a hold - its beats set the scene's clock and the video only follows
 * that clock (paused while the scene is held, at the beat's rate while it
 * plays, re-seeked on drift), so the 3D picture's inset shows the matching
 * footage.
 *
 * The playhead may also be parked OUTSIDE the trim (to set the trim or draw
 * near it): it then stands on a source frame that is not in the output, and
 * Play starts from the trim's start.
 *
 * Imperative on purpose: the stage's animation frame reads `moment()`
 * every frame without React renders; the UI subscribes at a lower rate.
 */

const UI_INTERVAL_MS = 80;
const EPSILON = 1e-4;
/** A source time this far past a trim edge is outside the output. */
const TRIM_SLACK = 1e-6;

export class EditorClock {
  private video: HTMLVideoElement | null = null;
  private timeline: Timeline;
  playing = false;
  /** Output seconds. */
  private output = 0;
  /** Source seconds while parked outside the trim, else null. */
  private parked: number | null = null;
  /** Wall clock (ms) at which the current hold would have started, while holding. */
  private holdStart: number | null = null;
  private listeners = new Set<() => void>();
  private lastEmit = 0;
  private readonly frameStep: number;
  private clipDuration = Number.POSITIVE_INFINITY;

  constructor(timeline: Timeline, fps: number | null) {
    this.timeline = timeline;
    this.frameStep = 1 / (fps !== null && fps > 0 ? fps : 30);
  }

  /** One frame of the clip, in seconds. */
  get frame(): number {
    return this.frameStep;
  }

  attach(video: HTMLVideoElement | null): void {
    this.video = video;
    if (video !== null) {
      video.addEventListener("seeked", this.emitNow);
      video.addEventListener("loadedmetadata", this.onMetadata);
    }
  }

  detach(): void {
    const video = this.video;
    if (video === null) return;
    video.removeEventListener("seeked", this.emitNow);
    video.removeEventListener("loadedmetadata", this.onMetadata);
    this.video = null;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emitNow = (): void => {
    this.lastEmit = performance.now();
    for (const listener of this.listeners) listener();
  };

  private onMetadata = (): void => {
    const video = this.video;
    if (video !== null && Number.isFinite(video.duration)) this.clipDuration = video.duration;
    // The picture of the current playhead, now that the video can seek.
    this.syncVideo();
    this.emitNow();
  };

  private outsideTrim(source: number): boolean {
    return source < this.timeline.trim.start - TRIM_SLACK || source > this.timeline.trim.end + TRIM_SLACK;
  }

  /**
   * A new timeline (the document or the 3D scene changed). The playhead
   * keeps its place in the PICTURE - the same source frame, as far into
   * its holds as before - not its output time, which earlier edits shift.
   */
  setTimeline(timeline: Timeline): void {
    const previous = this.timeline;
    this.timeline = timeline;
    if (this.parked !== null) {
      if (!this.outsideTrim(this.parked)) this.placeAtSource(this.parked, null);
      return;
    }
    const moment = momentAtOutput(previous, this.output);
    const offset = this.output - outputAtSource(previous, moment.source, "first");
    this.placeAtSource(moment.source, offset);
    if (!this.playing) this.syncVideo();
  }

  /** The output time showing `source`, `offset` seconds after its first showing when that still shows it; parks outside the trim. */
  private placeAtSource(source: number, offset: number | null): void {
    this.holdStart = null;
    if (this.outsideTrim(source)) {
      this.parked = source;
      return;
    }
    this.parked = null;
    const first = outputAtSource(this.timeline, source, "first");
    if (offset !== null && Math.abs(offset) > EPSILON) {
      const candidate = Math.max(0, Math.min(this.timeline.duration, first + offset));
      if (Math.abs(momentAtOutput(this.timeline, candidate).source - source) <= 1e-3) {
        this.output = candidate;
        return;
      }
    }
    this.output = first;
  }

  /** Where the picture is now. */
  moment(): Moment {
    if (this.parked !== null) return { source: this.parked, output: this.parked < this.timeline.trim.start ? 0 : this.timeline.duration, held: 0, frozen: false, rate: 1 };
    return momentAtOutput(this.timeline, this.output);
  }

  /** True while the playhead stands on a frame outside the trim (not in the edited video). */
  get outside(): boolean {
    return this.parked !== null;
  }

  get outputDuration(): number {
    return this.timeline.duration;
  }

  play(): void {
    const video = this.video;
    if (video === null || this.playing) return;
    if (this.parked !== null || this.output >= this.timeline.duration - EPSILON) {
      this.parked = null;
      this.output = 0;
      this.syncVideo();
    }
    this.playing = true;
    this.holdStart = null;
    this.emitNow();
  }

  pause(): void {
    if (!this.playing) return;
    this.playing = false;
    this.holdStart = null;
    const video = this.video;
    if (video !== null) {
      video.pause();
      video.playbackRate = 1;
    }
    // The picture rests exactly on the playhead's frame.
    this.syncVideo();
    this.emitNow();
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  /** Puts the video on the playhead's frame (paused). */
  private syncVideo(): void {
    const video = this.video;
    if (video === null) return;
    const source = this.moment().source;
    if (!video.paused) video.pause();
    if (Math.abs(video.currentTime - source) > 1e-3) video.currentTime = source;
  }

  /** Puts the playhead on a source time: its first showing in the output, or parked when it is outside the trim. */
  seekSource(source: number): void {
    const clamped = Math.max(0, Math.min(source, this.clipDuration));
    this.placeAtSource(clamped, null);
    this.afterSeek();
  }

  /** Puts the playhead on an output time. */
  seekOutput(output: number): void {
    this.parked = null;
    this.output = Math.max(0, Math.min(output, this.timeline.duration));
    this.holdStart = null;
    this.afterSeek();
  }

  /** The picture follows a seek: paused, the frame itself; playing, the video jumps there (a seek outside the trim pauses on that frame). */
  private afterSeek(): void {
    if (this.playing && this.parked !== null) this.pause();
    if (!this.playing) this.syncVideo();
    else {
      const video = this.video;
      if (video !== null) video.currentTime = this.moment().source;
    }
    this.emitNow();
  }

  /**
   * One frame (or `frames` frames) forward or back, paused, in the edited
   * video's own frames. Past either end of the output it walks on through
   * the trimmed-off source frames (parked), and back in.
   */
  step(frames: number): void {
    this.pause();
    const delta = frames * this.frameStep;
    const { start, end } = this.timeline.trim;
    if (this.parked !== null) {
      const next = Math.max(0, Math.min(this.clipDuration, this.parked + delta));
      // Walking back into the trim lands on its nearest edge.
      if (this.parked < start && next >= start - TRIM_SLACK) this.seekOutput(0);
      else if (this.parked > end && next <= end + TRIM_SLACK) this.seekOutput(this.timeline.duration);
      else this.seekSource(next);
      return;
    }
    const next = this.output + delta;
    if (next < -EPSILON && start > 0) this.seekSource(start + Math.max(-start, next));
    else if (next > this.timeline.duration + EPSILON && end < this.clipDuration) this.seekSource(end + (next - this.timeline.duration));
    else this.seekOutput(next);
  }

  private pieceAt(output: number): TimelinePiece | null {
    for (const piece of this.timeline.pieces) if (output >= piece.outFrom - EPSILON && output < piece.outTo - EPSILON) return piece;
    return null;
  }

  /** Advances the playback; called every animation frame. */
  tick(now: number): void {
    if (this.playing) this.advance(now);
    if (this.playing && now - this.lastEmit >= UI_INTERVAL_MS) this.emitNow();
  }

  private advance(now: number): void {
    const video = this.video;
    if (video === null) return;
    const piece = this.pieceAt(this.output);
    if (piece === null) {
      // The end of the output: Play stops at the trim's end.
      this.output = this.timeline.duration;
      this.pause();
      return;
    }
    if (piece.kind === "hold") {
      if (this.holdStart === null) {
        this.holdStart = now - (this.output - piece.outFrom) * 1000;
        video.pause();
        if (Math.abs(video.currentTime - piece.at) > 0.01) video.currentTime = piece.at;
      }
      this.output = Math.min(piece.outTo, piece.outFrom + (now - this.holdStart) / 1000);
      if (this.output >= piece.outTo - EPSILON) {
        this.output = piece.outTo;
        this.holdStart = null;
      }
      return;
    }
    if (piece.kind === "3d") {
      if (this.holdStart === null) this.holdStart = now - (this.output - piece.outFrom) * 1000;
      this.output = Math.min(piece.outTo, piece.outFrom + (now - this.holdStart) / 1000);
      if (this.output >= piece.outTo - EPSILON) {
        this.output = piece.outTo;
        this.holdStart = null;
      }
      this.follow(video, momentAtOutput(this.timeline, this.output));
      return;
    }
    this.holdStart = null;
    if (video.playbackRate !== piece.rate) video.playbackRate = piece.rate;
    if (video.paused && !video.seeking) {
      if (video.currentTime < piece.srcFrom - 0.05 || video.currentTime > piece.srcTo) video.currentTime = piece.srcFrom;
      void video.play().catch(() => this.pause());
    }
    // Never behind the playhead: a seek still settling must not run the output backwards.
    const source = Math.max(piece.srcFrom, video.currentTime);
    if (source >= piece.srcTo - EPSILON) {
      this.output = piece.outTo;
      // The next piece may be a hold or the end: stop the picture on this frame.
      const next = this.pieceAt(this.output);
      if (next === null || next.kind !== "play") video.pause();
      return;
    }
    this.output = Math.max(this.output, piece.outFrom + (source - piece.srcFrom) / piece.rate);
  }

  /** Inside a 3D moment: keeps the video on the scene's clock. */
  private follow(video: HTMLVideoElement, moment: Moment): void {
    const at = moment.three?.at;
    if (at === undefined) return;
    if (at.frozen) {
      if (!video.paused) video.pause();
      if (!video.seeking && Math.abs(video.currentTime - moment.source) > 0.02) video.currentTime = moment.source;
      return;
    }
    if (video.playbackRate !== at.rate) video.playbackRate = at.rate;
    if (!video.seeking && Math.abs(video.currentTime - moment.source) > 0.15) video.currentTime = moment.source;
    if (video.paused && !video.seeking) void video.play().catch(() => this.pause());
  }
}
