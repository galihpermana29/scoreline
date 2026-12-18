import { useEffect, useState } from "react";
import { recorderAvailable } from "../api/source-sites";

/**
 * Whether this deployment keeps a Clip library (the self-hosted adapter
 * only). The Clips entries in the sidebar and tab bar follow it, so a
 * deployment without the recorder never offers a screen that cannot load.
 */
export const useRecorder = (): boolean => {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void recorderAvailable().then((available) => {
      if (!cancelled) setOn(available);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return on;
};
