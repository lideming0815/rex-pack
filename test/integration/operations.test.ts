// The operation log and what reads it: `rex-pack log`, and the panel of one agent session's work.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setAsideReport } from "../../src/jobfiles.ts";
import { wait } from "../../src/jobs.ts";
import { cliRex } from "../../src/rex.ts";
import { Job, type Operation, Store } from "../../src/store.ts";
import { actorOf } from "../../src/sys/actor.ts";
import { stripTerminalEscapes } from "../../src/ui/format.ts";
import { runPanel } from "../../src/view/app.ts";
import { Loader } from "../../src/view/load.ts";
import { JobReader, type Scope } from "../../src/view/sources.ts";
import { type FakeClaudeTurn, fakeClaudeCli } from "../helpers/fake-claude-cli.ts";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";
import { DIST_CLI } from "../helpers/mcp-harness.ts";

const GIT_ID = ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
const AGENT_VARS = /^(ANTHROPIC_|CLAUDE|CODEX|PI_|ANTIGRAVITY|GROK|OPENCODE|MUSE|REX_|WT_)/;
const report = (text: string): FakeClaudeTurn => ({ text });
const id = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;

// A pane worker that reports its status to Rex, and saves its report where Pi's extension would.
const PANE_WORKER = `
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const status = (state) => spawnSync("rex", ["fake", "set-status", "-b", process.env.REX_BLOCK], {
  input: JSON.stringify([{ app: "pi", state, updated_at: new Date().toISOString() }]),
});
status("idle");
let buffer = "";
process.stdin.on("data", (chunk) => {
  process.stdout.write(chunk);
  buffer += chunk;
  if (!buffer.includes("\\n")) return;
  const answer = buffer.startsWith("Read ") ? "ok" : "answer to " + buffer.trim();
  buffer = "";
  status("working");
  writeFileSync(process.argv[process.argv.indexOf("--rex-pack-report") + 1], answer + "\\n");
  setTimeout(() => status("idle"), 50);
});
`;

function world(t: TestContext, signedIn = true) {
  const root = realpathSync(mkdtempSync(join("/tmp", "rpop-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rex = fakeRexCli(t);
  const plan = signedIn ? { subscriptionType: "max" } : {};
  const account = { email: "worker@example.com", apiProvider: "firstParty", ...plan };
  const claude = fakeClaudeCli(t, { account, turns: [report("one"), report("two")] });
  const parent = rex.addSession("owner");
  const [bin, home, repo, state] = ["bin", "home", "repo", "state"].map((name) => join(root, name)) as [
    string,
    string,
    string,
    string,
  ];
  for (const dir of [bin, home, repo]) mkdirSync(dir);
  const script = (name: string, body: string) =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // Every command here is a child of this test, which stands in for an agent in a pane of the Rex server.
  script("ps", `case "$*" in *lstart*) echo "Thu Jan  1 00:00:00 1970";; *) echo "${process.pid} 1 /opt/rex";; esac`);
  script("lsof", "exit 1");
  const env = rex.env({
    ...{ PATH: `${rex.bin}:${claude.bin}:${bin}:${process.env.PATH ?? ""}`, HOME: home, NO_COLOR: "1", COLUMNS: "140" },
    ...{ REX_PACK_STATE_DIR: state, REX_PACK_CONFIG: join(root, "config.json") },
    REX_PACK_WORKTREES_DIR: join(root, "wts"),
  });
  for (const key of Object.keys(env))
    if (AGENT_VARS.test(key) && !/^REX_PACK_(STATE|CONFIG|WORK)/.test(key)) delete env[key];
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-C", dir, ...GIT_ID, ...args], { encoding: "utf8", env }).trim();
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "a");
  const cli = (
    args: string[],
    as: NodeJS.ProcessEnv = {},
  ): Promise<{ code: number | null; out: string; err: string }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [DIST_CLI, ...args], { cwd: repo, env: { ...env, ...as } });
      let [out, err] = ["", ""];
      child.stdout.on("data", (data) => (out += data));
      child.stderr.on("data", (data) => (err += data));
      child.on("close", (code) => resolve({ code, out, err }));
    });
  const ok = async (args: string[], as: NodeJS.ProcessEnv = {}) => {
    const run = await cli(args, as);
    assert.equal(run.code, 0, `${args.join(" ")}: ${run.err}${run.out}`);
    return run.out;
  };
  const database = () => {
    mkdirSync(join(state, "jobs"), { recursive: true });
    const store = new Store(join(state, "jobs.sqlite"));
    t.after(() => store.close());
    return store;
  };
  const log = async (args: string[], as: NodeJS.ProcessEnv = {}): Promise<Operation[]> =>
    JSON.parse(await ok(["log", "--json", ...args], as));
  return { root, rex, parent, home, repo, state, env, script, git, cli, ok, log, database };
}

test("actor: the nearest agent is named, and a pane only below the Rex server", () => {
  const both = { CLAUDE_CODE_SESSION_ID: "c", CODEX_SESSION_ID: "x", REX_BLOCK: "block:1" };
  const of = (env: NodeJS.ProcessEnv, names: string[] | null) => Object.values(actorOf(env, () => names));
  assert.deepEqual(of(both, ["bash", "codex", "zsh", "claude", "zsh", "rex"]), ["codex", "x", "block:1"]);
  assert.deepEqual(of(both, ["zsh", "claude", "codex", "rex"]), ["claude", "c", "block:1"]);
  assert.deepEqual(of(both, null), [null, null, null], "several agents and no process list: nobody is guessed");
  const { CLAUDE_CODE_SESSION_ID: _, ...codex } = both;
  assert.deepEqual(of(codex, ["bash", "codex"]), ["codex", "x", null], "a shared background process keeps an old pane");
  assert.deepEqual(of(codex, null), ["codex", "x", null]);
  assert.deepEqual(of({ REX_BLOCK: "block:1" }, ["zsh", "rex"]), [null, null, "block:1"], "a person at a shell");
  assert.deepEqual(of({}, null), [null, null, null]);
});

test("log: a worktree can be traced to the session that made it after it is gone", async (t) => {
  const w = world(t);
  await w.ok(["wt", "feat/early"], { PI_SESSION_ID: id(1) });
  assert.ok(!existsSync(w.state), "a worktree command made the state folder");
  w.database();
  const [mine, other] = [{ PI_SESSION_ID: id(1), REX_BLOCK: w.parent.blockId }, { CODEX_SESSION_ID: id(2) }];
  const path = (await w.ok(["wt", "feat/a"], mine)).trim();
  const base = w.git(w.repo, "rev-parse", "HEAD");
  await w.ok(["wt", "feat/a"], other);
  writeFileSync(join(path, "b.txt"), "b\n");
  w.git(path, "add", ".");
  w.git(path, "commit", "-q", "-m", "b");
  const head = w.git(path, "rev-parse", "HEAD");
  assert.equal((await w.cli(["wt", "cleanup", "feat/a"], other)).code, 1, "unmerged work is kept");
  await w.ok(["wt", "cleanup", "-f", "feat/a"], other);
  assert.ok(!existsSync(path));

  const [made, removed, ...rest] = await w.log(["--worktree", path]);
  assert.deepEqual(rest, [], "entering a worktree, or refusing to remove it, changes nothing");
  const who = (row: Operation | undefined) => [
    row?.op,
    row?.outcome,
    row?.actor_tool,
    row?.actor_session,
    row?.actor_pane,
  ];
  assert.deepEqual(who(made), ["wt.create", "ok", "pi", id(1), w.parent.blockId]);
  assert.deepEqual(who(removed), ["wt.remove", "ok", "codex", id(2), null]);
  assert.deepEqual([made?.repo, made?.branch, made?.detail], [w.repo, "feat/a", { base, branch_existed: false }]);
  assert.deepEqual(removed?.detail, { head, forced: true, branch_deleted: true });
  assert.deepEqual(
    (await w.log([], mine)).map((row) => row.op),
    ["wt.create"],
    "by default, this session's own",
  );
  assert.match(await w.ok(["log", "--all"]), /wt\.create +ok +pi 0{7}1.*feat\/a.*\n.*wt\.remove/);
  const lost = await w.cli(["log"]);
  assert.equal(lost.code, 2);
  assert.match(lost.err, /no agent session was recognized/);
});

test("log: an unwritable log is said once and does not stop the operation", async (t) => {
  const w = world(t);
  mkdirSync(w.state);
  writeFileSync(join(w.state, "jobs.sqlite"), "not a database".repeat(100));
  const run = await w.cli(["wt", "feat/a"], { PI_SESSION_ID: id(1) });
  assert.equal(run.code, 0, run.err);
  assert.ok(existsSync(run.out.trim()));
  assert.equal(run.err.match(/operation log was not written/g)?.length, 1, run.err);
});

test("log: a job keeps who launched, instructed, stopped and pruned it, and none of what was said", async (t) => {
  const w = world(t);
  const [a, b] = [1, 2].map((n) => ({ CLAUDE_CODE_SESSION_ID: id(n), REX_BLOCK: w.parent.blockId })) as [
    NodeJS.ProcessEnv,
    NodeJS.ProcessEnv,
  ];
  const launch = ["launch", "-w", "claude", "--trust", "--worktree", "-t", "SECRET-TASK"];
  const job = JSON.parse(await w.ok(launch, a));
  await w.ok(["wait", job.id, "--timeout", "20s"], a);
  await w.ok(["send", job.id, "SECRET-FOLLOWUP"], b);
  await w.ok(["wait", job.id, "--timeout", "20s"], b);
  await w.ok(["cleanup", job.id], b);
  assert.equal((await w.cli(["send", job.id, "too late"], a)).code, 2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await w.ok(["prune", "--older-than", "1ms"], a);
  assert.equal((await w.cli(["send", "no-such-job", "x"], a)).code, 2);

  const rows = await w.log(["--job", job.id]);
  assert.deepEqual(
    rows.map((row) => [row.op, row.outcome, row.actor_session]),
    [
      ["job.launch", "ok", id(1)],
      ["job.send", "ok", id(2)],
      ["job.cleanup", "ok", id(2)],
      ["job.send", "failed", id(1)],
      ["job.prune", "ok", id(1)],
    ],
  );
  const [launched, sent, cleaned] = rows;
  assert.deepEqual(
    [launched?.path, launched?.branch, launched?.detail.worktree],
    [job.worktree_root, job.branch, true],
  );
  assert.equal(sent?.detail.turn, 2);
  assert.deepEqual([cleaned?.path, cleaned?.detail.worktree], [job.worktree_root, "removed"]);
  assert.equal(cleaned?.detail.head, job.base_commit);
  assert.equal((await w.log(["--all"])).length, rows.length, "an unknown job is refused before anything is logged");
  assert.ok(!JSON.stringify(rows).includes("SECRET"), "the log quotes a task or an instruction");
});

test("log: each round names its instruction and the files as they were before it", async (t) => {
  const w = world(t);
  const as = { CLAUDE_CODE_SESSION_ID: id(1), REX_BLOCK: w.parent.blockId };
  const tree = (round: Operation | undefined) => String(round?.detail.tree);
  const show = (round: Operation | undefined, file: string) => w.git(w.repo, "show", `${tree(round)}:${file}`);
  writeFileSync(join(w.repo, ".gitignore"), "ignored\n");
  writeFileSync(join(w.repo, "ignored"), "x\n");
  writeFileSync(join(w.repo, "a.txt"), "edited\n");
  const status = w.git(w.repo, "status", "--porcelain");
  const job = JSON.parse(await w.ok(["launch", "-w", "claude", "--trust", "-t", "x"], as));
  await w.ok(["wait", job.id, "--timeout", "20s"], as);
  writeFileSync(join(w.repo, "new.txt"), "new\n");
  const sent = JSON.parse(await w.ok(["send", job.id, "again"], as));
  await w.ok(["wait", job.id, "--timeout", "20s"], as);
  const [first, second] = await w.log(["--job", job.id]);
  const head = w.git(w.repo, "rev-parse", "HEAD");
  assert.deepEqual([first?.detail.command_id, first?.detail.head], [job.command_id, head]);
  assert.deepEqual([second?.detail.command_id, second?.detail.head], [sent.command_id, head]);
  assert.equal(show(first, "a.txt"), "edited");
  const changed = w.git(w.repo, "diff", "--name-status", tree(first), tree(second));
  assert.equal(changed, "A\tnew.txt");
  assert.equal(w.git(w.repo, "ls-tree", "--name-only", tree(second)), ".gitignore\na.txt\nnew.txt");
  assert.equal(w.git(w.repo, "status", "--porcelain"), `${status}\n?? new.txt`, "the worker's index is untouched");

  // Nobody waited for the round before this one, so its row still says running.
  const unseen = JSON.parse(await w.ok(["launch", "-w", "claude", "--trust", "-t", "x"], as));
  const events = join(w.state, "hosts", unseen.id, "events.jsonl");
  for (let n = 0; n < 200 && !readFileSync(events, "utf8").includes('"turn.ended"'); n++)
    await new Promise((resolve) => setTimeout(resolve, 50));
  await w.ok(["send", unseen.id, "again"], as);
  const [, next] = await w.log(["--job", unseen.id]);
  assert.deepEqual([next?.detail.steered, tree(next)], [false, tree(second)]);

  // Git that runs the folder's own hooks, or a snapshot that fails, must not get in the way of a launch.
  const hook = join(w.repo, ".git", "hooks", "post-index-change");
  writeFileSync(hook, `#!/bin/sh\ntouch "${join(w.root, "hooked")}"\n`, { mode: 0o755 });
  const untrusted = JSON.parse((await w.cli(["launch", "-w", "claude", "-t", "x"], as)).out);
  const [refused] = await w.log(["--job", untrusted.id]);
  assert.deepEqual([untrusted.status, refused?.detail.tree], ["blocked", null], "nothing is read before trust");
  const broken = { ...as, TMPDIR: join(w.root, "missing") };
  const unread = JSON.parse(await w.ok(["launch", "-w", "claude", "--trust", "-t", "x"], broken));
  const [blind] = await w.log(["--job", unread.id]);
  assert.deepEqual([blind?.outcome, blind?.detail.tree], ["ok", null]);
  w.script("cp", "exit 1");
  const uncopied = JSON.parse(await w.ok(["launch", "-w", "claude", "--trust", "-t", "x"], as));
  assert.equal((await w.log(["--job", uncopied.id]))[0]?.detail.tree, null, "a tree without the index is wrong");
  rmSync(join(w.root, "bin", "cp"));
  const seen = JSON.parse(await w.ok(["launch", "-w", "claude", "--trust", "-t", "x"], as));
  assert.notEqual((await w.log(["--job", seen.id]))[0]?.detail.tree, null);
  assert.ok(!existsSync(join(w.root, "hooked")), "the folder's hooks ran");
  rmSync(hook);

  const made = JSON.parse(await w.ok(["launch", "-w", "claude", "--trust", "--worktree", "-t", "x"], as));
  const [own] = await w.log(["--job", made.id]);
  assert.equal(tree(own), w.git(w.repo, "rev-parse", "HEAD^{tree}"), "a new worktree starts from its commit");
  const plain = join(w.root, "plain");
  mkdirSync(plain);
  const outside = JSON.parse(await w.ok(["launch", "-w", "claude", "--trust", "-d", plain, "-t", "x"], as));
  const [none] = await w.log(["--job", outside.id]);
  assert.deepEqual([none?.outcome, none?.detail.head, none?.detail.tree], ["ok", null, null]);
});

test("a pane that still asks for trust gets nothing in its folder read or run", async (t) => {
  const w = world(t);
  const ask = "Do you trust the files in this folder?\\n%s\\n❯ 1. Yes, I trust this folder\\n  2. No, exit\\n";
  const asks = JSON.stringify([{ app: "pi", state: "blocked", updated_at: "2099-01-01T00:00:00.000Z" }]);
  w.script("fake-pi", `printf '${ask}' "$PWD"; echo '${asks}' | rex fake set-status -b "$REX_BLOCK"; exec cat`);
  const workers = { asks: { use: "pi", command: join(w.root, "bin", "fake-pi") } };
  writeFileSync(join(w.root, "config.json"), JSON.stringify({ workers }));
  const ran = join(w.root, "filter-ran");
  w.git(w.repo, "config", "filter.x.clean", `touch '${ran}'; cat`);
  writeFileSync(join(w.repo, ".gitattributes"), "*.x filter=x\n");
  writeFileSync(join(w.repo, "new.x"), "x\n");
  const as = { REX_BLOCK: w.parent.blockId };
  const job = JSON.parse((await w.cli(["launch", "-w", "asks", "-t", "x"], as)).out);
  assert.equal(job.status, "blocked", job.detail);
  assert.equal((await w.cli(["send", job.id, "x"], as)).code, 2);
  assert.ok(!existsSync(ran));
  await w.ok(["cancel", job.id], as);
});

test("a finished round's report stays what it was when the pane goes on", async (t) => {
  const w = world(t);
  writeFileSync(join(w.root, "pane.cjs"), PANE_WORKER);
  w.script("fake-pi", `exec "${process.execPath}" "${join(w.root, "pane.cjs")}" "$@"`);
  const workers = { pi: { command: join(w.root, "bin", "fake-pi") } };
  writeFileSync(join(w.root, "config.json"), JSON.stringify({ workers }));
  const as = { REX_BLOCK: w.parent.blockId };
  const job = JSON.parse(await w.ok(["launch", "-w", "pi", "-t", "x"], as));
  const report = join(job.job_dir, "result.md");
  // The reply to a person arrives while `wait` saves the finished pane's screen.
  const slow = join(w.root, "slow");
  mkdirSync(slow);
  const late = `case "$1 $*" in "capture "*--unwrap*) grep -q ok '${report}' && touch '${slow}/seen' && echo CHAT > '${report}';; esac`;
  writeFileSync(join(slow, "rex"), `#!/bin/sh\n${late}\nexec '${w.rex.rexBin}' "$@"\n`, { mode: 0o755 });
  await w.ok(["wait", job.id, "--timeout", "20s"], { ...as, PATH: `${slow}:${w.env.PATH}` });
  assert.ok(existsSync(join(slow, "seen")), "the screen was never saved");
  assert.equal(readFileSync(report, "utf8"), "CHAT\n");
  assert.equal(await w.ok(["result", job.id, "--keep"], as), "ok\n");
  assert.match(await w.ok(["view", "--from", w.parent.blockId, "--once", "--all"]), /ok/);
  await w.ok(["send", job.id, "more"], as);
  await w.ok(["wait", job.id, "--timeout", "20s"], as);
  writeFileSync(report, "CHAT\n");
  assert.equal(await w.ok(["result", job.id, "--keep"], as), "answer to more\n");
  assert.equal(readFileSync(join(job.job_dir, "result-1.md"), "utf8"), "ok\n");

  // A wait for an earlier round that only now sees the pane idle must not file this round's report under that one.
  const store = w.database();
  const now = store.get(job.id);
  const earlier = { ...now, command_id: "earlier", status: "running" as const };
  const ctx = { store, rex: cliRex(w.parent.blockId, { rexBin: w.rex.rexBin, env: w.env }), stateDir: w.state };
  await wait({ ...ctx, parentBlock: w.parent.blockId, config: {} }, earlier, "10s");
  assert.ok(!existsSync(join(job.job_dir, "round-earlier.md")));
  // Nor may one that ends while a follow-up is being sent, whose reply may be there already.
  const kept = join(job.job_dir, `round-${now.command_id}.md`);
  rmSync(kept);
  const seq = { turn: now.turn, maxSeq: Number.MAX_SAFE_INTEGER };
  store.updateIf(job.id, seq, { pending_command_id: "next" });
  await wait({ ...ctx, parentBlock: w.parent.blockId, config: {} }, { ...now, status: "running" }, "10s");
  assert.ok(!existsSync(kept));
  store.updateIf(job.id, seq, { pending_command_id: null, status: "running" });
  writeFileSync(report, "answer to more\n");
  await w.ok(["wait", job.id, "--timeout", "20s"], as);
  assert.ok(existsSync(kept));

  // A refused follow-up leaves the report readable and the files it names alone, and the next round archives it.
  const outside = join(w.root, "outside");
  writeFileSync(outside, "KEEP\n");
  rmSync(report);
  symlinkSync(outside, report);
  assert.equal((await w.cli(["send", job.id, "!not-a-prompt"], as)).code, 2);
  assert.equal(readFileSync(outside, "utf8"), "KEEP\n");
  assert.equal(await w.ok(["result", job.id, "--keep"], as), "answer to more\n");
  assert.ok(!existsSync(report), "a person's stopped turn leaves no result.md either");
  await w.ok(["send", job.id, "third"], as);
  await w.ok(["wait", job.id, "--timeout", "20s"], as);
  assert.equal(readFileSync(join(job.job_dir, "result-2.md"), "utf8"), "answer to more\n");

  const row = { job_dir: job.job_dir, command_id: "unfinished" };
  const restore = setAsideReport(row);
  writeFileSync(report, "FRESH\n");
  restore();
  assert.equal(readFileSync(report, "utf8"), "FRESH\n", "a refused send puts an old report over a newer one");
  await w.ok(["cancel", job.id], as);
});

test("a pane reads a long follow-up from a file, and every follow-up it took is kept", async (t) => {
  const w = world(t);
  // This one answers a follow-up with what it read in the file it was told to read.
  const reads = `const file = / do what it says: (\\S+)/.exec(buffer)?.[1];
  const answer = file ? require("node:fs").readFileSync(file, "utf8") : `;
  writeFileSync(
    join(w.root, "pane.cjs"),
    PANE_WORKER.replace("const answer = ", () => reads),
  );
  w.script("fake-pi", `exec "${process.execPath}" "${join(w.root, "pane.cjs")}" "$@"`);
  const workers = { pi: { command: join(w.root, "bin", "fake-pi") } };
  writeFileSync(join(w.root, "config.json"), JSON.stringify({ workers }));
  const as = { REX_BLOCK: w.parent.blockId };
  const job = JSON.parse(await w.ok(["launch", "-w", "pi", "-t", "x"], as));
  // A narrow pane breaks the file's path across lines.
  const narrow = join(w.root, "narrow");
  mkdirSync(narrow);
  const fold = `[ "$1" = capture ] && { '${w.rex.rexBin}' "$@" | fold -w 9; exit; }`;
  writeFileSync(join(narrow, "rex"), `#!/bin/sh\n${fold}\nexec '${w.rex.rexBin}' "$@"\n`, { mode: 0o755 });
  const round = async (text: string) => {
    await w.ok(["wait", job.id, "--timeout", "20s"], as);
    await w.ok(["send", job.id, text], { ...as, ...(text.length > 20 && { PATH: `${narrow}:${w.env.PATH}` }) });
    await w.ok(["wait", job.id, "--timeout", "20s"], as);
    return w.ok(["result", job.id, "--keep"], as);
  };
  const lines = `fix:\n- one\n\n- two ${"长".repeat(800)}\n`;
  const long = "word ".repeat(200).trim();
  assert.equal(await round("more"), "answer to more\n");
  assert.equal(await round(lines), `${lines}\n`);
  assert.equal(await round(long), `${long}\n`);
  assert.equal(await round("/compact\nkeep names"), "answer to /compact keep names\n", "a command must be typed");
  assert.equal((await w.cli(["send", job.id, "!not-a-prompt"], as)).code, 2);
  // The screen still shows earlier prompts: one that never reaches the input box is not taken for sent.
  const deaf = join(w.root, "deaf");
  mkdirSync(deaf);
  const drop = `[ "$1" = send ] && { cat >/dev/null; exit 0; }`;
  writeFileSync(join(deaf, "rex"), `#!/bin/sh\n${drop}\nexec '${w.rex.rexBin}' "$@"\n`, { mode: 0o755 });
  for (const text of ["a\nb", "keepnames"]) {
    const lost = await w.cli(["send", job.id, text], { ...as, PATH: `${deaf}:${w.env.PATH}` });
    assert.match(lost.err, /it was not submitted/, `${text}: "keep names" is not it`);
  }
  // Nor is one that could not be written whole kept.
  const save = `import { saveInstruction } from "${join(process.cwd(), "src", "jobfiles.ts")}";
    saveInstruction({ job_dir: "${job.job_dir}" }, "x\\n".repeat(9_000));`;
  const limited = `ulimit -f 8; trap "" XFSZ; exec "$@"`;
  const node = [process.execPath, "--experimental-strip-types", "--input-type=module", "-e", save];
  const cut = spawnSync("sh", ["-c", limited, "sh", ...node], { encoding: "utf8" });
  assert.match(cut.stderr, /EFBIG/);
  const kept = readdirSync(job.job_dir).filter((name) => name.startsWith("instruction-"));
  assert.deepEqual(
    kept.sort(),
    [1, 2, 3, 4].map((n) => `instruction-${n}.md`),
  );
  assert.equal(readFileSync(join(job.job_dir, "instruction-2.md"), "utf8"), lines);
  const tasks = new JobReader(w.state, w.home).tasks(w.database().get(job.id));
  assert.deepEqual(
    tasks.map(({ turn, text }) => [turn, text.trim()]),
    ["x", "more", lines, long, "/compact\nkeep names"].map((text, index) => [index + 1, text.trim()]),
  );
  for (let n = 5; n <= 25; n++) writeFileSync(join(job.job_dir, `instruction-${n}.md`), `more ${n}`);
  assert.equal(new JobReader(w.state, w.home).tasks(w.database().get(job.id)).at(-1)?.text, "more 25");
  await w.ok(["cancel", job.id], as);
});

test("a launch logs the file its task came from, and the panel finds the notes beside it", async (t) => {
  const w = world(t);
  const as = { REX_BLOCK: w.parent.blockId };
  const batch = join(w.repo, "notes", "one");
  mkdirSync(batch, { recursive: true });
  for (const [name, text] of Object.entries({ "brief.md": "do it", "goals.md": "goals" }))
    writeFileSync(join(batch, name), text);
  // The file is named through a link: what it was read from is logged, not the namesake beside the link.
  const other = join(w.repo, "notes", "two");
  mkdirSync(join(batch, "dir"));
  mkdirSync(other);
  writeFileSync(join(other, "brief.md"), "another");
  symlinkSync(join(batch, "dir"), join(other, "link"));
  const launched = await w.ok(["launch", "-w", "claude", "--trust", "-f", "notes/two/link/../brief.md"], as);
  const job = JSON.parse(launched);
  assert.equal((await w.log(["--job", job.id]))[0]?.detail.brief, join(batch, "brief.md"));
  const typed = JSON.parse(await w.ok(["launch", "-w", "claude", "--trust", "-t", "do it"], as));
  assert.equal((await w.log(["--job", typed.id]))[0]?.detail.brief, null);
  const reader = new JobReader(w.state, w.home);
  const scope = async () => ({ session: "", blocks: new Set([w.parent.blockId]) });
  const loader = new Loader({ store: w.database(), reader, env: w.env, scope, materials: ["notes/*"] });
  await loader.remote();
  const found = (await loader.local()).flatMap((group) => group.materials);
  assert.deepEqual(
    found.map(({ file, jobs }) => [file, jobs]),
    [
      ["brief.md", [job.id]],
      ["goals.md", []],
    ],
  );
});

test("a launch refused for its sign-in says so, and how to sign in", async (t) => {
  const w = world(t, false);
  const job = JSON.parse(
    (await w.cli(["launch", "-w", "claude", "--trust", "-t", "x"], { REX_BLOCK: w.parent.blockId })).out,
  );
  assert.deepEqual([job.status, job.failure?.class], ["error", "sign_in"], job.detail);
  assert.match(job.detail, /claude auth login/);
});

test("status has the job's ID and status on top, help works after a command, and a closed pipe is no error", async (t) => {
  const w = world(t);
  const as = { REX_BLOCK: w.parent.blockId };
  const job = JSON.parse(await w.ok(["launch", "-w", "claude", "--trust", "-t", "x"], as));
  await w.ok(["wait", job.id, "--timeout", "20s"], as);
  const status = JSON.parse(await w.ok(["status", job.id], as));
  assert.deepEqual([status.id, status.status, status.job.status], [job.id, "done", "done"]);
  assert.match(await w.ok(["log", "--help"]), /--worktree PATH/);
  const store = w.database();
  for (const path of ["a", "b"]) store.startOperation({ op: "wt.create", via: "cli", path: path.repeat(1 << 20) });
  const piped = `"${process.execPath}" "${DIST_CLI}" log --all --json | head -1`;
  const run = spawnSync("bash", ["-o", "pipefail", "-c", piped], { env: w.env, encoding: "utf8" });
  assert.deepEqual([run.stdout, run.stderr, run.status], ["[\n", "", 0]);
});

test("pi workers start on a session ID the job records, unless the saved args choose one", async (t) => {
  const w = world(t);
  writeFileSync(join(w.root, "pane.cjs"), PANE_WORKER);
  w.script("fake-pi", `exec "${process.execPath}" "${join(w.root, "pane.cjs")}"`);
  const worker = { use: "pi", command: join(w.root, "bin", "fake-pi") };
  const workers = { fresh: worker, again: { ...worker, args: ["--continue"] } };
  writeFileSync(join(w.root, "config.json"), JSON.stringify({ workers }));
  const launch = async (name: string) => {
    const from = { REX_BLOCK: w.parent.blockId };
    const job = JSON.parse(await w.ok(["launch", "-w", name, "-t", "x"], from));
    await w.ok(["cancel", job.id], from);
    return {
      session: job.native_session_id,
      ran: readFileSync(join(job.job_dir, "launch.log"), "utf8").split("\n")[0],
    };
  };
  const fresh = await launch("fresh");
  assert.match(fresh.session, /^[0-9a-f-]{36}$/);
  assert.ok(fresh.ran?.endsWith(`--session-id ${fresh.session}`), fresh.ran);
  const again = await launch("again");
  assert.equal(again.session, null);
  assert.ok(!again.ran?.includes("--session-id"), again.ran);
});

/** Jobs and operations of several sessions, and a pane whose foreground process is `pid`. */
function panel(t: TestContext) {
  const w = world(t);
  const store = w.database();
  const session = { worker_session: w.parent.sessionId };
  const job = (name: string, by: Partial<Operation> | null, fields: Partial<Job> = {}) => {
    const at = new Date().toISOString();
    const base = { id: name, label: name, provider: "codex", model: "m", status: "done", detail: null };
    const place = { parent_block: "cli:x", block_id: null, workdir: w.repo, job_dir: join(w.state, "jobs", name) };
    const times = { created_at: at, sent_at: at, finished_at: at };
    store.insert(Job.parse({ ...base, ...place, ...times, ...session, ...fields }));
    if (by) acted("job.launch", { job_id: name, ...by });
  };
  const acted = (op: string, fields: Partial<Omit<Operation, "id" | "at">>) =>
    store.startOperation({ op, via: "cli", outcome: "ok", ...fields });
  const processes = JSON.stringify({ child: { pid: 41 }, foreground: { pid: 42 } });
  w.rex.update((state) => {
    state.force = [{ prefix: ["block", "call"], code: 0, stdout: processes }];
  });
  const view = (...args: string[]) => w.ok(["view", "--from", w.parent.blockId, "--once", ...args]);
  const names = (out: string) =>
    ["own", "nested", "taken", "older", "foreign", "refused"].filter((n) => out.includes(`${n}-job`));
  return { ...w, store, job, acted, view, names };
}

test("view: one agent session's workers and worktrees, or the whole window", async (t) => {
  const w = panel(t);
  const [me, worker, other] = [{ actor_session: id(1) }, { actor_session: id(3) }, { actor_session: id(2) }];
  w.job("own-job", me, { native_session_id: id(3) });
  w.job("nested-job", worker);
  w.job("taken-job", other);
  w.acted("job.send", { job_id: "taken-job", ...me });
  w.job("older-job", null, { worker_parent: w.parent.blockId });
  // The same pane held another session before this one, and this one was once refused by that session's job.
  w.job("foreign-job", { ...other, actor_pane: w.parent.blockId }, { parent_block: w.parent.blockId });
  w.job("refused-job", other);
  w.acted("job.send", { job_id: "refused-job", outcome: "failed", ...me });
  for (const [branch, by] of [
    ["idle", id(1)],
    ["theirs", id(2)],
    ["gone", id(1)],
  ] as const) {
    const path = (await w.ok(["wt", branch], { CODEX_SESSION_ID: by, REX_BLOCK: w.parent.blockId })).trim();
    if (branch === "gone") w.git(w.repo, "worktree", "remove", path);
  }
  mkdirSync(join(w.home, ".claude", "sessions"), { recursive: true });
  const sessionFile = join(w.home, ".claude", "sessions", "42.json");
  writeFileSync(sessionFile, JSON.stringify({ sessionId: id(1) }));

  const mine = await w.view();
  assert.deepEqual(w.names(mine), ["own", "nested", "taken", "older"], mine);
  assert.match(mine.split("\n")[0] ?? "", /owner · 当前会话 · 2 个工作区 · 4 个子会话/);
  assert.match(mine, /idle 🌿 idle .*还没派过子会话/);
  assert.ok(!/theirs|gone/.test(mine), mine);
  const all = await w.view("--all");
  assert.equal(w.names(all).length, 6, all);
  assert.match(all.split("\n")[0] ?? "", /owner · 整个窗口 · 3 个工作区/);
  assert.match(all, /theirs/);
  assert.deepEqual(w.names(await w.view("--agent-session", id(2))), ["taken", "foreign", "refused"]);
  const codex = { CODEX_SESSION_ID: id(3), REX_BLOCK: w.parent.blockId };
  assert.deepEqual(w.names(await w.ok(["view", "--once"], codex)), ["nested", "older"], "its pane is proven");
  w.script("ps", "exit 1");
  assert.deepEqual(w.names(await w.ok(["view", "--once"], codex)), ["nested"], "an unproven pane lends it no jobs");

  rmSync(sessionFile);
  w.script("ps", "exit 1");
  const unknown = await w.view();
  assert.equal(w.names(unknown).length, 6, "an unknown session is never shown as an empty one");
  assert.match(unknown.split("\n")[0] ?? "", /整个窗口（认不出当前会话）/);
});

test("view: a session that took over a pane gets none of the work left there by the one before it", async (t) => {
  const w = panel(t);
  const [before, began, after] = ["2026-01-01T09:00:00.000Z", "2026-01-01T10:00:00.000Z", "2026-01-01T11:00:00.000Z"];
  const pane = { worker_parent: w.parent.blockId };
  w.job("older-job", null, { ...pane, created_at: before });
  w.job("own-job", null, { ...pane, created_at: after });
  // Logged now with a pane and no session, as the MCP server does: later than the session began.
  w.job("taken-job", { actor_pane: w.parent.blockId });
  const sessions = join(w.home, ".claude", "sessions");
  mkdirSync(sessions, { recursive: true });
  const claude = (times: object) =>
    writeFileSync(join(sessions, "42.json"), JSON.stringify({ sessionId: id(1), ...times }));
  const [old, start] = [Date.parse(before) - 1, Date.parse(began)];

  claude({ startedAt: old, sessionSince: start });
  assert.deepEqual(w.names(await w.view()), ["own", "taken"], "after /clear in the same process");
  const self = { CLAUDE_CODE_SESSION_ID: id(1), REX_BLOCK: w.parent.blockId };
  assert.deepEqual(w.names(await w.ok(["view", "--once"], self)), ["own", "taken"], "run by the agent itself");
  claude({ startedAt: start });
  assert.deepEqual(w.names(await w.view()), ["own", "taken"], "a new process in the pane");
  claude({ startedAt: old });
  assert.deepEqual(w.names(await w.view()), ["own", "taken", "older"], "the session that was there all along");
  claude({ startedAt: old, sessionSince: Date.now() + 60_000 });
  assert.deepEqual(w.names(await w.view()), [], "nor what was logged there without a session");
  assert.equal(w.names(await w.view("--all")).length, 3);

  rmSync(sessions, { recursive: true });
  const stamp = start.toString(16).padStart(12, "0");
  const codex = `${stamp.slice(0, 8)}-${stamp.slice(8)}-7000-8000-000000000000`;
  w.script("lsof", `echo "n/h/.codex/sessions/2026/01/01/rollout-2026-01-01T10-00-00-${codex}.jsonl"`);
  assert.deepEqual(w.names(await w.view()), ["own", "taken"], "a Codex session's ID says when it began");
});

test("view: the pane's session comes from its open files, else from what it last logged there", async (t) => {
  const w = panel(t);
  w.job("own-job", { actor_session: id(1) });
  w.job("foreign-job", { actor_session: id(2) });
  const home = "/h/.codex/sessions/2026/01/01/rollout-2026-01-01T00-00-00";
  for (const path of [`${home}-${id(1)}.jsonl`, `/h/.gemini/antigravity-cli/brain/${id(1)}/scratch`]) {
    w.script("lsof", `echo "n${path}"`);
    assert.deepEqual(w.names(await w.view()), ["own"], path);
  }
  w.script("lsof", "exit 1");
  w.acted("wt.remove", { actor_session: id(2), actor_pane: w.parent.blockId });
  w.acted("wt.remove", { actor_session: id(1), actor_pane: w.parent.blockId });
  assert.deepEqual(w.names(await w.view()), ["own"]);
  w.acted("job.launch", { actor_session: id(2), owner_pane: w.parent.blockId });
  assert.deepEqual(w.names(await w.view()), ["foreign"], "a launch that could not prove its pane still named it");
  w.script("ps", 'case "$*" in *lstart*) date -v+1d 2>/dev/null || date -d tomorrow;; esac');
  assert.match(
    (await w.view()).split("\n")[0] ?? "",
    /认不出当前会话/,
    "a process newer than the log is another agent",
  );
});

test("view: a switches between this session and the whole window, and says when it cannot", async (t) => {
  const w = panel(t);
  w.job("foreign-job", { actor_session: id(2) });
  const base = { session: w.parent.sessionId, blocks: new Set([w.parent.blockId]) };
  let scope: Scope = { ...base, mine: { sessions: new Set([id(1)]), pane: null } };
  const reader = new JobReader(w.state, w.home);
  const loader = new Loader({ store: w.store, reader, env: w.env, scope: async () => scope, materials: [] });
  const written: string[] = [];
  const noop = () => undefined;
  const input = Object.assign(new EventEmitter(), { setRawMode: noop, resume: noop, pause: noop });
  const write = (chunk: string) => written.push(chunk);
  const output = Object.assign(new EventEmitter(), { columns: 140, rows: 24, write });
  const actions = { focus: async () => false, open: async () => null };
  const deps = { loader, reader, from: null, title: "owner", materialsNamed: false, timeZone: "UTC" };
  const closed = runPanel({ ...deps, input, output, actions, color: false } as never);
  t.after(() => input.emit("data", "q"));
  const until = async (pattern: RegExp) => {
    const shown = () => stripTerminalEscapes(written.at(-1) ?? "");
    for (let tries = 0; tries < 300 && !pattern.test(shown()); tries++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(shown(), pattern);
  };
  await until(/当前会话 · 0 个工作区[\s\S]*按 a 看整个窗口[\s\S]*CI 查询于|CI 查询于[\s\S]*按 a 看整个窗口/);
  input.emit("data", "a");
  await until(/整个窗口 · 1 个工作区[\s\S]*foreign-job[\s\S]*a 只看当前会话/);
  input.emit("data", "a");
  await until(/当前会话 · 0 个工作区/);
  scope = { ...base, unknown: "认不出当前会话" };
  input.emit("data", "r");
  await until(/整个窗口（认不出当前会话）[\s\S]*foreign-job/);
  input.emit("data", "a");
  await until(/只能看整个窗口/);
  input.emit("data", "q");
  assert.equal(await closed, 0);
});
