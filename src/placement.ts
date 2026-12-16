import type { Ctx, LaunchSpec, ResumeRun } from "./lifecycle.ts";
import { PaneNotOpened } from "./rex.ts";
import type { Job } from "./store.ts";
import { gitBranch } from "./sys/process.ts";
import { singleLine, truncateWidth } from "./ui/format.ts";
import { locateCheckout } from "./worktrees.ts";

export type Placement = Pick<LaunchSpec, "anchor" | "split" | "checkout">;

const dedicated = (job: Job) => job.worker_session && !job.worker_parent;
const parentOf = (job: Job) => job.worker_parent ?? job.parent_block;

/** Linked worktrees often share the repository's folder name, so their branch says which one it is. */
function tabLabel({ root, main, name }: ReturnType<typeof locateCheckout>): string {
  const branch = root === main ? null : gitBranch(root)?.split("/").pop();
  return truncateWidth(singleLine(branch || name), 80) || "Workers";
}

/** Rex chooses the session first. Only then look for a worker tab, still under the layout lock. */
export function checkoutLayout(ctx: Ctx, job: Job, run?: ResumeRun): Pick<Placement, "checkout"> {
  if (!ctx.config.layout?.checkoutTabs || dedicated(job)) return {};
  const checkout = locateCheckout(job.workdir);
  const { root } = checkout;
  const check = () => {
    if (run?.ended()) throw new PaneNotOpened(run.endedReason());
  };
  const anchor = async (sid: string) => {
    const read = (signal?: AbortSignal) => checkoutAnchor(ctx, job, root, sid, signal);
    if (!run) return read();
    const target = await run.within(read);
    check();
    return target;
  };
  return { checkout: { label: tabLabel(checkout), anchor, check } };
}

async function checkoutAnchor(ctx: Ctx, job: Job, root: string, sid: string, signal?: AbortSignal) {
  const opts = signal ? { signal } : undefined;
  const blocks = await ctx.rex.sessionBlocks?.(sid, opts).catch(() => null);
  if (!blocks) throw new PaneNotOpened("Cannot verify Rex worker panes");
  const rows = ctx.store.list();
  const workers = rows.filter((row) => row.block_id && blocks.has(row.block_id));
  // Only panes that dispatched work: any other pane may follow up on a job without being a main one.
  const mains = new Set(rows.map(parentOf).filter((block) => blocks.has(block)));
  for (const worker of workers) mains.delete(worker.block_id!);
  const windowOf = async (block: string) => {
    const pane = await ctx.rex.inspect?.(block, opts);
    if (pane?.status === "gone") return null;
    if (pane?.status !== "open" || !pane.windowId || !pane.sessionId)
      throw new PaneNotOpened("Cannot verify Rex worker window");
    return pane.sessionId === sid ? pane.windowId : null;
  };
  const protectedWindows = new Set(await Promise.all([...mains].map(windowOf)));
  const peers = workers.filter((row) => !dedicated(row) && locateCheckout(row.workdir).root === root);
  const parent = parentOf(job);
  const windows = await Promise.all(peers.map(async (row) => ({ row, window: await windowOf(row.block_id!) })));
  const eligible = windows.filter(({ window }) => window && !protectedWindows.has(window));
  eligible.sort((a, b) => (b.row.opened_at ?? b.row.created_at).localeCompare(a.row.opened_at ?? a.row.created_at));
  // Preserve a replacement's location; nested launches prefer a sibling over splitting their own pane.
  const self = eligible.find(({ row }) => row.block_id === parent);
  const target =
    eligible.find(({ row }) => row.id === job.id) ??
    eligible.find((peer) => peer !== self && peer.window === self?.window) ??
    self ??
    eligible[0];
  if (target) return { block: target.row.block_id!, window: target.window! };
  if (!(await ctx.rex.canOpenCheckoutTab?.(opts)))
    throw new PaneNotOpened("Cannot verify background checkout tabs; run rex-pack doctor or unset layout.checkoutTabs");
  return null;
}
