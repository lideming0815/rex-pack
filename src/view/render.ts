// The session panel as lines of text: checkouts and their jobs above, the selected one's pages below.
import * as fmt from "../ui/format.ts";
import type { Delta } from "./checkout.ts";
import {
  checkedElsewhere,
  type Group,
  type Item,
  isActive,
  nowText,
  type Row,
  staleReview,
  summarizeChecks,
  timeText,
  whoText,
} from "./model.ts";

const { bold, cyan, dim, displayWidth, green, red, singleLine, truncateWidth } = fmt;
const yellow = (text: string, color: boolean) => fmt.paint(text, "\x1b[33m", color);

export interface Screen {
  width: number;
  height: number;
  color: boolean;
  timeZone?: string | undefined;
}
export interface Frame {
  title: string;
  /** Which work is listed, when one agent session can be told from the rest. */
  showing: { mine: boolean; text: string } | null;
  /** When the reviews were last looked up, as a clock time; null while the first lookup runs. */
  checkedAt: string | null;
  items: Item[];
  selected: number;
  tabs: readonly string[];
  tab: number;
  lines: string[];
  scroll: number;
  /** What the last key did, on lines of its own above the keys. */
  notice: string[];
  hint: string;
  nowMs: number;
  tick: number;
}

/** How the height splits: a title, the list, the tab bar, the page, a notice, the keys. The list takes at most half. */
export function layout(height: number, items: number, notice = 0): { list: number; body: number } {
  const room = Math.max(2, height - 3);
  const list = Math.max(1, Math.min(items, Math.max(3, Math.floor(room / 2)), room - 1));
  return { list, body: Math.max(1, room - list - notice) };
}

const fit = (text: string, width: number): string => {
  const cut = truncateWidth(text, Math.max(0, width));
  return `${cut}${" ".repeat(Math.max(0, width - displayWidth(cut)))}`;
};
const spinner = (tick: number): string => fmt.SPINNER_UTF8[tick % fmt.SPINNER_UTF8.length] as string;
/** Left and right text on one line; the left gives way when both do not fit. */
function spread(left: string, right: string, width: number): string {
  const room = width - displayWidth(right) - (right ? 2 : 0);
  return right ? `${fit(left, room)}  ${right}` : truncateWidth(left, width);
}

function reviewText(group: Group, tick: number, color: boolean): string {
  const { review } = group;
  if (review === "none") return "";
  if (review === "pending") return dim("查询 PR…", color);
  if (!review.ok) return dim("PR 状态不可用", color);
  const found = review.review;
  if (found === null) return dim("没有 PR", color);
  const github = found.kind === "PR";
  const checks = summarizeChecks(found.checks, found);
  const text = `${github ? "CI" : "流水线"} ${checks.state === "running" ? `${spinner(tick)} ` : ""}${checks.text}`;
  const paint = { pass: green, fail: red, running: cyan, none: dim }[checks.state];
  const elsewhere = checkedElsewhere(found) ? " ⚠ 检查跑在另一提交" : "";
  const stale = yellow(staleReview(group) ? " ⚠ 非当前提交" : elsewhere, color);
  const state = `${found.state}${found.draft ? " draft" : ""}`;
  return `${found.kind} ${github ? "#" : "!"}${found.number} ${state} · ${paint(text, color)}${stale}`;
}

/** Lines added in green and removed in red, as `+2,103 -101`; a side with nothing is dimmed. */
export function deltaText(delta: Delta, color: boolean): string {
  const side = (sign: string, count: number, paint: typeof green) =>
    (count ? paint : dim)(`${sign}${count.toLocaleString("en-US")}`, color);
  return `${side("+", delta.added, green)} ${side("-", delta.deleted, red)}`;
}

/** The delta sits next to the branch, so a narrow panel drops the commit and the dirty count before it. */
function groupLine(group: Group, frame: Frame, s: Screen): string {
  const c = group.checkout;
  const faint = (text: string) => dim(text, s.color);
  const changed = c.delta && (c.delta.added || c.delta.deleted) ? deltaText(c.delta, s.color) : null;
  const git = [
    faint(c.branch ? `🌿 ${singleLine(c.branch)}` : "游离 HEAD"),
    changed,
    faint(c.head?.slice(0, 8) ?? "没有提交"),
    faint(c.dirty ? `${c.dirty} 个文件未提交` : "干净"),
  ].filter(Boolean);
  const other = { missing: "目录已不存在", plain: "不是 git 仓库", unreadable: "git 状态读不出" };
  if (group.rows.length === 0) git.push(faint("还没派过子会话"));
  const state = c.state === "git" ? git.join(faint(" · ")) : faint(other[c.state]);
  return spread(`▾ ${bold(singleLine(c.name), s.color)} ${state}`, reviewText(group, frame.tick, s.color), s.width);
}

const ICONS = {
  asking: "?",
  waiting: "⏳",
  returned: "✓",
  no_report: "✕",
  failed: "✕",
  cancelled: "–",
  unstarted: "·",
};
function icon(row: Row, tick: number, color: boolean): string {
  if (row.state === "running") return cyan(spinner(tick), color);
  const mark = ICONS[row.state];
  if (row.state === "returned") return green(mark, color);
  if (row.state === "asking" || row.state === "waiting") return yellow(mark, color);
  return row.state === "cancelled" || row.state === "unstarted" ? dim(mark, color) : red(mark, color);
}

/** One job: who, which task, what now or what came back, how long, which turn. Narrow panels drop the turn. */
function rowLine(row: Row, frame: Frame, s: Screen): string {
  const who = whoText(row.job);
  const name = `${singleLine(who.name)}${who.tool ? ` ${dim(singleLine(who.tool), s.color)}` : ""}`;
  const lead = `  ${icon(row, frame.tick, s.color)} `;
  const [whoWidth, timeWidth, turnWidth] = [Math.min(18, Math.floor(s.width / 4)), 12, s.width >= 90 ? 8 : 0];
  const gaps = turnWidth ? 8 : 6;
  const rest = Math.max(8, s.width - displayWidth(lead) - whoWidth - timeWidth - turnWidth - gaps);
  const taskWidth = Math.floor(rest * 0.4);
  const now = singleLine(nowText(row, s.timeZone));
  const said = row.state === "asking" ? yellow(now, s.color) : isActive(row) ? now : dim(now, s.color);
  const cells = [
    fit(name, whoWidth),
    fit(singleLine(row.facts.task), taskWidth),
    fit(said, rest - taskWidth),
    fit(dim(timeText(row, frame.nowMs), s.color), timeWidth),
    ...(turnWidth ? [dim(row.job.turn ? `第 ${row.job.turn} 轮` : "", s.color)] : []),
  ];
  return truncateWidth(`${lead}${cells.join("  ")}`, s.width);
}

function titleLine(frame: Frame, s: Screen): string {
  const rows = frame.items.flatMap((item) => (item.row ? [item.row] : []));
  const open = rows.filter(isActive).length;
  const groups = frame.items.length - rows.length;
  const ended = rows.length ? "都已结束" : "还没有派出过";
  const counts = `${groups} 个工作区 · ${rows.length} 个子会话 · ${open ? `${open} 个没结束` : ended}`;
  const checked = frame.checkedAt === null ? "正在查询 CI…" : `CI 查询于 ${frame.checkedAt}`;
  const scope = frame.showing ? `${frame.showing.text} · ` : "";
  return spread(` ${bold(singleLine(frame.title), s.color)} · ${scope}${counts}`, dim(checked, s.color), s.width);
}

function tabLine(frame: Frame, body: number, s: Screen): string {
  const tabs = frame.tabs.map((tab, index) =>
    index === frame.tab ? bold(`[${tab}]`, s.color) : dim(` ${tab} `, s.color),
  );
  const last = Math.min(frame.lines.length, frame.scroll + body);
  const range = frame.lines.length > body ? ` ${frame.scroll + 1}-${last}/${frame.lines.length} ` : "";
  const left = `─ ${tabs.join("")} `;
  const rule = "─".repeat(Math.max(0, s.width - displayWidth(left) - displayWidth(range)));
  return truncateWidth(`${dim("─ ", s.color)}${tabs.join("")} ${dim(`${rule}${range}`, s.color)}`, s.width);
}

const plain = (text: string): string => text.replace(fmt.ANSI_SGR_TOKEN_RE, "");

/** The whole panel, none of its lines wider than `width`: exactly `height` of them unless `split` says otherwise. */
export function renderFrame(
  frame: Frame,
  s: Screen,
  split = layout(s.height, frame.items.length, frame.notice.length),
): string[] {
  const { list, body } = split;
  const top = Math.max(0, Math.min(frame.selected - Math.floor(list / 2), frame.items.length - list));
  const rows = frame.items.slice(top, top + list).map((item, index) => {
    const line = item.row ? rowLine(item.row, frame, s) : groupLine(item.group, frame, s);
    if (top + index !== frame.selected) return line;
    return s.color ? `\x1b[7m${fit(plain(line), s.width)}\x1b[0m` : `>${plain(line).slice(1)}`;
  });
  const none = frame.showing?.mine ? "当前会话还没有派出子会话，按 a 看整个窗口" : "这个会话还没有派出子会话";
  if (rows.length === 0) rows.push(dim(`  ${none}`, s.color));
  const page = frame.lines.slice(frame.scroll, frame.scroll + body).map((line) => truncateWidth(` ${line}`, s.width));
  const blank = (count: number) => Array<string>(Math.max(0, count)).fill("");
  return [
    titleLine(frame, s),
    ...rows,
    ...blank(list - rows.length),
    tabLine(frame, body, s),
    ...page,
    ...blank(body - page.length),
    ...frame.notice.slice(0, Math.max(0, s.height - 3 - list - body)).map((line) => truncateWidth(` ${line}`, s.width)),
    truncateWidth(dim(` ${frame.hint}`, s.color), s.width),
  ];
}
