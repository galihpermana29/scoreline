import { AnimatePresence, motion } from "motion/react";
import type { Resolution } from "../../shared/clip-render-options";
import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import {
  clipDownloadUrl,
  clipFileName,
  clipTitle,
  matchLine,
  renameClip,
  clipVideoUrl,
  deleteClip,
  deleteEditedVideo,
  editedDownloadUrl,
  editedFileName,
  editedRatio,
  editedNotesZipUrl,
  editedWatchUrl,
  videoOf,
  VIDEO_NAME,
  formatBytes,
  listClips,
  type LibraryClip,
} from "../api/clips";
import { Icon } from "../components/icons";
import { CLIP_TITLE_MAX } from "../../shared/clip-package";
import { IMPORT_ACCEPT, cancelImport, isSameFile, listImports, type ImportStatus } from "../api/imports";
import { RenderNotice, useClipRenders, type ClipRenders } from "./ClipRenders";
import { DropOverlay, ImportDialog, PendingImports, importRefusal } from "./ClipImport";
import { Notice } from "../components/ui";
import { browsePath, navigate } from "../lib/router";
import { useTvMode } from "../lib/tvmode";
import { isBackKey } from "../lib/tvnav";
import { useAsync } from "../lib/useAsync";
import { useMediaQuery } from "../lib/useMediaQuery";

/** The listing again this often while the screen shows: an edit or a render from another device turns up by itself. */
const LIST_REFRESH_MS = 15_000;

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

/** `22 Dec 2026` from an import's typed match date. */
const dateOf = (value: string | null | undefined): string | null => {
  if (value == null) return null;
  const at = new Date(`${value}T12:00:00`);
  return Number.isNaN(at.getTime()) ? null : at.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
};

/**
 * The match under the title, e.g. `Premier League · 67' · 2-1`; a titled
 * clip leads with its match (`Arsenal v Chelsea · Premier League`), and an
 * import adds the match date it was given.
 */
const contextOf = (clip: LibraryClip): string =>
  [
    clip.title !== undefined ? matchLine(clip) : null,
    clip.match.competition.name,
    dateOf(clip.match.date),
    clip.match.minute,
    clip.match.score !== null ? `${clip.match.score.home}-${clip.match.score.away}` : null,
  ]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");

const detailsOf = (clip: LibraryClip): string =>
  [whenOf(clip), clip.channel.source === "import" ? `Imported ${clip.channel.label ?? ""}`.trim() : clip.channel.label, qualityOf(clip), formatBytes(clip.sizeBytes)]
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
 * An edited video that no longer shows what the clip's edit says is marked
 * out of date on its card and in the player, with a button that renders it
 * again (ticket scl-7rb.24, ClipRenders.tsx).
 *
 * The 720p Draft video is an item of its own under its clip (ticket
 * scl-hyt.3), with its own play, save, delete and out-of-date mark; Edit
 * opens the clip's editor.
 *
 * Every control is a plain button in DOM order, so the TV remote walks it
 * geometrically like the other browse screens; the two dialogs are
 * aria-modal, which traps the remote inside them, and Back closes the
 * topmost one.
 */
export const ClipsScreen = () => {
  const { state, reload, refresh } = useAsync("clips", listClips, LIST_REFRESH_MS);
  // Back from another tab (the editor): what changed there shows at once.
  useEffect(() => {
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);
  const renders = useClipRenders(state.status === "ready" ? state.data.clips : null, refresh);
  const phone = useMediaQuery(PHONE_QUERY);
  // Editing is a desktop job (a pointer and a wide screen): phone and TV only watch.
  const tv = useTvMode();
  const canEdit = !phone && tv !== "on";
  const [playing, setPlaying] = useState<LibraryClip | null>(null);
  /** The open player belongs to the clip's Draft video, not to the clip's own item. */
  const [playingDraft, setPlayingDraft] = useState(false);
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

  const [renaming, setRenaming] = useState<string | null>(null);

  // ---------- Import (ticket scl-7rb.23) ----------
  // A TV has no files to give: Import is a desktop and phone action.
  const canImport = tv !== "on";
  const [importing, setImporting] = useState<{ file: File; resume: ImportStatus | null } | null>(null);
  const [serverImports, setServerImports] = useState<ImportStatus[]>([]);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  // The paused upload a Resume press asked for: the next picked file must be it.
  const resumeTarget = useRef<ImportStatus | null>(null);
  const seenDone = useRef<Set<string>>(new Set());

  const pollImports = useCallback(async () => {
    const found = await listImports().catch(() => null);
    if (found === null) return;
    setServerImports(found);
    // A conversion that finished while nobody watched it: its clip is in the library now.
    const fresh = found.filter((upload) => upload.state === "done" && !seenDone.current.has(upload.id));
    for (const upload of fresh) seenDone.current.add(upload.id);
    if (fresh.length > 0) refresh();
  }, [refresh]);

  useEffect(() => {
    void pollImports();
    const timer = setInterval(() => void pollImports(), 3000);
    return () => clearInterval(timer);
  }, [pollImports]);

  const takeFile = (file: File) => {
    setImportNotice(null);
    if (importing !== null) {
      setImportNotice("One import at a time: finish or cancel the one in progress first.");
      return;
    }
    const refusal = importRefusal(file);
    if (refusal !== null) {
      resumeTarget.current = null;
      setImportNotice(refusal);
      return;
    }
    const wanted = resumeTarget.current;
    resumeTarget.current = null;
    if (wanted !== null && !isSameFile(wanted, file)) {
      setImportNotice(`That is not the paused file: pick ${wanted.name} (${formatBytes(wanted.size)}) to continue it.`);
      return;
    }
    const paused = serverImports.find((upload) => isSameFile(upload, file)) ?? null;
    remember();
    setImporting({ file, resume: paused });
  };

  const choose = (resume: ImportStatus | null = null) => {
    resumeTarget.current = resume;
    picker.current?.click();
  };

  const closeImport = useCallback(() => {
    setImporting(null);
    void pollImports();
    restore();
    // restore() is stable in effect (it only reads refs).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pollImports]);

  const importDone = useCallback(
    (clipId: string) => {
      seenDone.current.add(clipId);
      setImporting(null);
      setImportNotice(null);
      refresh();
      void pollImports();
      restore();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pollImports, refresh],
  );

  const discardImport = async (upload: ImportStatus) => {
    setServerImports((current) => current.filter((entry) => entry.id !== upload.id));
    await cancelImport(upload.id).catch(() => undefined);
    void pollImports();
  };

  // Drag a file anywhere over the screen to import it.
  const dialogOpen = playing !== null || confirming !== null || renaming !== null;
  useEffect(() => {
    if (!canImport || dialogOpen) return;
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") === true;
    let depth = 0;
    const enter = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth += 1;
      setDragging(true);
    };
    const over = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
    };
    const leave = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const drop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setDragging(false);
      const file = event.dataTransfer?.files[0];
      if (file !== undefined) takeFile(file);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  });

  // The strip shows what no open dialog drives (a done one is a clip in the list now).
  const pending = serverImports.filter(
    (upload) => upload.state !== "done" && !(importing !== null && isSameFile({ ...upload, state: "uploading" }, importing.file)),
  );

  // ---------- naming a clip (ticket scl-7rb.23) ----------
  // Saved titles shown at once, before the list refetches (null: cleared).
  const [titles, setTitles] = useState<ReadonlyMap<string, string | null>>(new Map());
  const withTitle = (clip: LibraryClip): LibraryClip => {
    if (!titles.has(clip.id)) return clip;
    const title = titles.get(clip.id);
    const { title: _old, ...rest } = clip;
    void _old;
    return title == null ? rest : { ...rest, title };
  };
  /** Leaves a card's title field: focus goes back to that card's Rename button (the remote's place), which re-mounts with the card. */
  const endRename = (id: string) => {
    setRenaming(null);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-rename="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }));
  };
  const saveTitle = async (clip: LibraryClip, title: string): Promise<void> => {
    const saved = await renameClip(clip.id, title);
    setTitles((current) => new Map(current).set(clip.id, saved.title ?? null));
    setPlaying((current) => (current?.id === clip.id ? withTitleOf(current, saved.title) : current));
    refresh();
  };

  const openPlayer = (clip: LibraryClip, draft = false) => {
    remember();
    setPlayingDraft(draft);
    setPlaying(clip);
    refresh();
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
      if (confirming.target === "draft") {
        await deleteEditedVideo(confirming.clip.id, "draft");
        setRemoved((current) => new Set([...current, draftKey(confirming.clip)]));
        setConfirming(null);
        openers.current.pop();
        // The item is gone, and its player with it: focus goes to its clip.
        if (playing !== null) {
          setPlaying(null);
          openers.current.pop();
        }
        focusClip(confirming.clip.id);
        refresh();
        return;
      }
      if (confirming.target === "full") {
        await deleteEditedVideo(confirming.clip.id, "full");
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

  const clips = state.status === "ready" ? state.data.clips.filter((clip) => !removed.has(clip.id)).map(withTitle).map(renders.current).map((clip) => (clip.draft != null && removed.has(draftKey(clip)) ? { ...clip, draft: null } : clip)) : [];
  // The open player follows the listing (a render that finished, an edit made elsewhere), not the clip as it was opened.
  const followed = playing === null ? null : (clips.find((clip) => clip.id === playing.id) ?? renders.current(playing));
  // A draft deleted elsewhere leaves nothing for its player to show.
  const shown = playingDraft && followed?.draft == null ? null : followed;

  return (
    <div className="screen screen-padded clips">
      <header className="page-head clips-head">
        <div className="clips-head-text">
          <h1 className="page-title">Clips</h1>
          <p className="page-sub">
            {state.status === "ready" && clips.length > 0
              ? `${countLabel(clips.length)} · ${formatBytes(state.data.totalBytes)} on the home server`
              : "The moments you saved with Record, kept on the home server."}
          </p>
        </div>
        {canImport ? (
          <button className="button-tinted clips-import" onClick={() => choose()} title="Import a video clip from this device (or drop one on the page)">
            <Icon name="upload" size={16} />
            Import
          </button>
        ) : null}
        <input
          ref={picker}
          type="file"
          accept={IMPORT_ACCEPT}
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file !== undefined) takeFile(file);
            else resumeTarget.current = null;
          }}
        />
      </header>
      {importNotice !== null ? (
        <p className="clips-import-notice" role="alert">
          {importNotice}
          <button className="close-button" aria-label="Dismiss" onClick={() => setImportNotice(null)}>
            <Icon name="close" size={12} />
          </button>
        </p>
      ) : null}
      <PendingImports imports={pending} onResume={(upload) => choose(upload)} onDiscard={(upload) => void discardImport(upload)} />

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
          body={
            canImport
              ? "While a match plays on the live player, press Record (or R) to save the last 40 seconds here, or import a clip you already have."
              : "While a match plays on the live player, press Record (or R) to save the last 40 seconds here."
          }
        />
      ) : (
        <ul className="clip-list">
          {clips.map((clip) => (
            <Fragment key={clip.id}>
            {renaming === clip.id ? (
              <li className="clip-row">
                <TitleEditor
                  clip={clip}
                  className="clip-rename"
                  tile={
                    <span className="clip-tile" aria-hidden>
                      <Icon name="play" size={18} />
                      <span className="clip-length">{lengthOf(clip)}</span>
                    </span>
                  }
                  onSave={async (title) => {
                    await saveTitle(clip, title);
                    endRename(clip.id);
                  }}
                  onCancel={() => endRename(clip.id)}
                />
              </li>
            ) : (
            <li className="clip-row">
              <button className="clip-open" data-open={clip.id} aria-label={`Play ${clipTitle(clip)}, ${whenOf(clip)}`} onClick={() => openPlayer(clip)}>
                <span className="clip-tile" aria-hidden>
                  <Icon name="play" size={18} />
                  <span className="clip-length">{lengthOf(clip)}</span>
                </span>
                <span className="clip-text">
                  <span className="clip-title">
                    {clipTitle(clip)}{" "}
                    {clip.edited != null ? (
                      <span className={`clip-badge${clip.edited.stale ? " is-stale" : ""}`} title={clip.edited.stale ? "The edited video is out of date" : "Has an edited video"}>
                        {["Edited", editedRatio(clip, "full"), clip.edited.stale ? "out of date" : null].filter((part) => part !== null).join(" · ")}
                      </span>
                    ) : null}
                  </span>
                  {contextOf(clip) !== "" ? <span className={clip.title !== undefined ? "clip-context is-match" : "clip-context"}>{contextOf(clip)}</span> : null}
                  <span className="clip-details">{detailsOf(clip)}</span>
                </span>
              </button>
              <button
                className="clip-action"
                aria-label={`Rename ${clipTitle(clip)}`}
                title="Rename: give this clip a title"
                data-rename={clip.id}
                onClick={() => setRenaming(clip.id)}
              >
                <Icon name="rename" size={20} />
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
              <RenderNotice clip={clip} resolution="full" renders={renders} onGone={() => focusClip(clip.id)} />
              {/* A first draft has no item of its own yet: it is announced on its clip. */}
              {clip.draft == null ? <RenderNotice clip={clip} resolution="draft" renders={renders} onGone={() => focusClip(clip.id)} /> : null}
            </li>
            )}
            {clip.draft != null ? (
              <DraftRow clip={clip} renders={renders} canEdit={canEdit} onOpen={() => openPlayer(clip, true)} onDelete={() => askDelete(clip, "draft")} />
            ) : null}
            </Fragment>
          ))}
        </ul>
      )}

      <AnimatePresence>
        {shown !== null ? (
          <ClipPlayer
            key={`player-${shown.id}`}
            clip={shown}
            draft={playingDraft}
            renders={renders}
            phone={phone}
            canEdit={canEdit}
            onClose={closePlayer}
            onDelete={(version) => askDelete(shown, version)}
            onRename={(title) => saveTitle(shown, title)}
          />
        ) : null}
      </AnimatePresence>
      <AnimatePresence>
        {importing !== null ? (
          <ImportDialog key={`import-${importing.file.name}`} file={importing.file} resume={importing.resume} phone={phone} onDone={importDone} onClose={closeImport} />
        ) : null}
      </AnimatePresence>
      <DropOverlay visible={dragging} />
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

/** Which file of a package the player shows: the clip as recorded, or one of its edited videos. */
type Version = "clip" | Resolution;

/** One render of a draft: a later one of the same clip is another item. */
const draftKey = (clip: LibraryClip): string => `${clip.id}:draft:${clip.draft?.renderedAt ?? ""}`;

const focusClip = (id: string): void => {
  requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-open="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }));
};

/** The Draft video as an item of its own, right under the clip it was made from (ticket scl-hyt.3). */
const DraftRow = ({ clip, renders, canEdit, onOpen, onDelete }: { clip: LibraryClip; renders: ClipRenders; canEdit: boolean; onOpen: () => void; onDelete: () => void }) => {
  const open = useRef<HTMLButtonElement>(null);
  const video = videoOf(clip, "draft");
  if (video === null) return null;
  const name = `the draft of ${clipTitle(clip)}`;
  const made = new Date(video.renderedAt).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  return (
    <li className="clip-row is-draft">
      <button ref={open} className="clip-open" aria-label={`Play ${name}`} onClick={onOpen}>
        <span className="clip-tile" aria-hidden>
          <Icon name="play" size={18} />
        </span>
        <span className="clip-text">
          <span className="clip-title">
            {clipTitle(clip)}{" "}
            <span className={`clip-badge${video.stale ? " is-stale" : ""}`} title={video.stale ? "The draft video is out of date" : "The draft video of the clip above"}>
              {["Draft 720p", editedRatio(clip, "draft"), video.stale ? "out of date" : null].filter((part) => part !== null).join(" · ")}
            </span>
          </span>
          <span className="clip-details">
            {[`Made ${made}`, video.format !== null ? `${video.format.width}x${video.format.height}` : null, formatBytes(video.sizeBytes)].filter((part) => part !== null).join(" · ")}
          </span>
        </span>
      </button>
      {canEdit ? (
        <button className="clip-action" aria-label={`Edit ${clipTitle(clip)}`} title="Edit: open this draft's clip in the editor" onClick={() => navigate(browsePath({ kind: "clip-edit", id: clip.id }))}>
          <Icon name="edit" size={20} />
        </button>
      ) : null}
      <a className="clip-action" href={editedDownloadUrl(clip, "draft")} download={editedFileName(clip, "draft")} aria-label={`Save ${name} to this device`} title="Save to this device">
        <Icon name="download" size={20} />
      </a>
      <button className="clip-action is-destructive" aria-label={`Delete ${name}`} title="Delete" onClick={onDelete}>
        <Icon name="trash" size={20} />
      </button>
      <RenderNotice clip={clip} resolution="draft" renders={renders} onGone={() => open.current?.focus({ preventScroll: true })} />
    </li>
  );
};

const ClipPlayer = ({
  clip,
  draft,
  renders,
  phone,
  canEdit,
  onClose,
  onDelete,
  onRename,
}: {
  clip: LibraryClip;
  /** Opened from the Draft video's own item: only the draft plays here. */
  draft: boolean;
  renders: ClipRenders;
  phone: boolean;
  canEdit: boolean;
  onClose: () => void;
  onDelete: (version: Version) => void;
  onRename: (title: string) => Promise<void>;
}) => {
  const [renaming, setRenaming] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [paused, setPaused] = useState(false);
  const hasEdited = !draft && clip.edited != null;
  // The edited video is what the analysis was for: it plays first.
  const [version, setVersion] = useState<Version>(hasEdited ? "full" : "clip");
  const showing: Version = draft ? "draft" : hasEdited ? version : "clip";
  const video = showing === "clip" ? null : videoOf(clip, showing);
  const src = showing === "clip" ? clipVideoUrl(clip.id) : editedWatchUrl(clip.id, showing, video?.renderedAt ?? "");
  const download = showing !== "clip" ? { href: editedDownloadUrl(clip, showing), name: editedFileName(clip, showing) } : { href: clipDownloadUrl(clip), name: clipFileName(clip) };
  // The edited video's own shape (a social ratio is portrait or square): the player box takes it.
  const shape = video?.format ?? null;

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
          // A re-rendered edited video is a new file behind the same address: a new element loads it from the start (its address carries the render time).
          key={showing === "clip" ? "clip" : `${showing}-${video?.renderedAt ?? ""}`}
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
        {showing !== "clip" ? <RenderNotice clip={clip} resolution={showing} renders={renders} onGone={() => toggleRef.current?.focus({ preventScroll: true })} /> : null}
        <div className="clip-player-bar">
          <div className="clip-player-text">
            {renaming ? (
              <TitleEditor
                clip={clip}
                className="clip-player-rename"
                onSave={async (title) => {
                  await onRename(title);
                  setRenaming(false);
                  requestAnimationFrame(() => renameButton.current?.focus({ preventScroll: true }));
                }}
                onCancel={() => {
                  setRenaming(false);
                  requestAnimationFrame(() => renameButton.current?.focus({ preventScroll: true }));
                }}
              />
            ) : (
              <h2 id="clip-player-title">
                {clipTitle(clip)}
                <button ref={renameButton} className="clip-title-rename" aria-label={`Rename ${clipTitle(clip)}`} title="Rename" onClick={() => setRenaming(true)}>
                  <Icon name="rename" size={16} />
                </button>
              </h2>
            )}
            <p>
              {showing !== "clip" && video !== null
                ? [
                    contextOf(clip),
                    showing === "draft" ? "Draft video" : "Edited video",
                    video.format !== null ? `${editedRatio(clip, showing) ?? "Original"} · ${video.format.width}x${video.format.height}` : null,
                    formatBytes(video.sizeBytes),
                    video.stale ? "out of date" : null,
                  ]
                    .filter((part): part is string => part !== null && part !== "")
                    .join(" · ")
                : [contextOf(clip), `${lengthOf(clip)}`, detailsOf(clip)].filter((part) => part !== "").join(" · ")}
            </p>
          </div>
          <div className="clip-player-actions">
            {hasEdited ? (
              <span className="clip-version" role="group" aria-label="Version">
                <button type="button" aria-pressed={showing === "full"} className={showing === "full" ? "is-on" : ""} onClick={() => setVersion("full")}>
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
            {showing !== "clip" && video?.notes === true ? (
              <>
                <a className="button-tinted" href={download.href} download={download.name} title={`Save the ${VIDEO_NAME[showing]} to this device`}>
                  <Icon name="download" size={16} />
                  Video
                </a>
                <a
                  className="button-tinted"
                  href={editedNotesZipUrl(clip, showing)}
                  download={editedFileName(clip, showing).replace(/\.mp4$/, ".zip")}
                  title={`Save the ${VIDEO_NAME[showing]} with its notes (what was drawn, noted and directed) as one zip`}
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
              {showing === "full" ? "Delete edited" : showing === "draft" ? "Delete draft" : "Delete"}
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
        <h2 id="clip-confirm-title">{target === "clip" ? "Delete this clip?" : `Delete the ${VIDEO_NAME[target]}?`}</h2>
        <p id="clip-confirm-body">
          {target !== "clip"
            ? `${clipTitle(clip)} · ${whenOf(clip)}. The ${VIDEO_NAME[target]} is removed from the home server; the clip and its clip edit stay, so it can be rendered again.`
            : `${clipTitle(clip)} · ${lengthOf(clip)} · ${whenOf(clip)}. The video, its description, its clip edit, its edited video and its draft are removed from the home server. This cannot be undone.`}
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

/** A clip with its saved title (null or undefined: none). */
const withTitleOf = (clip: LibraryClip, title: string | null | undefined): LibraryClip => {
  const { title: _old, ...rest } = clip;
  void _old;
  return title == null ? rest : { ...rest, title };
};

/**
 * The inline title field (ticket scl-7rb.23): Enter or Save stores it,
 * Escape or Cancel leaves it as it was, an empty field clears the title (the
 * clip shows its match again). The id and the files never change.
 */
const TitleEditor = ({
  clip,
  className,
  tile = null,
  onSave,
  onCancel,
}: {
  clip: LibraryClip;
  className: string;
  /** The card's play tile, kept in place while the title is edited. */
  tile?: ReactNode;
  onSave: (title: string) => Promise<void>;
  onCancel: () => void;
}) => {
  const [value, setValue] = useState(clip.title ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(value);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not rename the clip.");
      setBusy(false);
    }
  };
  return (
    <form className={className} onSubmit={(event) => void submit(event)}>
      {tile}
      <input
        ref={input}
        className="clip-rename-input"
        type="text"
        value={value}
        maxLength={CLIP_TITLE_MAX}
        placeholder={matchLine(clip) || "Title"}
        aria-label="Clip title"
        aria-invalid={error !== null}
        disabled={busy}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (isBackKey(event.nativeEvent)) {
            // The field's own Escape / Back: it must not also close the dialog around it.
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          }
        }}
      />
      <button type="submit" className="clip-action" aria-label="Save title" title="Save title" disabled={busy}>
        <Icon name="check" size={20} />
      </button>
      <button type="button" className="clip-action" aria-label="Cancel renaming" title="Cancel" onClick={onCancel} disabled={busy}>
        <Icon name="close" size={16} />
      </button>
      {error !== null ? (
        <span className="clip-rename-error" role="alert">
          {error}
        </span>
      ) : null}
    </form>
  );
};
