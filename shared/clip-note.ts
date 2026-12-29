/**
 * A drawing's note on screen (ticket scl-7rb.13): the label stuck to a shape
 * when its `noteOnScreen` is on. The footage overlay (shared/clip-scene.ts)
 * and the 3D overlay (src/scene3d/view.ts) both lay it out here, so the chip
 * wraps and sits the same way on the footage and on the 3D grass:
 *
 * - the words wrap to at most NOTE_MAX_WIDTH (720-high pixels) per line and
 *   NOTE_MAX_LINES lines, the last line ending in an ellipsis when cut;
 * - a person's dragged position (`center`, normalized `noteAt` in the clip
 *   edit) pins the chip's centre there, clamped inside the frame;
 * - otherwise the chip sits beside the shape's anchor (an arrow's tip, a
 *   line's end, an area's edge or middle), joined to it by a short leader,
 *   trying below right, below left, above right, above left, then the sides
 *   (then the same six a longer leader away), and takes the first place that
 *   stays inside the frame, keeps clear of the shape's end points and of the
 *   labels and notes already on screen;
 * - when no place is clear the places are pulled inside the frame and the
 *   one covering the least label is taken, never over the shape's end points
 *   if any place avoids them.
 *
 * Pure data and pure functions only: imported by the app and the server.
 */

/** The longest note a drawing may carry, in characters. */
export const MAX_NOTE = 1000;

/** The note's text size, line width and line count, in pixels of a 720-high picture. */
export const NOTE_SIZE = 16;
export const NOTE_MAX_WIDTH = 260;
export const NOTE_MAX_LINES = 4;

export type NoteBox = { x: number; y: number; w: number; h: number };
export type NotePoint = [number, number];

/** The words a drawing shows on screen: its trimmed note when `noteOnScreen` is on, else null. */
export const shownNote = (item: { note?: string; noteOnScreen?: boolean }): string | null => {
  if (item.noteOnScreen !== true) return null;
  const note = (item.note ?? "").trim();
  return note === "" ? null : note;
};

/**
 * The note's lines: the words wrapped to `maxWidth` with `measure` (the
 * width of a string in the same units), a word longer than a line cut by
 * characters, at most `maxLines` lines with an ellipsis on the last when the
 * words go on. Line breaks the person typed are kept.
 */
export const wrapNote = (text: string, maxWidth: number, measure: (text: string) => number, maxLines = NOTE_MAX_LINES): string[] => {
  const lines: string[] = [];
  let cut = false;
  const push = (line: string): boolean => {
    if (lines.length >= maxLines) {
      cut = true;
      return false;
    }
    lines.push(line);
    return true;
  };
  outer: for (const paragraph of text.split("\n")) {
    const words = paragraph.trim().split(/\s+/).filter((word) => word !== "");
    let line = "";
    for (let word of words) {
      while (measure(word) > maxWidth && word.length > 1) {
        // A word wider than a line: as many characters as fit, the rest on the next line.
        if (line !== "") {
          if (!push(line)) break outer;
          line = "";
        }
        let end = word.length - 1;
        while (end > 1 && measure(word.slice(0, end)) > maxWidth) end -= 1;
        if (!push(word.slice(0, end))) break outer;
        word = word.slice(end);
      }
      const joined = line === "" ? word : `${line} ${word}`;
      if (line !== "" && measure(joined) > maxWidth) {
        if (!push(line)) break outer;
        line = word;
      } else line = joined;
    }
    if (line !== "" && !push(line)) break;
  }
  if (cut && lines.length > 0) {
    let last = `${lines[lines.length - 1]!}…`;
    while (measure(last) > maxWidth && last.length > 2) last = `${last.slice(0, -2).trimEnd()}…`;
    lines[lines.length - 1] = last;
  }
  return lines;
};

const contains = (box: NoteBox, [x, y]: NotePoint, pad: number): boolean =>
  x >= box.x - pad && x <= box.x + box.w + pad && y >= box.y - pad && y <= box.y + box.h + pad;

const intersects = (a: NoteBox, b: NoteBox): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * Where the note chip goes: a box of `size` beside `anchor`, inside the
 * frame `frame` (less `margin`), clear of `ends` (the shape's end points)
 * and `avoid` (its label). `gap` is the leader's reach from the anchor.
 * Null when the anchor lies more than `gap` outside the frame: the shape's
 * labelled point is off screen, and a chip pinned to the edge would point
 * at nothing.
 */
export const placeNote = (
  anchor: NotePoint,
  size: { w: number; h: number },
  frame: { width: number; height: number },
  options: { gap: number; margin: number; ends?: readonly NotePoint[]; avoid?: readonly NoteBox[]; center?: NotePoint },
): NoteBox | null => {
  const { w, h } = size;
  const { gap, margin } = options;
  if (anchor[0] < -gap || anchor[1] < -gap || anchor[0] > frame.width + gap || anchor[1] > frame.height + gap) return null;
  if (options.center !== undefined) {
    const x = Math.min(Math.max(options.center[0] - w / 2, margin), Math.max(margin, frame.width - margin - w));
    const y = Math.min(Math.max(options.center[1] - h / 2, margin), Math.max(margin, frame.height - margin - h));
    return { x, y, w, h };
  }
  const ends = [anchor, ...(options.ends ?? [])];
  const avoid = options.avoid ?? [];
  const [ax, ay] = anchor;
  // The six places beside the anchor, then the same six a longer leader away (a crowded spot).
  const ring = (reach: number): NoteBox[] => {
    const side = reach * 0.6;
    return [
      { x: ax + side, y: ay + reach, w, h },
      { x: ax - side - w, y: ay + reach, w, h },
      { x: ax + side, y: ay - reach - h, w, h },
      { x: ax - side - w, y: ay - reach - h, w, h },
      { x: ax + reach, y: ay - h / 2, w, h },
      { x: ax - reach - w, y: ay - h / 2, w, h },
    ];
  };
  const candidates: NoteBox[] = [...ring(gap), ...ring(gap * 2.5)];
  const pad = gap * 0.25;
  const clearOfEnds = (box: NoteBox) => !ends.some((point) => contains(box, point, pad));
  const inside = (box: NoteBox) => box.x >= margin && box.y >= margin && box.x + box.w <= frame.width - margin && box.y + box.h <= frame.height - margin;
  const clearOfLabels = (box: NoteBox) => !avoid.some((other) => intersects(box, other));
  const best = candidates.find((box) => inside(box) && clearOfEnds(box) && clearOfLabels(box));
  if (best !== undefined) return best;
  const pull = (box: NoteBox): NoteBox => ({
    x: Math.min(Math.max(box.x, margin), Math.max(margin, frame.width - margin - w)),
    y: Math.min(Math.max(box.y, margin), Math.max(margin, frame.height - margin - h)),
    w,
    h,
  });
  const pulled = candidates.map(pull);
  const clear = pulled.find((box) => clearOfEnds(box) && clearOfLabels(box));
  if (clear !== undefined) return clear;
  // Nothing clear: off the end points if any place allows, covering as little of the labels as possible.
  const overlap = (box: NoteBox) =>
    avoid.reduce((sum, other) => sum + Math.max(0, Math.min(box.x + box.w, other.x + other.w) - Math.max(box.x, other.x)) * Math.max(0, Math.min(box.y + box.h, other.y + other.h) - Math.max(box.y, other.y)), 0);
  const pool = pulled.some(clearOfEnds) ? pulled.filter(clearOfEnds) : pulled;
  return pool.reduce((best, box) => (overlap(box) < overlap(best) ? box : best), pool[0]!);
};

/** Where the leader leaves the chip: the point of the chip's edge nearest the anchor. */
export const leaderStart = (box: NoteBox, [ax, ay]: NotePoint): NotePoint => [
  Math.min(Math.max(ax, box.x), box.x + box.w),
  Math.min(Math.max(ay, box.y), box.y + box.h),
];

/** The leader's other end: `short` pixels before the anchor, so it never covers an arrow's tip. */
export const leaderEnd = (from: NotePoint, [ax, ay]: NotePoint, short: number): NotePoint => {
  const dx = ax - from[0];
  const dy = ay - from[1];
  const length = Math.hypot(dx, dy);
  if (length <= short) return from;
  return [ax - (dx / length) * short, ay - (dy / length) * short];
};
