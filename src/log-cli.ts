// `rex-pack log`: who launched, changed or removed what.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type Operation, Store } from "./store.ts";
import { findActor } from "./sys/actor.ts";
import { canonicalPath, inside } from "./sys/fs.ts";
import { resolveStateDir } from "./wt-ops.ts";

const OPTIONS = {
  "agent-session": { type: "string" },
  job: { type: "string" },
  worktree: { type: "string" },
  all: { type: "boolean" },
  json: { type: "boolean" },
} as const;

interface LogIo {
  stdout: { write(chunk: string): unknown };
  env: NodeJS.ProcessEnv;
}

function line(row: Operation): string {
  const at = new Date(row.at);
  const local = new Date(at.getTime() - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace("T", " ");
  const who = row.actor_session ? `${row.actor_tool} ${row.actor_session}` : (row.actor_pane ?? "unknown");
  const what = [row.job_id, row.branch, row.path].filter(Boolean).join("  ");
  return `${local}  ${row.op.padEnd(11)}  ${(row.outcome ?? "unfinished").padEnd(10)}  ${who}  ${what}`;
}

export function runLog(raw: string[], io: LogIo): number {
  const { values: v } = parseArgs({ args: raw, options: OPTIONS, allowPositionals: false });
  const named = v["agent-session"] !== undefined || v.job !== undefined || v.worktree !== undefined;
  const session = v["agent-session"] ?? (named || v.all ? null : findActor(io.env).session);
  if (!named && !v.all && session === null) {
    throw new Error("no agent session was recognized here; use --agent-session ID, --job ID, --worktree PATH or --all");
  }
  const index = join(resolveStateDir(io.env), "jobs.sqlite");
  const store = existsSync(index) ? Store.readOnly(index) : null;
  const tree = v.worktree === undefined ? null : canonicalPath(v.worktree);
  const rows = (store?.operations() ?? []).filter(
    (row) =>
      (session === null || row.actor_session === session) &&
      (v.job === undefined || row.job_id === v.job) &&
      (tree === null || (row.path !== null && inside(tree, row.path))),
  );
  store?.close();
  if (v.json) io.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  else io.stdout.write(rows.length ? `${rows.map(line).join("\n")}\n` : "no operations recorded\n");
  return 0;
}
