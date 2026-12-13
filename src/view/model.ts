// The session panel's model: jobs grouped by the checkout they worked in, and the words for their state.
import { PROVIDER_LABELS } from "../protocol/common.ts";
import type { Job } from "../store.ts";
import type { Checkout } from "./checkout.ts";
import type { Check, Review, ReviewLookup } from "./ci.ts";

export type RowState =
  | "asking"
  | "running"
  | "waiting"
  | "returned"
  | "no_report"
  | "failed"
  | "cancelled"
  | "unstarted";

/** What the job's files add to its row. A native pane keeps no log, so it has no action or count. */
export interface JobFacts {
  task: string;
  asking: string | null;
  action: string | null;
  actions: number | null;
  reportTitle: string | null;
}
export interface Row {
  job: Job;
  state: RowState;
  facts: JobFacts;
}
export interface Material {
  path: string;
  /** The matched folder the file was found under, below the main repository's root. */
  folder: string;
  /** The file's path below that folder. */
  file: string;
  /** IDs of the jobs the file mentions. */
  jobs: string[];
}
export interface Group {
  checkout: Checkout;
  rows: Row[];
  /** "pending" until the first lookup returns; "none" when the checkout has no branch or no known forge. */
  review: ReviewLookup | "pending" | "none";
  materials: Material[];
}
export type Item = { key: string; group: Group; row?: Row };

const ACTIVE = new Set<RowState>(["asking", "running", "waiting"]);
export const isActive = (row: Row): boolean => ACTIVE.has(row.state);

/** A job blocked before anything was sent, with no pane left to unblock it in, never started. */
export function rowState(job: Job): RowState {
  switch (job.status) {
    case "blocked":
      return job.sent_at === null && job.block_id === null ? "unstarted" : "asking";
    case "launching":
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "done":
      return "returned";
    case "no_result":
      return "no_report";
    case "cancelled":
      return "cancelled";
    default:
      return "failed";
  }
}

const ms = (iso: string | null): number | null =>
  iso === null || Number.isNaN(Date.parse(iso)) ? null : Date.parse(iso);
const lastAt = (job: Job): number => ms(job.finished_at) ?? ms(job.sent_at) ?? ms(job.created_at) ?? 0;

function span(elapsed: number): string {
  const minutes = Math.floor(Math.max(0, elapsed) / 60_000);
  if (minutes < 1) return `${Math.floor(Math.max(0, elapsed) / 1000)}s`;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}` : `${Math.floor(hours / 24)}d`;
}
function ago(elapsed: number): string {
  const minutes = Math.floor(Math.max(0, elapsed) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  return minutes < 24 * 60 ? `${Math.floor(minutes / 60)} 小时前` : `${Math.floor(minutes / 60 / 24)} 天前`;
}

/** How long an unfinished job has worked on its current turn, or how long ago a finished one ended. */
export function timeText(row: Row, nowMs: number): string {
  if (!isActive(row)) return ago(nowMs - lastAt(row.job));
  const sent = ms(row.job.sent_at);
  return sent === null ? "未发出" : `已工作 ${span(nowMs - sent)}`;
}

const clock = (iso: string, timeZone?: string): string =>
  new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone }).format(
    new Date(iso),
  );

/** What the job is doing now, or what it handed back. */
export function nowText(row: Row, timeZone?: string): string {
  const { job, facts } = row;
  const also = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" · ");
  switch (row.state) {
    case "asking":
      return also("等 Owner", facts.asking ?? job.detail);
    case "running":
      return also("运行中", facts.action, facts.actions ? `${facts.actions} 个动作` : null);
    case "waiting":
      return also(
        "等额度",
        ms(job.reset_at) === null ? job.wait_reason : `${clock(job.reset_at as string, timeZone)} 自动继续`,
      );
    case "returned":
      return facts.reportTitle ?? "已交回";
    case "no_report":
      return "结束但没交报告";
    case "cancelled":
      return "已取消";
    case "unstarted":
      return also("未启动", job.detail);
    default:
      return also(job.status === "exited" ? "已退出" : "出错", job.failure?.message ?? job.detail);
  }
}

export const whoText = (job: Job): { name: string; tool: string } => {
  const tool = PROVIDER_LABELS[job.provider as keyof typeof PROVIDER_LABELS] ?? job.provider;
  return job.worker_name ? { name: job.worker_name, tool } : { name: tool, tool: "" };
};

export interface CheckSummary {
  state: "pass" | "fail" | "running" | "none";
  text: string;
}
/** Three things only: passed, still running, or what failed: a check, or the run as a whole with every check green. */
export function summarizeChecks(
  checks: Check[],
  whole: Partial<Pick<Review, "verdict" | "checksError">> = {},
): CheckSummary {
  const count = (state: Check["state"]) => checks.filter((check) => check.state === state).length;
  const [pass, fail, running, manual] = [count("pass"), count("fail"), count("running"), count("manual")];
  const held = manual ? ` · ${manual} 个手动未触发` : "";
  if (fail) {
    const first = checks.find((check) => check.state === "fail")?.name ?? "";
    return { state: "fail", text: `✕ ${first} 失败${fail > 1 ? ` 等 ${fail} 项` : ""}` };
  }
  if (whole.verdict === "fail") return { state: "fail", text: "✕ 整体失败" };
  if (whole.checksError) return { state: "none", text: "任务列表读不出" };
  if (running) return { state: "running", text: `${pass}/${pass + running} 运行中${held}` };
  if (pass) return { state: "pass", text: `✓ ${pass}/${pass}${held}` };
  return { state: "none", text: manual ? `${manual} 个手动未触发` : "没有检查项" };
}

/** The checks ran on another commit than the checkout's: their result says nothing about the code on disk. */
export const staleReview = (group: Group): boolean =>
  group.review !== "pending" &&
  group.review !== "none" &&
  group.review.ok &&
  group.review.review !== null &&
  group.checkout.head !== null &&
  group.review.review.headSha !== group.checkout.head;

/** The checks ran on another commit than the review's own head, as a merged-results pipeline does. */
export const checkedElsewhere = (review: Review): boolean => review.checkedSha !== review.headSha;

/** Groups with unfinished work first, then by latest activity; inside a group the same order. */
export function sortGroups(groups: Group[]): Group[] {
  const latest = (group: Group) => Math.max(0, ...group.rows.map((row) => lastAt(row.job)));
  const order =
    <T>(active: (item: T) => boolean, at: (item: T) => number) =>
    (a: T, b: T) =>
      Number(active(b)) - Number(active(a)) || at(b) - at(a);
  for (const group of groups) group.rows.sort(order(isActive, (row) => lastAt(row.job)));
  return groups.sort(order((group) => group.rows.some(isActive), latest));
}

/** The panel's lines in order: each group, then its rows. */
export const itemsOf = (groups: Group[]): Item[] =>
  groups.flatMap((group) => [
    { key: `g:${group.checkout.root}`, group },
    ...group.rows.map((row) => ({ key: `j:${row.job.id}`, group, row })),
  ]);
