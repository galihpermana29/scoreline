/**
 * The 3D frames of an edited video (ticket scl-99s.2): headless Chromium
 * (playwright-core) drives this server's own `/scene3d.html`
 * (src/scene3d/render-page.ts), hands it the clip edit, the 3D scene and
 * each 3D moment's tracking slice, then asks for one output frame at a
 * time. The page draws with three.js through SwiftShader (the CPU WebGL
 * every machine has, the home server included) so a frame is the same
 * bytes on every run.
 *
 * The browser: `SCORELINE_CHROMIUM` (an executable path) when set,
 * otherwise the newest Chromium playwright has cached on this machine
 * (`PLAYWRIGHT_BROWSERS_PATH`, `~/Library/Caches/ms-playwright`,
 * `~/.cache/ms-playwright`), headless shell first. One browser per render,
 * closed when the render ends.
 */

import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import type { ClipEdit } from "../shared/clip-edit.js";
import type { Scene3d } from "../shared/clip-scene3d.js";
import type { GrassLook } from "../shared/clip-grass.js";
import type { ClipTracking, TimeRange } from "../shared/clip-tracking.js";
import type { PictureWindow } from "../shared/clip-camera3d.js";

export type ScenePageArgs = {
  /** The footage: its size, rate and inset label. */
  look: { width: number; height: number; fps: number; insetLabel: string };
  /** The edited video's frame size when a cropped format makes it differ from the footage's (ticket scl-7rb.21). */
  output?: { width: number; height: number };
  edit: ClipEdit;
  scene: Scene3d | null;
  /** `frame`: the moment's crop frame at its ends, as windows of the footage's picture (shared/clip-format.ts momentFrame). */
  /** The stretches with a measured pitch camera: the page builds the same timeline from them. */
  cameras: TimeRange[];
  slices: { from: number; to: number; tracking: ClipTracking | null; grass: GrassLook | null; frame?: { in: PictureWindow; out: PictureWindow } | null }[];
};

export type SceneFrame = { pixels: Buffer; alpha: number; hud: number; inset: boolean; source: number };

const EXECUTABLES = [
  ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"],
  ["chrome-headless-shell-mac-x64", "chrome-headless-shell"],
  ["chrome-headless-shell-linux64", "chrome-headless-shell"],
  ["chrome-headless-shell-linux-arm64", "chrome-headless-shell"],
  ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
  ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
  ["chrome-linux64", "chrome"],
  ["chrome-linux", "chrome"],
];

/** The Chromium to drive: the configured path, else the newest one playwright cached here; null when there is none. */
export const findChromium = async (configured: string | null): Promise<string | null> => {
  if (configured !== null) return existsSync(configured) ? configured : null;
  const roots = [process.env["PLAYWRIGHT_BROWSERS_PATH"], join(homedir(), "Library", "Caches", "ms-playwright"), join(homedir(), ".cache", "ms-playwright")].filter(
    (root): root is string => root !== undefined && root.trim() !== "",
  );
  for (const prefix of ["chromium_headless_shell-", "chromium-"]) {
    for (const root of roots) {
      const names = await readdir(root).catch(() => [] as string[]);
      const builds = names
        .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
        .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
      for (const build of builds) {
        for (const parts of EXECUTABLES) {
          const file = join(root, build, ...parts);
          if (existsSync(file)) return file;
        }
      }
    }
  }
  return null;
};

/** What `/scene3d.html` puts on its window (src/scene3d/render-page.ts). */
type PageApi = {
  open: (args: unknown) => Promise<{ ok: true; duration: number }>;
  frame: (output: number) => { pixels: string; alpha: number; hud: number; inset: boolean; source: number } | null;
};
type PageGlobal = { scoreline3d?: PageApi };

export type ScenePage = { frame: (output: number) => Promise<SceneFrame | null>; close: () => Promise<void> };

/** Launches Chromium, opens the scene page and loads the documents into it. */
export const openScenePage = async (pageUrl: string, chromiumPath: string | null, args: ScenePageArgs): Promise<ScenePage> => {
  const executablePath = await findChromium(chromiumPath);
  if (executablePath === null) {
    throw new Error(
      chromiumPath !== null
        ? `3D moments need Chromium, and SCORELINE_CHROMIUM (${chromiumPath}) does not exist.`
        : "3D moments need Chromium: install one with `npx playwright-core install chromium-headless-shell` or set SCORELINE_CHROMIUM to its executable.",
    );
  }
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({
      executablePath,
      headless: true,
      // SwiftShader: the same CPU WebGL on every machine, so the same frame bytes on every run.
      args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--disable-gpu-rasterization", "--force-color-profile=srgb"],
    });
    const page: Page = await browser.newPage({ viewport: args.output ?? { width: args.look.width, height: args.look.height }, deviceScaleFactor: 1 });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(pageUrl, { waitUntil: "load", timeout: 30_000 });
    await page.waitForFunction(() => (globalThis as PageGlobal).scoreline3d !== undefined, undefined, { timeout: 30_000 }).catch(() => {
      throw new Error(`The 3D page did not start${errors.length > 0 ? `: ${errors.join("; ")}` : " (is the client build in dist/?)"}.`);
    });
    await page.evaluate((value) => (globalThis as PageGlobal).scoreline3d!.open(value), args as unknown as Record<string, unknown>);
    const opened = browser;
    return {
      frame: async (output) => {
        const answer = await page.evaluate((t) => (globalThis as PageGlobal).scoreline3d!.frame(t), output);
        if (answer === null) return null;
        return { pixels: Buffer.from(answer.pixels, "base64"), alpha: answer.alpha, hud: answer.hud, inset: answer.inset, source: answer.source };
      },
      close: () => opened.close().catch(() => undefined),
    };
  } catch (error) {
    await browser?.close().catch(() => undefined);
    throw error;
  }
};
