// A parent's scripts read rex-pack's JSON, and renaming a field breaks them without an error here.
// owner-stack's receipt script reads:
//   status JOB           { job: { status, workdir, command_id, pending_command_id, turn } }
//   ls --all             [{ id, status, command_id, workdir }]
//   log --json           [{ op, outcome, job_id, detail }], with detail.tree and detail.steered on job.launch and
//                        job.send, and detail.brief on job.launch. operations.test.ts reads those three from the CLI.
//   workers --configured [{ id, name, notes }], the first thing it runs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectWorkers } from "../../src/admin.ts";
import { Job, Store } from "../../src/store.ts";

test("the job row keeps the fields owner-mode reads from status and ls", () => {
  for (const field of ["id", "status", "workdir", "command_id", "pending_command_id", "turn"]) {
    assert.ok(field in Job.shape, field);
  }
});

test("an operation row keeps the fields owner-mode reads from log", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rpoc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "jobs.sqlite"));
  t.after(() => store.close());
  store.startOperation({ op: "job.launch", via: "cli", job_id: "job-1" });
  const [row] = store.operations();
  assert.deepEqual([row?.op, row?.outcome, row?.job_id, row?.detail], ["job.launch", null, "job-1", {}]);
});

test("a saved worker that no longer resolves does not hide the others from workers --configured", async () => {
  const legacy = { use: "claude", args: ["--allowedTools", "Read"], approvals: "ask" as const };
  const listed = await inspectWorkers(
    { workers: { fine: { use: "codex" }, legacy } },
    { configured: true, check: true },
  );
  const [fine, broken] = listed as Record<string, unknown>[];
  assert.deepEqual([fine?.id, fine?.provider, "error" in (fine ?? {})], ["fine", "codex", false]);
  assert.deepEqual([broken?.id, broken?.check], ["legacy", null]);
  assert.match(String(broken?.error), /approvals ask conflicts/);
});
