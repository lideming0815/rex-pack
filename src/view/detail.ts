// The lower half of the panel: what the selected checkout or job has to show, as lines that fit the width.
import { briefPath } from "../jobfiles.ts";
import * as fmt from "../ui/format.ts";
import { checkedElsewhere, type Group, type Item, type Material, type Row, staleReview } from "./model.ts";
import { deltaText } from "./render.ts";
import { type JobReader, materialsFor } from "./sources.ts";

const { bold, dim, green, red, stripTerminalEscapes, stripUnsafeControls, wrapWidth } = fmt;
export const JOB_TABS = ["任务", "报告", "动态", "材料"] as const;
const GROUP_TABS = ["工作区"] as const;
/** Files listed at once above the selected one's content. */
const LISTED = 6;

export interface Detail {
  tabs: readonly string[];
  lines: string[];
  /** How many things `[` and `]` step through on this page: reports or files. */
  steps: number;
  /** What `o` opens: the file this page shows or has selected. */
  file: string | null;
  /** What `[` and `]` change here, in words, when there is more than one. */
  stepName?: string;
  /** Start at the end: a transcript is read from its latest line. */
  tail?: true;
  /** The line `[` and `]` bring to the top: the file list, with the selected file's content under it. */
  focus?: number;
}
export interface DetailOptions {
  width: number;
  color: boolean;
  tab: number;
  /** Which report or file is selected, counted from 0. */
  step: number;
  /** Whether a folder to look for material in was named at all. */
  materialsNamed: boolean;
  /** Show the selected file's content below a short list; otherwise list every file and nothing more. */
  preview: boolean;
  timeZone: string;
}

/** File content is the worker's: shown without its escapes and controls, wrapped to the width. */
function body(text: string, width: number): string[] {
  const clean = stripUnsafeControls(stripTerminalEscapes(text)).replaceAll("\t", "  ");
  return clean
    .replace(/\n+$/, "")
    .split("\n")
    .flatMap((line) => (line === "" ? [""] : wrapWidth(line, width)));
}
const yellow = (text: string, color: boolean) => fmt.paint(text, "\x1b[33m", color);

function previewLines(path: string, name: string, reader: JobReader, o: DetailOptions): string[] {
  const title = fmt.truncateWidth(`── ${name} `, o.width);
  const rule = dim(`${title}${"─".repeat(Math.max(0, o.width - fmt.displayWidth(title)))}`, o.color);
  const read = reader.start(path);
  if (!read) return ["", rule, dim("（读不到这个文件）", o.color)];
  if (read.text.includes("\0")) return ["", rule, dim("不是文本文件，按 o 用应用打开", o.color)];
  if (read.text.trim() === "") return ["", rule, dim("（空文件）", o.color)];
  const more = read.more ? ["", dim("文件较大，这里只显示开头，按 o 用应用看全文", o.color)] : [];
  return ["", rule, ...body(read.text, o.width), ...more];
}

/** A heading that names the folder, one line per file, then the selected one; ● marks files that mention the jobs. */
function materialLines(materials: Material[], jobIds: string[], reader: JobReader, o: DetailOptions): string[] {
  if (materials.length === 0) {
    return [dim(o.materialsNamed ? "材料目录里没有提到这里的任务的文件" : "没有指定材料目录（--materials）", o.color)];
  }
  const folders = new Set(materials.map((material) => material.folder));
  const [only] = folders.size === 1 ? folders : [];
  const count = o.preview && materials.length > 1 ? ` · ${o.step + 1}/${materials.length}` : "";
  const heading = `材料${only ? ` · ${fmt.singleLine(only)}` : ""}${count} · ● 提到了这里的任务`;
  const files = materials.map((material, index) => {
    const mentioned = material.jobs.some((id) => jobIds.includes(id));
    const shown = only ? material.file : `${material.folder}/${material.file}`;
    const name = fmt.truncateWidth(fmt.singleLine(shown), Math.max(1, o.width - 4));
    const line = `${index === o.step ? ">" : " "} ${mentioned ? "●" : " "} ${name}`;
    return index === o.step ? bold(line, o.color) : mentioned ? line : dim(line, o.color);
  });
  if (!o.preview) return [dim(heading, o.color), ...files];
  const top = Math.max(0, Math.min(o.step - Math.floor(LISTED / 2), files.length - LISTED));
  const chosen = materials[o.step];
  return [
    dim(heading, o.color),
    ...files.slice(top, top + LISTED),
    ...(chosen ? previewLines(chosen.path, fmt.singleLine(chosen.file), reader, o) : []),
  ];
}

const CHECK_MARKS = { pass: "✓", fail: "✕", running: "…", manual: "○", skipped: "–" } as const;
const CHECK_NOTES = { pass: "", fail: "失败", running: "运行中", manual: "手动未触发", skipped: "跳过" } as const;

function reviewLines(group: Group, o: DetailOptions): string[] {
  const { review, checkout } = group;
  if (review === "pending") return [dim("正在查询 PR 和 CI…", o.color)];
  if (review === "none") {
    const none = checkout.branch ? "origin 不是 GitHub 或 GitLab，不查 PR" : "没有分支，不查 PR";
    return [dim(checkout.state === "unreadable" ? "git 没有给出这个仓库的状态，不查 PR" : none, o.color)];
  }
  if (!review.ok) return [red(`PR 状态不可用：${fmt.singleLine(review.error)}`, o.color)];
  const found = review.review;
  if (found === null) return [dim(`分支 ${checkout.branch} 在 origin 上没有打开的 PR`, o.color)];
  const title = `${found.kind} ${found.kind === "PR" ? "#" : "!"}${found.number} ${found.state}${found.draft ? " draft" : ""}`;
  const named = wrapWidth(`${title}  ${fmt.singleLine(found.title)}`, o.width);
  const lines = [
    ...named.map((line, index) => (index ? line : line.replace(title, bold(title, o.color)))),
    dim(fmt.singleLine(found.url), o.color),
  ];
  if (staleReview(group)) {
    const [local, remote] = [checkout.head?.slice(0, 8), found.headSha.slice(0, 8)];
    lines.push(yellow(`⚠ 本地 HEAD ${local} 不是检查所跑的提交 ${remote}，CI 结果不对应当前代码`, o.color));
  }
  const say = (text: string, paint: typeof red) =>
    lines.push(...wrapWidth(text, o.width).map((l) => paint(l, o.color)));
  if (checkedElsewhere(found)) {
    const [ran, head] = [found.checkedSha.slice(0, 8), found.headSha.slice(0, 8)];
    say(`⚠ 检查跑在 ${ran}，不是 ${found.kind} 的头提交 ${head}（合并结果流水线，或流水线还没跟上）`, yellow);
  }
  const failing = found.checks.some((check) => check.state === "fail");
  if (found.verdict === "fail" && !failing)
    say("✕ 流水线整体失败，失败的任务不在下面的列表里（可能在下游流水线）", red);
  if (found.checksError) say(`任务列表读不出：${fmt.singleLine(found.checksError)}`, red);
  lines.push("", found.checks.length ? "检查项" : dim("没有检查项", o.color));
  for (const check of found.checks) {
    const mark = CHECK_MARKS[check.state];
    const paint = check.state === "pass" ? green : check.state === "fail" ? red : dim;
    const note = CHECK_NOTES[check.state] && `  ${dim(CHECK_NOTES[check.state], o.color)}`;
    lines.push(`  ${paint(mark, o.color)} ${fmt.singleLine(check.name)}${note}`);
  }
  return lines;
}

/** The count, then in plain words what it is counted from and what it leaves out. */
function deltaLines(group: Group, o: DetailOptions): string[] {
  const { delta } = group.checkout;
  if (!delta?.files) return [];
  const from = delta.base
    ? `自 ${fmt.singleLine(delta.base)} 分叉以来的全部改动，含未提交的修改`
    : "只算未提交的修改（没有 origin/HEAD，不知道主干是哪条分支）";
  const note = wrapWidth(`${from}；还没被 git 跟踪的新文件不计`, o.width).map((line) => dim(line, o.color));
  return [`改动 ${deltaText(delta, o.color)} ${dim(`· ${delta.files} 个文件`, o.color)}`, ...note, ""];
}

function groupDetail(group: Group, reader: JobReader, o: DetailOptions): Detail {
  const jobIds = group.rows.map((row) => row.job.id);
  const materials = materialsFor(group.materials, jobIds);
  const where = dim(fmt.singleLine(group.checkout.root), o.color);
  const above = [where, ...deltaLines(group, o), ...reviewLines(group, o), ""];
  const lines = [...above, ...materialLines(materials, jobIds, reader, o)];
  const chosen = { steps: materials.length, stepName: "切换材料", file: materials[o.step]?.path ?? null };
  return { tabs: GROUP_TABS, lines, ...chosen, focus: above.length };
}

/** The page `o.tab` of the selected item. A page that cannot be read says so; it never takes the panel down. */
export function detailOf(item: Item, reader: JobReader, o: DetailOptions): Detail {
  try {
    return item.row ? jobDetail(item, item.row, reader, o) : groupDetail(item.group, reader, o);
  } catch (error) {
    const why = fmt.singleLine(error instanceof Error ? error.message : String(error));
    return {
      tabs: item.row ? JOB_TABS : GROUP_TABS,
      lines: [red(`读不出这一页：${why}`, o.color)],
      steps: 0,
      file: null,
    };
  }
}

function jobDetail(item: Item, row: Row, reader: JobReader, o: DetailOptions): Detail {
  const { job } = row;
  if (o.tab === 0) {
    const tasks = reader.tasks(job);
    const many = tasks.length > 1;
    const lines = tasks.flatMap((task, index) => [
      ...(many ? [...(index ? [""] : []), bold(`第 ${task.turn} 轮`, o.color)] : []),
      ...body(task.text, o.width),
    ]);
    return {
      tabs: JOB_TABS,
      lines: lines.length ? lines : [dim("没有留存任务书", o.color)],
      steps: 0,
      file: briefPath(job),
    };
  }
  if (o.tab === 1) {
    const reports = reader.reports(job);
    const shown = reports[o.step];
    if (!shown) {
      const lost = job.status === "done" && job.transport === "host" ? `第 ${job.turn} 轮的报告副本缺失` : "还没有报告";
      return { tabs: JOB_TABS, lines: [dim(lost, o.color)], steps: 0, file: null };
    }
    const turns = reports.length > 1 ? ` · ${o.step + 1}/${reports.length} · [ ] 翻看其他轮` : "";
    const text = reader.text(shown.path);
    const lines = [dim(`${shown.label}${turns}`, o.color), ...body(text ?? "（读不到这份报告）", o.width)];
    return { tabs: JOB_TABS, lines, steps: reports.length, stepName: "切换轮次", file: shown.path };
  }
  if (o.tab === 2) {
    const lines = reader.transcript(job, { width: o.width, color: o.color, utf8: true, timeZone: o.timeZone });
    const empty = lines.every((line) => line.trim() === "");
    return { tabs: JOB_TABS, lines: empty ? [dim("没有动态记录", o.color)] : lines, steps: 0, file: null, tail: true };
  }
  const materials = materialsFor(item.group.materials, [job.id]);
  return {
    tabs: JOB_TABS,
    lines: materialLines(materials, [job.id], reader, o),
    steps: materials.length,
    stepName: "切换材料",
    file: materials[o.step]?.path ?? null,
    focus: 0,
  };
}
