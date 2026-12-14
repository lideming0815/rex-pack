// `rex-pack view`: the session panel over a real state folder, real git checkouts, and scripted gh, glab and rex.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Job, Store } from "../../src/store.ts";
import { displayWidth, stripTerminalEscapes } from "../../src/ui/format.ts";
import { compose, frameOf, parseKeys, pressKey, runPanel, startUi, type Ui } from "../../src/view/app.ts";
import { parseShortstat } from "../../src/view/checkout.ts";
import { forgeOf, parseGithub, parseGitlab } from "../../src/view/ci.ts";
import { Loader } from "../../src/view/load.ts";
import { summarizeChecks } from "../../src/view/model.ts";
import { openTarget } from "../../src/view/open.ts";
import { renderFrame } from "../../src/view/render.ts";
import { JobReader, scanMaterials } from "../../src/view/sources.ts";
import { fakeRexCli } from "../helpers/fake-rex-cli.ts";

const DIST_CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const GIT_ID = ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
// Each scripted CLI answers from a JSON file beside it, keyed by its arguments; a missing key is "no review".
const FAKE_FORGE = `
const { readFileSync } = require("node:fs");
const replies = JSON.parse(readFileSync(__filename + ".json", "utf8"));
const reply = replies[process.argv.slice(2, 4).join(" ") + " " + process.argv[4]];
if (reply === undefined) { process.stderr.write("no pull requests found; no open merge request available\\n"); process.exit(1); }
process.stdout.write(JSON.stringify(reply));
`;

function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join("/tmp", "rpview-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [bin, home, state] = ["bin", "home", "state"].map((name) => join(root, name)) as [string, string, string];
  for (const dir of [bin, home, join(state, "jobs"), join(state, "hosts")]) mkdirSync(dir, { recursive: true });
  const rex = fakeRexCli(t);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    NO_COLOR: "1",
    REX_PACK_STATE_DIR: state,
    COLUMNS: "110",
  };
  env.PATH = `${rex.bin}:${bin}:${process.env.PATH ?? ""}`;
  delete env.REX_BLOCK;
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-C", dir, ...GIT_ID, ...args], { encoding: "utf8", env }).trim();
  const repo = (name: string, origin: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "remote", "add", "origin", origin);
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "a");
    return dir;
  };
  const forge = (name: string, replies: Record<string, unknown>) => {
    writeFileSync(join(bin, name), `#!${process.execPath}\n${FAKE_FORGE}`, { mode: 0o755 });
    writeFileSync(join(bin, `${name}.json`), JSON.stringify(replies));
  };
  const store = new Store(join(state, "jobs.sqlite"));
  t.after(() => store.close());
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const job = (id: string, workdir: string, fields: Partial<Job> & { brief?: string; report?: string }): Job => {
    const { brief, report, ...rest } = fields;
    const jobDir = join(state, "jobs", id);
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(
      join(jobDir, "brief.md"),
      `# rex-pack task ${id}\n\nintro\n\n## Task\n\n${brief ?? id}\n\n## Report (required)\n\nwrite it\n`,
    );
    if (report !== undefined) writeFileSync(join(jobDir, "result.md"), report);
    clock += 60_000;
    const at = new Date(clock).toISOString();
    const base = { id, parent_block: "cli:x", block_id: null, provider: "codex", model: "m", label: id, workdir };
    const row = Job.parse({
      ...base,
      job_dir: jobDir,
      status: "done",
      detail: null,
      created_at: at,
      sent_at: at,
      finished_at: at,
      ...rest,
    });
    store.insert(row);
    return row;
  };
  const events = (id: string, list: Record<string, unknown>[]) => {
    const dir = join(state, "hosts", id);
    mkdirSync(dir, { recursive: true });
    const lines = list.map((event, index) =>
      JSON.stringify({ seq: index + 1, at: "2026-01-01T00:00:00.000Z", ...event }),
    );
    writeFileSync(join(dir, "events.jsonl"), `${lines.join("\n")}\n`);
    writeFileSync(join(dir, "spec.json"), JSON.stringify({ approvals: "full-access" }));
  };
  const snapshot = (id: string, turn: number, text: string) => {
    mkdirSync(join(state, "hosts", id, "turns", String(turn)), { recursive: true });
    writeFileSync(join(state, "hosts", id, "turns", String(turn), "result.md"), text);
  };
  const view = (args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [DIST_CLI, "view", ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      let [stdout, stderr] = ["", ""];
      child.stdout.on("data", (data) => (stdout += data));
      child.stderr.on("data", (data) => (stderr += data));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  return { root, state, home, env, rex, git, repo, forge, store, job, events, snapshot, view };
}

const QUESTION = {
  type: "request.opened",
  request: {
    ...{
      id: "r1",
      turn: 1,
      seq: 3,
      nativeId: "ask",
      nativeTurnId: "n1",
      method: "ask",
      kind: "question",
      blocking: true,
      title: "Input",
    },
    questions: [{ id: "q1", text: "Which branch?", secret: false }],
  },
};

const turnStart = (turn: number, by = "cli") => [
  { type: "turn.accepted", turn, commandId: `c${turn}`, by },
  { type: "turn.started", turn, nativeTurnId: `n${turn}`, effective: {} },
];
const turnEnd = (turn: number) => ({
  type: "turn.ended",
  turn,
  status: "completed",
  report: { sha256: "0".repeat(64), mtime: 1 },
});
const hostJob = { transport: "host", turn: 1 } as const;

test("view --once: a session's workers by checkout, with review, checks, state and material", async (t) => {
  const w = world(t);
  const session = w.rex.addSession("owner");
  const other = w.rex.addSession("elsewhere");
  const app = w.repo("app", "git@github.com:acme/app.git");
  const feature = join(w.root, "app-feature");
  w.git(app, "worktree", "add", "-q", "-b", "feat/x", feature);
  const lab = w.repo("lab", "git@gitlab.example:acme/lab.git");
  w.git(lab, "checkout", "-q", "-b", "fix/y");
  const [head, labHead] = [w.git(feature, "rev-parse", "HEAD"), w.git(lab, "rev-parse", "HEAD")];
  writeFileSync(join(lab, "dirty.txt"), "x");
  const run = { __typename: "CheckRun", status: "COMPLETED" };
  w.forge("gh", {
    "pr view feat/x": {
      ...{ number: 7, state: "OPEN", isDraft: false, url: "https://github.com/acme/app/pull/7", title: "Add x" },
      ...{ headRefName: "feat/x", headRefOid: head },
      statusCheckRollup: [
        { ...run, name: "lint", conclusion: "SUCCESS" },
        { ...run, name: "build", conclusion: "FAILURE" },
      ],
    },
  });
  const jobs = ["success", "success", "manual"].map((status, index) => ({ name: `job-${index}`, status }));
  w.forge("glab", {
    "mr view fix/y": {
      iid: 12,
      state: "opened",
      title: "Fix y",
      web_url: "http://gitlab.example/mr/12",
      sha: "0".repeat(40),
      head_pipeline: { id: 5 },
    },
    "ci get -p": { id: 5, status: "success", jobs },
  });
  w.job("codex-done", feature, {
    worker_session: session.sessionId,
    worker_name: "backbone",
    report: "# Parser fixed\n\nbody",
    brief: "Fix the parser\nmore",
    turn: 2,
  });
  w.job("codex-asking", feature, {
    parent_block: session.blockId,
    status: "blocked",
    finished_at: null,
    transport: "host",
    turn: 1,
  });
  w.events("codex-asking", [
    { type: "turn.accepted", turn: 1, commandId: "c1", by: "cli" },
    { type: "turn.started", turn: 1, nativeTurnId: "n1", effective: {} },
    QUESTION,
  ]);
  w.job("pi-unstarted", lab, {
    worker_session: session.sessionId,
    status: "blocked",
    sent_at: null,
    finished_at: null,
    detail: "hooks need approval",
  });
  w.job("codex-elsewhere", lab, { worker_session: other.sessionId, brief: "Not in this session" });
  mkdirSync(join(app, ".owner-mode", "batch-1"), { recursive: true });
  writeFileSync(join(app, ".owner-mode", "batch-1", "launch.md"), "launched codex-done");
  writeFileSync(join(app, ".owner-mode", "batch-1", "charter.md"), "goals");
  mkdirSync(join(app, ".owner-mode", "batch-0"));
  writeFileSync(join(app, ".owner-mode", "batch-0", "old.md"), "nothing of this session");

  const shown = await w.view(["--session", session.sessionId, "--materials", ".owner-mode/*"]);
  assert.equal(shown.code, 0, shown.stderr);
  const lines = shown.stdout.split("\n");
  assert.deepEqual(
    lines.filter((line) => displayWidth(line) > 110),
    [],
    "a line is wider than the terminal",
  );
  assert.match(lines[0] ?? "", /owner · 2 个工作区 · 3 个子会话 · 1 个没结束/);
  const at = (text: string) => lines.findIndex((line) => line.includes(text));
  const order = [
    at("app-feature"),
    at("Which branch?"),
    at("Parser fixed"),
    at("lab 🌿 fix/y"),
    at("未启动 · hooks need approval"),
  ];
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    `unfinished work comes first:\n${shown.stdout}`,
  );
  assert.ok(
    order.every((index) => index > 0),
    shown.stdout,
  );
  assert.match(lines[at("app-feature")] ?? "", /🌿 feat\/x · [0-9a-f]{8} · 干净 +PR #7 open · CI ✕ build 失败$/);
  assert.match(
    lines[at("Which branch?")] ?? "",
    /\? Codex +codex-asking +等 Owner · 提问：Which branch\? +已工作 .+第 1 轮$/,
  );
  assert.match(lines[at("Parser fixed")] ?? "", /✓ backbone Codex +Fix the parser +Parser fixed +.+前 +第 2 轮$/);
  assert.match(
    lines[at("lab 🌿 fix/y")] ?? "",
    /1 个文件未提交 +MR !12 open · 流水线 ✓ 2\/2 · 1 个手动未触发 ⚠ 非当前提交$/,
  );
  assert.ok(!shown.stdout.includes("Not in this session"), "another session's worker is listed");
  assert.ok(labHead !== "0".repeat(40));

  const reader = new JobReader(w.state, w.home);
  const scope = async () => ({ session: session.sessionId, blocks: new Set([session.blockId]) });
  const loader = new Loader({ store: w.store, reader, env: w.env, scope, materials: [".owner-mode/*"] });
  await loader.remote();
  const groups = await loader.local();
  const deps = { reader, from: null, materialsNamed: true, title: "owner", timeZone: "UTC" };
  const screen = { width: 100, height: 30, color: false };
  let ui: Ui = startUi();
  const press = (key: string) => {
    const reduced = pressKey(ui, key, compose(groups, ui, deps, screen));
    ui = reduced.ui;
    return reduced.effect;
  };
  const page = () => compose(groups, ui, deps, screen).detail.lines.join("\n");
  const painted = () =>
    renderFrame(frameOf(groups, ui, { ...deps, loader }, { ...screen, color: true }, 0), { ...screen, color: true });
  // A color code that lost its ESC shows up as text: every "[1m" must still have its ESC.
  const bare = () => painted().filter((line) => /\[\d+m/.test(line.replaceAll("\x1b[", "")));
  assert.match(page(), /codex-asking/, "the first unfinished job starts selected, on its task");
  assert.equal(press("enter"), undefined);
  assert.match(ui.toast ?? "", /窗格已经关闭/);
  press("down");
  assert.match(page(), /^Fix the parser\nmore$/);
  assert.deepEqual(bare(), [], "the task page");
  press("tab");
  assert.match(page(), /# Parser fixed/);
  assert.deepEqual(press("o"), { kind: "open", target: join(w.state, "jobs", "codex-done", "result.md") });
  press("4");
  assert.match(page(), /材料 · \.owner-mode\/batch-1[^\n]*\n> ● launch\.md\n {4}charter\.md\n/);
  assert.match(page(), /── launch\.md ─*\nlaunched codex-done$/, "the selected file is read in the panel");
  assert.ok(!page().includes("old.md"), "a folder that never mentions the session's jobs is listed");
  assert.match(painted().at(-1) ?? "", /\[ \] 切换材料/);
  press("]");
  assert.match(page(), /\n {2}● launch\.md\n> {3}charter\.md\n\n── charter\.md ─*\ngoals$/);
  assert.deepEqual(press("o"), { kind: "open", target: join(app, ".owner-mode", "batch-1", "charter.md") });
  assert.deepEqual(press("y"), { kind: "copy", text: "codex-done" });
  press("up");
  press("up");
  assert.match(
    page(),
    /PR #7 open {2}Add x\nhttps:\/\/github\.com\/acme\/app\/pull\/7\n\n检查项\n {2}✓ lint\n {2}✕ build {2}失败/,
  );
  assert.deepEqual(bare(), [], "the checkout's page");
  assert.deepEqual(press("enter"), { kind: "open", target: "https://github.com/acme/app/pull/7" });
  assert.deepEqual(press("escape"), { kind: "quit" });
});

test("view: a checkout shows the lines it adds and removes since it left the default branch", async (t) => {
  const w = world(t);
  const session = w.rex.addSession("owner");
  const app = w.repo("app", "git@gitee.com:acme/app.git");
  w.git(app, "update-ref", "refs/remotes/origin/main", "HEAD");
  w.git(app, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const feature = join(w.root, "app-feature");
  w.git(app, "worktree", "add", "-q", "-b", "feat/x", feature);
  writeFileSync(join(feature, "b.txt"), "line\n".repeat(1200));
  w.git(feature, "add", ".");
  w.git(feature, "commit", "-q", "-m", "b");
  writeFileSync(join(feature, "a.txt"), "b\nc\n");
  writeFileSync(join(feature, "untracked.txt"), "not counted\n");
  const lab = w.repo("lab", "git@gitee.com:acme/lab.git");
  writeFileSync(join(lab, "a.txt"), "z\n");
  w.job("in-lab", lab, { worker_session: session.sessionId });
  w.job("in-feature", feature, { worker_session: session.sessionId });

  const shown = await w.view(["--session", session.sessionId]);
  assert.equal(shown.code, 0, shown.stderr);
  const line = (text: string) => shown.stdout.split("\n").find((each) => each.includes(text)) ?? "";
  assert.match(line("app-feature"), /🌿 feat\/x · \+1,202 -1 · [0-9a-f]{8} · 2 个文件未提交$/);
  assert.match(line("lab 🌿"), /🌿 main · \+1 -1 · [0-9a-f]{8} · 1 个文件未提交$/);

  const reader = new JobReader(w.state, w.home);
  const scope = async () => ({ session: session.sessionId, blocks: new Set<string>() });
  const loader = new Loader({ store: w.store, reader, env: w.env, scope, materials: [] });
  const groups = await loader.local();
  const deps = { reader, from: null, materialsNamed: false, title: "owner", timeZone: "UTC" };
  const screen = { width: 100, height: 30, color: true };
  const page = (ui: Ui) => compose(groups, ui, deps, { ...screen, color: false }).detail.lines.join("\n");
  let ui = startUi();
  assert.match(page(ui), /\n改动 \+1,202 -1 · 2 个文件\n自 origin\/main 分叉以来的全部改动，含未提交的修改/);
  const painted = renderFrame(frameOf(groups, ui, { ...deps, loader }, screen, 0), screen).join("\n");
  assert.ok(painted.includes("改动 \x1b[32m+1,202\x1b[0m \x1b[31m-1\x1b[0m"), "added is green, removed is red");
  ui = pressKey(ui, "down", compose(groups, ui, deps, screen)).ui;
  ui = pressKey(ui, "down", compose(groups, ui, deps, screen)).ui;
  assert.match(page(ui), /\n改动 \+1 -1 · 1 个文件\n只算未提交的修改/);
  assert.ok(renderFrame(frameOf(groups, ui, { ...deps, loader }, screen, 0), screen)[1]?.includes("\x1b[32m+1,202"));
});

test("view: a worker's state follows its log before any wait has caught the row up", async (t) => {
  const w = world(t);
  const session = w.rex.addSession("owner");
  const app = w.repo("app", "git@gitee.com:acme/app.git");
  const mine = { worker_session: session.sessionId, ...hostJob };
  w.job("asks", app, { ...mine, status: "running", finished_at: null });
  const look = async () => (await w.view(["--session", session.sessionId])).stdout;
  w.events("asks", [...turnStart(1), QUESTION]);
  let shown = await look();
  assert.match(shown, /1 个没结束/);
  assert.match(shown, /\? Codex +asks +等 Owner · 提问：Which branch\? +已工作/);
  const answered = { type: "request.resolved", id: "r1", outcome: "answer", by: "pane" };
  w.events("asks", [...turnStart(1), QUESTION, answered]);
  assert.match(await look(), /Codex +asks +运行中/);
  w.snapshot("asks", 1, "# All done\n");
  w.events("asks", [...turnStart(1), QUESTION, answered, turnEnd(1)]);
  shown = await look();
  assert.match(shown, /都已结束/);
  assert.match(shown, /✓ Codex +asks +All done +.+前/);
  assert.equal(w.store.get("asks").status, "running", "the panel wrote to the job index");
});

test("view: an automatic retry starts a fresh clock and leaves the previous usage wait behind", async (t) => {
  const w = world(t);
  const session = w.rex.addSession("owner");
  const resetAt = "2026-01-01T03:00:00.000Z";
  const job = w.job("retrying", w.root, {
    ...hostJob,
    worker_session: session.sessionId,
    status: "waiting",
    wait_reason: "usage_limit",
    reset_at: resetAt,
    finished_at: null,
  });
  const waiting = {
    type: "turn.waiting",
    turn: 1,
    rootTurn: 1,
    reason: "usage_limit",
    resetAt,
    attempt: 1,
    continuationId: "c2",
    failure: { class: "usage_limit", code: "limit", message: "Limit reached", retryable: true },
  };
  const [accepted, started] = turnStart(2, "retry");
  const at = "2026-01-01T03:01:00.000Z";
  w.events(job.id, [
    ...turnStart(1),
    waiting,
    { ...accepted, at, rootTurn: 1, sourceTurn: 1, continuationId: "c2" },
    { ...started, at },
  ]);
  const shown = await w.view(["--session", session.sessionId, "--once"]);
  assert.match(shown.stdout, /retrying +运行中 +已工作 .+第 2 轮/);
  const current = new JobReader(w.state, w.home).observed(job);
  assert.deepEqual([current.sent_at, current.reset_at, current.wait_reason], [at, null, null]);
  assert.deepEqual(w.store.get(job.id), job);
});

test("view: a lost host or provider is an exit, while a regular turn failure is an error", async (t) => {
  const w = world(t);
  const { sessionId } = w.rex.addSession("owner");
  for (const reason of ["provider_exited", "host_stopped", "machine_restarted", "failed"]) {
    w.job(reason, w.root, { ...hostJob, worker_session: sessionId, status: "running", finished_at: null });
    const ending = reason === "failed" ? { status: "failed" } : { status: "interrupted", interruptionReason: reason };
    w.events(reason, [...turnStart(1), { type: "turn.ended", turn: 1, report: null, ...ending }]);
  }
  const { stdout } = await w.view(["--session", sessionId, "--once"]);
  assert.match(stdout, /provider_exited +已退出/);
  assert.match(stdout, /host_stopped +已退出/);
  assert.match(stdout, /machine_restarted +已退出/);
  assert.match(stdout, /failed +出错/);
});

test("view: a report is read from its own turn, and never quoted when the turn asked for a secret", async (t) => {
  const w = world(t);
  const session = w.rex.addSession("owner");
  const app = w.repo("app", "git@gitee.com:acme/app.git");
  const mine = { worker_session: session.sessionId, ...hostJob };
  const secret = { ...QUESTION.request, questions: [{ id: "q2", text: "API key?", secret: true }] };
  w.job("kept-secret", app, { ...mine, report: "TOP-SECRET-X\n" });
  w.snapshot("kept-secret", 1, "TOP-SECRET-X\n");
  w.events("kept-secret", [
    ...turnStart(1),
    { type: "request.opened", request: secret },
    { type: "request.resolved", id: "r1", outcome: "answer", by: "pane" },
    turnEnd(1),
  ]);
  // The turn typed into the pane afterwards overwrote result.md; the row still stands at turn 1.
  const two = w.job("two-turns", app, { ...mine, report: "second edition\n" });
  w.snapshot("two-turns", 1, "first edition\n");
  w.snapshot("two-turns", 2, "second edition\n");
  w.events("two-turns", [...turnStart(1), turnEnd(1), ...turnStart(2, "pane"), turnEnd(2)]);

  const shown = await w.view(["--session", session.sessionId]);
  const line = (text: string) => shown.stdout.split("\n").find((each) => each.includes(text)) ?? "";
  assert.match(line("two-turns"), /first edition +.+第 1 轮$/);
  assert.ok(!shown.stdout.includes("TOP-SECRET-X"), "a secret turn's report is quoted in the overview");
  assert.match(line("kept-secret"), /已交回/);

  const reader = new JobReader(w.state, w.home);
  const first = join(w.state, "hosts", "two-turns", "turns", "1", "result.md");
  assert.deepEqual(reader.reports(two), [{ label: "第 1 轮", path: first }]);
  const replay = reader.transcript(two, { width: 80, color: true, utf8: true, timeZone: "UTC" }).join("\n");
  assert.ok(replay.includes(`file://${first}`), "turn 1's finish card links to its own snapshot");
  assert.ok(!replay.includes(`file://${join(two.job_dir, "result.md")}`));
});

test("view: the transcript shows what an approval was for, and every tool a question cannot claim", async (t) => {
  const w = world(t);
  const session = w.rex.addSession("owner");
  const app = w.repo("app", "git@gitee.com:acme/app.git");
  const job = w.job("replayed", app, { worker_session: session.sessionId, ...hostJob });
  const tool = (id: string, status: string) => ({ type: "tool", nativeTurnId: "n1", id, status, title: id });
  const approval = { ...QUESTION.request, kind: "command", title: "Run command", command: "git push origin main" };
  const { questions: _, ...command } = approval;
  w.events("replayed", [
    ...turnStart(1),
    { type: "request.opened", request: command },
    { type: "request.resolved", id: "r1", outcome: "approve", by: "pane" },
    tool("ask", "started"),
    tool("other", "started"),
    { type: "request.opened", request: { ...QUESTION.request, id: "r2", nativeId: "form" } },
    tool("other", "completed"),
    { type: "request.resolved", id: "r2", outcome: "answer", by: "pane", answers: { q1: "main" } },
    tool("ask", "completed"),
    turnEnd(1),
  ]);
  const replay = new JobReader(w.state, w.home)
    .transcript(job, { width: 80, color: false, utf8: true, timeZone: "UTC" })
    .join("\n");
  assert.match(replay, /git push origin main[\s\S]*r1 approve/, "the approved command is not replayed");
  assert.ok(!/to approve|to decline/.test(replay), "a replayed card offers keys to press");
  // Nothing says which of the two running tools asked, so neither is taken for the question's own.
  assert.deepEqual(replay.match(/\S+ 🔧 Ran tool/gu), ["✅ 🔧 Ran tool", "✅ 🔧 Ran tool"], replay);
  assert.match(replay, /Which branch\? → main/);

  const solo = w.job("solo", app, { worker_session: session.sessionId, ...hostJob });
  w.events("solo", [...turnStart(1), tool("ask", "started"), QUESTION, tool("ask", "failed")]);
  const failed = new JobReader(w.state, w.home).transcript(solo, { width: 80, color: false, utf8: true });
  assert.match(failed.join("\n"), /❌ 🔧 Ran tool/, "the question's own tool failed without a trace");
});

test("view: questions never hide successful independent tools or change their count", (t) => {
  const w = world(t);
  const job = w.job("independent", w.root, hostJob);
  const dynamic = { type: "tool", nativeTurnId: "n1", id: "d", kind: "other", title: "dynamic" };
  const command = { ...dynamic, id: "75", kind: "run", summary: "git status" };
  const ask = (id: string, method: string, nativeId: string) => ({
    type: "request.opened",
    request: { ...QUESTION.request, id, method, nativeId },
  });
  const resolve = (id: string) => ({ type: "request.resolved", id, outcome: "deny", by: "pane" });
  w.events(job.id, [
    ...turnStart(1),
    { ...dynamic, status: "started" },
    ask("r1", "item/agentMessage", "message:text1"),
    resolve("r1"),
    { ...dynamic, status: "completed" },
    { ...command, status: "started" },
    ask("r2", "item/tool/requestUserInput", "75"),
    resolve("r2"),
    { ...command, status: "completed" },
    { ...command, status: "completed" },
  ]);
  const reader = new JobReader(w.state, w.home);
  const lines = reader.transcript(job, { width: 80, color: false, utf8: true });
  assert.deepEqual(
    lines.filter((line) => line.includes("✅")).map((line) => line.trim()),
    ["✅ 🔧 Ran tool", "✅ ⚡ Ran git status"],
  );
  assert.equal(reader.facts(job).actions, 2);
});

test("view: what git, the forge or the state folder cannot tell is not shown as clean, absent or an error", async (t) => {
  const w = world(t);
  const session = w.rex.addSession("owner");
  const mine = { worker_session: session.sessionId };
  const look = async () => {
    const shown = await w.view(["--session", session.sessionId]);
    assert.equal(shown.code, 0, shown.stderr);
    return (text: string) => shown.stdout.split("\n").find((each) => each.includes(text)) ?? "";
  };
  const fresh = join(w.root, "fresh-state");
  const empty = spawnSync(process.execPath, [DIST_CLI, "view", "--session", session.sessionId], {
    env: { ...w.env, REX_PACK_STATE_DIR: fresh },
    encoding: "utf8",
  });
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /还没有派出子会话/);
  assert.ok(!existsSync(join(fresh, "jobs.sqlite")), "looking created the job index");

  const app = w.repo("app", "git@github.com:acme/app.git");
  w.git(app, "checkout", "-q", "-b", "feat/x");
  const lab = w.repo("lab", "git@gitlab.example:acme/lab.git");
  w.git(lab, "checkout", "-q", "-b", "fix/y");
  const [head, other] = [w.git(lab, "rev-parse", "HEAD"), "b".repeat(40)];
  w.job("in-app", app, mine);
  w.job("in-lab", lab, mine);
  const pr = { number: 7, state: "OPEN", isDraft: false, url: "https://github.com/acme/app/pull/7" };
  w.forge("gh", {
    "pr view feat/x": {
      ...pr,
      ...{
        title: "Fix no pull requests found message",
        headRefName: "feat/x",
        headRefOid: w.git(app, "rev-parse", "HEAD"),
      },
      statusCheckRollup: [],
    },
  });
  const mr = { iid: 12, state: "opened", title: "Fix y", web_url: "http://gitlab.example/mr/12", sha: head };
  const pipeline = { id: 5, status: "failed", sha: other, ref: "refs/merge-requests/12/merge" };
  const green = { ...pipeline, jobs: [{ name: "build", status: "success" }] };
  w.forge("glab", { "mr view fix/y": { ...mr, head_pipeline: pipeline }, "ci get -p": green });
  let line = await look();
  assert.match(line("app 🌿"), /PR #7 open/, "a title that reads like gh's error hid the pull request");
  assert.match(line("lab 🌿"), /MR !12 open · 流水线 ✕ 整体失败 ⚠ 检查跑在另一提交$/);
  w.forge("glab", { "mr view fix/y": { ...mr, head_pipeline: { ...pipeline, status: "success", sha: head } } });
  line = await look();
  assert.match(line("lab 🌿"), /MR !12 open · 流水线 任务列表读不出$/);
  w.forge("glab", { "mr view fix/y": { ...mr, head_pipeline: null } });
  assert.match((await look())("lab 🌿"), /MR !12 open · 流水线 没有检查项$/);

  writeFileSync(join(lab, "dirty.txt"), "x");
  w.forge("git", {});
  line = await look();
  assert.match(line("▾ lab") || line("> lab"), /lab git 状态读不出/);
  assert.ok(!/干净|游离|没有提交/.test(line("▾ lab") || line("> lab")));
});

test("view: material is read below the repository only, and closing the panel stops its drawing", async (t) => {
  const w = world(t);
  const session = w.rex.addSession("owner");
  const app = w.repo("app", "git@gitee.com:acme/app.git");
  w.job("job-1", app, { worker_session: session.sessionId });
  const outside = join(w.root, "outside");
  for (const dir of [outside, join(app, "notes", "inside")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(outside, "private.md"), "about job-1");
  writeFileSync(join(app, "notes", "inside", "plan.md"), "about job-1");
  symlinkSync(outside, join(app, "notes", "linked"));
  assert.deepEqual(
    scanMaterials(app, ["notes/*"], ["job-1"]).map((material) => material.file),
    ["plan.md"],
  );

  const reader = new JobReader(w.state, w.home);
  const gate = Promise.withResolvers<void>();
  const scope = async () => {
    await gate.promise;
    return { session: session.sessionId, blocks: new Set<string>() };
  };
  const loader = new Loader({ store: w.store, reader, env: w.env, scope, materials: [] });
  const written: string[] = [];
  const noop = () => undefined;
  const input = Object.assign(new EventEmitter(), { setRawMode: noop, resume: noop, pause: noop });
  const output = Object.assign(new EventEmitter(), {
    columns: 80,
    rows: 24,
    write: (chunk: string) => written.push(chunk),
  });
  const actions = { focus: async () => false, open: async () => false };
  const deps = { loader, reader, from: null, title: "owner", materialsNamed: false, timeZone: "UTC" };
  const closed = runPanel({ ...deps, input, output, actions, color: false } as never);
  input.emit("data", "q");
  assert.equal(await closed, 0);
  gate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const left = written.findIndex((chunk) => chunk.includes("\x1b[?1049l"));
  assert.ok(left >= 0, "the panel never left the alternate screen");
  assert.deepEqual(written.slice(left + 1), [], "the panel drew after it closed");
});

test("view: a long folder keeps its selected file and what it says in sight", async (t) => {
  const w = world(t);
  const session = w.rex.addSession("owner");
  const app = w.repo("app", "git@gitee.com:acme/app.git");
  w.job("job-1", app, { worker_session: session.sessionId, report: "ok" });
  const notes = join(app, "notes", "batch");
  mkdirSync(notes, { recursive: true });
  for (let index = 10; index < 40; index++) writeFileSync(join(notes, `n${index}.md`), `job-1 says ${index}`);
  writeFileSync(join(notes, "a.bin"), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(notes, "b.log"), `${"x".repeat(99)}\n`.repeat(3000));
  const reader = new JobReader(w.state, w.home);
  const scope = async () => ({ session: session.sessionId, blocks: new Set<string>() });
  const loader = new Loader({ store: w.store, reader, env: w.env, scope, materials: ["notes/*"] });
  await loader.remote();
  const groups = await loader.local();
  const deps = { loader, reader, from: null, materialsNamed: true, title: "owner", timeZone: "UTC" };
  const screen = { width: 80, height: 20, color: false };
  let ui = startUi();
  const press = (key: string) => {
    ui = pressKey(ui, key, compose(groups, ui, deps, screen)).ui;
  };
  const shown = () => renderFrame(frameOf(groups, ui, deps, screen, 0), screen);
  for (const key of ["down", "4", ..."]".repeat(20)]) press(key);
  const text = shown().join("\n");
  assert.match(text, /\n > ● n30\.md/, "the selected file scrolled out of sight");
  assert.match(text, /\n job-1 says 30\n/, "its content is out of sight");
  for (let index = 0; index < 20; index++) press("]");
  assert.match(shown().join("\n"), /> {3}b\.log/);
  assert.match(compose(groups, ui, deps, screen).detail.lines.at(-1) ?? "", /只显示开头.*按 o/);
  press("[");
  assert.match(shown().join("\n"), /> {3}a\.bin[\s\S]*不是文本文件/);

  const once = await w.view(["--session", session.sessionId, "--materials", "notes/*"]);
  assert.match(once.stdout, /n39\.md/, "printed once, every file is listed");
  assert.ok(!once.stdout.includes("job-1 says"), "printed once, file contents are left out");
});

test("view: what a key did has its own lines, and the keys stay on screen", async (t) => {
  const w = world(t);
  const session = w.rex.addSession("owner");
  const app = w.repo("app", "git@gitee.com:acme/app.git");
  w.job("job-1", app, { worker_session: session.sessionId, report: "ok" });
  const reader = new JobReader(w.state, w.home);
  const scope = async () => ({ session: session.sessionId, blocks: new Set<string>() });
  const loader = new Loader({ store: w.store, reader, env: w.env, scope, materials: [] });
  const written: string[] = [];
  const noop = () => undefined;
  const input = Object.assign(new EventEmitter(), { setRawMode: noop, resume: noop, pause: noop });
  const write = (chunk: string) => written.push(chunk);
  const output = Object.assign(new EventEmitter(), { columns: 60, rows: 24, write });
  const why = "Rex.app is not accepting actions. Turn on Remote Control in its Settings under General.";
  const actions = { focus: async () => false, open: async () => why };
  const deps = { loader, reader, from: null, title: "owner", materialsNamed: false, timeZone: "UTC" };
  const closed = runPanel({ ...deps, input, output, actions, color: false });
  t.after(() => input.emit("data", "q"));
  const until = async (pattern: RegExp) => {
    for (let tries = 0; tries < 200 && !pattern.test(written.at(-1) ?? ""); tries++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(written.at(-1) ?? "", pattern);
  };
  await until(/job-1/);
  input.emit("data", "j");
  input.emit("data", "o");
  await until(/打不开/);
  const lines = (written.at(-1) ?? "").split("\r\n").map((line) => stripTerminalEscapes(line));
  assert.equal(lines.length, 24);
  assert.ok(lines.every((line) => displayWidth(line) <= 60));
  assert.match(lines.at(-1) ?? "", /↑↓ 选择/);
  const said = lines.map((line) => line.trim()).join(" ");
  assert.ok(said.includes(why), `the reason is cut short:\n${lines.join("\n")}`);
  assert.ok(said.replaceAll(" ", "").includes(join(w.state, "jobs", "job-1", "brief.md")), "which file is not said");
  input.emit("data", "q");
  assert.equal(await closed, 0);
});

test("view: a file or link opens with macOS beside the Rex app, and through Rex from anywhere else", async (t) => {
  const w = world(t);
  const { blockId } = w.rex.addSession("owner");
  const env = { ...w.env, REX_BLOCK: blockId };
  const log = join(w.root, "opened.log");
  const script = (name: string, body: string) =>
    writeFileSync(join(w.root, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  script("open", `printf '%s\\n' "$*" >> '${log}'`);
  const opened = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const app = "/Applications/Rex.app/Contents/MacOS/Rex";
  const refusal = "Rex.app is not accepting actions.";
  const place = (principal: Record<string, unknown>, process: string) => {
    script("ps", `echo '${process}'`);
    const block = { block_id: blockId, owner: "client:app" };
    const clients = [{ client_id: "client:cli" }, { client_id: "client:app", info: { kind: "app" }, principal }];
    w.rex.update((world) => {
      world.force = [
        { prefix: ["block", "inspect"], code: 0, stdout: JSON.stringify({ block }) },
        { prefix: ["client", "ls"], code: 0, stdout: JSON.stringify({ clients }) },
        { prefix: ["open"], code: 1, stdout: "", stderr: `Error: ${refusal}\n` },
      ];
    });
  };

  place({ kind: "peer", pid: 42 }, app);
  for (const target of ["/tmp/report.html", "/tmp/result.json", "/tmp/run.command", "https://github.com/a/b/pull/1"])
    assert.equal(await openTarget(target, env), null);
  const text = (path: string) => `-t ${path}`;
  assert.deepEqual(
    opened(),
    ["/tmp/report.html", text("/tmp/result.json"), text("/tmp/run.command"), "https://github.com/a/b/pull/1"],
    "a file that could run is only ever read as text",
  );
  for (const target of ["file:///Applications/Calculator.app", "x-app://run", "-a Calculator", "notes.md"])
    assert.match((await openTarget(target, env)) ?? "", /不是/);
  script("open", "echo 'No application knows how to open it.' >&2; exit 1");
  assert.match((await openTarget("/tmp/report.html", env)) ?? "", /No application knows how to open it/);

  script("open", `printf '%s\\n' "$*" >> '${log}'`);
  const before = opened().length;
  const server = "/Users/x/Rex Server.app/Contents/MacOS/rex";
  for (const [principal, process] of [
    [{ kind: "tailscale" }, app],
    [{ kind: "peer", pid: 42 }, "sshd-session: x"],
    [{ kind: "peer", pid: 42 }, server],
  ] as const) {
    place(principal, process);
    assert.equal(await openTarget("/tmp/report.html", env), refusal);
  }
  assert.equal(await openTarget("/tmp/report.html", w.env), refusal, "outside a Rex pane nobody is known to be here");
  assert.equal(opened().length, before, "a file was opened on a computer nobody is sitting at");
});

test("view: keys, forges and check summaries", () => {
  assert.deepEqual(parseKeys("\x1b[A\x1b[B\x1b[5~j\r\t\x1b[Zq\x1b[99;5u\x01"), [
    "up",
    "down",
    "pageup",
    "down",
    "enter",
    "tab",
    "backtab",
    "quit",
  ]);
  assert.deepEqual(parseKeys("\x1b"), ["escape"]);
  const forges: [string | null, string | null][] = [
    ["git@github.com:a/b.git", "github"],
    ["https://github.com/a/b", "github"],
    ["git@10.0.0.5:group/app.git", "gitlab"],
    ["ssh://git@gitlab.example:2222/a/b.git", "gitlab"],
    ["https://gitee.com/a/b.git", null],
    [null, null],
  ];
  for (const [origin, forge] of forges) assert.equal(forgeOf(origin), forge, String(origin));
  assert.deepEqual(parseShortstat(""), { files: 0, added: 0, deleted: 0 });
  assert.deepEqual(parseShortstat(" 1 file changed, 1 insertion(+)\n"), { files: 1, added: 1, deleted: 0 });
  assert.deepEqual(parseShortstat(" 27 files changed, 2103 insertions(+), 101 deletions(-)\n"), {
    files: 27,
    added: 2103,
    deleted: 101,
  });
  const check = (...states: string[]) =>
    summarizeChecks(states.map((state, index) => ({ name: `c${index}`, state }) as never)).text;
  assert.equal(check("pass", "pass"), "✓ 2/2");
  assert.equal(check("pass", "running", "manual"), "1/2 运行中 · 1 个手动未触发");
  assert.equal(check("pass", "fail", "fail", "running"), "✕ c1 失败 等 2 项");
  assert.equal(check("skipped"), "没有检查项");
  assert.deepEqual(
    parseGithub("feat/x", JSON.stringify({ number: 1, headRefName: "other", headRefOid: "a".repeat(40) })),
    {
      ok: false,
      error: "gh matched a pull request for a different branch",
    },
  );
  const mr = JSON.stringify({ iid: 3, state: "merged", sha: "b".repeat(40) });
  const jobs = [
    { name: "may-fail", status: "failed", allow_failure: true },
    { name: "later", status: "created" },
    { name: "broken", status: "failed" },
  ];
  const settled = parseGitlab(mr, JSON.stringify({ status: "failed", jobs }));
  assert.deepEqual(settled.ok && settled.review?.checks.map((item) => item.state), ["skipped", "manual", "fail"]);
  const running = parseGitlab(mr, JSON.stringify({ status: "running", jobs }));
  assert.deepEqual(running.ok && running.review?.checks.map((item) => item.state), ["skipped", "running", "fail"]);
});
