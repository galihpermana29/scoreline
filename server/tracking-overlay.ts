/**
 * A source frame with its tracking drawn on it (ticket scl-99s.3): every
 * tracked person's box in their team colour with their track id above it,
 * and the ball. It is how the director agent (and a person debugging the
 * tracking) ties a figure in the picture to a track id:
 * `GET /api/clips/<id>/frame?t=<s>&tracks=1`.
 *
 * Drawn with resvg over the frame's own PNG, at the analysis frame nearest
 * to `t` (the tracking samples 25 frames a second, the clip may run at 30).
 */

import { Resvg } from "@resvg/resvg-js";
import { CLIP_FONT_FAMILY } from "../shared/clip-scene.js";
import type { ClipTracking, TrackRole } from "../shared/clip-tracking.js";

/** Box colours per role: the 3D scene's default team colours, so the two views read alike. */
const ROLE_COLOURS: Record<TrackRole, string> = {
  "team-a": "#f5c518",
  "team-b": "#7cc7ff",
  referee: "#b8b8b8",
  keeper: "#ff8a3d",
  unknown: "#ffffff",
};

const ROLE_SHORT: Record<TrackRole, string> = { "team-a": "A", "team-b": "B", referee: "REF", keeper: "GK", unknown: "?" };

/** Width and height of a PNG from its IHDR chunk. */
const pngSize = (png: Buffer): { width: number; height: number } => {
  if (png.byteLength < 24 || png.readUInt32BE(12) !== 0x49484452) throw new Error("The frame is not a PNG.");
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
};

const escapeXml = (text: string): string => text.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * The frame `png` (any width) with the tracking's people and ball at source
 * time `t` drawn on it. Frames outside the tracked stretches come back with
 * a note instead of boxes.
 */
export const drawTrackingOverlay = (png: Buffer, tracking: ClipTracking, t: number, fontFile: string): Buffer => {
  const { width, height } = pngSize(png);
  const f = Math.round(t * tracking.analysis.fps);
  const scale = height / 720;
  const stroke = Math.max(1.5, 2 * scale);
  const size = Math.max(11, Math.round(15 * scale));
  const parts: string[] = [];
  let drawn = 0;
  for (const track of tracking.tracks) {
    if (f < track.firstFrame || f > track.lastFrame) continue;
    const sample = track.samples.find((candidate) => candidate.f === f);
    if (sample === undefined) continue;
    drawn += 1;
    const [x1, y1, x2, y2] = sample.box;
    const colour = ROLE_COLOURS[track.role];
    const x = x1 * width;
    const y = y1 * height;
    const label = `${track.id} ${ROLE_SHORT[track.role]}`;
    const labelWidth = label.length * size * 0.62 + 8 * scale;
    parts.push(
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${((x2 - x1) * width).toFixed(1)}" height="${((y2 - y1) * height).toFixed(1)}" fill="none" stroke="${colour}" stroke-width="${stroke}"${sample.predicted ? ' stroke-dasharray="4 3"' : ""}/>`,
      `<rect x="${x.toFixed(1)}" y="${(y - size - 4 * scale).toFixed(1)}" width="${labelWidth.toFixed(1)}" height="${(size + 4 * scale).toFixed(1)}" fill="${colour}"/>`,
      `<text x="${(x + 4 * scale).toFixed(1)}" y="${(y - 4 * scale).toFixed(1)}" font-size="${size}" fill="#000">${escapeXml(label)}</text>`,
    );
  }
  const ball = tracking.ball.samples.find((sample) => sample.f === f);
  if (ball !== undefined) {
    const cx = ball.image[0] * width;
    const cy = ball.image[1] * height;
    const r = Math.max(6, 9 * scale);
    parts.push(
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="none" stroke="#ff2d55" stroke-width="${stroke * 1.4}"${ball.source === "interpolated" ? ' stroke-dasharray="3 3"' : ""}/>`,
      `<text x="${(cx + r + 3).toFixed(1)}" y="${(cy + size * 0.35).toFixed(1)}" font-size="${size}" fill="#ff2d55">ball</text>`,
    );
  }
  const caption = drawn === 0 ? `t ${t.toFixed(2)} s · not tracked here` : `t ${t.toFixed(2)} s · analysis frame ${f} · ${drawn} people`;
  parts.push(
    `<rect x="0" y="${height - size - 10 * scale}" width="${(caption.length * size * 0.6 + 16 * scale).toFixed(1)}" height="${size + 10 * scale}" fill="#000" fill-opacity="0.7"/>`,
    `<text x="${8 * scale}" y="${height - 6 * scale}" font-size="${size}" fill="#fff">${escapeXml(caption)}</text>`,
  );
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${CLIP_FONT_FAMILY}">` +
    `<image width="${width}" height="${height}" xlink:href="data:image/png;base64,${png.toString("base64")}"/>` +
    parts.join("") +
    "</svg>";
  return new Resvg(svg, {
    font: { fontFiles: [fontFile], loadSystemFonts: false, defaultFontFamily: CLIP_FONT_FAMILY },
    fitTo: { mode: "original" },
  })
    .render()
    .asPng();
};
