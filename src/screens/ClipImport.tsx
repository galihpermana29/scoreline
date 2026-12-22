import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { formatBytes } from "../api/clips";
import {
  IMPORT_MAX_SECONDS,
  cancelImport,
  createImport,
  importRefusal,
  importStatus,
  readDuration,
  sendFile,
  type ImportStatus,
  type UploadProgress,
} from "../api/imports";
import { Icon } from "../components/icons";
import { isBackKey } from "../lib/tvnav";

/**
 * Import (ticket scl-7rb.23): the dialog that takes one picked or dropped
 * video file from the match info form through the resumable upload to the
 * server's conversion, and the strip of imports the server still holds
 * (paused uploads to resume, conversions running, failures to dismiss).
 */

/** The sports the form offers; the server maps them to the feed's sport ids. */
const SPORTS = ["Football", "Basketball", "Tennis", "Rugby", "American Football", "Ice Hockey", "Baseball", "Cricket", "Volleyball", "Handball", "Badminton", "Motorsport", "Other"];

const minutes = (seconds: number): string => {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

const percent = (value: number): string => `${Math.floor(Math.max(0, Math.min(1, value)) * 100)}%`;

/** What the server is doing with a finished upload, in words. */
const convertingLine = (status: ImportStatus): string =>
  status.state === "queued"
    ? "Waiting for the import before it to finish"
    : status.stage === "copying"
      ? `Copying into the library · ${percent(status.progress)}`
      : status.stage === "converting"
        ? `Converting on the home server · ${percent(status.progress)}`
        : "Reading the video";

type Phase =
  | { kind: "form" }
  | { kind: "uploading"; status: ImportStatus; progress: UploadProgress }
  | { kind: "converting"; status: ImportStatus }
  | { kind: "failed"; message: string };

/**
 * One import: the form (skipped when `resume` is the unfinished upload of
 * this same file), the upload, then the server's conversion. `onDone`
 * receives the new clip's id; `onClose` leaves the dialog (an upload in
 * flight stops and stays resumable, a conversion carries on on the server).
 */
export const ImportDialog = ({
  file,
  resume,
  phone,
  onDone,
  onClose,
}: {
  file: File;
  resume: ImportStatus | null;
  phone: boolean;
  onDone: (clipId: string) => void;
  onClose: () => void;
}) => {
  const [phase, setPhase] = useState<Phase>(
    resume === null ? { kind: "form" } : { kind: "uploading", status: resume, progress: { received: resume.received, size: resume.size, retrying: false } },
  );
  const [duration, setDuration] = useState<number | null | "reading">("reading");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fields, setFields] = useState({ title: "", home: "", away: "", competition: "", sport: "Football", date: "" });
  const abort = useRef<AbortController | null>(null);
  const firstField = useRef<HTMLInputElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let live = true;
    void readDuration(file).then((value) => {
      if (live) setDuration(value);
    });
    return () => {
      live = false;
    };
  }, [file]);

  // Leaving the screen stops the upload; the server keeps it for a resume.
  useEffect(() => () => abort.current?.abort(), []);

  useEffect(() => {
    if (phase.kind === "form") firstField.current?.focus({ preventScroll: true });
    else cancelButton.current?.focus({ preventScroll: true });
  }, [phase.kind]);

  const upload = async (status: ImportStatus) => {
    const controller = new AbortController();
    abort.current = controller;
    setPhase({ kind: "uploading", status, progress: { received: status.received, size: status.size, retrying: false } });
    try {
      const finished = await sendFile(file, status, controller.signal, (progress) =>
        setPhase((current) => (current.kind === "uploading" ? { ...current, progress } : current)),
      );
      if (finished === null) return;
      setPhase({ kind: "converting", status: finished });
    } catch (failure) {
      if (!controller.signal.aborted) setPhase({ kind: "failed", message: failure instanceof Error ? failure.message : String(failure) });
    }
  };

  // Resuming: straight to the upload.
  useEffect(() => {
    if (resume !== null) void upload(resume);
    // Once, for the upload the dialog opened on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The conversion runs on the server: follow it until the clip is in the library.
  const convertingId = phase.kind === "converting" ? phase.status.id : null;
  useEffect(() => {
    if (convertingId === null) return;
    let live = true;
    const tick = async () => {
      const status = await importStatus(convertingId).catch(() => undefined);
      if (!live || status === undefined) return;
      if (status === null) setPhase({ kind: "failed", message: "The import is gone from the server (the server restarted?); import the file again." });
      else if (status.state === "done" && status.clipId !== null) onDone(status.clipId);
      else if (status.state === "failed") setPhase({ kind: "failed", message: status.message ?? "The import failed." });
      else setPhase({ kind: "converting", status });
    };
    const timer = setInterval(() => void tick(), 1000);
    void tick();
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [convertingId, onDone]);

  const tooLong = typeof duration === "number" && duration > IMPORT_MAX_SECONDS + 1;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (tooLong) return;
    const info = {
      title: fields.title.trim() || null,
      home: fields.home.trim() || null,
      away: fields.away.trim() || null,
      competition: fields.competition.trim() || null,
      sport: fields.sport,
      date: fields.date || null,
    };
    if (info.title === null && info.home === null && info.away === null) {
      setError("Give the clip a title, or the teams.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const status = await createImport(file, info);
      void upload(status);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    abort.current?.abort();
    const id = phase.kind === "uploading" || phase.kind === "converting" ? phase.status.id : null;
    if (id !== null) await cancelImport(id).catch(() => undefined);
    onClose();
  };

  // Back: closes the form or a failure; during an upload or conversion it does nothing (Cancel is a button, on purpose).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isBackKey(event) || event.defaultPrevented) return;
      event.preventDefault();
      if (phase.kind === "form" || phase.kind === "failed") onClose();
      else if (phase.kind === "converting") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const set = (key: keyof typeof fields) => (event: { target: { value: string } }) => setFields((current) => ({ ...current, [key]: event.target.value }));

  const fileLine = [
    file.name,
    formatBytes(file.size),
    duration === "reading" ? null : duration === null ? null : minutes(duration),
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");

  return (
    <>
      <motion.div
        className="clips-scrim"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.2 }}
        onClick={phase.kind === "form" || phase.kind === "failed" ? onClose : undefined}
      />
      <motion.div
        className={`clip-import${phone ? " is-sheet" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="clip-import-title"
        initial={phone ? { y: "100%" } : { opacity: 0, y: 12, scale: 0.98 }}
        animate={phone ? { y: 0 } : { opacity: 1, y: 0, scale: 1 }}
        exit={phone ? { y: "100%" } : { opacity: 0 }}
        transition={{ type: "spring", bounce: 0, duration: 0.4 }}
      >
        <h2 id="clip-import-title">{phase.kind === "form" ? "Import a clip" : phase.kind === "failed" ? "Import failed" : "Importing"}</h2>
        <p className="clip-import-file">{fileLine}</p>

        {phase.kind === "form" ? (
          <form className="clip-import-form" onSubmit={(event) => void submit(event)} noValidate>
            <p className="clip-import-hint clip-import-wide">
              Clips of up to {IMPORT_MAX_SECONDS / 60} minutes and 4 GB. Formats the editor cannot use as they are (iPhone HEVC, WebM, MKV, rotated or variable frame rate video) are converted on the home server.
            </p>
            {tooLong ? (
              <p className="gate-error clip-import-wide" role="alert">
                This video is {minutes(duration as number)} long; imports are clips of up to {IMPORT_MAX_SECONDS / 60} minutes. Trim it first.
              </p>
            ) : null}
            <label className="gate-field clip-import-wide">
              <span>Title</span>
              <input ref={firstField} type="text" maxLength={120} placeholder="What happens, e.g. Saka's run in behind" value={fields.title} onChange={set("title")} />
            </label>
            <label className="gate-field">
              <span>Home team</span>
              <input type="text" maxLength={200} value={fields.home} onChange={set("home")} />
            </label>
            <label className="gate-field">
              <span>Away team</span>
              <input type="text" maxLength={200} value={fields.away} onChange={set("away")} />
            </label>
            <label className="gate-field">
              <span>Competition</span>
              <input type="text" maxLength={200} value={fields.competition} onChange={set("competition")} />
            </label>
            <label className="gate-field">
              <span>Sport</span>
              <select value={fields.sport} onChange={set("sport")}>
                {SPORTS.map((sport) => (
                  <option key={sport} value={sport}>
                    {sport}
                  </option>
                ))}
              </select>
            </label>
            <label className="gate-field">
              <span>Match date</span>
              <input type="date" value={fields.date} onChange={set("date")} />
            </label>
            {error !== null ? (
              <p className="gate-error clip-import-wide" role="alert">
                {error}
              </p>
            ) : null}
            <div className="clip-confirm-actions clip-import-wide">
              <button type="button" className="button-tinted" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="button-primary" disabled={busy || tooLong || duration === "reading"}>
                {busy ? "Starting..." : "Import"}
              </button>
            </div>
          </form>
        ) : phase.kind === "failed" ? (
          <>
            <p className="gate-error" role="alert">
              {phase.message}
            </p>
            <div className="clip-confirm-actions">
              <button ref={cancelButton} className="button-tinted" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : (
          <>
            <ImportBar
              value={phase.kind === "uploading" ? phase.progress.received / Math.max(1, phase.progress.size) : phase.status.state === "queued" ? 0 : phase.status.progress}
              indeterminate={phase.kind === "converting" && phase.status.stage !== "copying" && phase.status.stage !== "converting"}
            />
            <p className="clip-import-status" aria-live="polite">
              {phase.kind === "uploading"
                ? phase.progress.retrying
                  ? `Connection lost at ${percent(phase.progress.received / phase.progress.size)} - retrying...`
                  : `Uploading ${percent(phase.progress.received / phase.progress.size)} · ${formatBytes(phase.progress.received)} of ${formatBytes(phase.progress.size)}`
                : convertingLine(phase.status)}
            </p>
            <div className="clip-confirm-actions">
              <button ref={cancelButton} className="button-tinted is-destructive" onClick={() => void cancel()}>
                Cancel import
              </button>
              {phase.kind === "converting" ? (
                <button className="button-tinted" onClick={onClose} title="The conversion carries on on the home server">
                  Close
                </button>
              ) : null}
            </div>
          </>
        )}
      </motion.div>
    </>
  );
};

const ImportBar = ({ value, indeterminate }: { value: number; indeterminate: boolean }) => (
  <div className={`clip-import-bar${indeterminate ? " is-indeterminate" : ""}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={indeterminate ? undefined : Math.round(value * 100)}>
    <span style={indeterminate ? undefined : { transform: `scaleX(${Math.max(0, Math.min(1, value))})` }} />
  </div>
);

/**
 * The imports the server holds that no open dialog is driving: an upload
 * paused by a reload or a lost connection (pick the file again to resume,
 * or discard it), a conversion running, or one that failed.
 */
export const PendingImports = ({
  imports,
  onResume,
  onDiscard,
}: {
  imports: ImportStatus[];
  onResume: (upload: ImportStatus) => void;
  onDiscard: (upload: ImportStatus) => void;
}) => (
  <AnimatePresence initial={false}>
    {imports.length > 0 ? (
      <motion.ul className="clip-imports" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}>
        {imports.map((upload) => (
          <li key={upload.id} className={`clip-import-row${upload.state === "failed" ? " is-failed" : ""}`}>
            <Icon name={upload.state === "failed" ? "close" : "upload"} size={18} />
            <span className="clip-import-row-text">
              <span className="clip-import-row-name">{upload.info.title ?? upload.name}</span>
              <span className="clip-import-row-line">
                {upload.state === "uploading"
                  ? `${upload.name} · paused at ${percent(upload.received / upload.size)} · choose the file again to continue`
                  : upload.state === "failed"
                    ? (upload.message ?? "The import failed.")
                    : `${upload.name} · ${convertingLine(upload)}`}
              </span>
              {upload.state === "queued" || upload.state === "converting" ? (
                <ImportBar value={upload.state === "queued" ? 0 : upload.progress} indeterminate={upload.stage !== "copying" && upload.stage !== "converting"} />
              ) : null}
            </span>
            {upload.state === "uploading" ? (
              <button className="button-tinted" onClick={() => onResume(upload)}>
                Resume
              </button>
            ) : null}
            <button className="button-tinted" onClick={() => onDiscard(upload)}>
              {upload.state === "failed" ? "Dismiss" : upload.state === "uploading" ? "Discard" : "Cancel"}
            </button>
          </li>
        ))}
      </motion.ul>
    ) : null}
  </AnimatePresence>
);

/** The page-wide drop target shown while a file is dragged over the Clips screen. */
export const DropOverlay = ({ visible }: { visible: boolean }) => (
  <AnimatePresence>
    {visible ? (
      <motion.div className="clip-drop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} aria-hidden>
        <span className="clip-drop-card">
          <Icon name="upload" size={28} />
          Drop the video to import it
        </span>
      </motion.div>
    ) : null}
  </AnimatePresence>
);

export { importRefusal };
