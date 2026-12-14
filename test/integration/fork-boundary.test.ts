// FORK.md lists every file upstream has that this fork changes or leaves out. This keeps that list true.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const lines = (text: string) => text.split("\n").filter(Boolean);
const tried = (...args: string[]) => {
  try {
    return git(...args).trim();
  } catch {
    return null;
  }
};

/** The backticked paths in the first column of the table under `## title`. */
function listed(title: string): string[] {
  const body = readFileSync(new URL("../../FORK.md", import.meta.url), "utf8").split(`\n## ${title}\n`)[1] ?? "";
  return [...(body.split("\n## ")[0] ?? "").matchAll(/^\| `([^`]+)` \|/gm)].map((row) => String(row[1]));
}
const under = (paths: string[], file: string) =>
  paths.some((path) => (path.endsWith("/") ? file.startsWith(path) : file === path));

/** The upstream commit last merged, so an upstream branch that has moved on is not our change. */
function mergedUpstream(): string | null {
  if (tried("rev-parse", "--is-inside-work-tree") !== "true") return null;
  const upstream = ["upstream", "origin/upstream"].find((ref) =>
    tried("rev-parse", "--verify", "--quiet", `${ref}^{commit}`),
  );
  assert.ok(upstream, "no upstream branch here; run: git fetch origin upstream:upstream");
  return git("merge-base", "HEAD", upstream).trim();
}

test("FORK.md lists exactly the upstream files this fork changes or leaves out", (t) => {
  const base = mergedUpstream();
  if (!base) return t.skip("not a Git checkout");
  const changes = lines(git("diff", "--name-status", "--no-renames", base)).map(
    (line) => line.split("\t") as [string, string],
  );
  const patched = listed("Files upstream has that this fork changes");
  const leftOut = listed("Left out");
  assert.ok(patched.length > 0 && leftOut.length > 0, "FORK.md has no file tables");

  const changed = changes.filter(([kind]) => kind === "M").map(([, file]) => file);
  const deleted = changes.filter(([kind]) => kind === "D").map(([, file]) => file);
  assert.deepEqual(
    changed.filter((file) => !under(patched, file)),
    [],
    "upstream files changed without a row in FORK.md",
  );
  assert.deepEqual(
    deleted.filter((file) => !under(leftOut, file)),
    [],
    "upstream files deleted without a row under Left out",
  );
  const used = (path: string, files: string[]) => files.some((file) => under([path], file));
  assert.deepEqual(
    patched.filter((path) => !used(path, changed)),
    [],
    "rows in FORK.md for files that no longer differ from upstream",
  );
  assert.deepEqual(
    leftOut.filter((path) => lines(git("ls-files", "--", path)).length > 0),
    [],
    "left-out paths that are back",
  );
});

test("the version names the upstream commit last merged", (t) => {
  const base = mergedUpstream();
  if (!base) return t.skip("not a Git checkout");
  type Versioned = { version: string; packages?: Record<string, { version: string }> };
  const here = (file: string) =>
    JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")) as Versioned;
  const theirs = (JSON.parse(git("show", `${base}:package.json`)) as Versioned).version;
  const lock = here("package-lock.json");
  const version = `${theirs}+ledger.${base.slice(0, 7)}`;
  assert.deepEqual(
    [here("package.json").version, lock.version, lock.packages?.[""]?.version],
    [version, version, version],
  );
});
