import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Resolution } from "../../shared/clip-render-options";
import { VIDEO_NAME, changedWords, fetchRenderStatus, startRender, videoOf, type LibraryClip, type RenderStatus } from "../api/clips";
import { Icon } from "../components/icons";

/**
 * Out-of-date edited videos on the Clips screen (ticket scl-7rb.24): an
 * edited video whose clip edit, 3D scene, tracking or ball pass changed after
 * it was rendered must never pass for the current one. Its card and its
 * player say so, with a button that renders it again right there; a render
 * running anywhere (this screen, the editor, another device) shows its
 * progress in the same place. The full-resolution video and the draft are
 * judged and rendered apart (ticket scl-hyt.3); a clip renders one at a time.
 */

const POLL_MS = 1000;

/** What the screen knows beyond the last listing: renders it started or follows, by clip id. */
export type ClipRenders = {
  /** The clip with what a just-finished render changed, until the listing says it itself. */
  current: (clip: LibraryClip) => LibraryClip;
  /** Which of the clip's videos renders now and how far it is (0..1), else null. */
  runningOf: (clip: LibraryClip) => { resolution: Resolution; progress: number } | null;
  /** Why the last render of this video asked for here failed, or null. */
  errorOf: (clip: LibraryClip, resolution: Resolution) => string | null;
  start: (clip: LibraryClip, resolution: Resolution) => void;
};

type Known = RenderStatus | { state: "running"; resolution: Resolution; progress: number };

const errorKey = (id: string, resolution: Resolution): string => `${id}:${resolution}`;

/** Follows every running render of the listed clips. `listing` is the latest listing (a new object per load), `refresh` loads it again. */
export const useClipRenders = (listing: readonly LibraryClip[] | null, refresh: () => void): ClipRenders => {
  const [known, setKnown] = useState<ReadonlyMap<string, Known>>(new Map());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const starting = useRef<Set<string>>(new Set());
  const put = useCallback((id: string, status: RenderStatus) => setKnown((map) => new Map(map).set(id, status)), []);
  const setError = useCallback((id: string, resolution: Resolution, message: string | null) => {
    setErrors((map) => {
      const next = new Map(map);
      if (message === null) next.delete(errorKey(id, resolution));
      else next.set(errorKey(id, resolution), message);
      return next;
    });
  }, []);

  // A fresh listing is the news: finished renders followed here are in it now, and renders started elsewhere join.
  useEffect(() => {
    if (listing === null) return;
    setKnown((map) => {
      const next = new Map([...map].filter(([, status]) => status.state === "running"));
      for (const clip of listing) {
        if (clip.rendering != null && !next.has(clip.id)) next.set(clip.id, { state: "running", ...clip.rendering });
      }
      return next;
    });
  }, [listing]);

  const running = [...known].flatMap(([id, status]) => (status.state === "running" ? [id] : [])).join(",");
  useEffect(() => {
    if (running === "") return;
    let stopped = false;
    let timer = 0;
    // One round of questions at a time: a slow server is never asked again before it answered.
    const poll = async () => {
      const answers = await Promise.all(running.split(",").map(async (id) => ({ id, status: await fetchRenderStatus(id).catch(() => null) })));
      if (stopped) return;
      let finished = false;
      for (const { id, status } of answers) {
        if (status === null) continue;
        put(id, status);
        if (status.state === "failed") setError(id, status.resolution, status.message);
        else if (status.state === "done") setError(id, status.resolution, null);
        if (status.state !== "running") finished = true;
      }
      if (finished) refresh();
      timer = window.setTimeout(() => void poll(), POLL_MS);
    };
    timer = window.setTimeout(() => void poll(), POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [running, refresh, put, setError]);

  const start = useCallback(
    (clip: LibraryClip, resolution: Resolution) => {
      if (starting.current.has(clip.id)) return;
      starting.current.add(clip.id);
      setError(clip.id, resolution, null);
      startRender(clip.id, resolution)
        .then(
          (status) => put(clip.id, status),
          (error: unknown) => setError(clip.id, resolution, error instanceof Error ? error.message : "The render could not start."),
        )
        .finally(() => starting.current.delete(clip.id));
    },
    [put, setError],
  );

  return {
    current: (clip) => {
      const status = known.get(clip.id);
      if (status?.state !== "done") return clip;
      return { ...clip, edited: status.videos.full, draft: status.videos.draft };
    },
    runningOf: (clip) => {
      const status = known.get(clip.id);
      return status?.state === "running" ? { resolution: status.resolution, progress: status.progress } : null;
    },
    // An up-to-date video means a later render worked: the old failure is no news.
    errorOf: (clip, resolution) => (videoOf(clip, resolution)?.stale === false ? null : (errors.get(errorKey(clip.id, resolution)) ?? null)),
    start,
  };
};

/** `Sat 20 Dec, 17:52` in the viewer's own clock. */
const renderedWhen = (value: string): string => {
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? "" : at.toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

/**
 * The strip under a clip's card and under its player's picture: out of date
 * (what changed, when it was rendered, Render again), rendering (progress),
 * or a failed render, for one of the clip's two videos. Nothing when that video is up to date.
 * `onGone` places the focus when the strip leaves with it (the TV remote
 * must keep a visible place).
 */
export const RenderNotice = ({ clip, resolution, renders, onGone }: { clip: LibraryClip; resolution: Resolution; renders: ClipRenders; onGone: () => void }) => {
  const running = renders.runningOf(clip);
  const progress = running?.resolution === resolution ? running.progress : null;
  const error = renders.errorOf(clip, resolution);
  const stale = videoOf(clip, resolution)?.stale === true;
  if (progress === null && error === null && !stale) return null;
  return (
    <Strip
      clip={clip}
      resolution={resolution}
      progress={progress}
      waiting={running !== null && progress === null}
      error={error}
      stale={stale}
      onStart={() => renders.start(clip, resolution)}
      onGone={onGone}
    />
  );
};

const Strip = ({
  clip,
  resolution,
  progress,
  waiting,
  error,
  stale,
  onStart,
  onGone,
}: {
  clip: LibraryClip;
  resolution: Resolution;
  progress: number | null;
  /** The clip's other video is rendering: this one can start after it. */
  waiting: boolean;
  error: string | null;
  stale: boolean;
  onStart: () => void;
  onGone: () => void;
}) => {
  const button = useRef<HTMLButtonElement>(null);
  const gone = useRef(onGone);
  gone.current = onGone;
  useLayoutEffect(() => {
    const element = button.current;
    return () => {
      if (element !== null && document.activeElement === element) requestAnimationFrame(() => gone.current());
    };
  }, []);
  const running = progress !== null;
  const percent = Math.round((progress ?? 0) * 100);
  const video = videoOf(clip, resolution);
  const name = VIDEO_NAME[resolution];
  const when = video !== null ? renderedWhen(video.renderedAt) : "";
  return (
    <div className={`clip-stale${running ? " is-running" : ""}`} role="status">
      <p>
        {running ? (
          <>
            <strong>Rendering {percent}%</strong>
            <span>{stale ? `Until it is done, the ${name} here is still the old one.` : `The ${name} is being made.`}</span>
            <span className="clip-stale-bar" aria-hidden>
              <span style={{ transform: `scaleX(${progress ?? 0})` }} />
            </span>
          </>
        ) : error !== null ? (
          <>
            <strong>Render failed</strong>
            <span>
              {error}
              {stale ? ` The ${name} here is still the old one.` : ""}
            </span>
          </>
        ) : (
          <>
            <strong>Out of date</strong>
            <span>
              This {name}{when !== "" ? ` is from ${when}` : " is older"}. After that, {changedWords(video?.changed)} changed.
            </span>
          </>
        )}
      </p>
      {/* The button stays in place while it renders, so the remote's focus stays with it. */}
      <button ref={button} type="button" className="clip-stale-button" aria-disabled={running || waiting} title={waiting ? "This clip's other video is rendering: start this one when it is done" : undefined} onClick={running || waiting ? undefined : onStart}>
        {running ? null : <Icon name="play" size={12} />}
        {running ? "Rendering..." : "Render again"}
      </button>
    </div>
  );
};
