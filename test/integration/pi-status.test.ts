// Replays Pi's extension events and reads the status the worker pane ends up showing.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import piStatus from "../../extensions/pi-rex-status.ts";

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
