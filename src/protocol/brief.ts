const BRIEF_TITLE = "# rex-pack task ";
const TASK_HEADING = "## Task";
const REPORT_HEADING = "## Report (required)";

/** The task inside a brief from `renderBrief`; any other text (a follow-up, a typed line) is its own task. */
export function briefTask(text: string): { task: string; brief: boolean } {
  const start = text.startsWith(BRIEF_TITLE) ? text.indexOf(`\n${TASK_HEADING}\n`) : -1;
  if (start < 0) return { task: text.trim(), brief: false };
  const body = text.slice(start + TASK_HEADING.length + 2);
  const end = body.lastIndexOf(`\n${REPORT_HEADING}\n`);
  return { task: (end < 0 ? body : body.slice(0, end)).trim(), brief: true };
}

export function headline(text: string): { line: string; more: number } {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return { line: (lines[0] ?? "").trim().replace(/^#{1,6}\s+/, ""), more: Math.max(0, lines.length - 1) };
}

export const reportHeadline = (text: string): string => headline(text.replace(/^\s*Model:[^\n]*\n?/, "")).line;
