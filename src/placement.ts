import { basename } from "node:path";
import { type Ctx, findAnchor, type LaunchSpec, type ResumeRun } from "./lifecycle.ts";
import type { Job } from "./store.ts";
import { gitRepoRoot } from "./sys/process.ts";
import { singleLine, truncateWidth } from "./ui/format.ts";

export type Placement = Pick<LaunchSpec, "anchor" | "split" | "checkout">;

const dedicated = (job: Job) => job.worker_session && !job.worker_parent;
export const groupsByCheckout = (ctx: Ctx, job: Job) => ctx.config.layout?.checkoutTabs && !dedicated(job);

const root = (dir: string) => gitRepoRoot(dir)?.checkout ?? dir;
type Target = { sid: string | null; parent?: string; window?: string };

/** Called under the layout lock. Match live worker IDs, never a user-editable tab name. */
export async function checkoutPlacement(
  ctx: Ctx,
  job: Job,
  { sid, parent, window }: Target,
  signal?: AbortSignal,
): Promise<Placement> {
  const checkout = root(job.workdir);
  const label = truncateWidth(singleLine(basename(checkout)), 80) || "Workers";
  const tab = { sid, parent: parent ?? null, label };
  const fresh = { anchor: "", split: "right", checkout: tab } as const;
  if (!sid) return fresh;
  const opts = signal ? { signal } : {};
  const blocks = await ctx.rex.sessionBlocks?.(sid, opts);
  if (!blocks) throw new Error("Cannot verify Rex worker panes");
  const live = ctx.store
    .list()
    .filter((row) => row.block_id && blocks.has(row.block_id) && !dedicated(row) && root(row.workdir) === checkout);
  // Replacement hosts stay with their old pane, even if the user moved it.
  live.sort(
    (a, b) =>
      Number(b.id === job.id) - Number(a.id === job.id) ||
      (b.opened_at ?? b.created_at).localeCompare(a.opened_at ?? a.created_at),
  );
  for (const row of live) {
    signal?.throwIfAborted();
    const anchor = row.block_id!;
    if (anchor === parent) continue;
    const pane = await ctx.rex.inspect?.(anchor, opts);
    if (!pane || pane.status === "unknown") throw new Error("Cannot verify Rex worker window");
    if (pane.status === "open" && pane.sessionId === sid && pane.windowId && pane.windowId !== window)
      return { anchor, split: "below", checkout: tab };
  }
  return fresh;
}

export async function findPlacement(ctx: Ctx, job: Job, run?: ResumeRun, oldPane?: string): Promise<Placement | null> {
  const parent = job.worker_parent ?? job.parent_block;
  if (!groupsByCheckout(ctx, job)) return findAnchor(ctx, job, run, oldPane);
  const place = async (signal?: AbortSignal) => {
    const recorded = run && job.parent_identity?.startsWith("session:") ? job.parent_identity : null;
    if (parent.startsWith("mcp:")) {
      const sid = recorded ?? ctx.rex.sessionId?.();
      const session = sid ? await ctx.rex.inspectSession?.(sid) : null;
      if (sid && (!session || session.status === "unknown")) throw new Error("Cannot verify the Rex session");
      return checkoutPlacement(ctx, job, { sid: session?.status === "open" ? session.sessionId : null }, signal);
    }
    const home = await ctx.rex.inspect?.(parent, signal ? { signal } : {});
    if (
      home?.status === "open" &&
      home.sessionId &&
      home.windowId &&
      (!job.worker_session || home.sessionId === job.worker_session)
    )
      return checkoutPlacement(ctx, job, { sid: home.sessionId, parent, window: home.windowId }, signal);
    if (run && home?.status === "gone") {
      const old = oldPane ? await ctx.rex.inspect?.(oldPane, signal ? { signal } : {}) : null;
      const sid = job.worker_session ?? (old?.status === "open" ? old.sessionId : null) ?? recorded;
      if (sid) return checkoutPlacement(ctx, job, { sid }, signal);
    }
    throw new Error("Cannot verify the parent pane in the Rex session");
  };
  return run ? run.within(place) : place();
}
