/**
 * The editor stage's view zoom (ticket scl-7rb.21): how far the picture is
 * enlarged on screen and which part shows. A view only - never saved, never
 * rendered. `k` is the enlargement, (x, y) the unzoomed stage pixel at the
 * stage's top-left corner.
 */
export type ViewZoom = { k: number; x: number; y: number };

export const FIT_VIEW: ViewZoom = { k: 1, x: 0, y: 0 };
export const MAX_VIEW_ZOOM = 16;

/** The view held inside the stage (no blank beyond the picture's edges). */
export const clampView = (view: ViewZoom, size: { width: number; height: number }): ViewZoom => {
  const k = Math.min(MAX_VIEW_ZOOM, Math.max(1, view.k));
  const x = Math.min(size.width - size.width / k, Math.max(0, view.x));
  const y = Math.min(size.height - size.height / k, Math.max(0, view.y));
  return k === view.k && x === view.x && y === view.y ? view : { k, x, y };
};

/** Zoomed to `k` keeping the unzoomed stage point `anchor` under the same screen spot. */
export const zoomViewAt = (view: ViewZoom, k: number, anchor: [number, number], size: { width: number; height: number }): ViewZoom => {
  const next = Math.min(MAX_VIEW_ZOOM, Math.max(1, k));
  // The anchor's screen offset stays put: (anchor - x) * k = (anchor - x') * k'.
  const x = anchor[0] - ((anchor[0] - view.x) * view.k) / next;
  const y = anchor[1] - ((anchor[1] - view.y) * view.k) / next;
  return clampView({ k: next, x, y }, size);
};
