// Approval and question cards for the worker pane, and the one line a settled request leaves behind.
import type { PendingRequest } from "../protocol/host.ts";
import { type ApprovalPersist, openAnswers } from "../protocol/session.ts";
import * as fmt from "../ui/format.ts";

const { dim, encodeGrantText, renderBox, sanitizeMultiline, singleLine, stripUnsafeControls, truncateWidth } = fmt;
type Question = NonNullable<PendingRequest["questions"]>[number];
/** `replay` draws a card for a request already settled: what was asked, without the keys to answer it. */
type CardOptions = fmt.RenderOptions & { questionFollows?: boolean | undefined; replay?: boolean | undefined };
/** One question and the answer it got; a secret answer is never carried, so it is null. */
export type Answered = { question: string; answer: string | null };
export type Resolved = { id: string; outcome: string; by: string; persist?: ApprovalPersist; answered?: Answered[] };

const questionLines = (q: Question): string[] => [q.text, ...(q.options?.length ? [q.options.join(" | ")] : [])];
function requestLines(r: PendingRequest, enc: (s: string) => string, pre: string[], questions: boolean): string[] {
  const [cmd, cwd, reason] = pre as [string, string, string];
  const lines: string[] = [];
  if (r.command) lines.push(cmd + enc(r.command));
  if (r.cwd) lines.push(cwd + enc(r.cwd));
  if (r.paths?.length) lines.push(...r.paths.map(enc));
  if (r.reason) lines.push(reason + enc(r.reason));
  if (r.scope === "call" && !r.persist?.length) lines.push("For this tool call only.");
  if (r.scope === "turn") lines.push("For the rest of this turn.");
  if (questions) for (const q of r.questions ?? []) lines.push(...questionLines(q));
  return lines;
}

/** The request as the event transcript prints it. */
export function renderRequest(request: PendingRequest): string {
  const body = requestLines(request, (s) => s, ["", "Directory: ", ""], true);
  return `${stripUnsafeControls([`┌ ${request.id} ${request.title}`, ...body, `└ ${request.id}`].join("\n"))}\n`;
}

/** What to type for one question. Its text and options are on the card, so only a later question is named again. */
export function renderQuestionPrompt(question: Question, index: number, total: number): string {
  const lines = [
    ...(total > 1 ? [`Question ${index + 1} of ${total}: ${question.text}`] : []),
    question.secret ? "Type your answer and press Enter. Input is hidden." : "Type your answer and press Enter.",
    "Type /decline to decline or //decline to answer with /decline.",
  ];
  return `${stripUnsafeControls(lines.join("\n"))}\n`;
}

function askedLines(questions: Question[]): string[] {
  const lines = (q: Question) => sanitizeMultiline(questionLines(q).join("\n")).split("\n");
  if (questions.length === 1) return lines(questions[0]!);
  return questions.flatMap((q, i) => lines(q).map((line, row) => (row === 0 ? `${i + 1}. ${line}` : `   ${line}`)));
}

export function renderRequestCard(request: PendingRequest, opts: CardOptions): string {
  const { utf8 } = opts;
  const isQuestion = request.kind === "question";
  const sep = utf8 ? " · " : " | ";
  const title = `${utf8 ? "✋ " : "! "}${isQuestion ? "Question" : "Approval needed"}${sep}${singleLine(request.id)}`;
  const icons = utf8 ? ["⚡ ", "📁 ", "💡 "] : ["$ ", "cwd: ", "reason: "];
  const inline = !opts.questionFollows;
  const asked = inline ? [] : askedLines(request.questions ?? []);
  const head = asked.length > 0 ? [] : [encodeGrantText(request.title)];
  const body = [...head, ...requestLines(request, encodeGrantText, icons, inline), ...asked];
  if (inline && !opts.replay) {
    const keys = utf8 ? "⌨️  " : "";
    const wide = utf8 ? "  ·  " : " | ";
    const persist = request.persist ?? [];
    const actions = isQuestion
      ? ["n [reason] to decline"]
      : persist.length
        ? [
            "y once",
            ...(persist.includes("session") ? ["s this session"] : []),
            ...(persist.includes("always") ? ["a always"] : []),
            "n [reason] to decline",
          ]
        : ["y to approve", "n [reason] to decline"];
    body.push("", `${keys}${actions.join(wide)}`);
  }
  const box = { width: opts.width, utf8, color: opts.color, title, wrap: true, preserveSpaces: true } as const;
  return `\n${renderBox(body, { ...box, borderColor: "yellow" })}\n\n`;
}

/** The questions a settled request asked, each with its logged answer. Undefined when the log holds none. */
export function answeredOf(
  request: PendingRequest | undefined,
  answers?: Record<string, string>,
): Answered[] | undefined {
  if (request?.kind !== "question") return undefined;
  const open = openAnswers(request, answers);
  const pairs = (request.questions ?? []).flatMap((q): Answered[] => {
    if (q.secret) return [{ question: q.text, answer: null }];
    return Object.hasOwn(open, q.id) ? [{ question: q.text, answer: open[q.id]! }] : [];
  });
  return pairs.length > 0 ? pairs : undefined;
}

/** One dim line for a settled request; an answered question shows what was asked and what was answered. */
export function renderResolved(item: Resolved, opts: fmt.RenderOptions, width: number): string {
  const { color, utf8 } = opts;
  const icon = utf8 ? (item.outcome === "approve" || item.outcome === "answer" ? "✓ " : "✕ ") : "";
  const lead = `${width >= 24 ? "   " : ""}${icon}${singleLine(item.id)} `;
  const by = ` (${singleLine(item.by)})`;
  if (item.outcome !== "answer" || !item.answered?.length) {
    const scope = item.persist ? ` (${item.persist})` : "";
    return dim(truncateWidth(`${lead}${singleLine(item.outcome)}${scope}${by}`, width, utf8), color);
  }
  const arrow = utf8 ? " → " : " -> ";
  const pairs = item.answered.map(
    (a) => `${singleLine(a.question)}${arrow}${a.answer === null ? "(hidden)" : singleLine(a.answer)}`,
  );
  return truncateWidth(`${dim(lead, color)}${pairs.join("; ")}${dim(by, color)}`, width, utf8);
}
