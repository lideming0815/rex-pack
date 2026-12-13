// owner-stack's owner-mode skill reads `rex-pack status JOB` as `{ job: { status, workdir, command_id, turn } }`
// to collect a report once per command. Renaming one of these fields breaks its receipt script.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Job } from "../../src/store.ts";

test("the job row keeps the fields owner-mode reads from status", () => {
  for (const field of ["status", "workdir", "command_id", "turn"]) assert.ok(field in Job.shape, field);
});
