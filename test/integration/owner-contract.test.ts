// owner-stack's owner-mode skill reads `rex-pack status JOB` as `{ job: { status, workdir, command_id, turn } }`
// to collect a report once per command. Renaming one of these fields breaks its receipt script.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectWorkers } from "../../src/admin.ts";
import { Job } from "../../src/store.ts";

test("the job row keeps the fields owner-mode reads from status", () => {
  for (const field of ["status", "workdir", "command_id", "turn"]) assert.ok(field in Job.shape, field);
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
