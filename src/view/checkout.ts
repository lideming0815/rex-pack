import { existsSync } from "node:fs";
import { basename } from "node:path";
import { cleanGitEnv, gitRepoRoot, runSupervised } from "../sys/process.ts";

export interface Checkout {
  root: string;
  /** The main repository's root, where shared material lives; the root itself outside a linked worktree. */
  main: string;
  name: string;
  branch: string | null;
  head: string | null;
  dirty: number;
  origin: string | null;
  delta: Delta | null;
  state: "git" | "plain" | "missing" | "unreadable";
}

/** Lines the checkout adds and removes, committed or not, since it left `base`; from HEAD alone when `base` is null. */
export interface Delta {
  added: number;
  deleted: number;
  files: number;
  base: string | null;
}

const TRUNK = "refs/remotes/origin/HEAD";
const OUTPUT = { cap: 4 * 1024 * 1024, keep: "head" as const };

/** Where `workdir` belongs, read from git's files without running git. */
export function locate(workdir: string): Pick<Checkout, "root" | "main" | "name" | "state"> {
  const roots = existsSync(workdir) ? gitRepoRoot(workdir) : null;
  const root = roots?.checkout ?? workdir;
  const state = roots ? "git" : existsSync(workdir) ? "plain" : "missing";
  return { root, main: roots?.main ?? root, name: basename(root), state };
}

/** Parses `git status --porcelain=v2 --branch`; a detached HEAD has no branch. */
export function parseStatus(stdout: string): Pick<Checkout, "branch" | "head" | "dirty"> {
  const lines = stdout.split("\n").filter(Boolean);
  const field = (name: string) => lines.find((line) => line.startsWith(`# ${name} `))?.slice(name.length + 3) ?? null;
  const [oid, head] = [field("branch.oid"), field("branch.head")];
  return {
    branch: head === "(detached)" ? null : head,
    head: oid === "(initial)" ? null : oid,
    dirty: lines.filter((line) => !line.startsWith("#")).length,
  };
}

/** Parses `git diff --shortstat`, which leaves out what is zero and prints nothing when nothing differs. */
export function parseShortstat(stdout: string): Omit<Delta, "base"> {
  const count = (unit: string) => Number(new RegExp(`(\\d+) ${unit}`).exec(stdout)?.[1] ?? 0);
  return { files: count("file"), added: count("insertion"), deleted: count("deletion") };
}

export async function readCheckout(workdir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Checkout> {
  const place = locate(workdir);
  const none = { branch: null, head: null, dirty: 0, origin: null, delta: null };
  if (place.state !== "git") return { ...place, ...none };
  // Without optional locks, a status here never makes a worker's own git command wait on the index.
  const child = { ...cleanGitEnv(env), GIT_OPTIONAL_LOCKS: "0" };
  const git = (...args: string[]) =>
    runSupervised("git", ["-C", place.root, ...args], {
      cwd: place.root,
      env: child,
      timeoutMs: 5_000,
      signal,
      output: OUTPUT,
    });
  const [status, origin, trunk] = await Promise.all([
    git("status", "--porcelain=v2", "--branch"),
    git("config", "--get", "remote.origin.url"),
    git("rev-parse", "--abbrev-ref", "--verify", "--quiet", TRUNK),
  ]);
  const base = trunk.code === 0 ? trunk.stdout.trim() || null : null;
  // ponytail: git counts tracked files only, so a new file adds nothing until it is added; read those to count them.
  const diff = await git(
    "diff",
    "--shortstat",
    "--no-ext-diff",
    "--no-textconv",
    ...(base ? ["--merge-base", TRUNK] : ["HEAD"]),
  );
  if (status.code !== 0) return { ...place, ...none, state: "unreadable" };
  return {
    ...place,
    ...parseStatus(status.stdout),
    origin: origin.code === 0 ? origin.stdout.trim() || null : null,
    delta: diff.code === 0 ? { ...parseShortstat(diff.stdout), base } : null,
  };
}
