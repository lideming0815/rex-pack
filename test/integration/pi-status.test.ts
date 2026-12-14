// Replays Pi's extension events and reads the status the worker pane ends up showing.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import piStatus from "../../extensions/pi-rex-status.ts";
import { resolveWorker } from "../../src/workers.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** The states Rex would see, in order, for a list of Pi events. */
function statesFor(t: TestContext, events: Array<[name: string, event?: unknown]>): string[] {
  const handlers = new Map<string, Handler>();
  piStatus({ on: (name: string, handler: Handler) => handlers.set(name, handler) });
  const states: string[] = [];
  const write = t.mock.method(process.stdout, "write", (chunk: unknown) => {
    const state = /7501;state=(\w+)/.exec(String(chunk))?.[1];
    if (state) states.push(state);
    return true;
  });
  try {
    for (const [name, event] of [["session_start"], ...events] as typeof events) {
      handlers.get(name)?.(event, { mode: "tui" });
    }
  } finally {
    write.mock.restore();
  }
  return states;
}

const PROMPT: Array<[string, unknown?]> = [["ui_prompt_start", { title: "Details" }], ["ui_prompt_end"]];

test("pi: closing a dialog after the turn settled keeps the turn's outcome", (t) => {
  const settled = statesFor(t, [["agent_start"], ["agent_settled", {}], ...PROMPT]);
  assert.deepEqual(settled, ["idle", "working", "done", "blocked", "done"]);
  const aborted = statesFor(t, [["agent_start"], ["agent_settled", { aborted: true }], ...PROMPT]);
  assert.equal(aborted.at(-1), "idle");
  assert.equal(statesFor(t, PROMPT).at(-1), "idle", "a dialog before the first turn");
});

test("pi: answering a question mid-turn goes back to working", (t) => {
  assert.deepEqual(statesFor(t, [["agent_start"], ...PROMPT]), ["idle", "working", "blocked", "working"]);
});

test("pi: each finished turn's last reply is saved under its model before the status says done", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-pack-pi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "result.md");
  const handlers = new Map<string, Handler>();
  piStatus({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerFlag: () => undefined,
    getFlag: (name: string) => (name === "rex-pack-report" ? path : undefined),
  });
  const seen: string[] = [];
  const write = t.mock.method(process.stdout, "write", (chunk: unknown) => {
    if (/state=done/.test(String(chunk))) seen.push(existsSync(path) ? readFileSync(path, "utf8") : "none");
    return true;
  });
  const text = (value: string) => ({ role: "assistant", model: "m-1", content: [{ type: "text", text: value }] });
  const turn = (messages: unknown[], aborted = false) => {
    handlers.get("agent_start")?.({}, {});
    handlers.get("agent_end")?.({ messages }, {});
    handlers.get("agent_settled")?.({ aborted }, {});
  };
  handlers.get("session_start")?.({}, { mode: "tui" });
  turn([text("STARTED")]);
  turn([text("working on it"), { role: "toolResult", content: [] }, text("FINAL")]);
  turn([text("cut off")], true);
  turn([{ role: "assistant", model: "m-1", content: [{ type: "toolCall" }] }]);
  write.mock.restore();
  // A turn cut off, or one that says nothing, leaves no report: the earlier reply is only an interim one.
  assert.deepEqual(seen, ["Model: m-1\n\nSTARTED\n", "Model: m-1\n\nFINAL\n", "none"]);
  assert.equal(readFileSync(join(dir, "interim.md"), "utf8"), "Model: m-1\n\nFINAL\n");
});

test("pi: its pane is told where to save the reply, with full access too", () => {
  for (const approvals of ["auto", "full-access"] as const) {
    const args = resolveWorker("pi", { workers: { pi: { approvals } } }).args("/job");
    assert.equal(args[args.indexOf("--rex-pack-report") + 1], "/job/result.md");
  }
});
