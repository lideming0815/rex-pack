// What the panel reads from disk about a session's jobs: their task, state, reports, transcript and shared material.
import * as fs from "node:fs";
import { join, relative, resolve } from "node:path";
import { readEvents } from "../host/eventlog.ts";
import * as pane from "../host/render.ts";
import { hostDirectory, readTurnInput, snapshotPath, viewSources } from "../host/state.ts";
import { briefPath, resultPath, screenPath } from "../jobfiles.ts";
import { briefTask, headline, reportHeadline } from "../protocol/brief.ts";
import { Approvals } from "../protocol/common.ts";
import type { PendingRequest } from "../protocol/host.ts";
import type { Job } from "../store.ts";
import { inside } from "../sys/fs.ts";
import { singleLine, stripTerminalEscapes } from "../ui/format.ts";
import type { JobFacts, Material } from "./model.ts";

/** A Rex session and the blocks now open in it. */
export interface Scope {
  session: string;
  blocks: ReadonlySet<string>;
}
/** A worker belongs to the session it was opened in, or to the session of the pane that launched it. */
export const inSession = (job: Job, scope: Scope): boolean =>
  job.worker_session === scope.session ||
  scope.blocks.has(job.parent_block) ||
  (job.block_id !== null && scope.blocks.has(job.block_id));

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

type Folded = { size: number; state: pane.ViewState | null };
/** One reader per panel: a job's log is folded again only after it has grown. */
export class JobReader {
  private readonly folded = new Map<string, Folded>();
  private readonly stateDir: string;
  private readonly home: string;
  constructor(stateDir: string, home: string) {
    this.stateDir = stateDir;
    this.home = home;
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
  private fold(job: Job): pane.ViewState | null {
    const hostDir = hostDirOf(this.stateDir, job);
    if (hostDir === null) return null;
    const size = fs.statSync(join(hostDir, "events.jsonl"), { throwIfNoEntry: false })?.size ?? -1;
    const known = this.folded.get(job.id);
    if (known?.size === size) return known.state;
    let state: pane.ViewState | null = null;
    try {
      state = pane.createViewState(this.header(job));
      for (const event of readEvents(hostDir, { tolerateTornTail: true })) state = pane.reduceEvent(state, event).state;
    } catch {
      state = null;
    }
    this.folded.set(job.id, { size, state });
    return state;
  }

  facts(job: Job): JobFacts {
    const brief = read(briefPath(job));
    const task = brief === null ? job.label : headline(briefTask(brief).task).line;
    const report = job.status === "done" ? read(resultPath(job)) : null;
    const state = attempt(() => this.fold(job));
    const opts = { utf8: true, color: false, workdir: job.workdir, home: this.home };
    return {
      task: task || job.label,
      asking: asked(state ? [...state.pendingRequests.values()][0] : undefined),
      action: state ? pane.footerStatus(state, opts).status.replace(/^working(?: · )?/, "") || null : null,
      actions: state ? state.actionCount : null,
      reportTitle: report === null ? null : reportHeadline(report) || null,
    };
  }

  /** A file's text, or null when it cannot be read. */
  text(path: string): string | null {
    return read(path);
  }

  /** Each turn's instruction in order: the brief's task, then what was sent after it. */
  tasks(job: Job): { turn: number; text: string }[] {
    const hostDir = hostDirOf(this.stateDir, job);
    const turns = Array.from({ length: hostDir ? (job.turn ?? 1) : 1 }, (_, index) => index + 1);
    return turns.flatMap((turn) => {
      const text = (hostDir && readTurnInput(hostDir, turn)) ?? (turn === 1 ? read(briefPath(job)) : null);
      return text === null ? [] : [{ turn, text: briefTask(text).task }];
    });
  }

  /** The reports that exist, newest first: this turn's, then the ones set aside or snapshotted before it. */
  reports(job: Job): { label: string; path: string }[] {
    const hostDir = hostDirOf(this.stateDir, job);
    const current = { label: "本轮", path: resultPath(job) };
    const older = hostDir
      ? Array.from({ length: Math.max(0, (job.turn ?? 1) - 1) }, (_, index) => index + 1).map((turn) => ({
          label: `第 ${turn} 轮`,
          path: snapshotPath(hostDir, turn),
        }))
      : Array.from({ length: 20 }, (_, index) => index + 1).map((n) => ({
          label: `之前第 ${n} 份`,
          path: join(job.job_dir, `result-${n}.md`),
        }));
    return [current, ...older.reverse()].filter((report) => fs.existsSync(report.path));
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

const MAX_FILES = 500;
const MAX_BYTES = 2 * 1024 * 1024;
/** Files under the folders `patterns` name below `main`, for the folders that mention one of `jobIds`. */
export function scanMaterials(main: string, patterns: string[], jobIds: string[]): Material[] {
  // ponytail: every file is read on each scan, fine for a few hundred notes; cache by mtime past that.
  const found: Material[] = [];
  const folders = new Set(patterns.flatMap((pattern) => attempt(() => fs.globSync(pattern, { cwd: main })) ?? []));
  for (const folder of [...folders].sort()) {
    const dir = resolve(main, folder);
    if (!inside(main, dir) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    const entries = attempt(() => fs.readdirSync(dir, { recursive: true, withFileTypes: true })) ?? [];
    const files = entries.filter((entry) => entry.isFile()).slice(0, MAX_FILES);
    files.sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)));
    const materials = files.map((entry): Material => {
      const path = join(entry.parentPath, entry.name);
      const small = (fs.statSync(path, { throwIfNoEntry: false })?.size ?? MAX_BYTES + 1) <= MAX_BYTES;
      const text = small ? (read(path) ?? "") : "";
      return { path, folder, file: relative(dir, path), jobs: jobIds.filter((id) => text.includes(id)) };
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
