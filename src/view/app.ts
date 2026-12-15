// The interactive session panel redraws as the jobs move.
import { canReopen } from "../transport.ts";
import { singleLine, wrapWidth } from "../ui/format.ts";
import { type Detail, detailOf } from "./detail.ts";
import type { Loader } from "./load.ts";
import { type Group, type Item, isActive, itemsOf } from "./model.ts";
import { type Frame, layout, renderFrame, type Screen } from "./render.ts";
import type { JobReader } from "./sources.ts";

/** What the panel may do outside itself. It never answers, approves, sends or cancels. */
export interface Actions {
  focus(block: string, acrossSessions?: boolean): Promise<boolean>;
  reopen?(id: string): Promise<string>;
  /** Null once it is open, else why it is not. */
  open(target: string): Promise<string | null>;
}
export interface PanelDeps {
  input: Pick<NodeJS.ReadStream, "on" | "off" | "setRawMode" | "resume" | "pause">;
  output: Pick<NodeJS.WriteStream, "write" | "on" | "off"> & { columns?: number; rows?: number };
  loader: Loader;
  reader: JobReader;
  actions: Actions;
  title: string;
  /** The pane the panel was opened from: its job, if it is one, starts selected. */
  from: string | null;
  materialsNamed: boolean;
  color: boolean;
  timeZone: string;
}

/** The keys that do something on this page. */
function hintOf(item: Item | undefined, detail: Detail, showing: Loader["showing"]): string {
  const keys = [
    "↑↓ 选择",
    activate(item, startUi()).effect && (item?.row ? (item.row.job.block_id ? "⏎ 跳转" : "⏎ 重开并跳转") : "⏎ 打开 PR"),
    detail.tabs.length > 1 && "Tab 切页",
    detail.steps > 1 && detail.stepName && `[ ] ${detail.stepName}`,
    "PgUp/PgDn 滚动",
    detail.file && "o 用应用打开",
    item && (item.row ? "y 复制 ID" : "y 复制路径"),
    showing && `a ${showing.mine ? "看整个窗口" : "只看当前会话"}`,
    "r 刷新",
    "q 关闭",
  ];
  return keys.filter(Boolean).join(" · ");
}
const noticeOf = (ui: Ui, width: number): string[] => (ui.toast ? wrapWidth(ui.toast, Math.max(10, width - 2)) : []);
const TICK_MS = 500;
const LOCAL_EVERY = 4;
const REMOTE_EVERY = 120;
const KEYS: Record<string, string> = {
  "\x1b[A": "up",
  "\x1bOA": "up",
  "\x1b[B": "down",
  "\x1bOB": "down",
  "\x1b[5~": "pageup",
  "\x1b[6~": "pagedown",
  "\x1b[Z": "backtab",
  "\x1b": "escape",
  "\r": "enter",
  "\n": "enter",
  "\t": "tab",
  "\x03": "quit",
  k: "up",
  j: "down",
  q: "quit",
  " ": "pagedown",
};
/** The keys in one chunk of raw input. A lone ESC is the Escape key; an unknown sequence is dropped. */
export function parseKeys(chunk: string): string[] {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal key sequences start with ESC.
  const tokens = chunk.match(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Z]|[\s\S]/gu) ?? [];
  return tokens.flatMap((token) => (KEYS[token] ? [KEYS[token]] : token.length === 1 && token >= " " ? [token] : []));
}

export interface Ui {
  /** The selected item's key; null selects the default. */
  key: string | null;
  tab: number;
  step: number;
  /** Lines scrolled from the top of the page; null is the page's own start. */
  scroll: number | null;
  toast: string | null;
}
export const startUi = (): Ui => ({ key: null, tab: 0, step: 0, scroll: null, toast: null });

/** The item `ui` selects: its own, else the job of the pane it was opened from, else the first unfinished job. */
export function selectedIndex(items: Item[], ui: Ui, from: string | null): number {
  const own = items.findIndex((item) => item.key === ui.key);
  if (own >= 0) return own;
  const opener = items.findIndex((item) => from !== null && item.row?.job.block_id === from);
  if (opener >= 0) return opener;
  return Math.max(
    0,
    items.findIndex((item) => item.row && isActive(item.row)),
  );
}

export type Effect =
  | { kind: "quit" }
  | { kind: "refresh" }
  | { kind: "scope" }
  | { kind: "focus"; block: string }
  | { kind: "reopen"; id: string }
  | { kind: "open"; target: string }
  | { kind: "copy"; text: string };
type Reduced = { ui: Ui; effect?: Effect };
interface Position {
  items: Item[];
  index: number;
  detail: Detail;
  body: number;
  scroll: number;
}

function activate(item: Item | undefined, ui: Ui): Reduced {
  if (!item) return { ui };
  if (item.row) {
    const { job } = item.row;
    if (canReopen(job)) return { ui, effect: { kind: "reopen", id: job.id } };
    const block = job.block_id;
    return block
      ? { ui, effect: { kind: "focus", block } }
      : { ui: { ...ui, toast: "这个子会话的窗格已经关闭，内容都在下面几页里" } };
  }
  const review = item.group.review;
  const url = review !== "pending" && review !== "none" && review.ok ? review.review?.url : undefined;
  return url ? { ui, effect: { kind: "open", target: url } } : { ui: { ...ui, toast: "这个工作区没有可打开的 PR" } };
}

/** One key applied to the panel's state; anything that reaches outside the panel comes back as an effect. */
export function pressKey(ui: Ui, key: string, at: Position): Reduced {
  const { items, index, detail, body } = at;
  const item = items[index];
  const quiet: Ui = { ...ui, toast: null };
  const page = { step: 0, scroll: null };
  const select = (next: number): Reduced => {
    const target = items[Math.max(0, Math.min(items.length - 1, next))];
    return { ui: { ...quiet, ...page, key: target?.key ?? null, tab: target?.row && item?.row ? ui.tab : 0 } };
  };
  const tab = (next: number): Reduced => {
    const count = detail.tabs.length;
    return { ui: { ...quiet, ...page, key: item?.key ?? null, tab: ((next % count) + count) % count } };
  };
  const top = Math.max(0, detail.lines.length - body);
  const scroll = (by: number): Reduced => ({ ui: { ...quiet, scroll: Math.max(0, Math.min(top, at.scroll + by)) } });
  const step = (by: number): Reduced => {
    const next = Math.max(0, Math.min(detail.steps - 1, ui.step + by));
    return { ui: { ...quiet, step: next, scroll: detail.focus ?? null } };
  };
  if (key === "quit" || key === "escape") return { ui, effect: { kind: "quit" } };
  if (key === "up" || key === "down") return select(index + (key === "up" ? -1 : 1));
  if (key === "tab" || key === "backtab") return tab(ui.tab + (key === "tab" ? 1 : -1));
  if (/^[1-9]$/.test(key)) return Number(key) <= detail.tabs.length ? tab(Number(key) - 1) : { ui: quiet };
  if (key === "pageup" || key === "pagedown") return scroll((key === "pageup" ? -1 : 1) * Math.max(1, body - 1));
  if (key === "[" || key === "]") return step(key === "[" ? -1 : 1);
  if (key === "enter") return activate(item, quiet);
  if (key === "r") return { ui: { ...quiet, toast: "正在刷新…" }, effect: { kind: "refresh" } };
  if (key === "a") return { ui: { ...quiet, ...page }, effect: { kind: "scope" } };
  if (key === "o") {
    return detail.file
      ? { ui: quiet, effect: { kind: "open", target: detail.file } }
      : { ui: { ...quiet, toast: "这一页没有可打开的文件" } };
  }
  if (key === "y" && item) {
    return { ui: quiet, effect: { kind: "copy", text: item.row ? item.row.job.id : item.group.checkout.root } };
  }
  return { ui: quiet };
}

/** Everything one drawing needs, worked out from the model and the panel's state. */
export function compose(
  groups: Group[],
  ui: Ui,
  deps: Pick<PanelDeps, "reader" | "from" | "materialsNamed" | "title" | "timeZone">,
  s: Screen,
  split?: { list: number; body: number },
) {
  const items = itemsOf(groups);
  const index = selectedIndex(items, ui, deps.from);
  const item = items[index];
  const { body } = split ?? layout(s.height, items.length, noticeOf(ui, s.width).length);
  const wanted = {
    ...{ width: Math.max(10, s.width - 2), color: s.color, tab: item?.row ? ui.tab : 0, step: ui.step },
    // Printed once (the only caller that gives a split), the panel is a summary: no file contents.
    preview: split === undefined,
  };
  const empty: Detail = { tabs: [], lines: [], steps: 0, file: null };
  const detail = item
    ? detailOf(item, deps.reader, { ...wanted, materialsNamed: deps.materialsNamed, timeZone: deps.timeZone })
    : empty;
  const top = Math.max(0, detail.lines.length - body);
  // Unscrolled, a page starts at its top, and a transcript at its end.
  const start = detail.tail ? top : 0;
  return { items, index, detail, body, scroll: Math.min(top, ui.scroll ?? start), tab: wanted.tab };
}

const clockOf = (at: number, timeZone: string): string =>
  new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone }).format(
    new Date(at),
  );

export function frameOf(
  groups: Group[],
  ui: Ui,
  deps: PanelDeps | OnceDeps,
  s: Screen,
  tick: number,
  split?: { list: number; body: number },
): Frame {
  const at = compose(groups, ui, deps, s, split);
  const checkedAt = deps.loader.checkedAt === null ? null : clockOf(deps.loader.checkedAt, deps.timeZone);
  const view = {
    items: at.items,
    selected: at.index,
    tabs: at.detail.tabs,
    tab: at.tab,
    lines: at.detail.lines,
    scroll: at.scroll,
  };
  const below = { notice: noticeOf(ui, s.width), hint: hintOf(at.items[at.index], at.detail, deps.loader.showing) };
  return { ...view, ...below, title: deps.title, showing: deps.loader.showing, checkedAt, nowMs: Date.now(), tick };
}

type OnceDeps = Pick<PanelDeps, "loader" | "reader" | "title" | "from" | "materialsNamed" | "timeZone">;
/** The panel printed once, whole: every item, then the selected one's first page. */
export async function printOnce(deps: OnceDeps, s: Omit<Screen, "height">): Promise<string> {
  await deps.loader.remote();
  const groups = await deps.loader.local();
  const screen = { ...s, height: 0 };
  const sized = compose(groups, startUi(), deps, screen, { list: 0, body: 0 });
  const split = { list: Math.max(1, sized.items.length), body: Math.max(1, sized.detail.lines.length) };
  const lines = renderFrame(frameOf(groups, startUi(), deps, screen, 0, split), screen, split);
  return `${lines.slice(0, -1).join("\n")}\n`;
}

async function jump(actions: Actions, effect: Extract<Effect, { kind: "focus" | "reopen" }>, signal: AbortSignal) {
  try {
    const block = effect.kind === "focus" ? effect.block : await actions.reopen?.(effect.id);
    if (block && !signal.aborted && (await actions.focus(block, effect.kind === "reopen"))) return null;
    return "跳不过去：这个窗格已经不在了";
  } catch (error) {
    return `无法重开：${singleLine(error instanceof Error ? error.message : String(error))}`;
  }
}

/** Run the panel until it is closed. Resolves to the exit code. */
export function runPanel(deps: PanelDeps): Promise<number> {
  const { input, output, loader } = deps;
  let ui = startUi();
  let groups: Group[] = [];
  let tick = 0;
  let busy = false;
  let opening = false;
  const leaving = new AbortController();
  const screen = (): Screen => ({
    width: output.columns ?? 100,
    height: output.rows ?? 30,
    color: deps.color,
    timeZone: deps.timeZone,
  });
  // INVARIANT: nothing is written once the panel has left the alternate screen, whatever was still under way.
  const draw = () => {
    if (leaving.signal.aborted) return;
    const lines = renderFrame(frameOf(groups, ui, deps, screen(), tick), screen());
    // Each line is cleared before it is written: clearing after a full-width line would erase its last column.
    output.write(`\x1b[?2026h\x1b[H${lines.map((line) => `\x1b[2K${line}\x1b[0m`).join("\r\n")}\x1b[?2026l`);
  };
  const refresh = async (remote: boolean) => {
    if (busy) return;
    busy = true;
    try {
      if (remote) await loader.remote(leaving.signal);
      groups = await loader.local(leaving.signal);
      if (remote && ui.toast === "正在刷新…") ui = { ...ui, toast: null };
    } catch (error) {
      ui = { ...ui, toast: `读取失败：${error instanceof Error ? error.message : String(error)}` };
    } finally {
      busy = false;
    }
    draw();
  };
  return new Promise((done) => {
    const close = (code: number) => {
      if (leaving.signal.aborted) return;
      leaving.abort();
      clearInterval(timer);
      input.off("data", onData);
      output.off("resize", draw);
      input.setRawMode?.(false);
      input.pause();
      output.write("\x1b[?25h\x1b[?1049l");
      done(code);
    };
    const run = async (effect: Effect) => {
      if (effect.kind === "quit") return close(0);
      if (effect.kind === "refresh") return void refresh(true);
      if (effect.kind === "scope") {
        const { showing } = loader;
        loader.all = showing?.mine ?? false;
        ui = {
          ...ui,
          toast: showing && loader.showing?.text === showing.text ? "认不出当前会话，只能看整个窗口" : null,
        };
        return void refresh(false);
      }
      if (effect.kind === "copy") {
        output.write(`\x1b]52;c;${Buffer.from(effect.text).toString("base64")}\x07`);
        ui = { ...ui, toast: `已复制 ${effect.text}` };
      } else if (effect.kind === "reopen" || effect.kind === "focus") {
        if (opening) return;
        opening = true;
        if (effect.kind === "reopen") ui = { ...ui, toast: "正在查找原对话…" };
        const toast = await jump(deps.actions, effect, leaving.signal);
        opening = false;
        if (toast === null) return close(0);
        ui = { ...ui, toast };
      } else {
        const failed = await deps.actions.open(effect.target);
        ui = { ...ui, toast: failed === null ? `已打开 ${effect.target}` : `打不开：${failed} · ${effect.target}` };
      }
      draw();
    };
    const onData = (chunk: Buffer | string) => {
      for (const key of parseKeys(chunk.toString())) {
        if (leaving.signal.aborted) return;
        const reduced = pressKey(ui, key, compose(groups, ui, deps, screen()));
        ui = reduced.ui;
        if (reduced.effect) void run(reduced.effect);
      }
      draw();
    };
    const timer = setInterval(() => {
      tick += 1;
      if (tick % REMOTE_EVERY === 0) void refresh(true);
      else if (tick % LOCAL_EVERY === 0) void refresh(false);
      else if (groups.some((group) => group.review === "pending" || group.rows.some(isActive))) draw();
    }, TICK_MS);
    output.write("\x1b[?1049h\x1b[?25l");
    input.setRawMode?.(true);
    input.resume();
    input.on("data", onData);
    output.on("resize", draw);
    void refresh(false).then(() => refresh(true));
  });
}
