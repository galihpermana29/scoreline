import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  clipDownloadUrl,
  clipFileName,
  clipTitle,
  clipVideoUrl,
  deleteClip,
  deleteEditedVideo,
  editedDownloadUrl,
  editedFileName,
  editedRatio,
  editedNotesZipUrl,
  editedVideoUrl,
  formatBytes,
  listClips,
  type LibraryClip,
} from "../api/clips";
import { Icon } from "../components/icons";
import { Notice } from "../components/ui";
import { browsePath, navigate } from "../lib/router";
import { useTvMode } from "../lib/tvmode";
import { isBackKey } from "../lib/tvnav";
import { useAsync } from "../lib/useAsync";
import { useMediaQuery } from "../lib/useMediaQuery";

const PHONE_QUERY = "(max-width: 739px)";

/** `Sat 19 Dec, 21:32` in the viewer's own clock. */
const whenOf = (clip: LibraryClip): string => {
  const at = new Date(clip.clip.endAt || clip.createdAt);
  if (Number.isNaN(at.getTime())) return "";
  return at.toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

const lengthOf = (clip: LibraryClip): string => `${Math.round(clip.clip.durationSeconds)}s`;

/** `720p60`, `1080p` - the stream's own quality, when the recorder measured it. */
const qualityOf = (clip: LibraryClip): string | null => {
  const { height, fps } = clip.quality;
  if (height === null) return null;
  return fps !== null && fps > 30 ? `${height}p${Math.round(fps)}` : `${height}p`;
};

/** Competition and the moment on the feed's clock, e.g. `Premier League · 67' · 2-1`. */
const contextOf = (clip: LibraryClip): string =>
  [
    clip.match.competition.name,
    clip.match.minute,
    clip.match.score !== null ? `${clip.match.score.home}-${clip.match.score.away}` : null,
  ]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");

const detailsOf = (clip: LibraryClip): string =>
  [whenOf(clip), clip.channel.label, qualityOf(clip), formatBytes(clip.sizeBytes)]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");

const countLabel = (count: number): string => (count === 1 ? "1 clip" : `${count} clips`);

/**
 * The Clip library (epic scl-lvy): every clip Record saved on the home
 * server, newest first. A clip plays in the app (a plain <video> against the
 * Range-capable video route), saves to the device in hand under a readable
 * name, or is deleted after a confirm - both files of its package.
 *
 * A clip with an edited video (the render of its clip edit) carries an
 * Edited badge; its player opens on the edited video, with a switch back
 * to the clip, and Save / Delete act on whichever version is showing
 * (deleting the edited video keeps the clip and its edit). An edited video
 * rendered with its notes saves as "Video" alone or "Video + notes", one
 * zip with the notes JSON (ticket scl-7rb.16).
 *
 * Every control is a plain button in DOM order, so the TV remote walks it
 * geometrically like the other browse screens; the two dialogs are
 * aria-modal, which traps the remote inside them, and Back closes the
 * topmost one.
 */
export const ClipsScreen = () => {
  const { state, reload } = useAsync("clips", listClips);
  const phone = useMediaQuery(PHONE_QUERY);
  // Editing is a desktop job (a pointer and a wide screen): phone and TV only watch.
  const tv = useTvMode();
  const canEdit = !phone && tv !== "on";
  const [playing, setPlaying] = useState<LibraryClip | null>(null);
  const [confirming, setConfirming] = useState<{ clip: LibraryClip; target: Version } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Removed while the list refetches, so a deleted row never flashes back.
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  // Focus returns to whatever opened a dialog (the remote needs a visible start).
  const openers = useRef<(HTMLElement | null)[]>([]);

  const remember = () => {
    openers.current.push(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  };
  const restore = () => {
    const opener = openers.current.pop() ?? null;
    requestAnimationFrame(() => {
      if (opener !== null && opener.isConnected) opener.focus();
    });
  };

  const openPlayer = (clip: LibraryClip) => {
    remember();
    setPlaying(clip);
  };
  const closePlayer = () => {
    setPlaying(null);
    restore();
  };
  const askDelete = (clip: LibraryClip, target: Version = "clip") => {
    remember();
    setDeleteError(null);
    setConfirming({ clip, target });
  };
  const cancelDelete = () => {
    setConfirming(null);
    restore();
  };
  const confirmDelete = async () => {
    if (confirming === null || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      if (confirming.target === "edited") {
        await deleteEditedVideo(confirming.clip.id);
        const kept = { ...confirming.clip, edited: null };
        setConfirming(null);
        restore();
        // The player stays open, now on the clip itself.
        if (playing?.id === kept.id) setPlaying(kept);
        reload();
        return;
      }
      await deleteClip(confirming.clip.id);
      const gone = confirming.clip.id;
      setRemoved((current) => new Set([...current, gone]));
      setConfirming(null);
      openers.current.pop();
      // Deleting the clip that is playing closes its player too.
      if (playing?.id === gone) {
        setPlaying(null);
        openers.current.pop();
      }
      reload();
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : "Could not delete the clip.");
    } finally {
      setDeleting(false);
    }
  };

  // Back / Escape closes the topmost dialog, one step per press.
  useEffect(() => {
    if (playing === null && confirming === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (!isBackKey(event) || event.defaultPrevented) return;
      event.preventDefault();
      if (confirming !== null) {
        if (!deleting) cancelDelete();
      } else closePlayer();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const clips = state.status === "ready" ? state.data.clips.filter((clip) => !removed.has(clip.id)) : [];

  return (
    <div className="screen screen-padded clips">
      <header className="page-head">
        <h1 className="page-title">Clips</h1>
        <p className="page-sub">
          {state.status === "ready" && clips.length > 0
            ? `${countLabel(clips.length)} · ${formatBytes(state.data.totalBytes)} on the home server`
            : "The moments you saved with Record, kept on the home server."}
        </p>
      </header>

      {state.status === "loading" ? (
        <ul className="clip-list" aria-hidden>
          {[0, 1, 2].map((index) => (
            <li key={index} className="clip-row is-skeleton">
              <span className="clip-tile skeleton" />
              <span className="clip-text">
                <span className="skeleton skeleton-line" />
                <span className="skeleton skeleton-line short" />
              </span>
            </li>
          ))}
        </ul>
      ) : state.status === "error" ? (
        <Notice icon="🎞️" title="Couldn't load your clips" body={state.message} action={{ label: "Try Again", onClick: reload }} />
      ) : clips.length === 0 ? (
        <Notice
          icon="🎬"
          title="No clips yet"
          body="While a match plays on the live player, press Record (or R) to save the last 40 seconds here."
        />
      ) : (
        <ul className="clip-list">
          {clips.map((clip) => (
            <li key={clip.id} className="clip-row">
              <button className="clip-open" aria-label={`Play ${clipTitle(clip)}, ${whenOf(clip)}`} onClick={() => openPlayer(clip)}>
                <span className="clip-tile" aria-hidden>
                  <Icon name="play" size={18} />
                  <span className="clip-length">{lengthOf(clip)}</span>
                </span>
                <span className="clip-text">
                  <span className="clip-title">
                    {clipTitle(clip)}
                    {clip.edited != null ? (
                      <span className="clip-badge" title={clip.edited.stale ? "Edited video (the clip edit changed since it was rendered)" : "Has an edited video"}>
                        {editedRatio(clip) === null ? "Edited" : `Edited · ${editedRatio(clip)}`}
                      </span>
                    ) : null}
                  </span>
                  {contextOf(clip) !== "" ? <span className="clip-context">{contextOf(clip)}</span> : null}
                  <span className="clip-details">{detailsOf(clip)}</span>
                </span>
              </button>
              {canEdit ? (
                <button
                  className="clip-action"
                  aria-label={`Edit ${clipTitle(clip)}`}
                  title="Edit: draw match analysis on this clip"
                  onClick={() => navigate(browsePath({ kind: "clip-edit", id: clip.id }))}
                >
                  <Icon name="edit" size={20} />
                </button>
              ) : null}
              <a
                className="clip-action"
                href={clipDownloadUrl(clip)}
                download={clipFileName(clip)}
                aria-label={`Save ${clipTitle(clip)} to this device`}
                title="Save to this device"
              >
                <Icon name="download" size={20} />
              </a>
              <button
                className="clip-action is-destructive"
                aria-label={`Delete ${clipTitle(clip)}`}
                title="Delete"
                onClick={() => askDelete(clip)}
              >
                <Icon name="trash" size={20} />
              </button>
            </li>
          ))}
        </ul>
      )}

      <AnimatePresence>
        {playing !== null ? (
          <ClipPlayer
            key={`player-${playing.id}`}
            clip={playing}
            phone={phone}
            canEdit={canEdit}
            onClose={closePlayer}
            onDelete={(version) => askDelete(playing, version)}
          />
        ) : null}
      </AnimatePresence>
      <AnimatePresence>
        {confirming !== null ? (
          <ConfirmDelete
            key={`confirm-${confirming.target}-${confirming.clip.id}`}
            clip={confirming.clip}
            target={confirming.target}
            busy={deleting}
            error={deleteError}
            onCancel={cancelDelete}
            onConfirm={() => void confirmDelete()}
          />
        ) : null}
      </AnimatePresence>
    </div>
  );
};

/** Which file of a package the player shows: the clip as recorded, or its edited video. */
type Version = "clip" | "edited";

const ClipPlayer = ({
  clip,
  phone,
  canEdit,
  onClose,
  onDelete,
}: {
  clip: LibraryClip;
  phone: boolean;
  canEdit: boolean;
  onClose: () => void;
  onDelete: (version: Version) => void;
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [paused, setPaused] = useState(false);
  const hasEdited = clip.edited != null;
  // The edited video is what the analysis was for: it plays first.
  const [version, setVersion] = useState<Version>(hasEdited ? "edited" : "clip");
  const showing: Version = hasEdited ? version : "clip";
  const src = showing === "edited" ? editedVideoUrl(clip.id) : clipVideoUrl(clip.id);
  const download = showing === "edited" ? { href: editedDownloadUrl(clip), name: editedFileName(clip) } : { href: clipDownloadUrl(clip), name: clipFileName(clip) };
  // The edited video's own shape (a social ratio is portrait or square): the player box takes it.
  const shape = showing === "edited" && clip.edited?.format != null ? clip.edited.format : null;

  // The remote starts inside the dialog, on the one control it needs most.
  useEffect(() => {
    toggleRef.current?.focus({ preventScroll: true });
  }, []);

  const toggle = () => {
    const video = videoRef.current;
    if (video === null) return;
    if (video.paused || video.ended) void video.play().catch(() => undefined);
    else video.pause();
  };

  return (
    <>
      <motion.div
        className="clips-scrim"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.2 }}
        onClick={onClose}
      />
      <motion.div
        className={`clip-player${phone ? " is-sheet" : ""}`}
        style={shape === null ? undefined : ({ "--clip-ratio": `${shape.width} / ${shape.height}`, "--clip-ratio-value": shape.width / shape.height } as CSSProperties)}
        role="dialog"
        aria-modal="true"
        aria-labelledby="clip-player-title"
        initial={phone ? { y: "100%" } : { opacity: 0, y: 12, scale: 0.98 }}
        animate={phone ? { y: 0 } : { opacity: 1, y: 0, scale: 1 }}
        exit={phone ? { y: "100%" } : { opacity: 0 }}
        transition={{ type: "spring", bounce: 0, duration: 0.4 }}
      >
        <video
          key={showing}
          ref={videoRef}
          className="clip-player-video"
          src={src}
          controls
          autoPlay
          playsInline
          preload="auto"
          onPlay={() => setPaused(false)}
          onPause={() => setPaused(true)}
        />
        <div className="clip-player-bar">
          <div className="clip-player-text">
            <h2 id="clip-player-title">{clipTitle(clip)}</h2>
            <p>
              {showing === "edited" && clip.edited != null
                ? [
                    contextOf(clip),
                    "Edited video",
                    clip.edited.format != null ? `${editedRatio(clip) ?? "Original"} · ${clip.edited.format.width}x${clip.edited.format.height}` : null,
                    formatBytes(clip.edited.sizeBytes),
                    clip.edited.stale ? "the clip edit changed since this render" : null,
                  ]
                    .filter((part): part is string => part !== null && part !== "")
                    .join(" · ")
                : [contextOf(clip), `${lengthOf(clip)}`, detailsOf(clip)].filter((part) => part !== "").join(" · ")}
            </p>
          </div>
          <div className="clip-player-actions">
            {hasEdited ? (
              <span className="clip-version" role="group" aria-label="Version">
                <button type="button" aria-pressed={showing === "edited"} className={showing === "edited" ? "is-on" : ""} onClick={() => setVersion("edited")}>
                  Edited
                </button>
                <button type="button" aria-pressed={showing === "clip"} className={showing === "clip" ? "is-on" : ""} onClick={() => setVersion("clip")}>
                  Clip
                </button>
              </span>
            ) : null}
            <button ref={toggleRef} className="button-tinted" onClick={toggle}>
              <Icon name={paused ? "play" : "pause"} size={16} />
              {paused ? "Play" : "Pause"}
            </button>
            {canEdit ? (
              <button className="button-tinted" onClick={() => navigate(browsePath({ kind: "clip-edit", id: clip.id }))}>
                <Icon name="edit" size={16} />
                Edit
              </button>
            ) : null}
            {showing === "edited" && clip.edited?.notes === true ? (
              <>
                <a className="button-tinted" href={download.href} download={download.name} title="Save the edited video to this device">
                  <Icon name="download" size={16} />
                  Video
                </a>
                <a
                  className="button-tinted"
                  href={editedNotesZipUrl(clip)}
                  download={editedFileName(clip).replace(/\.mp4$/, ".zip")}
                  title="Save the edited video with its notes (what was drawn, noted and directed) as one zip"
                >
                  <Icon name="download" size={16} />
                  Video + notes
                </a>
              </>
            ) : (
              <a className="button-tinted" href={download.href} download={download.name}>
                <Icon name="download" size={16} />
                Save
              </a>
            )}
            <button className="button-tinted is-destructive" onClick={() => onDelete(showing)}>
              <Icon name="trash" size={16} />
              {showing === "edited" ? "Delete edited" : "Delete"}
            </button>
            <button className="close-button" onClick={onClose} aria-label="Close">
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>
      </motion.div>
    </>
  );
};

const ConfirmDelete = ({
  clip,
  target,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  clip: LibraryClip;
  target: Version;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) => {
  const cancelRef = useRef<HTMLButtonElement>(null);
  // The safe answer holds focus first, so a stray OK press never deletes.
  useEffect(() => {
    cancelRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <>
      <motion.div
        className="clips-scrim is-confirm"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.2 }}
        onClick={busy ? undefined : onCancel}
      />
      <motion.div
        className="clip-confirm"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="clip-confirm-title"
        aria-describedby="clip-confirm-body"
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.98 }}
        transition={{ type: "spring", bounce: 0, duration: 0.3 }}
      >
        <h2 id="clip-confirm-title">{target === "edited" ? "Delete the edited video?" : "Delete this clip?"}</h2>
        <p id="clip-confirm-body">
          {target === "edited"
            ? `${clipTitle(clip)} · ${whenOf(clip)}. The edited video is removed from the home server; the clip and its clip edit stay, so it can be rendered again.`
            : `${clipTitle(clip)} · ${lengthOf(clip)} · ${whenOf(clip)}. The video, its description, its clip edit and its edited video are removed from the home server. This cannot be undone.`}
        </p>
        {error !== null ? (
          <p className="gate-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="clip-confirm-actions">
          <button ref={cancelRef} className="button-tinted" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="button-primary is-destructive" onClick={onConfirm} disabled={busy}>
            {busy ? "Deleting..." : "Delete"}
          </button>
        </div>
      </motion.div>
    </>
  );
};
