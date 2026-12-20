import type { ClipEdit } from "../../shared/clip-edit";
import type { PitchCalibration, PitchCamera } from "../../shared/clip-pitch";
import { calibrationFromCamera, cameraFromCalibration, startingCamera } from "../../shared/clip-pitch-camera";
import { calibrationOf, stampCalibration, withCalibration } from "./editState";

/**
 * The editor's side of the pitch calibration (ticket scl-45d.5): every
 * gesture and control works on the calibration's camera
 * (shared/clip-pitch-camera.ts) and stores the result back as the four
 * points every consumer reads, stamped with the moment on screen.
 */

/** The calibration tool's state beside the document: whether pins are being placed, and which marking points are pinned (indexes into PIN_POINTS). */
export type CalibrationUi = { pinMode: boolean; pins: number[] };
export const NO_CALIBRATION_UI: CalibrationUi = { pinMode: false, pins: [] };

/** Above this gap (picture heights, ~14 px at 720 lines) an older calibration is not a camera at all: re-aligning starts from a starting view. */
const MAX_FIT_GAP = 0.02;

export type CalibrationCamera = {
  camera: PitchCamera;
  /** "camera": lined up with this tool; "fitted": an older four-point calibration, its camera recovered; "unfit": no camera matches it. */
  source: "camera" | "fitted" | "unfit";
  /** How far the recovered camera's pitch lies from the calibration's own, in pixels of a 720-line picture. */
  gapPx: number;
};

/** The camera to continue from for a calibration on a picture `aspect` wide. */
export const calibrationCamera = (calibration: PitchCalibration, aspect: number): CalibrationCamera => {
  const fit = cameraFromCalibration(calibration, aspect);
  if (fit === null || fit.gap > MAX_FIT_GAP) {
    return { camera: startingCamera("centre-circle", aspect), source: "unfit", gapPx: fit === null ? Infinity : fit.gap * 720 };
  }
  return { camera: fit.camera, source: fit.stored ? "camera" : "fitted", gapPx: fit.gap * 720 };
};

/**
 * The document with calibration `ref` lined up by `camera`, stamped with
 * source time `now` (the frame it was lined up on); null when the camera
 * sees too little of the pitch to store - the gesture then stays where it was.
 */
export const withCamera = (doc: ClipEdit, ref: number, camera: PitchCamera, now: number): ClipEdit | null => {
  const current = calibrationOf(doc, ref);
  if (current === undefined) return null;
  const next = calibrationFromCamera(camera, current.at);
  if (next === null) return null;
  return withCalibration(doc, ref, stampCalibration(doc, ref, next, now));
};
