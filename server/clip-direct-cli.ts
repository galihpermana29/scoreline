/**
 * `npm run clip:direct -- <clip id> <moment start>`: asks the director agent
 * to write the 3D scene entry of one 3D moment (ticket scl-99s.3), the same
 * run as the editor's "Ask the agent" button. It drives the running
 * self-hosted adapter (`--server <origin>`, default `SCORELINE_SERVER` or
 * http://127.0.0.1:5188), because the agent itself talks to that server:
 * frames, the tracking, saving its entry and checking rendered stills.
 * `<moment start>` is the 3D moment's `from` in source seconds, as in the
 * clip edit; the run tracks the moment first when it has no fresh tracking.
 */

import { isPackageId } from "./clip-library.js";
import type { DirectStatus } from "./clip-direct.js";

type Moment = { kind: string; from: number; to: number };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const main = async (): Promise<number> => {
  const args = process.argv.slice(2);
  const serverAt = args.indexOf("--server");
  const origin = (serverAt >= 0 ? args[serverAt + 1] : process.env["SCORELINE_SERVER"])?.trim().replace(/\/$/, "") || "http://127.0.0.1:5188";
  if (serverAt >= 0) args.splice(serverAt, 2);
  const id = args[0] ?? "";
  const start = Number.parseFloat(args[1] ?? "");
  if (!isPackageId(id) || !Number.isFinite(start)) {
    console.error("usage: npm run clip:direct -- <clip id> <moment start in source seconds> [--server http://127.0.0.1:5188]");
    return 2;
  }
  const api = (path: string) => `${origin}/api/clips/${id}${path}`;
  const editResponse = await fetch(api("/edit")).catch((error: unknown) => {
    throw new Error(`The adapter at ${origin} does not answer (${error instanceof Error ? error.message : String(error)}); start it first (npm run start:selfhost).`);
  });
  if (!editResponse.ok) {
    console.error(`No clip ${id} on ${origin} (${editResponse.status}).`);
    return 1;
  }
  const edit = (await editResponse.json()) as { time: Moment[] };
  const moments = edit.time.filter((effect) => effect.kind === "3d");
  const moment = moments.find((effect) => Math.abs(effect.from - start) < 0.05);
  if (moment === undefined) {
    console.error(`Clip ${id} has no 3D moment starting at ${start} s. Its 3D moments: ${moments.map((effect) => `${effect.from}-${effect.to}`).join(", ") || "none"}.`);
    return 1;
  }
  const posted = await fetch(api("/direct"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: moment.from, to: moment.to }) });
  const answer = (await posted.json().catch(() => ({}))) as { message?: string };
  if (posted.status !== 202) {
    console.error(`Could not start: ${answer.message ?? posted.status}`);
    return posted.status === 503 ? 3 : 1;
  }
  console.log(`directing ${id} ${moment.from}-${moment.to} s on ${origin}`);
  let shown = "";
  for (;;) {
    await sleep(2000);
    const status = (await (await fetch(api("/direct"))).json()) as DirectStatus;
    const job = status.job;
    if (job.state === "running") {
      const line = job.phase === "tracking" ? `${job.stage} ${Math.round((job.progress ?? 0) * 100)}%` : `${job.stage} (${job.steps} steps)`;
      if (line !== shown) {
        shown = line;
        process.stdout.write(`\r${line}                    `);
      }
      continue;
    }
    if (job.state === "done") {
      console.log(`\ndone in ${job.seconds} s, ${job.turns ?? "?"} turns, $${job.costUsd?.toFixed(2) ?? "?"}`);
      console.log(`transcript: ${job.workspace}/transcript.jsonl`);
      console.log(`\n${job.summary}`);
      return 0;
    }
    if (job.state === "failed") {
      console.error(`\nfailed: ${job.message}${job.workspace !== null ? `\nworkspace: ${job.workspace}` : ""}`);
      return 1;
    }
    console.error("\nThe run disappeared (the adapter restarted?).");
    return 1;
  }
};

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
