import { momentAtOutput, momentAtSource, outputAtSource, type Moment, type Timeline, type TimelinePiece } from "../../shared/clip-timeline";

/**
 * The editor's playback clock. Two views over one <video>:
 *
 * - "edit": the plain clip in source time - the video's own currentTime
 *   is the playhead, and drawing happens on the whole frame;
 * - "preview": the OUTPUT timeline (shared/clip-timeline.ts) - trim,
 *   freezes and slow stretches play exactly as the render will: a freeze
 *   pauses the video on its frame for the hold, a slow stretch lowers the
 *   playback rate, and the output time is derived from the video's own
 *   currentTime inside each piece so drawings stay locked to the picture.
 *   A 3D moment runs on the wall clock like a hold: its beats set the
 *   scene's clock, and the video only follows that clock (paused while the
 *   scene is held, at the beat's rate while it plays, re-seeked on drift)
 *   so the 3D picture's inset shows the matching footage.
 *
 * Imperative on purpose: the stage's animation frame reads `moment()`
 * every frame without React renders; the UI subscribes at a lower rate.
 */
export type View = "edit" | "preview";

const UI_INTERVAL_MS = 80;
const EPSILON = 1e-4;

export class EditorClock {
  private video: HTMLVideoElement | null = null;
  private timeline: Timeline;
  view: View = "edit";
  playing = false;
  /** Output seconds (preview). */
  private output = 0;
  /** Wall clock (ms) at which the current hold would have started, while holding. */
  private holdStart: number | null = null;
  private listeners = new Set<() => void>();
  private lastEmit = 0;
  private frameStep: number;

  constructor(timeline: Timeline, fps: number | null) {
    this.timeline = timeline;
    this.frameStep = 1 / (fps !== null && fps > 0 ? fps : 30);
  }

  attach(video: HTMLVideoElement | null): void {
    this.video = video;
    if (video !== null) {
      video.addEventListener("seeked", this.emitNow);
      video.addEventListener("pause", this.onVideoPause);
      video.addEventListener("loadedmetadata", this.emitNow);
    }
  }

  detach(): void {
    const video = this.video;
    if (video === null) return;
    video.removeEventListener("seeked", this.emitNow);
    video.removeEventListener("pause", this.onVideoPause);
    video.removeEventListener("loadedmetadata", this.emitNow);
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

  /** The edit view's pause comes from the video itself (its end, or a pause()); keep `playing` honest. */
  private onVideoPause = (): void => {
    if (this.view === "edit" && this.playing) {
      this.playing = false;
      this.emitNow();
    }
  };

  setTimeline(timeline: Timeline): void {
    this.timeline = timeline;
    if (this.view === "preview") this.output = Math.min(this.output, timeline.duration);
  }

  setView(view: View): void {
    if (view === this.view) return;
    const source = this.moment().source;
    this.pause();
    this.view = view;
    if (this.video !== null) this.video.playbackRate = 1;
    this.seekSource(source);
  }

  /** Where the picture is now. */
  moment(): Moment {
    const source = this.video?.currentTime ?? 0;
    if (this.view === "edit") return momentAtSource(this.timeline, source);
    return momentAtOutput(this.timeline, this.output);
  }

  get outputDuration(): number {
    return this.timeline.duration;
  }

  play(): void {
    const video = this.video;
    if (video === null || this.playing) return;
    this.playing = true;
    if (this.view === "edit") {
      if (video.ended || video.currentTime >= video.duration - EPSILON) video.currentTime = 0;
      video.playbackRate = 1;
      void video.play().catch(() => {
        this.playing = false;
        this.emitNow();
      });
    } else {
      if (this.output >= this.timeline.duration - EPSILON) this.seekOutput(0);
      this.holdStart = null;
    }
    this.emitNow();
  }

  pause(): void {
    if (!this.playing) return;
    this.playing = false;
    this.holdStart = null;
    this.video?.pause();
    this.emitNow();
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  /** Puts the playhead on a source time (both views). */
  seekSource(source: number): void {
    const video = this.video;
    const duration = video !== null && Number.isFinite(video.duration) ? video.duration : Number.POSITIVE_INFINITY;
    const clamped = Math.max(0, Math.min(source, duration));
    if (this.view === "preview") {
      this.output = outputAtSource(this.timeline, clamped, "first");
      this.holdStart = null;
      const moment = momentAtOutput(this.timeline, this.output);
      if (video !== null) video.currentTime = moment.source;
    } else if (video !== null) video.currentTime = clamped;
    this.emitNow();
  }

  /** Puts the preview playhead on an output time. */
  seekOutput(output: number): void {
    this.output = Math.max(0, Math.min(output, this.timeline.duration));
    this.holdStart = null;
    const moment = momentAtOutput(this.timeline, this.output);
    if (this.video !== null) this.video.currentTime = moment.source;
    this.emitNow();
  }

  /** One frame (or `frames` frames) forward or back, paused. */
  step(frames: number): void {
    this.pause();
    if (this.view === "preview") this.seekOutput(this.output + frames * this.frameStep);
    else this.seekSource((this.video?.currentTime ?? 0) + frames * this.frameStep);
  }

  private pieceAt(output: number): TimelinePiece | null {
    for (const piece of this.timeline.pieces) if (output >= piece.outFrom - EPSILON && output < piece.outTo - EPSILON) return piece;
    return null;
  }

  /** Advances the preview; called every animation frame. */
  tick(now: number): void {
    if (this.playing && this.view === "preview") this.advance(now);
    if (this.playing && now - this.lastEmit >= UI_INTERVAL_MS) this.emitNow();
  }

  private advance(now: number): void {
    const video = this.video;
    if (video === null) return;
    const piece = this.pieceAt(this.output);
    if (piece === null) {
      // The end of the output.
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
    const source = Math.max(piece.srcFrom, video.currentTime);
    if (source >= piece.srcTo - EPSILON) {
      this.output = piece.outTo;
      // The next piece may be a hold or the end: stop the picture on this frame.
      const next = this.pieceAt(this.output);
      if (next === null || next.kind !== "play") video.pause();
      return;
    }
    this.output = piece.outFrom + (source - piece.srcFrom) / piece.rate;
  }

  /** Inside a 3D moment: keeps the video on the scene's clock. */
  private follow(video: HTMLVideoElement, moment: Moment): void {
    const at = moment.three?.at;
    if (at === undefined) return;
    const still = at.frozen;
    if (still) {
      if (!video.paused) video.pause();
      if (!video.seeking && Math.abs(video.currentTime - moment.source) > 0.02) video.currentTime = moment.source;
      return;
    }
    if (video.playbackRate !== at.rate) video.playbackRate = at.rate;
    if (!video.seeking && Math.abs(video.currentTime - moment.source) > 0.15) video.currentTime = moment.source;
    if (video.paused && !video.seeking) void video.play().catch(() => this.pause());
  }
}
