import { spawnSync } from "node:child_process";
import { readlinkSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { probeTerminal, run } from "./rex-command.ts";

const bounds = { encoding: "utf8", timeout: 5000, maxBuffer: 8 << 20 } as const;

// Pi replaces argv with 'pi' and doesn't keep the session file open.
function piPids() {
  const ps = spawnSync("ps", ["-A", "-o", "pid=,comm="], bounds);
  if (ps.status !== 0) throw new Error("cannot list Pi processes; check ps before retrying");
  return new Set([...ps.stdout.matchAll(/^\s*(\d+)\s+(?:.*\/)?pi(?:-rpc)?\s*$/gm)].map((m) => Number(m[1])));
}

function sharesDirectory(dir: string, ids: number[]) {
  const cwd = spawnSync("lsof", ["-w", "-a", "-d", "cwd", "-Fp", "-p", ids.join(","), dir], bounds);
  if (process.platform === "linux" && cwd.error) {
    return ids.some((pid) => {
      try {
        return readlinkSync(`/proc/${pid}/cwd`) === dir;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ENOENT";
      }
    });
  }
  if (cwd.status !== 0 && cwd.status !== 1) throw new Error("cannot check Pi processes; check lsof before retrying");
  return /^p\d+$/m.test(cwd.stdout);
}

const owner = z.object({ pid: z.number() });
const processes = z.object({ child: owner.nullish(), foreground: owner.nullish() });
const records = z.object({
  records: z.array(
    z.object({
      owner,
      program: z.string(),
      command: z.array(z.string()),
      reported_command: z.array(z.string()).optional(),
    }),
  ),
});
export const canIdentifyPi = (env: NodeJS.ProcessEnv) => probeTerminal("program_resume_records", { env });

/** Pi can open an absolute session path even when the process was started from a different directory. */
async function checkRecords(pids: Set<number>, id: string, closingBlock?: string) {
  const { REX_SESSION: _s, REX_BLOCK: _b, ...env } = process.env;
  const opts = { env, timeoutMs: 5000 };
  const call = async (block: string, method: string) => {
    const r = await run(["block", "call", "-b", block, method, "--autostart=false"], undefined, opts);
    try {
      return r.code === 0 ? JSON.parse(r.stdout) : null;
    } catch {
      return null;
    }
  };
  if (closingBlock) {
    const self = processes.safeParse(await call(closingBlock, "process")).data;
    if (self?.child) pids.delete(self.child.pid);
  }
  if (!pids.size || !(await canIdentifyPi(env))) return;
  const listed = await run(["block", "ls", "-A", "-q", "--short=false", "--autostart=false"], undefined, opts);
  if (listed.code !== 0) throw new Error("cannot list Rex panes; check the connection before retrying");
  const check = async (block: string) => {
    const info = processes.safeParse(await call(block, "process")).data;
    if (![info?.child, info?.foreground].some((p) => p && pids.has(p.pid))) return;
    // Resume commands can contain secrets. Never log or execute them.
    const result = records.safeParse(await call(block, "program_resume_records")).data;
    for (const rec of result?.records ?? []) {
      if (rec.program !== "pi" || !pids.has(rec.owner.pid)) continue;
      const args = rec.reported_command ?? rec.command;
      const index = args.indexOf("--session");
      const target = index < 0 ? undefined : args[index + 1];
      if (!target) continue;
      if (target === id || basename(target).endsWith(`_${id}.jsonl`))
        throw new Error(`Pi session is open elsewhere in ${block}; close it before retrying`);
      if (z.uuid().safeParse(target).success) pids.delete(rec.owner.pid);
    }
  };
  const blocks = listed.stdout.split("\n").filter((b) => b.startsWith("block:"));
  for (let i = 0; i < blocks.length && pids.size; i += 8) await Promise.all(blocks.slice(i, i + 8).map(check));
}

export async function checkPiWriters(dir: string, id: string, closingBlock?: string) {
  const pids = piPids();
  if (!pids.size) return;
  await checkRecords(pids, id, closingBlock);
  if (pids.size && sharesDirectory(dir, [...pids]))
    throw new Error(
      "another Pi may have the session open elsewhere; check other Pi processes in the working directory",
    );
}
