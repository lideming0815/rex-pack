// `rex-pack view`: the panel of a Rex session's workers, grouped by the checkout they work in.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { stateRoot } from "../lifecycle.ts";
import { cliRex, inspectSession, sanitizedRexEnv } from "../rex.ts";
import { Store } from "../store.ts";
import { findActor } from "../sys/actor.ts";
import { run as rex } from "../sys/rex-command.ts";
import { openJobPane } from "../transport.ts";
import { detectRenderOptions, positiveInt } from "../ui/format.ts";
import { type HelpDoc, renderHelp } from "../ui/help.ts";
import { type Actions, type PanelDeps, printOnce, runPanel } from "./app.ts";
import { Loader } from "./load.ts";
import { mineOf, sessionsIn } from "./mine.ts";
import { openTarget } from "./open.ts";
import { JobReader, type Scope } from "./sources.ts";

const HELP: HelpDoc = {
  name: "rex-pack view",
  tagline: "a panel of this agent session's workers and worktrees, with PR and CI state.",
  sections: [
    {
      title: "Usage",
      entries: [
        {
          prefix: "rex-pack",
          command: "view",
          args: "[--session ID_OR_LABEL] [--from BLOCK] [--agent-session ID] [--all] [--materials GLOB]... [--once]",
          summary:
            "Show what the agent session in --from (default: REX_BLOCK) launched or acted on, with the worktrees it made. --agent-session names one instead. --all starts with the whole Rex session, as does a pane whose agent session is not known. --from selects the worker in that pane. --materials names folders below each main repository, such as '.owner-mode/*': a folder with a job's task file (launch -f), or a file that mentions the job, is listed whole, those files first. --once prints the panel and exits; so does output that is not a terminal.",
        },
      ],
    },
  ],
  notes: [
    {
      label: "Keys",
      text: "Up/Down select · Enter jump to the pane (reopen closed Pi conversations) or open the PR · Tab or 1-4 switch page · [ ] other turn or file · o open in its app · y copy ID · a this agent session or the whole Rex session · r refresh · q close",
    },
    {
      label: "PR and CI",
      text: "Read through gh for github.com origins and glab for others; neither is needed for the rest of the panel.",
    },
  ],
};

export interface ViewCliIo {
  stdout: { write(chunk: string): unknown; isTTY?: boolean | undefined; columns?: number | undefined };
  stderr: { write(chunk: string): unknown };
  env?: NodeJS.ProcessEnv | undefined;
}

const OPTIONS = {
  session: { type: "string" },
  from: { type: "string" },
  "agent-session": { type: "string" },
  all: { type: "boolean" },
  materials: { type: "string", multiple: true },
  once: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

/** The blocks now open in a session; none when Rex cannot say, so only workers opened in it are matched. */
async function openBlocks(session: string, env: NodeJS.ProcessEnv): Promise<Set<string>> {
  const args = ["block", "ls", "-s", session, "--autostart=false", "-q", "--short=false"];
  const listed = await rex(args, undefined, { env, timeoutMs: 5_000 });
  return new Set(listed.code === 0 ? listed.stdout.split("\n").filter((line) => line.startsWith("block:")) : []);
}

const rexActions = (env: NodeJS.ProcessEnv, stateDir: string): Actions => ({
  async reopen(id) {
    const store = new Store(join(stateDir, "jobs.sqlite"));
    try {
      const parentBlock = store.get(id).parent_block;
      return await openJobPane({ store, stateDir, parentBlock, rex: cliRex("", { env }), config: {} }, id);
    } finally {
      store.close();
    }
  },
  focus: async (block, acrossSessions) => {
    const opts = { env: acrossSessions ? sanitizedRexEnv(env) : env, timeoutMs: 5_000 };
    return (await rex(["focus", "--", block], undefined, opts)).code === 0;
  },
  open: (target) => openTarget(target, env),
});

export async function runView(raw: string[], io: ViewCliIo): Promise<number> {
  const env = io.env ?? process.env;
  try {
    const { values } = parseArgs({ args: raw, options: OPTIONS, allowPositionals: false });
    const look = detectRenderOptions(env, io.stdout, homedir());
    if (values.help) {
      io.stdout.write(renderHelp(HELP, look));
      return 0;
    }
    const from = values.from ?? env.REX_BLOCK?.trim() ?? null;
    const target = values.session ?? from;
    if (!target) throw new Error("run inside a Rex pane, or name the session with --session ID_OR_LABEL");
    const session = await inspectSession(target, { env });
    if (session.status !== "open") throw new Error(`cannot find the Rex session of ${target}`);
    const stateDir = stateRoot();
    const reader = new JobReader(stateDir, homedir());
    // Before the first launch there is no job index: that is an empty list, looked for again on each refresh.
    const index = join(stateDir, "jobs.sqlite");
    const held: { store?: Store } = {};
    const list = () => {
      if (!existsSync(index)) return [];
      held.store ??= Store.readOnly(index);
      return held.store.list();
    };
    const operations = () => held.store?.operations() ?? [];
    const store = { list, operations };
    const mineNow = async (): Promise<Pick<Scope, "mine" | "unknown">> => {
      const named = values["agent-session"];
      if (named !== undefined) return { mine: mineOf(new Set([named]), null, env) };
      // Asked for a whole other session, or run by the agent itself: no pane has to be looked into.
      if (from === null || (values.from === undefined && values.session !== undefined)) return {};
      const self = values.from === undefined ? findActor(env) : null;
      if (self?.session) return { mine: mineOf(new Set([self.session]), self.pane, env) };
      if (list().some((job) => job.block_id === from)) return { unknown: "从子会话的窗格打开" };
      const sessions = await sessionsIn(from, operations(), env);
      return sessions.size ? { mine: mineOf(sessions, from, env) } : { unknown: "认不出当前会话" };
    };
    const scope = async (): Promise<Scope> => {
      const [blocks, mine] = await Promise.all([openBlocks(session.sessionId, env), mineNow()]);
      return { session: session.sessionId, blocks, ...mine };
    };
    const materials = values.materials ?? [];
    const loader = new Loader({ store, reader, env, scope, materials });
    loader.all = values.all === true;
    const shared = {
      loader,
      reader,
      from,
      title: session.sessionLabel ?? session.sessionId,
      materialsNamed: materials.length > 0,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    try {
      if (values.once || !io.stdout.isTTY || !process.stdin.isTTY) {
        io.stdout.write(
          await printOnce(shared, { width: look.width ?? positiveInt(Number(env.COLUMNS)) ?? 100, color: look.color }),
        );
        return 0;
      }
      const panel: PanelDeps = {
        ...shared,
        input: process.stdin,
        output: process.stdout,
        actions: rexActions(env, stateDir),
        color: look.color,
      };
      return await runPanel(panel);
    } finally {
      held.store?.close();
    }
  } catch (error) {
    io.stderr.write(`rex-pack view: ${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof TypeError ? 2 : 1;
  }
}
