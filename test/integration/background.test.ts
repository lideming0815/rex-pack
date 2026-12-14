// A turn that leaves work running in the background is over only when that work is.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HostSpec } from "../../src/protocol/host.ts";
import type { SessionEvent } from "../../src/protocol/session.ts";
import { Background } from "../../src/providers/background.ts";
import { ClaudeSession } from "../../src/providers/claude.ts";

const agent = { id: "a", kind: "agent" as const, label: "review" };
const server = { id: "c", kind: "command" as const, label: "npm run dev" };

/** A Claude session whose frames the test writes by hand, in the order the real CLI sends them. */
async function claude(t: TestContext, waits: { wakeMs?: number; commandWaitMs?: number } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-background-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events: SessionEvent[] = [];
  const queue: SDKMessage[] = [];
  const stopped: string[] = [];
  let wake = (): void => undefined;
  let closed = false;
  const push = (...frames: object[]) => {
    queue.push(...(frames as SDKMessage[]));
    wake();
  };
  const query = ({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => {
    void (async () => {
      for await (const _ of prompt);
    })();
    return {
      accountInfo: async () => ({ apiProvider: "firstParty", subscriptionType: "max" }) as const,
      getSettings: async () => ({ effective: {}, sources: [] }),
      supportedModels: async () => [],
      interrupt: async () => undefined,
      stopTask: async (id: string) => void stopped.push(id),
      close: () => {
        closed = true;
        wake();
      },
      async *[Symbol.asyncIterator]() {
        while (!closed) {
          const frame = queue.shift();
          if (frame) yield frame;
          else await new Promise<void>((resolve) => (wake = resolve));
        }
      },
    };
  };
  const spec = { provider: "claude", workdir: root, jobDir: root, hostDir: root, stateDir: root, command: "claude" };
  const full = { ...spec, model: null, effort: null, approvals: "auto", configDirEnv: root } as unknown as HostSpec;
  const hooks = {
    emit: (event: SessionEvent) => void events.push(event),
    request: async () => ({ kind: "deny" }) as const,
    policyDecision: () => undefined,
  };
  const session = new ClaudeSession(full, hooks, { query, wakeMs: 40, ...waits });
  t.after(() => session.close());
  await session.open();
  const id = randomUUID();
  await session.startTurn(1, "go", id);
  const ended = () => events.find((e) => e.type === "turn.ended");
  const say = (text: string, child: string | null = null) => ({
    type: "assistant",
    parent_tool_use_id: child,
    message: { model: "m", content: [{ type: "text", text }] },
  });
  const tasks = (...live: object[]) => ({ type: "system", subtype: "background_tasks_changed", tasks: live });
  return { session, events, stopped, push, ended, say, tasks, id };
}
const init = { type: "system", subtype: "init", session_id: "s", model: "m" };
const result = (fields: object = {}) => ({ type: "result", subtype: "success", is_error: false, ...fields });
const woken = result({ origin: { kind: "task-notification" } });
const handedBack = result({ origin: { kind: "peer", senderTaskId: "a1" } });
const shell = { task_id: "b1", task_type: "local_bash", description: "npm test" };
const sub = { task_id: "a1", task_type: "local_agent", description: "review" };

test("claude: a turn ends after the reply Claude gives once its background command is done", async (t) => {
  const c = await claude(t);
  c.push(init, c.tasks(shell), c.say("STARTED"), result({ user_message_uuids: [c.id] }));
  await sleep(120);
  assert.equal(c.ended(), undefined, "the command still runs");
  assert.match((await c.session.probeTurn(c.id)).detail, /background work: npm test/);
  c.push(c.tasks(), init);
  await sleep(120);
  assert.equal(c.ended(), undefined, "Claude is answering the completion");
  c.push(c.say("FINAL"), woken);
  await sleep(120);
  assert.deepEqual(c.ended(), { type: "turn.ended", nativeTurnId: c.id, status: "completed" });
});

test("claude: a subagent's interim completion does not end the turn while its own command runs", async (t) => {
  const c = await claude(t, { commandWaitMs: 5_000 });
  c.push(init, c.tasks(sub), c.say("STARTED"), result({ user_message_uuids: [c.id] }), c.say("child text", "toolu_1"));
  c.push(c.tasks(sub, shell), c.tasks(shell), init, c.say("interim"), woken);
  await sleep(150);
  assert.equal(c.ended(), undefined);
  c.push(c.tasks(), init, c.say("FINAL"), handedBack);
  await sleep(120);
  assert.equal(c.ended()?.status, "completed");
  const child = c.events.filter((e) => e.type === "message" && e.fromSubagent);
  assert.deepEqual(child.length, 1, "only the subagent's text is marked as a child's");
});

test("claude: working again withdraws its earlier reply; a wake that does nothing does not", async (t) => {
  const c = await claude(t);
  const use = { type: "tool_use", id: "t1", name: "Read", input: {} };
  const read = { type: "assistant", parent_tool_use_id: null, message: { model: "m", content: [use] } };
  c.push(init, c.tasks(sub), c.say("STARTED"), result({ user_message_uuids: [c.id] }));
  await sleep(60);
  c.push(c.tasks(), init, read, c.say("FINAL"), handedBack);
  // The subagent's end is then announced a second time, and Claude has nothing to add.
  c.push(init, woken);
  await sleep(120);
  const told = c.events.filter((e) => ["message", "turn.background", "turn.continued", "turn.ended"].includes(e.type));
  assert.deepEqual(told, [
    { type: "message", nativeTurnId: c.id, text: "STARTED" },
    { type: "turn.background", nativeTurnId: c.id, waitingFor: "review" },
    { type: "turn.continued", nativeTurnId: c.id },
    { type: "message", nativeTurnId: c.id, text: "FINAL" },
    { type: "turn.ended", nativeTurnId: c.id, status: "completed" },
  ]);
});

test("claude: background work that ends without waking Claude still lets the turn end", async (t) => {
  const c = await claude(t);
  c.push(init, c.tasks(shell), c.say("DONE"), result({ user_message_uuids: [c.id] }), c.tasks());
  await sleep(150);
  assert.equal(c.ended()?.status, "completed");
});

test("claude: a command that never ends is named in the report, and does not hold the next turn", async (t) => {
  const c = await claude(t, { commandWaitMs: 60 });
  c.push(init, c.tasks(shell), c.say("DONE"), result({ user_message_uuids: [c.id] }));
  await sleep(150);
  const ended = c.ended();
  assert.equal(ended?.status, "completed");
  assert.match(ended?.appendix ?? "", /still running in the background.*npm test/);
  c.events.length = 0;
  const next = randomUUID();
  await c.session.startTurn(2, "again", next);
  // The old command's own wake-up must not end the new turn either.
  c.push(init, woken, c.tasks(shell));
  await sleep(50);
  assert.equal(c.ended(), undefined);
  c.push(init, c.say("OK"), result({ user_message_uuids: [next] }));
  await sleep(30);
  assert.deepEqual(c.ended(), { type: "turn.ended", nativeTurnId: next, status: "completed" });
});

test("claude: interrupting a held turn stops its background work and ends it", async (t) => {
  const c = await claude(t);
  c.push(init, c.tasks(sub), c.say("STARTED"), result({ user_message_uuids: [c.id] }));
  await sleep(50);
  await c.session.interrupt();
  assert.equal(c.ended()?.status, "interrupted");
  assert.deepEqual(c.stopped, ["a1"]);
});

test("claude: a message sent while background work runs is answered before the turn ends", async (t) => {
  const c = await claude(t);
  c.push(init, c.tasks(sub), c.say("STARTED"), result({ user_message_uuids: [c.id] }));
  await sleep(50);
  const steer = randomUUID();
  await c.session.steer(c.id, "also this", steer);
  c.push(c.tasks());
  await sleep(120);
  assert.equal(c.ended(), undefined, "the message has no answer yet");
  c.push(init, c.say("BOTH"), result({ user_message_uuids: [steer] }));
  await sleep(120);
  assert.equal(c.ended()?.status, "completed");
});

test("claude: a refusal in a turn the background work woke is not lost while a message waits", async (t) => {
  const c = await claude(t);
  c.push(init, c.tasks(sub), c.say("STARTED"), result({ user_message_uuids: [c.id] }));
  await sleep(50);
  const steer = randomUUID();
  await c.session.steer(c.id, "also this", steer);
  const denials = [{ auto_mode_unchecked: "no_verdict" }];
  c.push(c.tasks(), result({ origin: { kind: "task-notification" }, is_error: true, permission_denials: denials }));
  c.push(init, c.say("BOTH"), result({ user_message_uuids: [steer] }));
  await sleep(120);
  const ended = c.ended();
  assert.deepEqual([ended?.status, ended?.failure?.code], ["failed", "auto_mode_unchecked"]);
});

const hold = (b: Background, finish: (left: unknown[]) => void) => b.hold({ emit: () => undefined }, "t", finish);

test("background: subagents are waited for without a limit, commands are not", async () => {
  const b = new Background(10, 40);
  let left: unknown[] | undefined;
  assert.equal(
    hold(b, () => undefined),
    false,
    "nothing ran",
  );
  b.set([agent, server]);
  assert.equal(
    hold(b, (tasks) => (left = tasks)),
    true,
  );
  await sleep(100);
  assert.equal(left, undefined);
  b.remove("a");
  await sleep(100);
  assert.deepEqual(left, [server]);
});
