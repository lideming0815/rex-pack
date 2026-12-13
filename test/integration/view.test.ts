// `rex-pack view`: the session panel over a real state folder, real git checkouts, and scripted gh, glab and rex.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Job, Store } from "../../src/store.ts";
import { displayWidth } from "../../src/ui/format.ts";
import { compose, frameOf, parseKeys, pressKey, startUi, type Ui } from "../../src/view/app.ts";
import { parseShortstat } from "../../src/view/checkout.ts";
import { forgeOf, parseGithub, parseGitlab } from "../../src/view/ci.ts";
import { Loader } from "../../src/view/load.ts";
import { summarizeChecks } from "../../src/view/model.ts";
import { renderFrame } from "../../src/view/render.ts";
import { JobReader } from "../../src/view/sources.ts";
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
  const view = (args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [DIST_CLI, "view", ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      let [stdout, stderr] = ["", ""];
      child.stdout.on("data", (data) => (stdout += data));
      child.stderr.on("data", (data) => (stderr += data));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  return { root, state, home, env, rex, git, repo, forge, store, job, events, view };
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
  assert.match(page(), /材料 · \.owner-mode\/batch-1[^\n]*\n> ● launch\.md\n {4}charter\.md$/);
  assert.ok(!page().includes("old.md"), "a folder that never mentions the session's jobs is listed");
  press("]");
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
