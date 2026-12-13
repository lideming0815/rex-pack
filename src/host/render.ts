import { briefTask, headline, reportHeadline } from "../protocol/brief.ts";
import { type Approvals, PROVIDER_LABELS } from "../protocol/common.ts";
import type { LogEvent, PendingRequest } from "../protocol/host.ts";
import { asksSecret, type Failure, type ToolKind, type ToolProgress } from "../protocol/session.ts";
import * as fmt from "../ui/format.ts";
import { answeredOf, type Resolved, renderRequest, renderResolved } from "./render-request.ts";

export { renderQuestionPrompt, renderRequestCard } from "./render-request.ts";

/** The pane's render options; `jobDir` lets a report path be shown short and linked. */
export type PaneOptions = fmt.RenderOptions & { jobDir?: string | undefined };
type RenderOptions = PaneOptions;
/** Files the view reads on demand: the log records a turn's input and report only by hash. */
export interface ViewSources {
  turnInput?: (turn: number) => string | null;
  reportTitle?: (turn: number) => string | null;
  /** Where the report a turn saved is kept: the turn's own copy, which a later turn never overwrites. */
  reportPath?: (turn: number) => string | null;
}
const { bold, cyan, dim, displayWidth, formatClock, formatDuration, green, red, renderBox } = fmt;
const { MAX_CONTENT_WIDTH, MIN_LIVE_WIDTH, SPINNER_ASCII, SPINNER_UTF8, renderProgressBar, shortenPath } = fmt;
const { singleLine, stripUnsafeControls, truncateWidth, wrapWidth, wrapWidthWithFirstLine } = fmt;
const seg = (on: unknown, text: string): string => (on ? ` · ${text}` : "");

const EVENT_TEXT: { [K in LogEvent["type"]]: (e: Extract<LogEvent, { type: K }>) => string } = {
  "host.started": (e) => `Host started (pid ${e.pid}${e.epoch > 1 ? `, epoch ${e.epoch}` : ""})`,
  "provider.spawned": (e) => `Provider started (pid ${e.pid})`,
  "provider.spawn_unverified": () => "Provider process identity could not be verified",
  "session.ready": (e) => `Ready${seg(e.model, `${e.model}`)}${seg(e.speed, `speed ${e.speed}`)}`,
  "session.identified": () => "Provider session identified",
  "session.failed": (e) => e.failure.message,
  "session.exited": (e) => `Provider exited${e.code === null ? "" : ` (${e.code})`}`,
  "turn.accepted": (e) => `Turn ${e.turn} accepted (${e.by})`,
  "turn.steered": (e) => `Turn ${e.turn} steered (cli)`,
  "turn.dispatching": (e) => `Turn ${e.turn} dispatching (epoch ${e.epoch})`,
  "turn.confirmed": (e) => `Turn ${e.turn} confirmed (${e.evidence})`,
  "turn.started": (e) => `Turn ${e.turn} started`,
  "turn.waiting": (e) =>
    `Turn ${e.turn} ${e.reason === "usage_limit" ? `waiting for the usage limit to reset at ${e.resetAt}` : `retrying at ${e.resetAt} (attempt ${e.attempt})`} · ${e.failure.message}`,
  "turn.probed": (e) =>
    `Turn ${e.turn} probed after ${Math.round(e.quietMs / 1000)} s quiet: ${e.state}${seg(e.detail, `${e.detail}`)}`,
  "turn.ended": (e) =>
    `Turn ${e.turn} ${e.status}${seg(e.model, `${e.model}`)}${seg(e.speed, `speed ${e.speed}`)}${seg(e.speed_note, `${e.speed_note}`)}${seg(e.interruptionReason, `${e.interruptionReason?.replace(/_/g, " ")}`)}${seg(e.failure, `${e.failure?.message}`)}${seg(e.held, "held for inspection")}`,
  message: (e) => e.text,
  tool: (e) => `[${e.status}] ${e.title}`,
  model: (e) => `Serving model: ${e.model}`,
  "request.opened": (e) => renderRequest(e.request).trimEnd(),
  "request.resolved": (e) => `${e.id} ${e.outcome}${e.persist ? ` (${e.persist})` : ""} (${e.by})`,
  "request.delivered": (e) => `${e.id} delivered to the provider`,
};

export function renderEvents(events: LogEvent[]): string {
  const text = (e: LogEvent) => (EVENT_TEXT[e.type] as (e: LogEvent) => string)(e);
  return events.map((e) => `${e.seq} ${e.at} ${stripUnsafeControls(text(e))}`).join("\n");
}

/** Rex's pane status. `msg` is shown with the state (sent base64 so it can hold any text). */
export function statusOsc(state: "idle" | "working" | "blocked" | "done" | "error", msg?: string): string {
  const note = msg === undefined ? "" : `:msg=${Buffer.from(msg, "utf8").toString("base64")}`;
  return `\x1b]7501;state=${state}:app=rex-pack${note}\x1b\\`;
}

/** A reset time as a short wall clock ("3:37 PM"), with the date too when it is a day or more away. */
function formatResetClock(iso: string, nowMs: number, timeZone?: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const far = ms - nowMs >= 20 * 3_600_000 ? ({ weekday: "short", month: "short", day: "numeric" } as const) : {};
  const options: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit", hour12: true, ...far };
  try {
    return new Intl.DateTimeFormat("en-US", { ...options, ...(timeZone ? { timeZone } : {}) }).format(ms);
  } catch {
    return `${new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(ms)} UTC`;
  }
}
export function waitingLine(w: WaitingView, nowMs: number, opts: Pick<RenderOptions, "utf8" | "timeZone">): string {
  const icon = opts.utf8 ? "⏳ " : "";
  const left = formatDuration(Math.max(0, w.resetAtMs - nowMs));
  if (w.reason !== "usage_limit") return `${icon}Retrying in ${left} (attempt ${w.attempt})`;
  const clock = formatResetClock(new Date(w.resetAtMs).toISOString(), nowMs, opts.timeZone);
  return `${icon}Usage limit. Resumes at ${clock} (in ${left})`;
}

interface HeaderInfo {
  worker: string;
  label?: string | undefined;
  provider: string;
  model: string | null;
  effort: string | null;
  speed?: string | null | undefined;
  speedPending?: boolean | undefined;
  approvals: Approvals;
  workdir: string;
  branch: string | null;
}
type ActionBase = {
  id: string;
  kind?: ToolKind | undefined;
  summary?: string | undefined;
  paths?: string[] | undefined;
};
type InProgressAction = ActionBase & { startedAtMs: number; progress?: ToolProgress | undefined };
type FinishedAction = ActionBase & {
  failed: boolean;
  noMatches?: boolean | undefined;
  exitCode?: number | undefined;
  durationMs?: number | undefined;
};
type FinishOutcome = {
  status: "completed" | "interrupted" | "failed";
  reportSaved: boolean;
  reportTitle?: string | undefined;
  reportPath?: string | undefined;
  failure?: Failure | undefined;
  durationMs: number | null;
};
type Headline = ReturnType<typeof headline>;

type CommitItem =
  | { kind: "header"; header: HeaderInfo }
  | { kind: "turn"; turn: number; at: string; label: string; input?: Headline }
  | { kind: "input"; label: string; input: Headline; leadingBlank?: true }
  | { kind: "narration"; text: string }
  | { kind: "action"; action: FinishedAction; leadingBlank?: true }
  | ({ kind: "resolved"; leadingBlank?: true } & Resolved)
  | { kind: "finish"; outcome: FinishOutcome }
  | { kind: "notice"; text: string; leadingBlank?: true };

/** A turn the host will continue by itself once `resetAtMs` passes. */
export type WaitingView = { reason: "usage_limit" | "backoff"; resetAtMs: number; attempt: number };

export interface ViewState {
  header: HeaderInfo;
  headerPrinted: boolean;
  phase: "starting" | "ready" | "working" | "waiting" | "blocked" | "done" | "failed" | "exited";
  waiting?: WaitingView | undefined;
  hostStartedAtMs: number | null;
  turn: number | null;
  turnStartedAtMs: number | null;
  actionCount: number;
  inProgress: Map<string, InProgressAction>;
  /** Tools that only carry a question to the requester: the question card already shows them. */
  askTools: Set<string>;
  completedIds: Set<string>;
  lastActionLabel: string | null;
  responding: boolean;
  afterNarration: boolean;
  pendingRequests: Map<string, PendingRequest>;
  /** A secret was asked for this turn, so its report is not quoted on screen: the worker may have written it there. */
  secretAsked: boolean;
}
type Reduced = { state: ViewState; commit: CommitItem[] };

/** Per kind: icon, past verb, present verb, then the past and present phrases used without a summary. */
const KINDS: Record<ToolKind, [string, string, string, string, string]> = {
  read: ["📖", "Read", "Reading", "Read file", "Reading file"],
  edit: ["✏\uFE0F", "Edited", "Editing", "Edited file", "Editing file"],
  run: ["⚡", "Ran", "Running", "Ran command", "Running command"],
  search: ["🔎", "Searched", "Searching", "Searched", "Searching"],
  test: ["🧪", "Ran tests", "Running tests", "Ran tests", "Running tests"],
  web: ["🌐", "Fetched", "Fetching", "Searched web", "Searching web"],
  agent: ["🤖", "Delegated", "Delegating", "Delegated", "Delegating"],
  other: ["🔧", "Ran", "Running", "Ran tool", "Running tool"],
};
const sepOf = (opts: Pick<RenderOptions, "utf8">): string => (opts.utf8 ? " · " : " | ");
const contentWidthOf = (o: RenderOptions) => Math.max(1, Math.min(Math.floor(o.width ?? 80), MAX_CONTENT_WIDTH));
const kindIcon = (k: ToolKind | undefined, o: RenderOptions) => (o.utf8 ? `${k ? KINDS[k][0] : "🔧"} ` : "");
const parseMs = (iso: string): number | null => (Number.isNaN(Date.parse(iso)) ? null : Date.parse(iso));
const quiet = () => ({ inProgress: new Map<string, InProgressAction>(), responding: false, afterNarration: false });
const defined = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter((e) => e[1] !== undefined)) as T;
const anyBlocking = (p: Map<string, PendingRequest>) =>
  [...p.values()].some((r) => r.blocking && r.kind !== "elicitation");
function providerLabel(provider: string): string {
  const clean = singleLine(provider);
  if (Object.hasOwn(PROVIDER_LABELS, clean)) return PROVIDER_LABELS[clean as keyof typeof PROVIDER_LABELS];
  return clean.length > 0 ? clean[0]!.toUpperCase() + clean.slice(1) : "Provider";
}
function shortenSummary({ kind, paths }: ActionBase, summary: string, workdir?: string, home?: string): string {
  const result = singleLine(summary);
  if (!workdir && !home) return result;
  const sp = (p: string) => shortenPath(p, workdir, home);
  if (paths && paths.length > 0) {
    let out = result;
    for (const p of [...paths].sort((a, b) => b.length - a.length)) {
      const clean = singleLine(p);
      const short = clean.length > 0 ? sp(clean) : clean;
      if (short !== clean && out.includes(clean)) out = out.split(clean).join(short);
    }
    return singleLine(out);
  }
  if (kind === "edit" && result.startsWith("Deleted ")) return `Deleted ${sp(result.slice(8))}`;
  const moveIdx = kind === "edit" && result.startsWith("Moved ") ? result.indexOf(" -> ") : -1;
  if (moveIdx > 6) return `Moved ${sp(result.slice(6, moveIdx))} -> ${sp(result.slice(moveIdx + 4))}`;
  if (kind === "read" || kind === "edit") {
    const m = (kind === "read" ? /^(.+?)( L\d+-\d+)$/ : /^(.+?)( \(\+\d+ files?\))$/).exec(result);
    return m ? `${sp(m[1]!)}${m[2]}` : sp(result);
  }
  const prefix = kind === "search" ? /^(?:files in |in )/.exec(result)?.[0] : undefined;
  return prefix ? `${prefix}${sp(result.slice(prefix.length))}` : result;
}
type PhraseOpts = { done: boolean; sep: string; workdir?: string | undefined; home?: string | undefined };
function actionPhrase(action: ActionBase, o: PhraseOpts): string {
  const { kind, done } = { ...action, ...o };
  const summary = action.summary !== undefined ? shortenSummary(action, action.summary, o.workdir, o.home) : undefined;
  if (kind === undefined) return done ? "Ran tool" : "Running tool";
  const [, past, present, pastBare, presentBare] = KINDS[kind];
  const verb = done ? past : present;
  if (kind === "test") return [verb, summary].filter((p) => p !== undefined && p.length > 0).join(o.sep);
  if (summary === undefined || summary.length === 0) return done ? pastBare : presentBare;
  if (kind === "other" && (summary === "Thinking" || summary === "Switching mode")) return summary;
  if (kind === "edit" && done && /^(?:Deleted|Moved) /.test(summary)) return summary;
  return `${verb} ${summary}`;
}

export function createViewState(header: HeaderInfo): ViewState {
  const sets = { askTools: new Set<string>(), completedIds: new Set<string>() };
  const empty = { ...quiet(), ...sets, pendingRequests: new Map<string, PendingRequest>() };
  const clock = { hostStartedAtMs: null, turn: null, turnStartedAtMs: null, actionCount: 0, lastActionLabel: null };
  return { ...empty, ...clock, header: { ...header }, headerPrinted: false, phase: "starting", secretAsked: false };
}
function afterBlank<T extends Extract<CommitItem, { leadingBlank?: true }>>(state: ViewState, item: T): T {
  return state.afterNarration ? { ...item, leadingBlank: true } : item;
}
function reduceTool(state: ViewState, event: Extract<LogEvent, { type: "tool" }>): Reduced {
  if (state.completedIds.has(event.id)) return { state, commit: [] };
  const atMs = parseMs(event.at);
  const prev = state.inProgress.get(event.id);
  const kind = event.kind ?? prev?.kind;
  const summary = event.summary ?? prev?.summary;
  const paths = event.paths ?? prev?.paths;
  const inProgress = new Map(state.inProgress);
  inProgress.delete(event.id);
  if (event.status === "started") {
    const progress = event.progress ?? prev?.progress;
    const startedAtMs = prev?.startedAtMs ?? atMs ?? 0;
    inProgress.set(event.id, defined({ id: event.id, startedAtMs, kind, summary, paths, progress }));
    return { state: { ...state, inProgress, responding: false }, commit: [] };
  }
  const noMatches = event.noMatches === true;
  const failed = !noMatches && (event.status === "failed" || (event.exitCode !== undefined && event.exitCode !== 0));
  // The question's card already showed what its tool did; a failure is always shown.
  if (state.askTools.has(event.id) && !failed) {
    const completedIds = new Set(state.completedIds).add(event.id);
    return { state: { ...state, inProgress, completedIds, responding: false }, commit: [] };
  }
  const durationMs = event.durationMs ?? (prev && atMs !== null ? Math.max(0, atMs - prev.startedAtMs) : undefined);
  const { exitCode } = event;
  const action = defined<FinishedAction>({ id: event.id, failed, kind, summary, paths, exitCode, durationMs });
  if (noMatches) action.noMatches = true;
  const { workdir } = state.header;
  const lastActionLabel = actionPhrase(action, { done: true, sep: " ", workdir });
  const counts = { completedIds: new Set(state.completedIds).add(event.id), actionCount: state.actionCount + 1 };
  const next: ViewState = { ...state, ...quiet(), inProgress, ...counts, lastActionLabel };
  return { state: next, commit: [afterBlank(state, { kind: "action", action })] };
}
function reduceResolved(state: ViewState, event: Extract<LogEvent, { type: "request.resolved" }>): Reduced {
  if (!state.pendingRequests.has(event.id)) return { state, commit: [] };
  const pendingRequests = new Map(state.pendingRequests);
  pendingRequests.delete(event.id);
  let phase = state.phase;
  if (anyBlocking(pendingRequests)) phase = "blocked";
  else if (phase !== "done" && phase !== "failed" && phase !== "exited") {
    if (state.turn !== null) phase = "working";
    else if (phase === "blocked") phase = state.headerPrinted ? "ready" : "starting";
  }
  const persist = event.persist ? { persist: event.persist } : {};
  const answered = answeredOf(state.pendingRequests.get(event.id), event.answers);
  const resolved = {
    id: event.id,
    outcome: event.outcome,
    by: event.by,
    ...persist,
    ...(answered ? { answered } : {}),
  };
  const item = afterBlank(state, { kind: "resolved", ...resolved });
  return { state: { ...state, pendingRequests, phase, afterNarration: false }, commit: [item] };
}

const TURN_LABELS = { pane: "typed here", retry: "retry", resume: "resume" } as const;

/** The tool a question arrived through: the one its request names, else the only one running that says nothing. */
function askToolFor(state: ViewState, request: PendingRequest): string | undefined {
  if (state.inProgress.has(request.nativeId)) return request.nativeId;
  const silent = [...state.inProgress.values()].filter((a) => (a.kind ?? "other") === "other" && !a.summary);
  // ponytail: with two candidates nothing says which asked, so neither is hidden; a tool ID on the request would.
  return silent.length === 1 ? silent[0]?.id : undefined;
}

export function reduceEvent(state: ViewState, event: LogEvent, sources: ViewSources = {}): Reduced {
  const blockedOr = (phase: ViewState["phase"]) => (anyBlocking(state.pendingRequests) ? "blocked" : phase);
  switch (event.type) {
    case "host.started":
      return { state: { ...state, hostStartedAtMs: parseMs(event.at) ?? state.hostStartedAtMs }, commit: [] };
    case "session.ready": {
      const header = { ...state.header, model: event.model ?? state.header.model, speed: event.speed ?? null };
      header.speedPending = false;
      const afterNarration = state.headerPrinted ? state.afterNarration : false;
      const next: ViewState = { ...state, header, headerPrinted: true, afterNarration, phase: blockedOr("ready") };
      return { state: next, commit: state.headerPrinted ? [] : [{ kind: "header", header }] };
    }
    case "session.failed": {
      const outcome: FinishOutcome = { status: "failed", reportSaved: false, failure: event.failure, durationMs: null };
      const commit: CommitItem[] = state.headerPrinted ? [] : [{ kind: "header", header: state.header }];
      commit.push({ kind: "finish", outcome });
      return { state: { ...state, ...quiet(), headerPrinted: true, phase: "failed" }, commit };
    }
    case "turn.accepted": {
      const sets = { askTools: new Set<string>(), completedIds: new Set<string>() };
      const fresh = { ...quiet(), ...sets, actionCount: 0, lastActionLabel: null, secretAsked: false };
      const turn = { turn: event.turn, turnStartedAtMs: parseMs(event.at), waiting: undefined };
      const next: ViewState = { ...state, ...fresh, ...turn, phase: blockedOr("working") };
      const typed = event.by === "cli" || event.by === "pane" ? sources.turnInput?.(event.turn) : null;
      const label = event.by === "cli" ? (event.turn === 1 ? "brief" : "follow-up") : TURN_LABELS[event.by];
      const input = typed ? { input: headline(briefTask(typed).task) } : {};
      return { state: next, commit: [{ kind: "turn", turn: event.turn, at: event.at, label, ...input }] };
    }
    case "turn.steered": {
      if (!event.text?.trim()) return { state, commit: [] };
      const item = afterBlank(state, { kind: "input", label: "steered", input: headline(event.text) });
      return { state: { ...state, afterNarration: false }, commit: [item] };
    }
    case "model":
      return { state: { ...state, header: { ...state.header, model: event.model } }, commit: [] };
    case "message": {
      const hasText = event.text.trim().length > 0;
      const changed = state.responding || (hasText && !state.afterNarration);
      const afterNarration = hasText || state.afterNarration;
      const next = changed ? { ...state, responding: false, afterNarration } : state;
      return { state: next, commit: hasText ? [{ kind: "narration", text: event.text }] : [] };
    }
    case "tool":
      return reduceTool(state, event);
    case "request.opened": {
      const { request } = event;
      const pendingRequests = new Map(state.pendingRequests).set(request.id, request);
      const asking = request.kind === "question" ? askToolFor(state, request) : undefined;
      const askTools = asking ? new Set(state.askTools).add(asking) : state.askTools;
      const secretAsked = state.secretAsked || asksSecret(request);
      const blocks = request.blocking && request.kind !== "elicitation";
      const afterNarration = request.kind !== "elicitation" ? false : state.afterNarration;
      const phase = blocks ? "blocked" : state.phase;
      return { state: { ...state, pendingRequests, askTools, secretAsked, phase, afterNarration }, commit: [] };
    }
    case "request.resolved":
      return reduceResolved(state, event);
    case "turn.ended": {
      const atMs = parseMs(event.at);
      const durationMs =
        state.turnStartedAtMs !== null && atMs !== null ? Math.max(0, atMs - state.turnStartedAtMs) : null;
      const outcome: FinishOutcome = { status: event.status, reportSaved: event.report !== null, durationMs };
      const reportTitle = event.report === null || state.secretAsked ? null : sources.reportTitle?.(event.turn);
      if (reportTitle) outcome.reportTitle = reportHeadline(reportTitle);
      const reportPath = reportTitle ? sources.reportPath?.(event.turn) : null;
      if (reportPath) outcome.reportPath = reportPath;
      if (event.failure !== undefined) outcome.failure = event.failure;
      const phase = event.status === "completed" ? "done" : "failed";
      const next: ViewState = { ...state, ...quiet(), completedIds: new Set(), waiting: undefined, phase };
      return { state: next, commit: [{ kind: "finish", outcome }] };
    }
    case "turn.waiting": {
      const text =
        event.reason === "usage_limit"
          ? `Usage limit reached: ${event.failure.message}. The turn continues by itself once it resets.`
          : `${event.failure.message}. Retrying (attempt ${event.attempt}).`;
      const waiting = { reason: event.reason, resetAtMs: parseMs(event.resetAt) ?? 0, attempt: event.attempt };
      return { state: { ...state, ...quiet(), phase: "waiting", waiting }, commit: reduceNotice(state, text).commit };
    }
    case "turn.probed": {
      const detail = event.detail ? ` (${event.detail})` : "";
      const idle = formatDuration(event.quietMs);
      return reduceNotice(state, `No activity for ${idle}; the provider reports the turn ${event.state}${detail}.`);
    }
    case "session.exited":
      return { state: { ...state, phase: "exited", responding: false }, commit: [] };
    default:
      return { state, commit: [] };
  }
}
export function reduceNotice(state: ViewState, text: string): Reduced {
  const next = state.afterNarration ? { ...state, afterNarration: false } : state;
  return { state: next, commit: [afterBlank(state, { kind: "notice", text })] };
}
const boxBase = (opts: RenderOptions) => ({ width: opts.width, utf8: opts.utf8, color: opts.color });
function fitPathTail(path: string, room: number, utf8: boolean): string {
  if (displayWidth(path) <= room) return path;
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const tail = `${utf8 ? "…" : "..."}/${parts.slice(i).join("/")}`;
    if (displayWidth(tail) <= room) return tail;
  }
  return path;
}

function renderHeader(header: HeaderInfo, opts: RenderOptions): string {
  const { utf8, color } = opts;
  const icon = (glyph: string) => (utf8 ? `${glyph} ` : "");
  const sep = utf8 ? "  ·  " : " | ";
  const opt = (v: string | null | undefined) => (v ? singleLine(v) : null);
  const h = header;
  const [label, model, effort, speed, branch] = [h.label, h.model, h.effort, h.speed, h.branch].map(opt);
  const line1 = [
    `${icon("🤖")}${bold(singleLine(header.worker), color)}${label ? dim(` (${label})`, color) : ""}`,
    `${providerLabel(header.provider)}${model ? ` ${cyan(model, color)}` : ""}`,
  ];
  if (effort) line1.push(`${icon("🧠")}${effort}`);
  if (speed && (header.speedPending || speed !== "default")) {
    line1.push(`${icon("⚡")}${speed}${header.speedPending ? " (requested)" : ""}`);
  }
  const grant = `${icon("🛡\uFE0F")}${header.approvals} approvals`;
  const guard = `${sep}${header.approvals === "full-access" ? fmt.paint(grant, "\x1b[33m", color) : grant}`;
  const room = Math.max(1, contentWidthOf(opts) - 4 - displayWidth(guard));
  while (line1.length > 2 && displayWidth(line1.join(sep)) > room) line1.pop();
  const lead = truncateWidth(line1.join(sep), room, utf8);
  const dir = singleLine(shortenPath(header.workdir, undefined, opts.home));
  const branchPart = branch ? `${sep}${icon("🌿")}${branch}` : "";
  const dirRoom = contentWidthOf(opts) - 4 - displayWidth(`${icon("📁")}${branchPart}`);
  const line2 = [`${icon("📁")}${fitPathTail(dir, dirRoom, utf8)}`];
  if (branch) line2.push(`${icon("🌿")}${cyan(branch, color)}`);
  const box = { ...boxBase(opts), borderColor: "dim", wrap: false, fit: true } as const;
  return renderBox([`${lead}${guard}`, line2.join(sep)], box);
}
function renderInput(label: string | null, input: Headline, opts: RenderOptions): string {
  const width = contentWidthOf(opts);
  const lead = `${width >= 24 ? "   " : ""}${opts.utf8 ? "↳" : "->"} ${label ? `${label}: ` : ""}`;
  const more = input.more > 0 ? ` (+${input.more} ${input.more === 1 ? "line" : "lines"})` : "";
  const room = Math.max(1, width - displayWidth(lead) - displayWidth(more));
  const text = truncateWidth(singleLine(input.line), room, opts.utf8);
  return truncateWidth(`${dim(lead, opts.color)}${text}${dim(more, opts.color)}`, width, opts.utf8);
}
function renderTurnHeader(item: Extract<CommitItem, { kind: "turn" }>, opts: RenderOptions): string {
  const marker = cyan(opts.utf8 ? "▶" : ">", opts.color);
  const sep = sepOf(opts);
  const note = `${sep}${formatClock(item.at, opts.timeZone)}${sep}${item.label}`;
  const line = ` ${marker} ${bold(`Turn ${item.turn}`, opts.color)}${dim(note, opts.color)}`;
  const head = `\n${truncateWidth(line, contentWidthOf(opts), opts.utf8)}`;
  return item.input ? `${head}\n${renderInput(null, item.input, opts)}` : head;
}

/** Narration without its leading blank lines, and with paths into the job folder cut down to the file name. */
function tidyNarration(text: string, jobDir: string | undefined): string {
  const body = text.replace(/^(?:[ \t]*\r?\n)+/, "");
  return jobDir ? body.replaceAll(`file://${jobDir}/`, "").replaceAll(`${jobDir}/`, "") : body;
}

function renderNarration(raw: string, opts: RenderOptions): string {
  const text = tidyNarration(raw, opts.jobDir);
  if (text.trim().length === 0) return "";
  const width = contentWidthOf(opts);
  if (width < 12) return wrapWidth(text, width).join("\n");
  const wide = width >= 24;
  const prefix = wide ? (opts.utf8 ? "   💬 " : "  > ") : opts.utf8 ? "💬 " : "> ";
  const room = width - displayWidth(prefix);
  const pad = wide ? " ".repeat(displayWidth(prefix)) : "";
  const wrapped = wide ? wrapWidth(text, room) : wrapWidthWithFirstLine(text, room, width);
  return wrapped.map((line, i) => (i === 0 ? prefix + line : line && pad + line)).join("\n");
}

function renderAction(action: FinishedAction, opts: RenderOptions): string {
  const width = contentWidthOf(opts);
  const { color, utf8 } = opts;
  const noMatches = action.noMatches === true;
  const failed = !noMatches && action.failed;
  const badge = utf8 ? (failed ? "❌" : "✅") : failed ? red("[fail]", color) : green("[ok]", color);
  const sep = sepOf(opts);
  const phrase = actionPhrase(action, { done: true, sep, workdir: opts.workdir, home: opts.home });
  const left = `${width >= 24 ? "   " : ""}${badge} ${kindIcon(action.kind, opts)}${phrase}${noMatches ? dim(`${sep}no matches`, color) : ""}`;
  const { exitCode, durationMs } = action;
  const exit = !noMatches && exitCode !== undefined && exitCode !== 0 ? red(`exit ${exitCode}`, color) : undefined;
  const dur = durationMs !== undefined && durationMs >= 100 ? dim(formatDuration(durationMs), color) : undefined;
  const candidates = [[exit, dur], [exit]]
    .map((c) => c.filter((x): x is string => x !== undefined))
    .filter((c, i, all) => c.length > 0 && (i === 0 || c.length !== all[i - 1]!.length));
  const leftWidth = displayWidth(left);
  for (const candidate of candidates) {
    const right = candidate.join("  ");
    const rightWidth = displayWidth(right);
    if (rightWidth >= width || Math.min(leftWidth, 12) + 2 + rightWidth > width) continue;
    const maxLeft = width - 2 - rightWidth;
    const fitted = leftWidth > maxLeft ? truncateWidth(left, maxLeft, utf8) : left;
    return `${fitted}${" ".repeat(Math.max(2, width - displayWidth(fitted) - rightWidth))}${right}`;
  }
  return truncateWidth(left, width, utf8);
}
/** The report by name, linked to the file where the terminal renders links, then its first line. */
function reportLine(title: string, path: string | undefined, opts: RenderOptions): string {
  const name = "result.md";
  const lead = `${opts.utf8 ? "📄 " : ""}${name}${sepOf(opts)}`;
  const text = truncateWidth(singleLine(title), Math.max(1, contentWidthOf(opts) - 4 - displayWidth(lead)), opts.utf8);
  const link = path && opts.color && contentWidthOf(opts) >= 24;
  const linked = link ? fmt.hyperlink(name, `file://${encodeURI(path)}`) : name;
  return `${lead.replace(name, linked)}${text}`;
}
function renderFinishCard(outcome: FinishOutcome, opts: RenderOptions): string {
  const { status, failure } = outcome;
  const { utf8, color } = opts;
  const dur = outcome.durationMs !== null ? formatDuration(outcome.durationMs) : null;
  let parts: string[];
  let note: string | undefined;
  if (status === "completed") {
    parts = [green(utf8 ? "🎉 Done" : "DONE", color), outcome.reportSaved ? "report saved" : "no report"];
  } else if (status === "interrupted") {
    parts = [utf8 ? "⏹ Interrupted" : "INTERRUPTED"];
    note = failure?.message ? singleLine(failure.message) : undefined;
  } else {
    const detail = failure ? [singleLine(failure.class), singleLine(failure.message)] : dur !== null ? [dur] : [];
    parts = [utf8 ? "💥 Failed" : "FAILED", ...detail];
    note = failure?.resetAt ? `Resets at ${singleLine(failure.resetAt)}` : undefined;
  }
  if (status !== "failed" && dur !== null) parts.push(dim(dur, color));
  const borderColor = status === "completed" ? "green" : status === "interrupted" ? "yellow" : "red";
  if (outcome.reportTitle) note = reportLine(outcome.reportTitle, outcome.reportPath, opts);
  const lines = note !== undefined ? [parts.join(sepOf(opts)), note] : [parts.join(sepOf(opts))];
  return renderBox(lines, { ...boxBase(opts), borderColor, fit: true, wrap: status === "failed" });
}
/** What the worker is doing right now, as the live footer words it. */
export function footerStatus(state: ViewState, opts: RenderOptions): { status: string; progress: string } {
  const sep = sepOf(opts);
  let active: InProgressAction | undefined;
  for (const entry of state.inProgress.values()) if (entry.progress !== undefined || !active?.progress) active = entry;
  const last = state.lastActionLabel ? `${sep}${singleLine(state.lastActionLabel)}` : "";
  const idle = state.responding ? (opts.utf8 ? "responding…" : "responding...") : `working${last}`;
  if (active === undefined) return { status: idle, progress: "" };
  const workdir = opts.workdir ?? state.header.workdir;
  const extra = state.inProgress.size > 1 ? ` (+${state.inProgress.size - 1})` : "";
  const status = `${kindIcon(active.kind, opts)}${actionPhrase(active, { done: false, sep, workdir, home: opts.home })}${extra}`;
  const p = active.progress;
  if (p === undefined) return { status, progress: "" };
  const counts = p.total !== undefined ? `${p.current}/${p.total}` : `${p.current}`;
  const label = p.label ? `${singleLine(p.label)} ` : "";
  return { status, progress: `${sep}${renderProgressBar(p.current, p.total, 8, opts.utf8)} ${label}${counts}` };
}
export function renderLiveFooter(state: ViewState, frame: number, nowMs: number, opts: RenderOptions): string | null {
  if (state.phase !== "starting" && state.phase !== "working" && state.phase !== "waiting") return null;
  if (opts.width === undefined || opts.width < MIN_LIVE_WIDTH) return null;
  const maxWidth = Math.floor(opts.width) - 1;
  const fit = (line: string) => truncateWidth(line, maxWidth, opts.utf8);
  if (state.phase === "waiting") return state.waiting ? fit(` ${waitingLine(state.waiting, nowMs, opts)}`) : null;
  const frames = opts.utf8 ? SPINNER_UTF8 : SPINNER_ASCII;
  const spin = cyan(frames[((Math.floor(frame) % frames.length) + frames.length) % frames.length]!, opts.color);
  const sep = sepOf(opts);
  const timer = `${sep}${opts.utf8 ? "⏱\uFE0F " : ""}`;
  const since = (ms: number) => formatDuration(Math.max(0, nowMs - ms));
  if (state.phase === "starting") {
    const elapsed = state.hostStartedAtMs !== null ? `${timer}${since(state.hostStartedAtMs)}` : "";
    return fit(` ${spin} starting ${singleLine(state.header.worker)}${dim(elapsed, opts.color)}`);
  }
  const { status, progress } = footerStatus(state, opts);
  const elapsed = state.turnStartedAtMs !== null ? since(state.turnStartedAtMs) : "0.0s";
  const actions = state.actionCount === 1 ? "1 action" : `${state.actionCount} actions`;
  return fit(` ${spin} ${status}${dim(`${timer}${elapsed}${sep}${actions}`, opts.color)}${progress}`);
}

export function renderCommit(item: CommitItem, opts: RenderOptions): string {
  const lead = "leadingBlank" in item && item.leadingBlank ? "\n" : "";
  const width = contentWidthOf(opts);
  const dimLine = (line: string) => dim(line, opts.color);
  switch (item.kind) {
    case "header":
      return `${renderHeader(item.header, opts)}\n`;
    case "turn":
      return `${renderTurnHeader(item, opts)}\n`;
    case "input":
      return `${lead}${renderInput(item.label, item.input, opts)}\n`;
    case "narration":
      return `${renderNarration(item.text, opts)}\n`;
    case "action":
      return `${lead}${renderAction(item.action, opts)}\n`;
    case "resolved":
      return `${lead}${renderResolved(item, opts, width)}\n`;
    case "finish":
      return `\n${renderFinishCard(item.outcome, opts)}\n`;
    default:
      return `${lead}${wrapWidth(item.text, width).map(dimLine).join("\n")}\n`;
  }
}
