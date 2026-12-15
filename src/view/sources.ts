// What the panel reads from disk about a session's jobs: their task, state, reports, transcript and shared material.
import * as fs from "node:fs";
import { join, relative, resolve } from "node:path";
import { readEvents } from "../host/eventlog.ts";
import * as pane from "../host/render.ts";
import { hostDirectory, hostLiveness, readTurnInput, snapshotPath, viewSources } from "../host/state.ts";
import { briefPath, instructionPath, reportPath, screenPath } from "../jobfiles.ts";
import { briefTask, headline, reportHeadline } from "../protocol/brief.ts";
import { Approvals } from "../protocol/common.ts";
import type { LogEvent, PendingRequest } from "../protocol/host.ts";
import { asksSecret } from "../protocol/session.ts";
import type { Job } from "../store.ts";
import { inside } from "../sys/fs.ts";
import { canReopen } from "../transport.ts";
import {
  acceptedFields,
  chainState,
  endOf,
  observedEndStatus,
  requestsFrom,
  segmentAt,
} from "../transports/host-channel.ts";
import { singleLine, stripTerminalEscapes } from "../ui/format.ts";
import type { Mine } from "./mine.ts";
import type { JobFacts, Material } from "./model.ts";

/** A Rex session and the blocks now open in it. */
export interface Scope {
  session: string;
  blocks: ReadonlySet<string>;
  /** The agent session the panel was opened from; null with the reason when it is not known. */
  mine?: Mine | null;
  unknown?: string | null;
}

const read = (path: string): string | null => {
  try {
    return fs.readFileSync(path, "utf8");
  } catch {
    return null;
  }
};
const hostDirOf = (stateDir: string, job: Job): string | null =>
  job.transport === "host" ? hostDirectory(stateDir, job.id) : null;

function asked(request: PendingRequest | undefined): string | null {
  if (!request) return null;
  const question = request.questions?.[0]?.text;
  return singleLine(question ? `提问：${question}` : `权限请求：${request.command ?? request.title}`);
}

const UNSETTLED = new Set<Job["status"]>(["launching", "running", "blocked", "waiting"]);
/**
 * INVARIANT: reads only. The row as its log has it now, for what no `wait` has written back yet: a newer turn of
 * the same chain, a blocking request, a usage-limit wait, or an end. `hostDead` is asked only when it matters.
 */
export function observed(job: Job, events: LogEvent[], hostDead: () => boolean): Job {
  if (job.turn === null || !UNSETTLED.has(job.status) || events.length === 0) return job;
  const chain = chainState(events, job.turn);
  const row =
    chain.accepted && chain.turn > job.turn ? { ...job, ...acceptedFields(chain.accepted), detail: null } : job;
  const ended = endOf(events, chain.turn);
  if (ended) {
    const status = observedEndStatus(ended);
    if (status === null) return job;
    const failure = ended.failure ?? null;
    return { ...row, status, finished_at: ended.at, failure, detail: failure?.message ?? null };
  }
  if (hostDead()) return job;
  if (chain.waiting?.reason === "usage_limit") {
    return { ...row, status: "waiting", reset_at: chain.waiting.resetAt, wait_reason: "usage_limit" };
  }
  const open = requestsFrom(segmentAt(events, events.length - 1));
  if (open.some((request) => request.turn === chain.turn && request.blocking)) return { ...row, status: "blocked" };
  return chain.accepted && row.status !== "waiting" ? { ...row, status: "running" } : row;
}

function hostDead(events: LogEvent[]): boolean {
  const host = events.findLast((event) => event.type === "host.started");
  return host?.type === "host.started" && attempt(() => hostLiveness(host)) === "dead";
}

type Folded = { size: number; events: LogEvent[]; state: pane.ViewState | null };
/** One reader per panel: a job's log is folded again only after it has grown. */
export class JobReader {
  private readonly folded = new Map<string, Folded>();
  private readonly launchSessions = new Map<string, string | null>();
  private readonly stateDir: string;
  private readonly home: string;
  constructor(stateDir: string, home: string) {
    this.stateDir = stateDir;
    this.home = home;
  }

  inSession(job: Job, { session, blocks }: Scope): boolean {
    if (blocks.has(job.parent_block) || (job.block_id && blocks.has(job.block_id))) return true;
    if (job.worker_session) return job.worker_session === session;
    // launch.json is immutable once the brief has been sent. Cache misses too for older jobs.
    if (!job.sent_at || !canReopen(job)) return false;
    if (!this.launchSessions.has(job.id)) {
      const saved = attempt(() => JSON.parse(fs.readFileSync(join(job.job_dir, "launch.json"), "utf8"))?.rexSession);
      this.launchSessions.set(job.id, typeof saved === "string" ? saved : null);
    }
    return this.launchSessions.get(job.id) === session;
  }

  private header(job: Job) {
    const spec = JSON.parse(read(join(hostDirectory(this.stateDir, job.id), "spec.json")) ?? "{}") as {
      approvals?: unknown;
    };
    const approvals = Approvals.safeParse(spec.approvals).data ?? "auto";
    const who = {
      worker: job.worker_name ?? job.provider,
      provider: job.provider,
      model: job.model,
      effort: job.effort,
    };
    return { ...who, approvals, workdir: job.workdir, branch: null };
  }

  // A log this build cannot parse leaves the row with what the job record says.
  private fold(job: Job): Folded | null {
    const hostDir = hostDirOf(this.stateDir, job);
    if (hostDir === null) return null;
    const size = fs.statSync(join(hostDir, "events.jsonl"), { throwIfNoEntry: false })?.size ?? -1;
    const known = this.folded.get(job.id);
    if (known?.size === size) return known;
    const folded: Folded = { size, events: [], state: null };
    try {
      const events = readEvents(hostDir, { tolerateTornTail: true });
      let state = pane.createViewState(this.header(job));
      for (const event of events) state = pane.reduceEvent(state, event).state;
      Object.assign(folded, { events, state });
    } catch {
      folded.state = null;
    }
    this.folded.set(job.id, folded);
    return folded;
  }

  observed(job: Job): Job {
    const events = attempt(() => this.fold(job))?.events ?? [];
    return attempt(() => observed(job, events, () => hostDead(events))) ?? job;
  }

  /** SAFETY: a turn that asked for a secret is never quoted, and neither is one whose log cannot be read. */
  private reportTitle(job: Job): string | null {
    if (job.status !== "done") return null;
    const hostDir = hostDirOf(this.stateDir, job);
    if (hostDir === null) return reportHeadline(read(reportPath(job)) ?? "") || null;
    const folded = attempt(() => this.fold(job));
    if (!folded?.state || job.turn === null) return null;
    const secret = (event: LogEvent) =>
      event.type === "request.opened" && event.request.turn === job.turn && asksSecret(event.request);
    if (folded.events.some(secret)) return null;
    return reportHeadline(read(snapshotPath(hostDir, job.turn)) ?? "") || null;
  }

  facts(job: Job): JobFacts {
    const brief = read(briefPath(job));
    const task = brief === null ? job.label : headline(briefTask(brief).task).line;
    const state = attempt(() => this.fold(job))?.state ?? null;
    const opts = { utf8: true, color: false, workdir: job.workdir, home: this.home };
    return {
      task: task || job.label,
      asking: asked(state ? [...state.pendingRequests.values()][0] : undefined),
      action: state ? pane.footerStatus(state, opts).status.replace(/^working(?: · )?/, "") || null : null,
      actions: state ? state.actionCount : null,
      reportTitle: this.reportTitle(job),
    };
  }

  /** A file's text, or null when it cannot be read. */
  text(path: string): string | null {
    return read(path);
  }

  /** The start of a file, and whether there is more; null when it cannot be read. */
  start(path: string): { text: string; more: boolean } | null {
    return attempt(() => {
      const fd = fs.openSync(path, "r");
      try {
        const buffer = Buffer.alloc(PREVIEW_BYTES + 1);
        const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
        const more = size > PREVIEW_BYTES;
        // A character cut in half at the end is dropped.
        const text = buffer.toString("utf8", 0, Math.min(size, PREVIEW_BYTES));
        return { text: more ? text.replace(/\uFFFD+$/, "") : text, more };
      } finally {
        fs.closeSync(fd);
      }
    });
  }

  /** Each turn's instruction in order: the brief's task, then what was sent after it. */
  tasks(job: Job): { turn: number; text: string }[] {
    const hostDir = hostDirOf(this.stateDir, job);
    let count = hostDir ? (job.turn ?? 1) : 1;
    while (!hostDir && fs.existsSync(instructionPath(job, count))) count++;
    const turns = Array.from({ length: count }, (_, index) => index + 1);
    return turns.flatMap((turn) => {
      const sent = hostDir ? readTurnInput(hostDir, turn) : turn > 1 ? read(instructionPath(job, turn - 1)) : null;
      const text = sent ?? (turn === 1 ? read(briefPath(job)) : null);
      return text === null ? [] : [{ turn, text: briefTask(text).task }];
    });
  }

  /** INVARIANT: a host's report is its turn's own copy, never result.md, which the next turn overwrites. */
  reports(job: Job): { label: string; path: string }[] {
    const hostDir = hostDirOf(this.stateDir, job);
    const count = (length: number) => Array.from({ length }, (_, index) => index + 1);
    const reports = hostDir
      ? count(job.turn ?? 0)
          .reverse()
          .map((turn) => ({ label: `第 ${turn} 轮`, path: snapshotPath(hostDir, turn) }))
      : [
          { label: "本轮", path: reportPath(job) },
          ...count(20).map((n) => ({ label: `之前第 ${n} 份`, path: join(job.job_dir, `result-${n}.md`) })),
        ];
    return reports.filter((report) => fs.existsSync(report.path));
  }

  /** The pane's transcript rebuilt from the log; for a native pane, the last screen that was saved. */
  transcript(job: Job, opts: pane.PaneOptions): string[] {
    const hostDir = hostDirOf(this.stateDir, job);
    if (hostDir === null) return stripTerminalEscapes(read(screenPath(job)) ?? "").split("\n");
    return attempt(() => this.replay(job, hostDir, opts)) ?? [];
  }

  private replay(job: Job, hostDir: string, opts: pane.PaneOptions): string[] {
    const sources = viewSources(hostDir);
    const paneOpts = { ...opts, workdir: job.workdir, home: this.home, jobDir: job.job_dir };
    let state = pane.createViewState(this.header(job));
    let text = "";
    for (const event of readEvents(hostDir, { tolerateTornTail: true })) {
      const reduced = pane.reduceEvent(state, event, sources);
      state = reduced.state;
      for (const item of reduced.commit) text += pane.renderCommit(item, paneOpts);
      if (event.type === "request.opened" && event.request.kind !== "elicitation") {
        text += pane.renderRequestCard(event.request, { ...paneOpts, replay: true });
      }
    }
    return text.replace(/\n+$/, "").split("\n");
  }
}
function attempt<T>(work: () => T | null): T | null {
  try {
    return work();
  } catch {
    return null;
  }
}

const PREVIEW_BYTES = 64 * 1024;
const MAX_FILES = 500;
const MAX_BYTES = 2 * 1024 * 1024;
/** Files under the folders `patterns` name below `main`, for the folders that mention one of `jobIds`. */
export function scanMaterials(
  main: string,
  patterns: string[],
  jobIds: string[],
  briefs: Map<unknown, unknown> = new Map(),
): Material[] {
  // ponytail: every file is read on each scan, fine for a few hundred notes; cache by mtime past that.
  const found: Material[] = [];
  const folders = new Set(patterns.flatMap((pattern) => attempt(() => fs.globSync(pattern, { cwd: main })) ?? []));
  const root = attempt(() => fs.realpathSync(main)) ?? main;
  for (const folder of [...folders].sort()) {
    // SAFETY: a matched folder that is a link out of the repository is not read.
    const dir = attempt(() => fs.realpathSync(resolve(main, folder)));
    if (!dir || !inside(root, dir) || !fs.statSync(dir).isDirectory()) continue;
    const entries = attempt(() => fs.readdirSync(dir, { recursive: true, withFileTypes: true })) ?? [];
    const files = entries.filter((entry) => entry.isFile()).slice(0, MAX_FILES);
    files.sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)));
    const materials = files.map((entry): Material => {
      const path = join(entry.parentPath, entry.name);
      const small = (fs.statSync(path, { throwIfNoEntry: false })?.size ?? MAX_BYTES + 1) <= MAX_BYTES;
      const text = small ? (read(path) ?? "") : "";
      const jobs = jobIds.filter((id) => briefs.get(id) === path || text.includes(id));
      return { path, folder, file: relative(dir, path), jobs };
    });
    if (materials.some((material) => material.jobs.length > 0)) found.push(...materials);
  }
  return found;
}

/** The material of the folders that mention one of `jobIds`; the files that mention one come first. */
export function materialsFor(all: Material[], jobIds: string[]): Material[] {
  const mentions = (material: Material) => material.jobs.some((id) => jobIds.includes(id));
  const folders = new Set(all.filter(mentions).map((material) => material.folder));
  const kept = all.filter((material) => folders.has(material.folder));
  return [...kept.filter(mentions), ...kept.filter((material) => !mentions(material))];
}
