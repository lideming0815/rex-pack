// The pull or merge request of a branch and its checks, through gh (GitHub) or glab (GitLab).
import { cleanGitEnv, runSupervised } from "../sys/process.ts";
import { ghRun } from "../wt-pr.ts";

export type CheckState = "pass" | "fail" | "running" | "manual" | "skipped";
export interface Check {
  name: string;
  state: CheckState;
}
export interface Review {
  kind: "PR" | "MR";
  number: number;
  state: string;
  draft: boolean;
  title: string;
  url: string;
  headSha: string;
  checks: Check[];
}
export type ReviewLookup = { ok: true; review: Review | null } | { ok: false; error: string };
export type Forge = "github" | "gitlab";

type Json = Record<string, unknown>;
const TIMEOUT_MS = 10_000;
const OUTPUT = { cap: 1024 * 1024, keep: "stop" as const };
const GH_FIELDS = "number,state,isDraft,url,title,headRefOid,headRefName,statusCheckRollup";
const NO_REVIEW_RE = /no pull requests? found|no open merge request/i;
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const firstLine = (value: string) => value.trim().split("\n")[0] ?? "";

/** Which CLI can answer for this origin. Gitee has neither, so it has none. */
export function forgeOf(origin: string | null): Forge | null {
  // ponytail: only github.com is GitHub; a GitHub Enterprise host goes to glab and reads as unavailable.
  const host = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^:/]+)/i.exec(origin ?? "")?.[1]?.toLowerCase();
  if (!host || host === "gitee.com") return null;
  return host === "github.com" ? "github" : "gitlab";
}

function parseJson(stdout: string): Json | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Json) : null;
  } catch {
    return null;
  }
}

function githubCheck(item: Json): Check {
  if (item.__typename === "StatusContext") {
    const state =
      item.state === "SUCCESS" ? "pass" : item.state === "PENDING" || item.state === "EXPECTED" ? "running" : "fail";
    return { name: text(item.context), state };
  }
  const done = item.status === "COMPLETED";
  const quiet = item.conclusion === "NEUTRAL" || item.conclusion === "SKIPPED";
  const state = !done ? "running" : item.conclusion === "SUCCESS" ? "pass" : quiet ? "skipped" : "fail";
  return { name: text(item.name), state };
}

/** `gh pr view BRANCH --json …` as a review; a reply for another branch or without a head commit is an error. */
export function parseGithub(branch: string, stdout: string): ReviewLookup {
  const pr = parseJson(stdout);
  if (!pr || typeof pr.number !== "number" || !text(pr.headRefOid)) {
    return { ok: false, error: "gh returned an unreadable pull request" };
  }
  if (pr.headRefName !== branch) return { ok: false, error: "gh matched a pull request for a different branch" };
  const rollup = Array.isArray(pr.statusCheckRollup) ? (pr.statusCheckRollup as Json[]) : [];
  const review: Review = {
    kind: "PR",
    number: pr.number,
    state: text(pr.state).toLowerCase(),
    draft: pr.isDraft === true,
    title: text(pr.title),
    url: text(pr.url),
    headSha: text(pr.headRefOid),
    checks: rollup.map(githubCheck),
  };
  return { ok: true, review };
}

const GITLAB_SETTLED = new Set(["success", "failed", "canceled", "skipped", "manual"]);
// A job that may fail does not fail its pipeline, and one that has not started in a settled pipeline waits on
// a person, so neither counts against it.
function gitlabCheck(job: Json, settled: boolean): Check {
  const status = text(job.status);
  const state: CheckState =
    status === "success"
      ? "pass"
      : status === "failed" || status === "canceled"
        ? job.allow_failure === true
          ? "skipped"
          : "fail"
        : status === "skipped"
          ? "skipped"
          : status === "manual" || settled
            ? "manual"
            : "running";
  return { name: text(job.name), state };
}

/** `glab mr view -F json` and, when it has a pipeline, `glab ci get -F json` as a review. */
export function parseGitlab(mrStdout: string, ciStdout: string | null): ReviewLookup {
  const mr = parseJson(mrStdout);
  if (!mr || typeof mr.iid !== "number" || !text(mr.sha)) {
    return { ok: false, error: "glab returned an unreadable merge request" };
  }
  const pipeline = ciStdout === null ? null : parseJson(ciStdout);
  const jobs = Array.isArray(pipeline?.jobs) ? (pipeline.jobs as Json[]) : [];
  const settled = GITLAB_SETTLED.has(text(pipeline?.status));
  const review: Review = {
    kind: "MR",
    number: mr.iid,
    state: text(mr.state) === "opened" ? "open" : text(mr.state),
    draft: mr.draft === true,
    title: text(mr.title),
    url: text(mr.web_url),
    headSha: text(mr.sha),
    checks: jobs.map((job) => gitlabCheck(job, settled)),
  };
  return { ok: true, review };
}

type Run = Awaited<ReturnType<typeof runSupervised>>;
function failure(tool: string, run: Run): ReviewLookup | null {
  if (run.code === 127 || (run.spawnError as NodeJS.ErrnoException | null)?.code === "ENOENT") {
    return { ok: false, error: `${tool} is not installed` };
  }
  if (run.spawnError) return { ok: false, error: `${tool} failed to start` };
  if (run.timedOut) return { ok: false, error: `${tool} timed out` };
  if (NO_REVIEW_RE.test(run.stderr) || NO_REVIEW_RE.test(run.stdout)) return { ok: true, review: null };
  if (run.code !== 0) return { ok: false, error: firstLine(run.stderr) || `${tool} exited with ${run.code}` };
  return null;
}

function glab(root: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Run> {
  const child = { ...cleanGitEnv(env), NO_COLOR: "1", NO_PROMPT: "1", GLAB_CHECK_UPDATE: "false" };
  return runSupervised("glab", args, { cwd: root, env: child, timeoutMs: TIMEOUT_MS, signal, output: OUTPUT });
}

async function lookupGitlab(root: string, branch: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const mr = await glab(root, ["mr", "view", branch, "-F", "json"], env, signal);
  const failed = failure("glab", mr);
  if (failed) return failed;
  const pipeline = (parseJson(mr.stdout)?.head_pipeline as Json | null | undefined)?.id;
  if (typeof pipeline !== "number") return parseGitlab(mr.stdout, null);
  const ci = await glab(root, ["ci", "get", "-p", String(pipeline), "-F", "json"], env, signal);
  return parseGitlab(mr.stdout, failure("glab", ci) ? null : ci.stdout);
}

/** The open review for `branch` of the checkout at `root`; null when the branch has none. Never rejects. */
export async function lookupReview(
  forge: Forge,
  root: string,
  branch: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ReviewLookup> {
  if (forge === "gitlab") return lookupGitlab(root, branch, env, signal);
  const run = await ghRun(root, ["pr", "view", branch, "--json", GH_FIELDS], env, signal);
  return failure("gh", run) ?? parseGithub(branch, run.stdout);
}
