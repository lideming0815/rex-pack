// Opens a file or a link on the computer of the person looking at the panel.
import { extname, isAbsolute } from "node:path";
import { z } from "zod";
import { runSupervised } from "../sys/process.ts";
import { run as rex } from "../sys/rex-command.ts";
import { singleLine } from "../ui/format.ts";

const WEB = /^https?:\/\//i;
// SAFETY: workers write these files. Only a document opens in its own app; a script is read as text, never run.
const DOCUMENTS = new Set(".md .html .htm .pdf .png .jpg .jpeg .gif .webp .svg .csv .docx .xlsx .pptx".split(" "));
const REX_APP = /\/Rex[^/]*\.app\/Contents\/MacOS\/Rex[^/]*$/;
const BOUNDS = { cwd: "/", output: { cap: 4096, keep: "head" } } as const;

const Inspected = z.object({ block: z.object({ owner: z.string() }) });
const Clients = z.object({
  clients: z.array(
    z.object({
      client_id: z.string(),
      principal: z.object({ kind: z.string(), pid: z.number().nullish() }).optional(),
    }),
  ),
});
function parsed<T>(schema: z.ZodType<T>, text: string): T | null {
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Whether the Rex app showing this pane runs here. A local peer is not enough: through `ssh -L` it is sshd. */
async function appIsHere(env: NodeJS.ProcessEnv): Promise<boolean> {
  const block = env.REX_BLOCK?.trim();
  if (!block) return false;
  const ask = (...args: string[]) =>
    rex([...args, "--json", "--autostart=false"], undefined, { env, timeoutMs: 5_000 });
  const [inspected, listed] = await Promise.all([ask("block", "inspect", block), ask("client", "ls")]);
  const owner = parsed(Inspected, inspected.stdout)?.block.owner;
  const client = parsed(Clients, listed.stdout)?.clients.find((each) => each.client_id === owner);
  if (client?.principal?.kind !== "peer" || !client.principal.pid) return false;
  const args = ["-ww", "-o", "comm=", "-p", String(client.principal.pid)];
  const shown = await runSupervised("ps", args, { env, timeoutMs: 5_000, ...BOUNDS });
  return REX_APP.test(shown.stdout.trim());
}

/** Null, or why it did not open. `rex open` sends files to another computer only, so beside the app macOS does it. */
export async function openTarget(target: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const web = WEB.test(target);
  if (!web && !isAbsolute(target)) return "不是网页链接，也不是文件的完整路径";
  const said = (stderr: string) => singleLine(stderr).replace(/^Error: /, "") || "没有给出原因，可能是超时";
  if (!(await appIsHere(env))) {
    const sent = await rex(["open", "--", target], undefined, { env, timeoutMs: 10_000 });
    return sent.code === 0 ? null : said(sent.stderr);
  }
  const args = web || DOCUMENTS.has(extname(target).toLowerCase()) ? [target] : ["-t", target];
  const opened = await runSupervised("open", args, { env, timeoutMs: 10_000, ...BOUNDS });
  return opened.code === 0 ? null : said(opened.stderr);
}
