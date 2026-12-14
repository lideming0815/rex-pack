// The log of who did what: one row for each operation that creates, changes or removes something.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Job, type Operation, Store } from "./store.ts";
import { findActor } from "./sys/actor.ts";

/** The instruction that opened a round, and the checkout as it was before that (see `snapshot`). */
interface RoundStart {
  command_id: string | null;
  head: string | null;
  tree: string | null;
}

/** SAFETY: what each operation adds to its row. Never a task, an answer, a setting's value or a command line. */
interface Details {
  "job.launch": {
    worker: string;
    pane: string | null;
    worktree: boolean;
    base: string | null;
    brief: string | null;
  } & RoundStart;
  "job.send": { turn: number | null; steered: boolean } & RoundStart;
  "job.respond": { request: string; kind: "approve" | "deny" | "answer" };
  "job.resume": { action: string };
  "job.cancel": Record<string, never>;
  "job.cleanup": { forced: boolean; pane: string; worktree: string; head: string | null };
  "job.prune": Record<string, never>;
  "wt.create": { base: string; branch_existed: boolean };
  "wt.remove": { head: string | null; forced: boolean; branch_deleted: boolean };
}
export type OperationName = keyof Details;
type Fields = Partial<Pick<Operation, "job_id" | "repo" | "path" | "branch" | "owner_pane">>;
type End<N extends OperationName> = (outcome: "ok" | "failed", detail?: Details[N], more?: Fields) => void;
export interface Caller {
  env: NodeJS.ProcessEnv;
  via?: "mcp" | undefined;
}

/** A log that cannot be written is said once on stderr and never stops the operation itself. */
function quietly<T>(work: () => T): T | null {
  try {
    return work();
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    process.stderr.write(`rex-pack: the operation log was not written: ${why}\n`);
    return null;
  }
}

/** Write the row before the operation starts, so a crash leaves it without an outcome. `end` fills that in. */
export function begin<N extends OperationName>(store: Store, caller: Caller, op: N, fields: Fields = {}) {
  const id = quietly(() => {
    const actor = findActor(caller.env);
    // An MCP server outlives the session it was started in, so its own variables may name an older one.
    const agent = caller.via === "mcp" ? {} : { actor_tool: actor.tool, actor_session: actor.session };
    return store.startOperation({ op, via: caller.via ?? "cli", ...agent, actor_pane: actor.pane, ...fields });
  });
  const update = (change: Parameters<Store["updateOperation"]>[1]) => {
    if (id !== null) quietly(() => store.updateOperation(id, change));
  };
  const end: End<N> = (outcome, detail, more = {}) => update({ outcome, ...(detail ? { detail } : {}), ...more });
  return { end, note: (more: Fields) => update(more) };
}

/** `begin` without an open job database. Worktree commands never create one: before the first job nothing is logged. */
export function beginIn<N extends OperationName>(
  stateDir: string,
  caller: Caller,
  op: N,
  fields: Fields,
): { end: End<N> } {
  const index = join(stateDir, "jobs.sqlite");
  const store = existsSync(index) ? quietly(() => new Store(index)) : null;
  if (!store) return { end: () => undefined };
  const log = begin(store, caller, op, fields);
  return {
    end: (...args) => {
      log.end(...args);
      quietly(() => store.close());
    },
  };
}

/** Run `work` with its row: `done` describes what came back, and an error is a failure. */
export async function recorded<N extends OperationName, T>(
  log: { end: End<N> },
  work: () => Promise<T>,
  done: (result: T) => Parameters<End<N>>,
): Promise<T> {
  let result: T;
  try {
    result = await work();
  } catch (error) {
    log.end("failed");
    throw error;
  }
  log.end(...done(result));
  return result;
}

export const jobFields = (job: Job): Fields => ({
  job_id: job.id,
  path: job.worktree_root ?? job.workdir,
  branch: job.branch,
});
