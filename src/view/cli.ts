// `rex-pack view`: the read-only panel of a Rex session's workers, grouped by the checkout they work in.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { stateRoot } from "../lifecycle.ts";
import { inspectSession } from "../rex.ts";
import { Store } from "../store.ts";
import { run as rex } from "../sys/rex-command.ts";
import { detectRenderOptions, positiveInt } from "../ui/format.ts";
import { type HelpDoc, renderHelp } from "../ui/help.ts";
import { type Actions, type PanelDeps, printOnce, runPanel } from "./app.ts";
import { Loader } from "./load.ts";
import { JobReader, type Scope } from "./sources.ts";

const HELP: HelpDoc = {
  name: "rex-pack view",
  tagline: "a read-only panel of this Rex session's workers, grouped by checkout, with PR and CI state.",
  sections: [
    {
      title: "Usage",
      entries: [
        {
          prefix: "rex-pack",
          command: "view",
          args: "[--session ID_OR_LABEL] [--from BLOCK] [--materials GLOB]... [--once]",
          summary:
            "Show the workers of the session (default: the one holding --from or REX_BLOCK). --from selects the worker in that pane. --materials names folders below each main repository, such as '.owner-mode/*': a folder with a file that mentions a job is listed whole, the files that mention it first. --once prints the panel and exits; so does output that is not a terminal.",
        },
      ],
    },
  ],
  notes: [
    {
      label: "Keys",
      text: "Up/Down select · Enter jump to the pane or open the PR · Tab or 1-4 switch page · [ ] step · o open file · y copy ID · r refresh · q close",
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

const rexActions = (env: NodeJS.ProcessEnv): Actions => ({
  focus: async (block) => (await rex(["focus", "--", block], undefined, { env, timeoutMs: 5_000 })).code === 0,
  open: async (target) => (await rex(["open", "--", target], undefined, { env, timeoutMs: 10_000 })).code === 0,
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
    const scope = async (): Promise<Scope> => ({
      session: session.sessionId,
      blocks: await openBlocks(session.sessionId, env),
    });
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
    const store = { list };
    const materials = values.materials ?? [];
    const loader = new Loader({ store, reader, env, scope, materials });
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
        actions: rexActions(env),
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
