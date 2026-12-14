// Who is running this command: the agent session and the Rex pane, as far as each can be proven.
import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import type { ProviderId } from "../protocol/common.ts";

/** What each agent names its outermost session in, for the commands it runs. */
const SESSION_VARS = {
  claude: "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_SESSION_ID",
  agy: "ANTIGRAVITY_CONVERSATION_ID",
  grok: "GROK_SESSION_ID",
  opencode: "OPENCODE_SESSION_ID",
  muse: "MUSE_SESSION_ID",
  pi: "PI_SESSION_ID",
} satisfies Record<ProviderId | "pi", string>;

export interface Actor {
  tool: string | null;
  session: string | null;
  pane: string | null;
}

/** The processes above this one, nearest first; null when a sandbox hides them. */
function ancestors(): string[] | null {
  const listed = spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 5_000 });
  if (listed.status !== 0) return null;
  const processes = new Map<string, { parent: string; name: string }>();
  for (const line of listed.stdout.split("\n")) {
    const [, pid, parent, name] = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line) ?? [];
    if (pid && parent && name) processes.set(pid, { parent, name: basename(name) });
  }
  const names: string[] = [];
  const seen = new Set<string>();
  for (let pid = String(process.ppid); !seen.has(pid); ) {
    seen.add(pid);
    const found = processes.get(pid);
    if (!found) break;
    names.push(found.name);
    pid = found.parent;
  }
  return names;
}

// INVARIANT: an agent started inside another inherits its variable, so the nearest process decides. REX_BLOCK
// counts only below the Rex server: Codex's shared background process keeps the pane it was first started in.
export function actorOf(env: NodeJS.ProcessEnv, above: () => string[] | null): Actor {
  const named = Object.entries(SESSION_VARS).flatMap(([tool, name]) => {
    const session = env[name]?.trim();
    return session ? [{ tool, session }] : [];
  });
  const block = env.REX_BLOCK?.trim() || null;
  const names = named.length > 1 || block ? above() : null;
  const is = (process: string, tool: string) => process === tool || process.startsWith(`${tool}-`);
  const nearest = names?.find((name) => named.some(({ tool }) => is(name, tool)));
  const agent = named.length > 1 ? named.find(({ tool }) => nearest !== undefined && is(nearest, tool)) : named[0];
  return { tool: agent?.tool ?? null, session: agent?.session ?? null, pane: names?.includes("rex") ? block : null };
}

const known = new WeakMap<NodeJS.ProcessEnv, Actor>();
export function findActor(env: NodeJS.ProcessEnv): Actor {
  const actor = known.get(env) ?? actorOf(env, ancestors);
  known.set(env, actor);
  return actor;
}
