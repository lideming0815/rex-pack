import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { promisify } from "node:util";
import { followUp } from "../../src/jobs.ts";
import { cliRex } from "../../src/rex.ts";
import { Job, Store } from "../../src/store.ts";
import { openJobPane } from "../../src/transport.ts";
import { pressKey, startUi } from "../../src/view/app.ts";
import type { Group } from "../../src/view/model.ts";
import { resolveWorker } from "../../src/workers.ts";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";
import { DIST_CLI } from "../helpers/mcp-harness.ts";
import { until } from "../helpers/until.ts";

// A Pi CLI with the real status extension. A missing --session-id creates a session; --session cannot.
const PI = `
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const flag = name => process.argv[process.argv.indexOf('--'+name)+1];
const reopening = process.argv.includes('--session');
const id = flag(reopening ? 'session' : 'session-id');
const path = flag('session-dir')+'/time_'+id+'.jsonl';
if (reopening && !existsSync(path)) process.exit(1);
const entries = [{type:'session',id,cwd:process.cwd()},{type:'model_change',provider:'test',modelId:'a'},
  {type:'thinking_level_change',thinkingLevel:'high'},{type:'message',message:{role:'user',content:'secret'}}];
if (!reopening) writeFileSync(path,entries.map(e=>JSON.stringify(e)).join('\\n')+'\\n');
const handlers = {};
(await import(flag('extension'))).default({on:(event,fn)=>handlers[event]=fn,getFlag:flag,getThinkingLevel:()=> 'high',getActiveTools:()=>process.env.WIDER?['bash','read']:['read']});
const ctx = {mode:'tui',model:{provider:'test',id:process.env.WRONG_MODEL || 'a'},sessionManager:{
  getSessionId:()=>process.env.WRONG_ID || id,getSessionFile:()=>path,getBranch:()=>reopening?entries:[]}};
handlers.session_start({},ctx);
const status = state => spawnSync('rex',['fake','set-status','-b',process.env.REX_BLOCK],{
  input:JSON.stringify([{app:'pi',state,updated_at:new Date().toISOString()}])});
status('idle');
let text='';
process.stdin.on('data',chunk=>{
  process.stdout.write(chunk); text+=chunk;
  if (!text.includes('\\n')) return;
  appendFileSync(path,JSON.stringify({type:'message',message:{role:'user',content:text.trim()}})+'\\n');
  status('working'); handlers.agent_start();
  handlers.agent_end({messages:[{role:'assistant',model:'a',content:[{type:'text',text:reopening?'again: '+text.trim():'first'}]}]});
  handlers.agent_settled({},ctx); text=''; status('done');
});
`;

async function closed(t: TestContext, extra: string[] = []) {
  const rex = fakeRexCli(t);
  const parent = rex.addSession();
  const cwd = join(rex.dir, "work");
  const history = join(rex.dir, "history");
  const state = join(rex.dir, "state");
  const config = join(rex.dir, "config.json");
  for (const dir of [cwd, history]) mkdirSync(dir);
  const script = (name: string, text: string) =>
    writeFileSync(join(rex.bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  writeFileSync(join(rex.dir, "pi.mjs"), PI);
  script("pi", `exec "${process.execPath}" "${join(rex.dir, "pi.mjs")}" "$@"`);
  const args = ["--session-dir", history, ...extra];
  writeFileSync(
    config,
    JSON.stringify({ workers: { pi: { args, model: "test/a", effort: "high", approvals: "full-access" } } }),
  );
  const env = rex.env({
    REX_BLOCK: parent.blockId,
    REX_SESSION: parent.sessionId,
    REX_PACK_STATE_DIR: state,
    REX_PACK_CONFIG: config,
    HOME: rex.dir,
  });
  const cli = async (...args: string[]) =>
    (await promisify(execFile)(process.execPath, [DIST_CLI, ...args], { cwd: rex.dir, env, timeout: 25000 })).stdout;
  mkdirSync(join(state, "jobs"), { recursive: true });
  const store = new Store(join(state, "jobs.sqlite"));
  t.after(() => store.close());
  let id = "old";
  if (extra.length) {
    const launched = JSON.parse(await cli("launch", "-w", "pi", "-d", cwd, "-t", "remember"));
    id = launched.id;
    assert.equal(launched.status, "running", launched.detail);
    await cli("wait", id, "--timeout", "10s");
    assert.match(await cli("result", id), /first/);
  } else {
    const worker = resolveWorker("pi", JSON.parse(readFileSync(config, "utf8")));
    const at = new Date().toISOString();
    const dir = join(state, "jobs", id);
    mkdirSync(dir);
    store.insert(
      Job.parse({
        id,
        provider: "pi",
        parent_block: parent.blockId,
        block_id: null,
        label: id,
        model: worker.model,
        effort: worker.effort,
        native_session_id: worker.sessionId,
        workdir: cwd,
        job_dir: dir,
        created_at: at,
        sent_at: at,
        finished_at: at,
        status: "done",
        detail: null,
        command_id: randomUUID(),
      }),
    );
    writeFileSync(join(dir, "launch.log"), `pi ${worker.args(dir).join(" ")}\nin ${cwd}\n{"ok":true}\n`);
    writeFileSync(join(dir, "result.md"), "first");
    const entries = [
      { type: "session", id: worker.sessionId, cwd },
      { type: "model_change", provider: "test", modelId: "a" },
      { type: "thinking_level_change", thinkingLevel: "high" },
      { type: "message", message: { role: "user", content: "secret" } },
    ];
    writeFileSync(
      join(history, `time_${worker.sessionId}.jsonl`),
      `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`,
    );
  }
  const job = store.get(id);
  assert.equal(job.block_id, null);
  const file = join(history, `time_${job.native_session_id}.jsonl`);
  writeFileSync(config, JSON.stringify({ workers: { pi: { command: "different", model: "test/b", effort: "low" } } }));
  rex.clearCalls();
  const status = async () => JSON.parse(await cli("status", id));
  const send = (text = "DO_NOT_SEND") => cli("send", id, text);
  const untouched = () => {
    assert.equal(store.get(id).command_id, job.command_id);
    assert.equal(store.get(id).pending_command_id, null);
    assert.equal(existsSync(join(job.job_dir, "instruction-1.md")), false);
    assert.match(readFileSync(join(job.job_dir, "result.md"), "utf8"), /first/);
    assert.ok(!rex.calls().some(({ args }) => ["send", "send-key"].includes(args[0]!) || args.includes("input")));
  };
  return { store, rex, job, file, cli, send, status, untouched, env, script, parent };
}

test("a closed Pi worker reopens once for concurrent sends, preserving argv, reports and job ID", async (t) => {
  const { job, send, cli, rex, file, status } = await closed(t, ["--tools", "read,write", "--name", "two words"]);
  assert.deepEqual((await status()).reopen, { available: true, reason: null });
  const runs = await Promise.allSettled([send("alpha"), send("beta")]);
  const ok = runs.filter((r) => r.status === "fulfilled");
  assert.equal(ok.length, 1, JSON.stringify(runs));
  const sent = JSON.parse(ok[0]!.value);
  assert.equal(sent.id, job.id);
  assert.notEqual(sent.command_id, job.command_id);
  const opened = rex.read().blocks[sent.block_id]!;
  assert.equal(opened.cwd, job.workdir);
  assert.deepEqual(opened.command.slice(-8), [
    "--tools",
    "read,write",
    "--name",
    "two words",
    "--thinking",
    "high",
    "--session",
    job.native_session_id,
  ]);
  assert.ok(opened.command.includes("test/a"));
  assert.equal(rex.calls().filter((c) => c.args[0] === "split").length, 1);
  await cli("wait", job.id, "--timeout", "5s");
  assert.match(await cli("result", job.id), /again: (alpha|beta)/);
  assert.match(readFileSync(join(job.job_dir, "result-1.md"), "utf8"), /first/);
  assert.equal(readFileSync(file, "utf8").match(/alpha|beta/g)?.length, 1);
});

test("checkout tabs: Pi reopens in the same named tab, then joins an open peer even after parent closure", async (t) => {
  const { cli, job, rex, parent, send, env, store } = await closed(t);
  const pi = { args: ["--session-dir", join(rex.dir, "history")], model: "test/a", effort: "high" };
  writeFileSync(env.REX_PACK_CONFIG!, JSON.stringify({ layout: { checkoutTabs: true }, workers: { pi } }));
  store.update(job.id, { worker_parent: parent.blockId, worker_session: parent.sessionId });
  const first = JSON.parse(await send("first reopen"));
  assert.notEqual(rex.read().blocks[first.block_id]?.window, parent.windowId);
  await cli("wait", job.id, "--timeout", "5s");
  await cli("result", job.id);
  const peer = JSON.parse(await cli("launch", "-w", "pi", "-d", job.workdir, "-t", "peer"));
  rex.update((world) => {
    world.blocks[parent.blockId]!.closed = true;
  });
  const next = JSON.parse(await send("second reopen"));
  const blocks = rex.read().blocks;
  assert.equal(blocks[next.block_id]?.window, blocks[peer.block_id]?.window);
  assert.notEqual(blocks[next.block_id]?.window, blocks[first.block_id]?.window);
  const labels = rex
    .calls()
    .filter((c) => c.args[1] === "call" && c.args[2] === "session.new_window")
    .map((c) => JSON.parse(c.stdin!).window_label);
  assert.equal(labels.length, 2);
  assert.match(labels[0], /work/);
  assert.equal(labels[0], labels[1]);
});

test("a stale Pi block and an old launch.log still reopen the exact session", async (t) => {
  const { job, send, store, cli } = await closed(t);
  store.update(job.id, { block_id: "block:gone" });
  assert.ok(JSON.parse(await send("more")).block_id);
  await cli("wait", job.id, "--timeout", "5s");
  assert.match(await cli("result", job.id), /again: more/);
});

for (const [why, pattern] of [
  ["directory", /working directory/i],
  ["file", /session file/i],
  ["empty", /history/i],
  ["id", /session ID/i],
  ["busy", /open elsewhere/i],
  ["down", /Rex is unreachable/],
  ["pending", /unknown outcome/],
  ["cancel", /stopped|cancelled/],
  ["cleanup", /stopped|cancelled/],
] as const)
  test(`Pi ${why}: status explains why and no input or new pane is attempted`, async (t) => {
    const { job, store, rex, file, send, status, untouched, cli, parent } = await closed(t);
    if (why === "directory") renameSync(job.workdir, `${job.workdir}.gone`);
    if (why === "file") rmSync(file);
    if (why === "empty") writeFileSync(file, `${readFileSync(file, "utf8").split("\n")[0]}\n`);
    if (why === "id") store.update(job.id, { native_session_id: null });
    if (why === "busy") store.insert({ ...job, id: randomUUID(), block_id: parent.blockId });
    if (why === "down")
      rex.update((w) => {
        w.up = false;
      });
    if (why === "pending") store.update(job.id, { pending_command_id: "uncertain" });
    if (why === "cleanup" || why === "cancel") await cli(why, job.id);
    await assert.rejects(send(), (e: Error) => {
      assert.match(e.message, pattern);
      if (why !== "cleanup" && why !== "cancel") assert.match(e.message, /not sent/);
      return true;
    });
    const { reopen } = await status();
    assert.equal(reopen.available, false);
    assert.match(reopen.reason, pattern);
    if (why === "pending") assert.equal(store.get(job.id).pending_command_id, "uncertain");
    else untouched();
    assert.ok(!rex.calls().some((c) => c.args[0] === "split"));
  });

for (const variable of ["WRONG_ID", "WRONG_MODEL"])
  test(`Pi ${variable}: an idle but incorrect session is closed without typing`, async (t) => {
    const { env, send, rex, untouched, store, job } = await closed(t);
    env[variable] = "wrong";
    await assert.rejects(send(), /not sent/);
    assert.equal(rex.calls().filter((c) => c.args[0] === "split").length, 1);
    assert.equal(Object.values(rex.read().blocks).filter((b) => !b.closed).length, 1);
    assert.equal(store.get(job.id).block_id, null);
    untouched();
  });

test("a positional startup prompt is never replayed as part of a reopen", async (t) => {
  const { status, send, untouched } = await closed(t, ["startup prompt"]);
  assert.equal((await status()).reopen.available, false);
  await assert.rejects(send(), /arguments.*not sent/);
  untouched();
});

test("Pi cannot pick up extra tools from a changed configuration", async (t) => {
  const { env, send, untouched } = await closed(t, ["--tools", "read"]);
  env.WIDER = "1";
  await assert.rejects(send(), /tools.*not sent/);
  untouched();
});

test("a malformed split reply never transfers ownership of the parent pane", async (t) => {
  const { rex, parent, send, untouched } = await closed(t);
  rex.update((w) => {
    w.force = [{ prefix: ["split"], code: 0, stdout: JSON.stringify({ block_ids: [parent.blockId] }) }];
  });
  await assert.rejects(send(), /not sent/);
  assert.equal(rex.read().blocks[parent.blockId]?.closed, false);
  untouched();
});

test("an unconfirmed Rex open is not repeated by a second send", async (t) => {
  const { rex, send, untouched } = await closed(t);
  rex.update((w) => {
    w.force = [{ prefix: ["split"], code: 0, stdout: "{}" }];
  });
  await assert.rejects(send(), /not sent/);
  await assert.rejects(send(), /unconfirmed.*not sent/);
  assert.equal(rex.calls().filter((c) => c.args[0] === "split").length, 1);
  untouched();
});

test("a standalone Pi writer in this directory is distinguished by its Rex resume record, never by title alone", async (t) => {
  const { rex, parent, script, job, status, send, untouched } = await closed(t);
  script("ps", `echo '123 pi'`);
  script("lsof", `echo 'p123'`);
  const method = "com.superlogical.terminal.program_resume_records";
  const check = (id: string, schema: unknown) =>
    rex.update((w) => {
      w.force = [
        { prefix: ["api", "describe", method], code: 0, stdout: JSON.stringify(schema) },
        { prefix: ["block", "ls"], code: 0, stdout: `${parent.blockId}\n` },
        {
          prefix: ["block", "call", "-b", parent.blockId, "process"],
          code: 0,
          stdout: JSON.stringify({ child: { pid: 123 } }),
        },
        {
          prefix: ["block", "call", "-b", parent.blockId, "program_resume_records"],
          code: 0,
          stdout: JSON.stringify({
            records: [{ program: "pi", owner: { pid: 123 }, command: ["pi", "--session", id] }],
          }),
        },
      ];
    });
  const valid = { invoke: { method }, args_schema: { type: "object", additionalProperties: false } };
  check(job.native_session_id!, valid);
  await assert.rejects(send(), /open elsewhere in block:.*not sent/);
  untouched();
  check(randomUUID(), valid);
  assert.equal((await status()).reopen.available, true);
  script("lsof", "exit 1");
  check(`/elsewhere/time_${job.native_session_id}.jsonl`, valid);
  assert.match((await status()).reopen.reason ?? "", /open elsewhere in block:/);
  script("lsof", `echo 'p123'`);
  for (const schema of [
    null,
    { invoke: { method }, args_schema: { type: "object", required: ["target"] } },
    { invoke: { method: "other" } },
  ]) {
    check(randomUUID(), schema);
    assert.equal((await status()).reopen.available, false);
  }
});

test("Enter targets the Pi job even with a stale block; other closed panes are unchanged", async (t) => {
  const { job, store, send } = await closed(t);
  const enter = () =>
    pressKey(startUi(), "enter", {
      index: 0,
      items: [
        {
          key: job.id,
          group: {} as Group,
          row: {
            job: store.get(job.id),
            state: "returned",
            facts: { action: null, actions: null, task: "", asking: null, reportTitle: null },
          },
        },
      ],
      detail: { tabs: [], lines: [], steps: 0, file: null },
      body: 1,
      scroll: 0,
    });
  assert.deepEqual(enter().effect, { kind: "reopen", id: job.id });
  store.update(job.id, { block_id: "block:gone" });
  assert.deepEqual(enter().effect, { kind: "reopen", id: job.id });
  store.update(job.id, { block_id: null, provider: "agy" });
  assert.match(enter().ui.toast!, /窗格已经关闭/);
  await assert.rejects(send(), /has a closed worker pane/);
});

async function moved(t: TestContext, explicit: boolean, gone: boolean, trusted = true) {
  const w = await closed(t);
  const { rex, job, parent, store, env, script } = w;
  const caller = rex.addSession("today");
  env.REX_BLOCK = caller.blockId;
  env.REX_SESSION = caller.sessionId;
  // Model the caller's ancestry independently of the terminal running this suite.
  script("ps", trusted ? `echo "$(/bin/ps -o ppid= -p "$PPID") 1 rex"` : "exit 0");
  if (explicit)
    store.update(job.id, { parent_block: "cli:old", worker_session: parent.sessionId, worker_parent: parent.blockId });
  else store.update(job.id, { parent_identity: parent.sessionId });
  rex.update((world) => {
    world.blocks[parent.blockId]!.closed = true;
    if (gone) delete world.sessions[parent.sessionId];
  });
  return { ...w, caller };
}

for (const explicit of [true, false]) {
  const kind = explicit ? "explicit" : "ordinary";
  test(`${kind} Pi: a missing parent leaves the worker in a new tab of the original session`, async (t) => {
    const { send, rex, parent } = await moved(t, explicit, false);
    const block = JSON.parse(await send("same session")).block_id;
    assert.equal(rex.read().blocks[block]?.session, parent.sessionId);
    assert.notEqual(rex.read().blocks[block]?.window, parent.windowId);
  });

  test(`${kind} Pi: a vanished session falls back to the verified caller`, async (t) => {
    const { send, rex, caller, status, job } = await moved(t, explicit, true);
    assert.equal((await status()).reopen.available, true);
    const block = JSON.parse(await send("next day")).block_id;
    assert.equal(rex.read().blocks[block]?.window, caller.windowId);
    assert.equal(existsSync(join(job.job_dir, "reopening")), false);
  });

  test(`${kind} Pi: after a server restart an inherited block alone cannot select a stranger's window`, async (t) => {
    const { send, rex, caller, env, parent, store, job } = await moved(t, explicit, true, false);
    store.update(job.id, { block_id: "block:long-gone" });
    const fresh = JSON.parse(await send("new home")).block_id;
    const sid = rex.read().blocks[fresh]?.session;
    assert.ok(sid && sid !== caller.sessionId && sid !== parent.sessionId);
    assert.equal(rex.calls().filter((c) => c.args[2] === "session.create").length, 1);
    assert.equal(env.REX_BLOCK, caller.blockId);
  });
}

test("ordinary Pi: a worker reopened outside the caller session is reachable for send, wait and result", async (t) => {
  const { send, cli, job, script, rex } = await moved(t, false, false);
  // Stable Rex scopes even a full block ID to the caller's session unless both variables are removed.
  renameSync(rex.rexBin, `${rex.rexBin}.original`);
  script(
    "rex",
    `if [ -n "$REX_BLOCK$REX_SESSION" ] && [ "$1" = block ]; then exit 3; fi
exec "${rex.rexBin}.original" "$@"`,
  );
  await send("cross-session");
  await cli("wait", job.id, "--timeout", "5s");
  assert.match(await cli("result", job.id), /again: cross-session/);
});

test("ordinary Pi: keep the launch session even when Rex only supplied REX_BLOCK", async (t) => {
  const { cli, rex, env, parent, job, store } = await closed(t);
  delete env.REX_SESSION;
  delete env.REX_PACK_PARENT_ID;
  const pi = { args: ["--session-dir", join(rex.dir, "history")], model: "test/a", effort: "high" };
  writeFileSync(env.REX_PACK_CONFIG!, JSON.stringify({ workers: { pi } }));
  const { id } = JSON.parse(await cli("launch", "-w", "pi", "-d", job.workdir, "-t", "remember"));
  await cli("wait", id, "--timeout", "10s");
  assert.match(await cli("result", id), /first/);
  assert.equal(store.get(id).block_id, null);
  rex.update((world) => {
    world.blocks[parent.blockId]!.closed = true;
  });
  env.REX_BLOCK = rex.addSession("today").blockId;
  const block = JSON.parse(await cli("send", id, "same session")).block_id;
  assert.equal(rex.read().blocks[block]?.session, parent.sessionId);
  assert.notEqual(rex.read().blocks[block]?.window, parent.windowId);
});

test("ordinary Pi: prefer a still-open original parent over the current caller", async (t) => {
  const { send, rex, parent } = await moved(t, false, false);
  rex.update((world) => {
    world.blocks[parent.blockId]!.closed = false;
  });
  const block = JSON.parse(await send("original")).block_id;
  assert.equal(rex.read().blocks[block]?.window, parent.windowId);
});

test("Pi: a lost tab-only session with no caller creates a session without guessing a pane", async (t) => {
  const { send, store, job, rex, env, caller } = await moved(t, true, true);
  store.update(job.id, { worker_parent: null });
  delete env.REX_BLOCK;
  delete env.REX_SESSION;
  const block = JSON.parse(await send("dedicated")).block_id;
  assert.notEqual(rex.read().blocks[block]?.session, caller.sessionId);
  assert.ok(rex.calls().some((c) => c.args[2] === "session.create"));
});

test("Pi: an unknown session lookup blocks both status and send without fencing the job", async (t) => {
  const { rex, send, status, job, untouched } = await moved(t, true, false);
  rex.update((world) => {
    world.force = [{ prefix: ["session", "inspect"], code: 1, stdout: "" }];
  });
  assert.equal((await status()).reopen.available, false);
  await assert.rejects(send(), /Rex.*not sent/);
  assert.equal(existsSync(join(job.job_dir, "reopening")), false);
  untouched();
});

for (const target of ["split", "window"]) {
  test(`Pi: a ${target} target lost during the write leaves no fence and permits retry`, async (t) => {
    const { send, status, rex, job, untouched } = target === "split" ? await closed(t) : await moved(t, true, false);
    rex.update((world) => {
      world.force = [{ prefix: [target], code: 3, stdout: "", stderr: "target not found" }];
    });
    await assert.rejects(send(), /not sent/);
    untouched();
    assert.equal(existsSync(join(job.job_dir, "reopening")), false);
    rex.update((world) => {
      world.force = [];
    });
    assert.equal((await status()).reopen.available, true);
    assert.ok(JSON.parse(await send("retry")).block_id);
  });
}

function paneContext(w: Awaited<ReturnType<typeof closed>>) {
  return {
    store: w.store,
    stateDir: w.env.REX_PACK_STATE_DIR!,
    parentBlock: w.store.get(w.job.id).parent_block,
    rex: cliRex("", { env: w.env }),
    config: {},
  };
}

test("Pi: Enter after the old session disappears uses the panel's own pane and never sends", async (t) => {
  const w = await moved(t, true, true);
  const path = process.env.PATH;
  process.env.PATH = w.env.PATH;
  try {
    const block = await openJobPane(paneContext(w), w.job.id);
    assert.equal(w.rex.read().blocks[block]?.window, w.caller.windowId);
    w.untouched();
  } finally {
    process.env.PATH = path;
  }
});

test("Pi: Enter can focus a restored tab in another session without inheriting the panel's scope", async (t) => {
  const { rex, env, parent, untouched } = await moved(t, true, false);
  rex.update((world) => {
    world.force = [{ prefix: ["focus"], code: 0, stdout: "" }];
  });
  const panel = `
    process.stdin.isTTY = process.stdout.isTTY = true;
    let selected = false;
    process.stdout.write = text => {
      if (!selected && text.includes('工作区') && text.includes('first')) {
        selected = true;
        setImmediate(() => process.stdin.emit('data', '\\x1b[B\\r'));
      }
      return true;
    };
    `;
  writeFileSync(join(rex.dir, "panel.mjs"), panel);
  await promisify(execFile)(
    process.execPath,
    ["--import", "./panel.mjs", DIST_CLI, "view", "--session", parent.sessionId, "--all"],
    { env, cwd: rex.dir, timeout: 15000 },
  );
  const focus = rex.calls().find((call) => call.args[0] === "focus");
  assert.ok(focus);
  assert.equal(rex.read().blocks[focus.args.at(-1)!]?.session, parent.sessionId);
  assert.deepEqual(focus.env, { REX_BLOCK: null, REX_SESSION: null });
  untouched();
});

for (const enabled of [false, true]) {
  test(`checkout repair: Enter ignores invalid worker settings with checkout tabs ${enabled}`, async (t) => {
    const { rex, env, parent, store, job, untouched } = await closed(t);
    const layout = enabled ? { checkoutTabs: true } : {};
    writeFileSync(env.REX_PACK_CONFIG!, JSON.stringify({ workers: { pi: { model: 42 } }, layout }));
    rex.update((world) => {
      world.force = [{ prefix: ["focus"], code: 0, stdout: "" }];
    });
    const panel = `
      process.stdin.isTTY = process.stdout.isTTY = true;
      let selected = false;
      process.stdout.write = text => {
        if (!selected && text.includes('工作区') && text.includes('first')) {
          selected = true;
          setImmediate(() => process.stdin.emit('data', '\\x1b[B\\r'));
        } else if (text.includes('无法重开')) setImmediate(() => process.stdin.emit('data', 'q'));
        return true;
      };
    `;
    writeFileSync(join(rex.dir, "panel.mjs"), panel);
    await promisify(execFile)(process.execPath, ["--import", "./panel.mjs", DIST_CLI, "view", "--all"], {
      env,
      cwd: rex.dir,
      timeout: 15000,
    });
    const block = store.get(job.id).block_id;
    assert.ok(block, "Enter must reopen the saved conversation");
    assert.equal(rex.read().blocks[block]?.window === parent.windowId, !enabled);
    assert.equal(
      rex
        .calls()
        .find((call) => call.args[0] === "focus")
        ?.args.at(-1),
      block,
    );
    untouched();
  });
}

test("Pi: Enter reports the missing directory without claiming it tried to send a prompt", async (t) => {
  const w = await closed(t);
  renameSync(w.job.workdir, `${w.job.workdir}.gone`);
  await assert.rejects(openJobPane(paneContext(w), w.job.id), (error: Error) => {
    assert.match(error.message, /working directory/);
    assert.doesNotMatch(error.message, /prompt was not sent/);
    return true;
  });
});

test("Pi: overlapping sends to an already open pane still both arrive", async (t) => {
  const w = await closed(t);
  const block = JSON.parse(await w.send("open")).block_id;
  await w.cli("wait", w.job.id, "--timeout", "5s");
  const ctx = paneContext(w);
  const sent = await Promise.all([followUp(ctx, w.job.id, "one"), followUp(ctx, w.job.id, "two")]);
  assert.deepEqual(
    sent.map((job) => job.block_id),
    [block, block],
  );
  await w.cli("wait", w.job.id, "--timeout", "5s");
  const history = readFileSync(w.file, "utf8");
  for (const text of ["one", "two"]) assert.equal(history.split(`"content":"${text}"`).length, 2);
});

// Rex hides blocks outside the caller's session, even with a full ID, unless the environment is unscoped.
async function mixed(t: TestContext, explicit: boolean, busy = false) {
  const w = await moved(t, explicit, false);
  const { job, caller, store, rex, script } = w;
  const other = "ordinary-agy";
  const job_dir = join(rex.dir, other);
  mkdirSync(job_dir);
  store.insert({ ...job, id: other, provider: "agy", native_session_id: null, parent_block: caller.blockId, job_dir });
  if (busy)
    writeFileSync(join(rex.dir, "pi.mjs"), PI.replace("handlers.agent_start();", "handlers.agent_start(); return;"));
  const block = JSON.parse(await w.send("continue")).block_id;
  assert.equal(rex.read().blocks[block]?.session, w.parent.sessionId);
  renameSync(rex.rexBin, `${rex.rexBin}.original`);
  script(
    "rex",
    `if [ -n "$REX_BLOCK$REX_SESSION" ] && [ "$1" = block ]; then
  case "$*" in *${block}*) exit 3;; esac
fi
exec "${rex.rexBin}.original" "$@"`,
  );
  return { ...w, block, other };
}

for (const explicit of [true, false]) {
  test(`mixed wait keeps a live ${explicit ? "explicit" : "ordinary"} Pi running across sessions`, async (t) => {
    const { job, cli, store, other } = await mixed(t, explicit, true);
    for (const ids of [[job.id], [job.id, other]]) {
      await assert.rejects(cli("wait", ...ids, "--timeout", "1s"), { code: 124 });
      assert.equal(store.get(job.id).status, "running");
      assert.equal(store.get(job.id).finished_at, null);
    }
  });
}

for (const action of ["cleanup --done", "cleanup", "cancel"]) {
  test(`${action} closes the actual cross-session pane, not just its job row`, async (t) => {
    const { job, block, cli, rex, other, store } = await mixed(t, true);
    if (action === "cancel") {
      // Exercise a non-reopenable worker too: a single ID must work regardless of provider.
      store.update(job.id, { provider: "agy", parent_block: job.parent_block });
      assert.equal(JSON.parse(await cli("cancel", job.id)).status, "cancelled");
    } else {
      if (action === "cleanup --done") await cli("wait", job.id, "--timeout", "5s");
      const result = JSON.parse(await cli(...action.split(" "), job.id, other));
      assert.equal(result[0].pane, "closed");
      assert.equal(store.get(job.id).block_id, null);
    }
    assert.equal(rex.read().blocks[block]?.closed, true);
  });
}

test("view --all retains the ordinary Pi launch session after the parent closes", async (t) => {
  const { job, cli, rex, env, parent, status } = await closed(t, ["--tools", "read"]);
  const sibling = rex.addSession("sibling");
  rex.update((world) => {
    world.blocks[sibling.blockId]!.session = parent.sessionId;
    world.sessions[parent.sessionId]!.windows.push(...world.sessions[sibling.sessionId]!.windows);
    world.sessions[parent.sessionId]!.active = sibling.windowId;
    delete world.sessions[sibling.sessionId];
    world.blocks[parent.blockId]!.closed = true;
  });
  env.REX_BLOCK = sibling.blockId;
  assert.equal((await status()).reopen.available, true);
  assert.match(await cli("view", "--all", "--once"), /remember/);
  assert.doesNotMatch(await cli("view", "--all", "--session", rex.addSession("other").sessionId, "--once"), /remember/);
  assert.equal(JSON.parse(readFileSync(join(job.job_dir, "launch.json"), "utf8")).rexSession, parent.sessionId);
});

test("an unreadable brief before opening does not fence a subsequent Pi retry", async (t) => {
  const { job, rex, send, status, untouched } = await closed(t);
  const brief = join(job.job_dir, "brief.md");
  mkdirSync(brief);
  await assert.rejects(send(), /EISDIR.*not sent/);
  assert.ok(!rex.calls().some(({ args }) => ["split", "window"].includes(args[0]!) || args.includes("session.create")));
  untouched();
  rmSync(brief, { recursive: true });
  writeFileSync(brief, "restored");
  assert.equal(existsSync(join(job.job_dir, "reopening")), false);
  assert.equal((await status()).reopen.available, true);
  assert.ok(JSON.parse(await send("retry")).block_id);
});

async function collected(t: TestContext) {
  const w = await closed(t);
  const { block_id: block, command_id: command } = JSON.parse(await w.send("collect"));
  const id = w.job.id;
  await w.cli("wait", id, "--timeout", "10s");
  const status = (state: string) =>
    w.rex.setStatus(block, [{ app: "pi", state, msg: "summary", updated_at: "2099-01-01T00:00:00Z" }]);
  status("done");
  const cleanup = async (...args: string[]) => JSON.parse(await w.cli("cleanup", id, "--done", ...args))[0];
  const auto = () => cleanup("--if-reopenable", command);
  return { ...w, id, block, command, status, cleanup, auto };
}

for (const action of ["result", "cleanup --done"]) {
  test(`${action} closes Pi after a second done with a late summary, even with focus`, async (t) => {
    const { cli, id, block, rex, parent, cleanup } = await collected(t);
    rex.update((world) => {
      world.sessions[parent.sessionId]!.windows[0]!.focused = block;
    });
    if (action === "result") assert.match(await cli("result", id), /again: collect/);
    else assert.equal((await cleanup()).pane, "closed");
    assert.equal(rex.read().blocks[block]?.closed, true);
  });
}

test("automatic cleanup needs the collected command, a restorable conversation and verified background focus", async (t) => {
  const { id, block, auto, command, cli, parent, rex, file, send, store, status, cleanup } = await collected(t);
  const kept = async (why: RegExp) => {
    const result = await auto();
    assert.equal(result.pane, "none");
    assert.match(result.reason, why);
    assert.equal(rex.read().blocks[block]?.closed, false);
  };
  await assert.rejects(cli("cleanup", id, "--if-reopenable", command), /--done/);
  await assert.rejects(cli("cleanup", "--done", "--if-reopenable", command), /JOB/);
  for (const provider of ["claude", "codex"]) {
    store.update(id, { provider });
    await kept(/cannot reopen/);
  }
  store.update(id, { provider: "pi", status: "waiting" });
  await kept(/waiting/);
  store.update(id, { status: "done", pending_command_id: randomUUID() });
  await kept(/pending/);
  store.update(id, { pending_command_id: null });
  for (const state of ["working", "blocked"]) {
    status(state);
    await kept(new RegExp(state));
    assert.match((await cleanup()).reason, new RegExp(state));
  }
  status("done");
  const focus = (target: string | null) =>
    rex.update((world) => {
      world.sessions[parent.sessionId]!.windows[0]!.focused = target;
    });
  focus(block);
  await kept(/focused/);
  focus(null);
  await kept(/focus/);
  focus("block:partial");
  await kept(/focus/);
  focus(parent.blockId);
  renameSync(file, `${file}.aside`);
  await kept(/missing/);
  renameSync(`${file}.aside`, file);
  const history = readFileSync(file);
  assert.equal((await auto()).pane, "closed");
  assert.deepEqual(readFileSync(file), history);
  assert.match((await auto()).reason, /closed/);
  assert.match(await cli("result", id, "--keep"), /again: collect/);
  const next = JSON.parse(await send("after"));
  assert.notEqual(next.block_id, block);
  await cli("wait", id, "--timeout", "10s");
  assert.match((await auto()).reason, /newer/);
  assert.equal(rex.read().blocks[next.block_id]?.closed, false);
  assert.match(await cli("result", id), /again: after/);
});

test("automatic cleanup excludes only the closing Pi from the check for other writers", async (t) => {
  const { block, auto, rex, script } = await collected(t);
  script("ps", "printf '123 pi\\n456 pi\\n'");
  script("lsof", "echo p456");
  rex.update((w) => {
    w.force = [{ prefix: ["block", "call", "-b", block, "process"], code: 0, stdout: '{"child":{"pid":123}}' }];
  });
  assert.match((await auto()).reason, /another Pi/);
  assert.equal(rex.read().blocks[block]?.closed, false);
  script("ps", "echo '123 pi'");
  assert.equal((await auto()).pane, "closed");
});

test("automatic cleanup checks the conversation even before Rex updates its status", async (t) => {
  const { file, auto, block, rex } = await collected(t);
  rex.setStatus(block, [{ app: "pi", state: "done" }]);
  writeFileSync(file, `${JSON.stringify({ type: "message", message: { role: "user", content: "next" } })}\n`, {
    flag: "a",
  });
  assert.match((await auto()).reason, /changed conversation/);
  assert.equal(rex.read().blocks[block]?.closed, false);
});

test("a pane-typed turn with identical text is not another status for the collected report", async (t) => {
  const { job, id, block, rex, cli, auto, cleanup, status } = await collected(t);
  const path = join(job.job_dir, "result.md");
  writeFileSync(`${path}.tmp`, readFileSync(path));
  renameSync(`${path}.tmp`, path);
  status("done");
  assert.match((await auto()).reason, /newer/);
  assert.match((await cleanup()).reason, /newer/);
  assert.match(await cli("result", id), /again: collect/);
  assert.equal(rex.read().blocks[block]?.closed, false);
});

// After the first Enter, park the TUI before Pi starts another agent or writes history.
async function interactive(t: TestContext, mode: "normal" | "during" | "missed" = "normal") {
  const { rex, job, cli, send, file } = await closed(t);
  const script = PI.replace(
    "handlers.session_start({},ctx);",
    `
    let key, submitted=false;
    ctx.ui={onTerminalInput:fn=>{key=fn}};
    handlers.session_start({},ctx);`,
  )
    .replace(
      "process.stdout.write(chunk);",
      `
      if (submitted || ${mode !== "missed"}) key?.(chunk.toString());
      process.stdout.write(chunk);
      if(submitted) return;`,
    )
    .replace(
      "handlers.agent_start();",
      `handlers.agent_start(); submitted=true; ${mode === "during" ? "key?.('draft');" : ""}`,
    );
  writeFileSync(join(rex.dir, "pi.mjs"), script);
  const { block_id: block, command_id: command } = JSON.parse(await send("collect"));
  await cli("wait", job.id, "--timeout", "10s");
  const type = async (text: string) => {
    await cliRex("", { rexBin: rex.rexBin }).type(block, text);
    await until(() => rex.screen(block).endsWith(text) || undefined, "Pi received terminal input");
  };
  const auto = async () => JSON.parse(await cli("cleanup", job.id, "--done", "--if-reopenable", command))[0];
  return { rex, job, block, cli, file, type, auto };
}

for (const [where, text] of [
  ["before_agent_start", "next prompt\r"],
  ["a pending shell command", "!sleep 20 && echo FINISHED\r"],
  ["an unsent draft", "draft"],
  ["a draft typed during the first turn", ""],
] as const) {
  test(`automatic cleanup preserves ${where} even with the previous done status`, async (t) => {
    const { rex, job, block, cli, type, auto } = await interactive(t, text ? "normal" : "during");
    if (text) await type(text);
    rex.setStatus(block, [{ app: "pi", state: "done", updated_at: "2099-01-01T00:00:00Z" }]);
    const skipped = await auto();
    assert.equal(skipped.pane, "none");
    assert.match(skipped.reason, /input/);
    assert.equal(JSON.parse(await cli("cleanup", job.id, "--done"))[0].pane, "none");
    assert.match(await cli("result", job.id), /again: collect/);
    assert.equal(rex.read().blocks[block]?.closed, false);
  });
}

test("metadata appended after collection and terminal notifications don't count as input", async (t) => {
  const { file, type, auto } = await interactive(t);
  writeFileSync(file, `${JSON.stringify({ type: "custom", customType: "note", data: { ok: true } })}\n`, { flag: "a" });
  for (const event of [
    "\x1b[I",
    "\x1b[O",
    "\x1b[<0;10;1M",
    "\x1b[21;1R",
    "\x1b[?62;22c",
    "\x1b[6;16;8t",
    "\x1b[>1;0;0c",
    "\x1b[?7u",
    "\x1b]11;rgb:ff/ff/ff\x1b\\",
  ])
    await type(event);
  assert.equal((await auto()).pane, "closed");
});

test("a missing input receipt cannot be armed by pressing Enter after collection", async (t) => {
  const { type, auto } = await interactive(t, "missed");
  await type("\r");
  const result = await auto();
  assert.equal(result.pane, "none");
  assert.match(result.reason, /cannot verify/);
});

for (const gone of [true, false]) {
  test(`Pi startup loss: ${gone ? "vanished pane" : "Rex outage"} is diagnosed before prompting`, async (t) => {
    const { rex, send, script, untouched } = await closed(t);
    renameSync(rex.rexBin, `${rex.rexBin}.original`);
    script(
      "rex",
      `case "$1 $2" in
      split*) touch '${rex.dir}/opened';;
      'block call'|'block inspect') if [ -e '${rex.dir}/opened' ]; then exit ${gone ? 3 : 1}; fi;;
    esac
    exec "${rex.rexBin}.original" "$@"`,
    );
    await assert.rejects(send(), gone ? /exited while reopening.*arguments/ : /Rex is unreachable/);
    untouched();
  });
}

for (const [scenario, after, expected] of [
  ["an earlier extension consumes a paste", `process.stdin.emit('data', '\\x1b[200~draft\\x1b[201~')`, "none"],
  ["an extension starts another run without keys", `handlers.before_agent_start?.({},ctx)`, "none"],
  ["extension input waits in an earlier startup hook", `handlers.input?.({source:'extension'},ctx)`, "none"],
  ["a partial terminal reply arrives", `process.stdin.emit('data', '\\x1b[?')`, "none"],
  ["a key follows a focus report", `process.stdin.emit('data', '\\x1b[Ix')`, "none"],
  [
    "a retry and combined terminal reports",
    `process.stdin.emit('data', '\\x1b[I\\x1b[?997;1n\\x1b[<64;1;2M\\x1b[O')`,
    "closed",
  ],
] as const) {
  test(`automatic cleanup after ${scenario}`, async (t) => {
    const { rex, job, cli, send } = await closed(t);
    const script = PI.replace(
      "handlers.session_start({},ctx);",
      `let key, settled=false; ctx.ui={onTerminalInput:fn=>{key=fn}}; handlers.session_start({},ctx);`,
    )
      .replace("process.stdout.write(chunk);", `if(settled) return; key?.(String(chunk)); process.stdout.write(chunk);`)
      .replace(
        "handlers.agent_start();",
        `handlers.before_agent_start?.({},ctx);
        handlers.agent_start(); handlers.agent_end({}); handlers.agent_start();`,
      )
      .replace("status('done');", `settled=true; ${after}; status('done');`);
    writeFileSync(join(rex.dir, "pi.mjs"), script);
    const { command_id: command, block_id: block } = JSON.parse(await send("collect"));
    await cli("wait", job.id, "--timeout", "10s");
    const [result] = JSON.parse(await cli("cleanup", job.id, "--done", "--if-reopenable", command));
    assert.equal(result.pane, expected, JSON.stringify(result));
    assert.equal(rex.read().blocks[block]?.closed, expected === "closed");
  });
}
