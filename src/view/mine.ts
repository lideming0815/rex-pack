// Which workers and worktrees belong to the agent session that runs in a pane.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Job, Operation } from "../store.ts";
import { runSupervised } from "../sys/process.ts";
import { run as rex } from "../sys/rex-command.ts";

export interface Mine {
  sessions: ReadonlySet<string>;
  pane: string | null;
  since?: number;
}

const Processes = z.object({
  child: z.object({ pid: z.number() }).nullish(),
  foreground: z.object({ pid: z.number() }).nullish(),
});
// PROTOCOL: Claude Code adds `sessionSince` once /clear or /resume changes the session within the process.
const ClaudeSession = z.object({
  sessionId: z.string(),
  startedAt: z.number().optional(),
  sessionSince: z.number().optional(),
});
const UUID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
// PROTOCOL: Codex keeps its session log open, and agy its conversation; other agents hold no such file.
const OPEN_SESSION = new RegExp(
  `/sessions/.*/rollout-[^/]*-${UUID}\\.jsonl$|/antigravity-cli/(?:brain|conversations)/${UUID}`,
);

const claudeSessions = (env: NodeJS.ProcessEnv) =>
  join(env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), ".claude"), "sessions");

function claudeSession(file: string): z.infer<typeof ClaudeSession>[] {
  try {
    return [ClaudeSession.parse(JSON.parse(readFileSync(file, "utf8")))];
  } catch {
    return [];
  }
}

/** When `session` took over its pane, in ms: work only the pane vouches for is another's before that. 0 if unknown. */
function beganAt(session: string, env: NodeJS.ProcessEnv): number {
  const isUuidV7 = session[14] === "7";
  if (isUuidV7) return Number.parseInt(session.slice(0, 13).replace("-", ""), 16);
  const folder = claudeSessions(env);
  const times = (existsSync(folder) ? readdirSync(folder) : [])
    .flatMap((file) => claudeSession(join(folder, file)))
    .flatMap((found) => (found.sessionId === session ? [found.sessionSince ?? found.startedAt ?? 0] : []));
  return Math.max(0, ...times);
}

export function mineOf(sessions: ReadonlySet<string>, pane: string | null, env: NodeJS.ProcessEnv): Mine {
  const since = pane === null ? 0 : Math.min(...[...sessions].map((session) => beganAt(session, env)));
  return { sessions, pane, since };
}

/** The sessions of the agent in `pane`, from its own files, else from what it last logged there; empty if unknown. */
export async function sessionsIn(pane: string, log: Operation[], env: NodeJS.ProcessEnv): Promise<Set<string>> {
  const asked = await rex(["block", "call", "-s", pane, "-b", pane, "process", "--autostart=false"], undefined, {
    env,
    timeoutMs: 5_000,
  });
  let processes: z.infer<typeof Processes>;
  try {
    processes = Processes.parse(JSON.parse(asked.stdout));
  } catch {
    return new Set();
  }
  const pids = [...new Set([processes.foreground?.pid, processes.child?.pid].filter((pid) => pid !== undefined))];
  if (pids.length === 0) return new Set();
  const claude = pids.flatMap((pid) => claudeSession(join(claudeSessions(env), `${pid}.json`)));
  if (claude.length) return new Set(claude.map((found) => found.sessionId));
  const bounds = { env: { ...env, LC_ALL: "C" }, cwd: "/", timeoutMs: 5_000 };
  const output = { cap: 1024 * 1024, keep: "head" } as const;
  const held = await runSupervised("lsof", ["-w", "-a", "-p", pids.join(","), "-Fn"], { ...bounds, output });
  const open = held.stdout.split("\n").flatMap((name) => {
    const found = OPEN_SESSION.exec(name);
    return found ? [(found[1] ?? found[2]) as string] : [];
  });
  if (open.length) return new Set(open);
  // A row older than the agent's own process was written by one that ran in this pane before it.
  const ps = await runSupervised("ps", ["-o", "lstart=", "-p", String(pids[0])], { ...bounds, output });
  const started = Date.parse(ps.stdout.trim());
  // Codex's shared process cannot prove its pane, so a launch that named this one as its Owner's stands in.
  const here = (row: Operation) => row.actor_pane === pane || (row.actor_pane === null && row.owner_pane === pane);
  const last = log.findLast((row) => row.actor_session !== null && here(row));
  return new Set(last?.actor_session && Date.parse(last.at) >= started ? [last.actor_session] : []);
}

/** The jobs the session launched or acted on, with those its workers launched, and the worktrees it made. */
export function ownedBy(mine: Mine, jobs: Job[], log: Operation[]): { jobs: Set<string>; trees: string[] } {
  const sessions = new Set(mine.sessions);
  const panes = new Set(mine.pane === null ? [] : [mine.pane]);
  const inPane = (pane: string | null, at: string) =>
    pane !== null && panes.has(pane) && (pane !== mine.pane || Date.parse(at) >= (mine.since ?? 0));
  const acted = (row: Operation) =>
    row.actor_session === null
      ? [row.actor_pane, row.owner_pane].some((pane) => inPane(pane, row.at))
      : sessions.has(row.actor_session);
  // A launch that failed still left a job to look at; any other failed operation changed nothing.
  const counts = (row: Operation) => row.outcome !== "failed" || row.op === "job.launch";
  const signed = (row: Operation) => row.actor_session !== null || row.actor_pane !== null;
  const launched = new Set(log.filter((row) => row.op === "job.launch" && signed(row)).map((row) => row.job_id));
  const owned = new Set<string>();
  for (let before = -1; before !== owned.size; ) {
    before = owned.size;
    const named = new Set(log.filter((row) => counts(row) && acted(row)).map((row) => row.job_id));
    for (const job of jobs) {
      // Jobs from before the log, or launched by someone it could not name, have only their Owner's pane.
      const old = !launched.has(job.id) && inPane(job.worker_parent ?? job.parent_block, job.created_at);
      if (owned.has(job.id) || !(old || named.has(job.id))) continue;
      owned.add(job.id);
      if (job.native_session_id) sessions.add(job.native_session_id);
      if (job.block_id) panes.add(job.block_id);
    }
  }
  return { jobs: owned, trees: madeTrees(log, acted) };
}

export function madeTrees(log: Operation[], by: (row: Operation) => boolean): string[] {
  const latest = new Map<string, Operation>();
  for (const row of log) if (row.op === "wt.create" && row.outcome === "ok" && row.path) latest.set(row.path, row);
  return [...latest].flatMap(([path, row]) => (by(row) ? [path] : []));
}
