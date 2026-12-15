// Pi extension: report Pi's state to the terminal with the Program Status Protocol (OSC 7501), so
// Rex (and rex-pack, through Rex) can tell when a Pi worker is working, waiting on a person, or done.
// It also saves each finished turn's last reply to the file --rex-pack-report names: the job's report. A turn
// that ends without one moves the earlier reply to interim.md beside it, so it can't pass for the report.
// rex-pack loads it with `--extension` for every pi worker; it does nothing outside the TUI.
// Protocol: https://www.superlogical.com/rex/docs/build/program-status

import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Handler = (event: any, ctx: any) => unknown;
interface PiApi {
  on(event: string, handler: Handler): void;
  registerFlag?(name: string, options: { description: string; type: "string" }): void;
  getFlag?(name: string): unknown;
  getThinkingLevel?(): string;
  getActiveTools?(): string[];
}

const FLAG = "rex-pack-report";

const focusOrMouse = /^\x1b\[(?:[IO]|<?\d+;\d+;\d+[Mm]|M[\s\S]{3})$/;
const queryReply = /^\x1b\[(?:[?>][\d;]*c|\??\d+;\d+R|\d+(?:;\d+)*t|\?\d+u|\??\d+n|\?\d+;\d+\$y)$/;
const oscReply = /^\x1b\](?:4|10|11|12|52);[^\x07\x1b]*(?:\x07|\x1b\\)$/;

function watchInput(ctx: any, dir: string) {
  const ticket = join(dir, "pi-submit.json");
  const clean = join(dir, "pi-untouched.json");
  const touched = join(dir, "pi-touched.json");
  let watching = false;
  const input = (data: string) => {
    if (!data || focusOrMouse.test(data) || queryReply.test(data) || oscReply.test(data)) return;
    // Only rex-pack's submitting Enter arms a round. Never reset on agent_start, settlement, or wait.
    try {
      if ((data === "\r" || data === "\n" || data === "\x1b[13u") && existsSync(ticket)) {
        renameSync(ticket, clean);
        watching = true;
      } else if (watching) {
        renameSync(clean, touched);
        watching = false;
      }
    } catch {
      watching = false;
      rmSync(clean, { force: true });
    }
  };
  if (ctx.ui?.onTerminalInput) return ctx.ui.onTerminalInput(input);
  // Older TUIs may deliver combined chunks. Only a standalone Enter can acknowledge a submission.
  const raw = (chunk: Buffer | string) => input(chunk.toString());
  process.stdin.prependListener("data", raw);
  return () => process.stdin.off("data", raw);
}

/** The text of the turn's last assistant message, under the model that wrote it. */
function replyOf(messages: any): string | null {
  const last = (Array.isArray(messages) ? messages : []).findLast((m) => m?.role === "assistant");
  const parts = Array.isArray(last?.content) ? last.content : [];
  const text = parts.flatMap((part: any) => (part?.type === "text" ? [part.text] : [])).join("\n").trim();
  return text ? `Model: ${last.model ?? "unknown"}\n\n${text}\n` : null;
}

const b64 = (s: string) => Buffer.from(s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 200)).toString("base64");

export default function (pi: PiApi) {
  let unwatch: (() => void) | undefined;
  let tui = false;
  let reply: string | null = null;
  let resting = "idle"; // What to show again when a dialog closes.
  const report = (state: string, extra = "") => {
    if (tui) process.stdout.write(`\x1b]7501;state=${state}:app=pi${extra}\x1b\\`);
  };

  pi.on("session_start", (_e, ctx) => {
    tui = ctx.mode === "tui";
    const path = pi.getFlag?.(FLAG);
    if (tui && typeof path === "string" && path && ctx.sessionManager) {
      unwatch?.();
      unwatch = watchInput(ctx, dirname(path));
      const session = ctx.sessionManager;
      const current = {
        block: process.env.REX_BLOCK,
        id: session.getSessionId(),
        file: session.getSessionFile(),
        history: session.getBranch().some((e: any) => e.type === "message" && e.message?.role === "user"),
        model: ctx.model && `${ctx.model.provider}/${ctx.model.id}`,
        thinking: pi.getThinkingLevel?.(),
        tools: pi.getActiveTools?.(),
      };
      const proof = join(dirname(path), "pi-session.json");
      writeFileSync(`${proof}.tmp`, JSON.stringify(current), { mode: 0o600 });
      renameSync(`${proof}.tmp`, proof);
    }
    report("idle");
  });
  pi.registerFlag?.(FLAG, { description: "Save each turn's last reply to this file", type: "string" });
  pi.on("agent_start", () => {
    // A missed submission must not let a later, unrelated Enter claim its ticket.
    const path = pi.getFlag?.(FLAG);
    if (tui && typeof path === "string" && path) rmSync(join(dirname(path), "pi-submit.json"), { force: true });
    reply = null;
    report((resting = "working"));
  });
  pi.on("agent_end", (e) => {
    reply = replyOf(e?.messages);
  });
  pi.on("ui_prompt_start", (e) => report("blocked", `:kind=question${e?.title ? `:msg=${b64(String(e.title))}` : ""}`));
  pi.on("ui_prompt_end", () => report(resting));
  // agent_settled is Pi's final-idle signal (agent_end can still be followed by retries).
  pi.on("agent_settled", (e) => {
    const path = pi.getFlag?.(FLAG);
    // Before the status: rex-pack reads the report as soon as Pi says done.
    if (typeof path === "string" && path) {
      if (reply && !e?.aborted) {
        writeFileSync(`${path}.tmp`, reply, { mode: 0o600 });
        renameSync(`${path}.tmp`, path);
      } else if (existsSync(path)) renameSync(path, join(dirname(path), "interim.md"));
    }
    report((resting = e?.aborted ? "idle" : "done"));
  });
  pi.on("session_shutdown", () => {
    unwatch?.();
    report("idle");
  });
}
