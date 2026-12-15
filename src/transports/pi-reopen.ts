import { createReadStream, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { keepReport, reportPath, resultPath } from "../jobfiles.ts";
import type { Job } from "../store.ts";
import { checkPiWriters } from "../sys/pi-writers.ts";
import { resolveCommand } from "../sys/process.ts";

export const PI_REX_STATUS = fileURLToPath(new URL("../../extensions/pi-rex-status.ts", import.meta.url));
const tools = z.array(z.string()).optional();
const launch = z.object({
  command: z.string(),
  args: z.array(z.string()),
  file: z.string().optional(),
  rexSession: z.string().nullish(),
  tools,
});
const proof = z.object({
  block: z.string(),
  id: z.string(),
  file: z.string(),
  history: z.boolean(),
  model: z.string(),
  thinking: z.string(),
  tools,
});
const badLaunch = "cannot verify the original Pi launch arguments; start a new job";
const read = (job: Job, file: string): unknown => {
  try {
    return JSON.parse(readFileSync(join(job.job_dir, file), "utf8"));
  } catch {
    return undefined;
  }
};

// Pi replaces result.md by rename for every reply, including two replies with identical text.
function version(path: string) {
  try {
    const s = statSync(path, { bigint: true });
    return s.isFile() ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}` : null;
  } catch {
    return null;
  }
}

const receipt = (job: Job) => `round-${job.command_id}.json`;
const unverified = "cannot verify the collected Pi report";
const newer = "a newer turn or changed conversation supersedes the report";

function conversation(job: Job) {
  const p = proof.safeParse(read(job, "pi-session.json")).data;
  return p && p.block === job.block_id && p.id === job.native_session_id ? p.file : null;
}

// The extension consumes this once on Enter. Missing evidence must not prevent sending or saving a report.
function armPiInput(job: Job, command: string) {
  const ticket = join(job.job_dir, "pi-submit.json");
  try {
    rmSync(ticket, { force: true });
    writeFileSync(ticket, JSON.stringify(command), { flag: "wx", mode: 0o600 });
  } catch {
    return;
  }
}

function keepPiReport(job: Job) {
  const report = version(resultPath(job));
  const file = conversation(job);
  if (!keepReport(job) || !report || !file) return;
  try {
    const source = { block: job.block_id, report, offset: statSync(file).size };
    writeFileSync(join(job.job_dir, receipt(job)), JSON.stringify(source), { flag: "wx", mode: 0o600 });
  } catch {
    return;
  }
}

async function piKeepOpenReason(job: Job): Promise<string | null> {
  const source = z
    .object({ block: z.string(), report: z.string(), offset: z.int().nonnegative() })
    .safeParse(read(job, receipt(job))).data;
  const file = conversation(job);
  if (!source || !file || !job.command_id || reportPath(job) === resultPath(job)) return unverified;
  if (source.block !== job.block_id || source.report !== version(resultPath(job))) return newer;
  try {
    const size = statSync(file).size;
    if (size < source.offset) return newer;
    if (size > source.offset) {
      const stream = createReadStream(file, { start: source.offset, end: size - 1 });
      try {
        for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
          if (JSON.parse(line).type === "message") return newer;
        }
      } finally {
        stream.destroy();
      }
    }
  } catch {
    return unverified;
  }
  if (read(job, "pi-untouched.json") === job.command_id) return null;
  return read(job, "pi-touched.json") === job.command_id ? "worker pane received input after submission" : unverified;
}

function savePiLaunch(job: Job, command: string, args: string[], rexSession: string | null) {
  const current = proof.safeParse(read(job, "pi-session.json")).data;
  const origin = current?.id === job.native_session_id ? { file: current.file, tools: current.tools } : {};
  writeFileSync(join(job.job_dir, "launch.json"), JSON.stringify({ command, args, rexSession, ...origin }), {
    mode: 0o600,
    flag: "wx",
  });
}

// Only replay settings: a positional argument or @file could itself dispatch a turn at startup.
const values = new Set(
  `--tools -t --exclude-tools -xt --extension -e --skill --theme --use-theme --prompt-template
  --system-prompt --append-system-prompt --models --model --provider --thinking --name -n --session-dir --tui-mode`.split(
    /\s+/,
  ),
);
const switches = new Set(
  `--no-tools -nt --no-builtin-tools -nbt --no-extensions -ne --no-mcp --no-skills -ns
  --no-prompt-templates -np --no-themes --no-context-files -nc --approve -a --no-approve -na --verbose --offline`.split(
    /\s+/,
  ),
);
function settingsOnly(args: string[]) {
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (switches.has(flag)) continue;
    if (!values.has(flag) || args[++i] === undefined) throw new Error(badLaunch);
  }
}

// Old logs lost argument boundaries. Accept only the unambiguous built-in launch, never shell-parse a log.
function legacy(job: Job, id: string) {
  const log = readFileSync(join(job.job_dir, "launch.log"), "utf8").split("\n")[0] ?? "";
  const model = job.model === "cli-default" ? [] : ["--model", job.model];
  const effort = job.effort ? ["--thinking", job.effort] : [];
  const prefix = `${["pi", ...model, "--extension"].join(" ")} `;
  const report = ` --rex-pack-report ${resultPath(job)} `;
  const suffix = [...effort, "--session-id", id].join(" ");
  const [extension, options] = log.slice(prefix.length).split(report);
  if (!log.startsWith(prefix) || !extension?.endsWith("/extensions/pi-rex-status.ts") || !options?.endsWith(suffix))
    throw new Error(badLaunch);
  const saved = options.slice(0, -suffix.length);
  if (saved && !/^(?:(?:--session-dir|--tools|--exclude-tools|--provider) \S+ |--no-[a-z-]+ )+$/.test(saved))
    throw new Error(badLaunch);
  return {
    command: "pi",
    args: [
      ...model,
      "--extension",
      PI_REX_STATUS,
      "--rex-pack-report",
      resultPath(job),
      ...saved.split(" ").slice(0, -1),
      ...effort,
      "--session-id",
      id,
    ],
  };
}

function original(job: Job, id: string): z.infer<typeof launch> {
  try {
    return existsSync(join(job.job_dir, "launch.json")) ? launch.parse(read(job, "launch.json")) : legacy(job, id);
  } catch {
    throw new Error(badLaunch);
  }
}

function sessionFile(job: Job, id: string, spec: z.infer<typeof launch>) {
  const index = spec.args.indexOf("--session-dir");
  const agent = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const encoded = `--${job.workdir.slice(1).replace(/[/\\:]/g, "-")}--`;
  const folder = index < 0 ? join(agent, "sessions", encoded) : spec.args[index + 1];
  const dir = spec.file ? dirname(spec.file) : resolve(job.workdir, (folder ?? "").replace(/^~(?=\/|$)/, homedir()));
  const files = readdirSync(dir).filter((f) => f.endsWith(`_${id}.jsonl`));
  if (files.length !== 1) throw new Error();
  const file = join(dir, files[0]!);
  if (spec.file && file !== spec.file) throw new Error();
  return file;
}

async function history(file: string, job: Job, id: string) {
  const stream = createReadStream(file);
  let model: string | undefined, thinking: string | undefined;
  let header = false;
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      const e = JSON.parse(line);
      if (!header) {
        if (e.type !== "session" || e.id !== id || e.cwd !== job.workdir) break;
        header = true;
      } else if (e.type === "model_change") model = `${e.provider}/${e.modelId}`;
      else if (e.type === "thinking_level_change") thinking = e.thinkingLevel;
      else if (e.type === "message" && e.message?.role === "user" && model && thinking) return { model, thinking };
    }
  } catch {
    header = false;
  } finally {
    stream.destroy();
  }
  throw new Error("Pi session history is missing or invalid; restore the original session file");
}

async function preparePi(job: Job, id: string, closingBlock?: string) {
  const spec = original(job, id);
  const { args } = spec;
  const at = args.indexOf("--session-id");
  const ext = args.indexOf("--extension");
  if (
    !z.uuid().safeParse(id).success ||
    at !== args.length - 2 ||
    args[at + 1] !== id ||
    !(ext === 0 || (ext === 2 && args[0] === "--model")) ||
    args[ext + 2] !== "--rex-pack-report" ||
    args[ext + 3] !== resultPath(job)
  )
    throw new Error(badLaunch);
  settingsOnly(args.slice(ext + 4, at));
  const command = resolveCommand(spec.command, job.workdir);
  if (!command) throw new Error("original Pi command is missing; restore the executable before retrying");
  let file: string;
  try {
    file = sessionFile(job, id, spec);
  } catch {
    throw new Error("Pi session file is missing or ambiguous; restore the original file before retrying");
  }
  const { model, thinking } = await history(file, job, id);
  await checkPiWriters(job.workdir, id, closingBlock);
  args[ext + 1] = PI_REX_STATUS;
  args.splice(at, 2);
  if (!args.includes("--model")) args.push("--model", model);
  if (!args.includes("--thinking")) args.push("--thinking", thinking);
  const dir = args.indexOf("--session-dir");
  if (dir < 0) args.push("--session-dir", dirname(file));
  else args[dir + 1] = dirname(file);
  args.push("--session", id);
  const ready = (block: string) => {
    const p = proof.safeParse(read(job, "pi-session.json")).data;
    if (p?.block !== block) return false;
    if (p.id !== id || p.file !== file || (!closingBlock && !p.history))
      throw new Error("Pi did not restore the original session history; check the session file");
    if (p.model !== model || p.thinking !== thinking)
      throw new Error("Pi model or thinking level changed; restore the original Pi settings");
    const originalTools = spec.tools;
    if (
      originalTools &&
      (p.tools?.length !== originalTools.length || p.tools.some((tool) => !originalTools.includes(tool)))
    )
      throw new Error("Pi tools changed; restore the original permissions");
    return true;
  };
  if (closingBlock && !ready(closingBlock)) throw new Error("cannot verify the open Pi conversation");
  return { command, args, ready, rexSession: spec.rexSession ?? null };
}

export const piReopen = {
  app: "pi",
  armInput: armPiInput,
  keepReport: keepPiReport,
  keepOpenReason: piKeepOpenReason,
  save: savePiLaunch,
  prepare: preparePi,
};
