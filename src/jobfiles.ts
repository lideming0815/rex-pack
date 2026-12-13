// Files rex-pack keeps in a job directory; screen.txt is staged outside the worker's writable job folder.
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Rex, raceRead } from "./rex.ts";
import type { Job } from "./store.ts";

type JobDir = Pick<Job, "job_dir">;
type Deadline = { deadline?: number; signal?: AbortSignal };
export const resultPath = (job: JobDir) => join(job.job_dir, "result.md");
export const briefPath = (job: JobDir) => join(job.job_dir, "brief.md");
export const screenPath = (job: JobDir) => join(job.job_dir, "screen.txt");

/** How a worker should ask its requester. Only the structured transport can bring an answer back mid-turn. */
export const questionRule = (job: Pick<Job, "transport">): string =>
  job.transport === "host"
    ? `- If you need a decision only the requesting agent can make, ask with your built-in question tool while
  you work. If you have none, put the question in the report.`
    : "- If you need a decision only the requesting agent can make, put the question in the report.";

/** Rename the last turn's report to the next free result-N.md, so it can't pass for the next one. Returns the undo. */
export function setAsideReport(job: JobDir): () => void {
  if (!existsSync(resultPath(job))) return () => undefined;
  let n = 1;
  while (existsSync(join(job.job_dir, `result-${n}.md`))) n++;
  const aside = join(job.job_dir, `result-${n}.md`);
  renameSync(resultPath(job), aside);
  return () => renameSync(aside, resultPath(job));
}

const CAPTURE_MS = 1500;

/** Save the pane's last 400 lines as screen.txt; true only if this call wrote it, within 1.5 s/`deadline`/`signal`. */
export async function saveScreen(rex: Rex, job: JobDir, block: string | null, opts: Deadline = {}): Promise<boolean> {
  if (!block) return false;
  try {
    const deadline = Math.min(Date.now() + CAPTURE_MS, opts.deadline ?? Number.POSITIVE_INFINITY);
    const capture = (stop: AbortSignal) =>
      rex.screen(block, { area: "scrollback", signal: stop, timeoutMs: Math.max(1, deadline - Date.now()) });
    const read = await raceRead(capture, { deadline, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (read === null) return false;
    const staging = mkdtempSync(join(dirname(job.job_dir), ".screen-"));
    try {
      const file = join(staging, "screen.txt");
      writeFileSync(file, read.value.split("\n").slice(-400).join("\n"), { flag: "wx", mode: 0o600 });
      renameSync(file, screenPath(job));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    return true;
  } catch {
    return false;
  }
}
