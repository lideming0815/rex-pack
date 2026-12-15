// Files rex-pack keeps in a job directory; screen.txt is staged outside the worker's writable job folder.
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { briefTask, headline } from "./protocol/brief.ts";
import { type Rex, raceRead } from "./rex.ts";
import { sanitizeText } from "./secrets.ts";
import type { Job } from "./store.ts";
import { singleLine, truncateWidth } from "./ui/format.ts";

type JobDir = Pick<Job, "job_dir">;
type RoundFiles = Pick<Job, "job_dir" | "command_id">;
type Deadline = { deadline?: number; signal?: AbortSignal };
export const resultPath = (job: JobDir) => join(job.job_dir, "result.md");
const keptPath = (job: RoundFiles) => join(job.job_dir, `round-${job.command_id}.md`);
export const reportPath = (job: RoundFiles) => (existsSync(keptPath(job)) ? keptPath(job) : resultPath(job));
export const briefPath = (job: JobDir) => join(job.job_dir, "brief.md");
export const instructionPath = (job: JobDir, n: number) => join(job.job_dir, `instruction-${n}.md`);
export const screenPath = (job: JobDir) => join(job.job_dir, "screen.txt");

/** What Rex calls the worker's pane: its --label, else the first line of its task and who does it. */
export function paneName(job: Pick<Job, "id" | "label" | "job_dir" | "worker_name" | "provider">): string {
  if (job.label !== job.id || !existsSync(briefPath(job))) return job.label;
  const { line } = headline(briefTask(readFileSync(briefPath(job), "utf8")).task);
  const task = truncateWidth(singleLine(sanitizeText(line)), 60);
  return task ? `${task} · ${job.worker_name ?? job.provider}` : job.label;
}

/** How a worker should ask its requester. Only the structured transport can bring an answer back mid-turn. */
export const questionRule = (job: Pick<Job, "transport">): string =>
  job.transport === "host"
    ? `- If you need a decision only the requesting agent can make, ask with your built-in question tool while
  you work. If you have none, put the question in the report.`
    : "- If you need a decision only the requesting agent can make, put the question in the report.";

const REPLY_REPORT = `Your last reply goes back to the requesting agent word for word, and nothing else you write does. Make it
your complete final report, also if you cannot finish: the answer or summary of what you did, what you
checked and how it came out, and anything left unresolved. rex-pack saves it; you need no report file. If
background work wakes you after that reply, your next reply replaces it, so make it complete again.`;

const fileReport = (
  job: JobDir,
) => `When you are finished, or if you cannot finish, write your complete final report as Markdown to
this exact absolute path:

    ${resultPath(job)}

Put everything the requesting agent needs in that file: the answer or summary of what you did,
files you changed, commands you ran and their outcomes, and anything left unresolved. The file
is the only thing returned to the requester; your terminal screen is not. Start the report with
a line \`Model: <your exact model ID>\` (the model you are actually running on).`;

/** "reply": rex-pack saves the last reply. "file": this pane's replies can't be read, so the worker writes one. */
export const reportRule = (job: JobDir, report: "reply" | "file"): string =>
  report === "reply" ? REPLY_REPORT : fileReport(job);

// The prompt for a long one ends in its own file's name: `send` looks for that end, and earlier prompts still show.
export function saveInstruction(job: JobDir, text: string): { path: string; prompt: string } {
  let n = 1;
  while (existsSync(instructionPath(job, n))) n++;
  const path = instructionPath(job, n);
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, text);
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  } finally {
    closeSync(fd);
  }
  const asked = text.trim();
  const typed = asked.startsWith("/") || (asked.length <= 400 && !/[\r\n]/.test(asked));
  return { path, prompt: typed ? text : `Read this file and do what it says: ${path}` };
}

/** Rename the last turn's report to the next free result-N.md, so it can't pass for the next one. Returns the undo. */
export function setAsideReport(job: RoundFiles): () => void {
  const report = reportPath(job);
  if (!existsSync(report)) return () => undefined;
  let n = 1;
  while (existsSync(join(job.job_dir, `result-${n}.md`))) n++;
  const aside = join(job.job_dir, `result-${n}.md`);
  // What came after a kept report is not one, as when Pi's extension sets a reply aside.
  if (report === keptPath(job) && existsSync(resultPath(job)))
    renameSync(resultPath(job), join(job.job_dir, "interim.md"));
  renameSync(report, aside);
  return () => (existsSync(report) ? undefined : renameSync(aside, report));
}

/** For `reportPath`: a person may go on in the pane of a finished round, and Pi saves the reply to that as well. */
export function keepReport(job: RoundFiles): boolean {
  try {
    copyFileSync(resultPath(job), keptPath(job), constants.COPYFILE_EXCL);
    return true;
  } catch {
    return false;
  }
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
