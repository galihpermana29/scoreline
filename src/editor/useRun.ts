import { useCallback, useEffect, useRef, useState } from "react";
import type { ClipRun } from "../../shared/clip-run";
import { fetchRun } from "../api/run";

const POLL_MS = 1000;
/** A run started in another tab shows without a press here. */
const IDLE_POLL_MS = 5000;

export type RunView = {
  /** The clip's run, or its last ended one; null when there is none. */
  run: ClipRun | null;
  /** Takes an answer the server gave to Start or Stop. */
  take: (run: ClipRun | null) => void;
};

/** What of a run changed the clip's documents: which run, and how many of its steps are over. */
const landedIn = (run: ClipRun | null): string => (run === null ? "" : `${run.id}:${run.steps.filter((step) => step.state === "done").length}:${run.state}`);

/** Follows the clip's run on the server. `onLanded`: a step finished, so the tracking, the 3D scene or a video is new. */
export const useRun = (clipId: string, onLanded: () => void): RunView => {
  const [run, setRun] = useState<ClipRun | null>(null);
  const landed = useRef<string | null>(null);
  const asked = useRef(0);
  const applied = useRef(0);
  const apply = useCallback(
    (next: ClipRun | null) => {
      setRun(next);
      const now = landedIn(next);
      // The first answer only says where things stand: the editor just loaded everything.
      if (landed.current !== null && landed.current !== now) onLanded();
      landed.current = now;
    },
    [onLanded],
  );
  const take = useCallback(
    (next: ClipRun | null) => {
      // Any poll asked before this answer is older than it.
      applied.current = asked.current;
      apply(next);
    },
    [apply],
  );
  const going = run?.state === "running";
  useEffect(() => {
    let gone = false;
    const poll = () => {
      const mine = ++asked.current;
      fetchRun(clipId).then(
        (next) => {
          if (gone || mine <= applied.current) return;
          applied.current = mine;
          apply(next);
        },
        () => undefined,
      );
    };
    poll();
    const timer = window.setInterval(
      () => {
        if (going || document.visibilityState === "visible") poll();
      },
      going ? POLL_MS : IDLE_POLL_MS,
    );
    window.addEventListener("focus", poll);
    return () => {
      gone = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", poll);
    };
  }, [clipId, going, apply]);
  return { run, take };
};
