import { existsSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paneName } from "../jobfiles.ts";
import {
  type Ctx,
  errorText,
  findAnchor,
  iso,
  jobLock,
  layoutLock,
  stopRequested,
  withDispatchLock,
} from "../lifecycle.ts";
import { paneState, safeReplyText } from "../rex.ts";
import type { Job } from "../store.ts";
import { adapters } from "../workers.ts";
import { closePane, realClock } from "./pane-driver.ts";

const unreachable = "Rex is unreachable; restore the connection and try again";
const opening = (job: Job) => join(job.job_dir, "reopening");
const uncertain = (job: Job) =>
  `pane opening is unconfirmed; check Rex and close any duplicate before removing ${opening(job)}`;
const stopped = (ctx: Ctx, job: Job) => job.status === "cancelled" || stopRequested(ctx, job);
const adapter = (job: Job) => adapters[job.provider]?.reopen;
export const canReopen = (job: Job) => !!adapter(job);

async function prepare(ctx: Ctx, job: Job, offline = false) {
  if (stopped(ctx, job)) throw new Error("this job was stopped; launch a new job");
  if (!job.native_session_id) throw new Error("no original session ID was recorded; launch a new job");
  if (!job.sent_at) throw new Error("the original brief was never sent; launch a new job");
  if (job.pending_command_id)
    throw new Error("the last send has an unknown outcome; inspect the job before continuing");
  if (existsSync(opening(job))) throw new Error(uncertain(job));
  if (offline || (ctx.rex.reachable && !(await ctx.rex.reachable()))) throw new Error(unreachable);
  try {
    if (!statSync(job.workdir).isDirectory() || realpathSync(job.workdir) !== job.workdir) throw new Error();
  } catch {
    throw new Error(`working directory is missing or changed; restore ${job.workdir} before retrying`);
  }
  for (const other of ctx.store.list()) {
    if (other.id === job.id || other.native_session_id !== job.native_session_id || !other.block_id) continue;
    const state = await paneState(ctx.rex, other.block_id);
    if (state === "unknown") throw new Error(unreachable);
    if (state === "open") throw new Error(`session is open elsewhere in ${other.block_id}; close it before retrying`);
  }
  return adapter(job)!.prepare(job, job.native_session_id);
}

export async function reopenStatus(ctx: Ctx, job: Job, offline: boolean) {
  if (!canReopen(job)) return {};
  try {
    await prepare(ctx, job, offline);
    return { reopen: { available: true, reason: null } };
  } catch (error) {
    return { reopen: { available: false, reason: errorText(error) } };
  }
}

async function waitReady(ctx: Ctx, job: Job, block: string, ready: (block: string) => boolean) {
  const clock = ctx.clock ?? realClock;
  const deadline = clock.now() + 15000;
  while (clock.now() < deadline) {
    if (stopped(ctx, job)) throw new Error("job was stopped; launch a new job");
    const alive = await ctx.rex.alive(block).catch(() => null);
    if (alive === false)
      throw new Error("worker exited while reopening; check the original session file and worker settings");
    if (alive === null) throw new Error(unreachable);
    if (ready(block)) {
      const status = await ctx.rex.status(block, { strict: true }).catch(() => null);
      if (status?.state === "idle") return;
      if (status?.state === "blocked") throw new Error("worker startup is blocked; check the worker settings");
    }
    await clock.sleep(200);
  }
  throw new Error("worker did not confirm the original conversation; check the status extension and session file");
}

/** Publish only a verified pane. A lost Rex reply or a crash leaves a fence against another open. */
async function reopen(ctx: Ctx, job: Job) {
  const release = await layoutLock(ctx);
  let block: string | undefined;
  try {
    const { command, args, ready } = await prepare(ctx, job);
    const place = (await findAnchor(ctx, job))!;
    const session = job.parent_identity?.startsWith("session:") ? { session: job.parent_identity } : {};
    const target = { workerSession: job.worker_session, workerParent: job.worker_parent, resume: true, ...session };
    const pane = { dir: job.workdir, label: paneName(job), command, args, ...place, ...target };
    if (stopped(ctx, job)) throw new Error("job was stopped; launch a new job");
    writeFileSync(opening(job), iso(ctx), { flag: "wx", mode: 0o600 });
    try {
      const opened = await ctx.rex.open(pane);
      if (
        !opened.startsWith("block:") ||
        opened === pane.anchor ||
        opened === ctx.parentBlock ||
        ctx.store
          .list()
          .some((row) => row.block_id === opened || row.parent_block === opened || row.worker_parent === opened)
      ) {
        throw new Error("Rex did not identify a new pane");
      }
      block = opened;
    } catch (error) {
      throw new Error(`${safeReplyText(error)}; ${uncertain(job)}`);
    }
    await waitReady(ctx, job, block, ready);
    return await withDispatchLock(ctx, job.id, () => {
      if (stopped(ctx, job)) throw new Error("job was stopped; launch a new job");
      const current = ctx.store.updateIf(
        job.id,
        { turn: job.turn, maxSeq: job.event_seq, pendingCommandId: null },
        { block_id: block!, opened_at: iso(ctx) },
      );
      if (current.block_id !== block) throw new Error("job changed; inspect status before retrying");
      rmSync(opening(job), { force: true });
      return current;
    });
  } catch (error) {
    if (block) {
      if ((await closePane(ctx.rex, block, ctx.clock)) !== "closed")
        throw new Error(`${errorText(error)}; ${uncertain(job)}`);
      rmSync(opening(job), { force: true });
    }
    throw error;
  } finally {
    release();
  }
}

/** Called with the job lock held, including the lookup so a second caller sees the first one's new pane. */
export async function ensurePane(ctx: Ctx, job: Job, closedPane: string) {
  const state = job.block_id ? await paneState(ctx.rex, job.block_id) : "gone";
  if (state === "open") return job;
  if (!canReopen(job)) {
    if (state === "gone") throw new Error(`job ${job.id} ${closedPane}`);
    throw new Error(
      `job ${job.id}: Rex is unreachable, so its worker pane could not be checked; try again once Rex is back`,
    );
  }
  try {
    if (state === "unknown") throw new Error(unreachable);
    return await reopen(ctx, job);
  } catch (error) {
    throw new Error(`job ${job.id}: ${errorText(error)}; prompt was not sent`);
  }
}

export async function openJobPane(ctx: Ctx, id: string) {
  const release = await jobLock(ctx, id);
  try {
    const job = await ensurePane(ctx, ctx.store.get(id), "has a closed worker pane");
    return job.block_id!;
  } finally {
    release();
  }
}
