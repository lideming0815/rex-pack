<p align="center">
  <img src="docs/banner.svg" alt="rex-pack: one agent in Rex leading a pack of Claude, Codex, and Neon workers" width="100%">
</p>

# rex-pack 🦖

**Orchestrate subagents, in Rex.** From the coding agent you're already talking to in
[Rex](https://www.superlogical.com/rex), delegate to other agents in their own harnesses including **Claude Code**, **Codex**, **Google Neon**, **Grok**, **OpenCode**, **Muse**, and more. Each worker gets its own Rex pane and runs in parallel on its own existing sign-in. Their results are folded into the main conversation automatically. All with the Rex setup, agent harnesses, and subscriptions you already use.

<p align="center">
  <img src="docs/pack.gif" alt="Your agent launches Claude, Codex, and Muse workers in panes beside it. Each reports its status to Rex, and their reports come back to your agent." width="100%">
</p>

> [!IMPORTANT]
> This is **rex-pack-ledger**, a distribution of [rex-pack](https://github.com/boundsj/rex-pack) for a parent agent
> that hands out work and is not watching the panes. It adds kept reports and an operation log, answers from the
> parent, and a session panel; the command is still `rex-pack`. [FORK.md](FORK.md) lists every difference
> from upstream and how upstream's changes are taken in. `rex-pack doctor` prints the version, which ends in the
> upstream commit it is based on.

> [!NOTE]
> rex-pack is an independent project. It is not made by, affiliated with, or endorsed by
> Superlogical, the makers of Rex.

## Platform support

- **macOS** is the supported platform. We test on Apple Silicon.
- **Linux** support is best effort. Some features, including remote updates and MCP, may behave
  differently. We welcome Linux fixes.
- **Windows** is unsupported.

## Rex compatibility

Use Rex stable. We tested Rex Server 1.0.1 with the standard pane controls. On servers that
support them, rex-pack reads just the active screen and can paste a prompt and press Enter in
one request. Preview is optional.

Run `rex-pack doctor` to see your CLI and server versions and which pane controls are available.
See [live verification](docs/live-verification.md) for tested versions and coverage.

## 🚀 Set it up: paste this to your agent

Open your coding agent (Claude Code, Codex, or similar) **inside a Rex terminal** and paste:

```text
Set up rex-pack (https://github.com/lideming0815/rex-pack-ledger) for me.

1. Check prerequisites and tell me what's missing before installing anything:
   - macOS, and you are running inside a Rex pane: `rex whoami --json` works and REX_BLOCK is set
   - Node 26 or newer (`node --version`) and `jq`
   - At least one worker CLI installed and signed in:
     `claude auth status`, `codex login status`, `agy models`, `grok`, `opencode auth list`, or `muse usage`
2. Clone the repo to ~/Developer/rex-pack (or wherever I keep code), then run
   `npm install && npm run build && npm test && npm link`. `npm link` installs into the Node version
   that is active at the time, so run it again after switching Node versions.
3. Install the skill for all my agents by symlinking the repo's skills/rex-pack folder into
   ~/.claude/skills/rex-pack and ~/.agents/skills/rex-pack. Don't overwrite anything already there.
4. Run `rex-pack workers --check` and report which workers are installed and signed in.
5. Ask me before running a live test job, since it uses that worker's quota.
```

That's it. Start a fresh agent session (skills load at startup) and try orchestration.

## 🦕 Then just ask

> "Use a Claude worker to write the parser and a Neon worker to write its tests, in parallel.
> Bring back both reports and review the diffs."

Your agent reads the `rex-pack` skill, writes each worker a brief, launches them in panes beside
you, waits, and reads their reports. Then it carries on with your task. Finished panes close on
their own.

Workers work right in your current branch, side by side, each on the files its task covers. Want
them kept apart? Add "each in its own worktree" to your request.

## 🧰 The pack

| Worker | Agent | How rex-pack talks to it |
|---|---|---|
| `claude` | Claude Code | Claude Agent SDK |
| `codex` | Codex | Codex app-server |
| `muse` | Muse | MSP, muse's own protocol |
| `grok` | Grok Build | ACP |
| `opencode` | OpenCode | ACP (`opencode acp`) |
| `agy` (or `neon`) | Antigravity: Google Neon and other Gemini models | ACP (`agy acp`) |
| `pi` | Pi, with any model it's set up for, local ones included | its app, in a pane |

**OpenCode** runs structured-only through `opencode acp`. Pick one of its `provider/model` IDs
with `-m`; effort follows the model. Its own permission rules apply and `--approvals ask` is
refused, so use it only for work you'd run yourself. OpenCode project config discovery (`opencode.json(c)`,
`.opencode/`, and mid-session reloads — plus relative or in-workspace `OPENCODE_CONFIG` /
`OPENCODE_CONFIG_DIR` overrides) is disabled with `OPENCODE_CONFIG_PROJECT_DISABLE=1` unless
`--trust-hooks` is passed (external/global config and globally enabled built-in formatters that
can invoke repo tools still apply). `workers --check` reports its sign-in as unverified rather than
claiming a credential it has not proven. `rex-pack usage` reports `unknown` (or `local` for
`usage: local` variants), and interrupted jobs are held for inspection rather than resumed.
A live run on OpenCode 2.4.3 with `-m opencode/deepseek-v4.1-flash-free -e low` returned `done`
with its fresh report.

**Models are yours.** Each worker runs on whatever model its CLI is already set up to use. Want
something else? Just say so: "use Opus for this one" for a single job, or "make Neon high my
default agy worker" to save it. You can set reasoning effort the same way ("run Sol at high").
Want it faster instead? Ask for a faster service tier with `--speed` or `config set WORKER.speed ...`
(Codex `priority`, Claude `fast`). It's separate from reasoning effort.
Every report starts with the model the worker actually ran on. In structured mode rex-pack verifies
the speed before sending the prompt, and the report and `status` show the provider-reported speed
(for Codex, the thread's applied `serviceTier`). In pane mode it maps the CLI flag and records
`requested_speed`, with no provider-side verification.

Settings live in `~/.config/rex-pack/config.json`. Besides default models and effort, you can name
your own workers there, like `opus` for Claude on Opus or `work` for a second Codex account.

Add an optional display name and selection notes to a saved worker:

```sh
rex-pack config set verify.use claude
rex-pack config set verify.name "Checklist reviewer"
rex-pack config set verify.notes "Verify against a checklist, not visual design."
rex-pack workers --configured --check
```

`--configured` lists only entries in `config.json` with their resolved defaults, including configured built-ins.
Launch with the returned `id` (`-w verify`), not the display name.
Notes help the parent choose a worker and are not added to its brief.
Without `--configured`, the original listing still uses `name` for the launch ID.

## 📓 Playbooks: save how you like to run the pack

Tired of typing the same "Claude plans and builds, Codex reviews" setup? Save it as a playbook,
a Markdown file in `~/.config/rex-pack/playbooks/`. Just ask: "save this as my default rex-pack
playbook." A playbook named `default` applies whenever your agent delegates. To use another, name
it ("rex pack orchestrate: add the parser"). Anything you say in the request still wins.

```markdown
---
description: Claude plans and builds, Codex reviews
roles:
  plan:      { worker: claude, effort: xhigh }
  implement: { worker: claude, effort: high }
  review:    { worker: codex, effort: xhigh }
---
- Plan the change.
- Implement bounded tasks from the plan.
- Review the plan, then the implementation.
- Stop when there's a mergeable PR and tell me.
```

Each role names a worker (built-in or one you saved) and can set its model, effort, or speed.
Add `repo: ~/Developer/my-app` to tie a playbook to one project: it applies there and in that
repo's worktrees, and beats a global one of the same name.

```sh
rex-pack playbooks                    # what's saved, which one wins here, and any errors
rex-pack playbook remove orchestrate  # delete one (--global for the global one)
```

## 🌳 Worktrees & stacked PRs: one place for people and workers

<p align="center">
  <img src="docs/worktrees.gif" alt="Your agent stays in main while each stacked PR step and wt branch gets its own worktree under ~/.rex-pack/worktrees/. Review any step in rexdiff beside your pane, then restack and submit chained draft PRs." width="100%">
</p>

`rex-pack wt` keeps every git worktree in one place: `~/.rex-pack/worktrees/<repo>/<name>`, where
branch `feat/foo` lives in `feat--foo`. Workers started with `launch --worktree` and stacked PR
steps from `rex-pack stack` land there too, so `wt list` shows yours, workers', and stacked PR
worktrees side by side. It works in any terminal, no Rex pane needed. To move where worktrees live,
set `REX_PACK_WORKTREES_DIR` (or `WT_HOME`, or `REX_PACK_STATE_DIR`, checked in that order).

For zsh, add this after `compinit` in `~/.zshrc`:

```sh
eval "$(rex-pack wt init zsh)"
```

Now `wt <name>` (or `rex-pack wt <name>`) changes folder into the worktree and remembers where you
were in `WT_PREV_DIR`. `wt <name> <cmd...>` goes there and runs the command. `wt cleanup` brings
you back to `WT_PREV_DIR` (or the checkout it came from), and `wt` tab-completes subcommands,
worktrees, and branches. Add `--no-cd` (or set `WT_NO_CD=1`) to print the path instead.

```sh
wt feat/parser                    # create or enter it (branch from HEAD, or --from REF)
wt feat/parser npm test           # go there and run the tests
wt list                           # dirty state, PRs (via gh), and rex-pack jobs
wt cleanup                        # remove this worktree and its branch, back to where you were
wt cleanup --merged --dry-run     # preview clean worktrees whose PR merged
```

Cleanup refuses dirty, unmerged, or active-job worktrees unless you pass `--force`, and never
removes the main checkout or a locked worktree. Agents get the same worktrees and safety rules
through the MCP `wt` tool (`list`, `create`, `cleanup`, `cleanup_merged`).

## 🔍 How it works

rex-pack is a small CLI your agent calls. It doesn't run models or hold credentials. Rex does the
heavy lifting, and rex-pack uses its tools to run the pack:

- **`rex split`** opens each worker's pane beside yours by default.
  Run `rex-pack config set layout.checkoutTabs true` to keep your main pane full size and group workers in background tabs by Git checkout.
  Existing launch commands still work, including `--session` with `--block`.
  See [worker placement](docs/how-it-works.md#worker-placement) for reopening and explicit tabs.
- **Rex's program status** lets every agent report what it's doing: working, done, blocked, or
  waiting on you. That's how rex-pack knows a job is finished without guessing from the screen.
- **`rex events`** streams those status changes, so `wait` doesn't have to poll.
- **`rex send`** types into a pane, and **`rex capture`** saves a worker's screen when something
  goes wrong.

Each job gets a folder with the `brief.md` the worker reads and its last reply, saved as `result.md`.

**rex-pack speaks each agent's own language.** When an agent has a programmable mode, rex-pack
runs it through a small host in the worker's pane and talks to it directly. Approvals, models,
errors, and "turn finished" all arrive as data. The pane still shows a live transcript, so you can
watch.

<p align="center">
  <img src="docs/transports.gif" alt="A rex-pack host in the worker pane talks to Claude through the Agent SDK, Codex through app-server, Muse through MSP, and Grok and OpenCode through ACP. Agents without a structured mode, agy and Pi, are driven through their app in a pane." width="100%">
</p>

- **Claude, Codex, and Muse** have their own protocols, and rex-pack uses them: the Claude Agent
  SDK, Codex app-server, and MSP.
- **Grok, OpenCode, and agy** use [ACP](https://agentclientprotocol.com), the Agent Client Protocol:
  an open standard for tools to drive coding agents. One ACP client in rex-pack works for any agent
  that speaks it, but ACP covers only what agents have in common. That's why Muse, which offers
  both, uses its own MSP: through ACP, Muse's reasoning effort can't be set. OpenCode is driven
  only through ACP (`opencode acp`); rex-pack has no OpenCode pane mode. `agy` defaults to `agy acp`
  and keeps its pane mode available via `rex-pack config set agy.transport pane`.
- **Pi** doesn't have a mode rex-pack uses yet, so rex-pack types into its app in a pane and follows
  its Rex status.

More detail: [how it works](docs/how-it-works.md) and
[which protocol each agent uses, and why](docs/protocols.md).

## 🛡️ Approvals and guard rails

<p align="center">
  <img src="docs/approvals.gif" alt="A worker's routine commands are approved by the agent's own reviewer. An escalated command appears as an approval box in the worker's pane, and the user types y." width="100%">
</p>

- **Full access (this fork, opt-in).** Use `--approvals full-access` on a local `launch` or `run`, or `rex-pack config set WORKER.approvals full-access` for a saved worker.
  This gives the worker your account's file, command and network access, including access to other projects and rex-pack state.
  Use only with trusted tasks, code and workers.
  Codex uses `danger-full-access` and `never`, Claude uses `bypassPermissions`, agy uses `--dangerously-skip-permissions`, and Pi already runs unrestricted.
  Unsupported workers fail rather than fall back.
  This does not grant folder or hook trust, change credentials or override managed policy.
  MCP can use locally configured workers but cannot request this mode directly or set it via the config tool.
  That refusal prevents an accidental opt-in. It is not a security boundary, because an MCP caller can still change a worker's `command` and `args`.
  Revert with `rex-pack config unset WORKER.approvals` for future launches.
- **Auto by default.** Workers run in their agent's own automatic mode: Claude's
  auto mode, Codex's automatic reviewer inside its sandbox, Muse's reviewer, agy's auto mode. You
  aren't asked to approve routine steps. Anything the agent's reviewer escalates comes to you in
  the worker's pane: type `y` or `n` (or `s` for this session / `a` always when a request offers
  persistent grants, such as Codex Computer Use). rex-pack never grants persistence unprompted.
- **Want to approve everything yourself?** `rex-pack config set WORKER.approvals ask`, or
  `--approvals ask` for one job.
- **Some agents can't take ask-first.** Grok and Pi act with your full user permissions, OpenCode
  follows its own broad permission rules, and `agy` over ACP lets agy's own allow rules and
  `toolPermission` settings take precedence over ACP's `default` mode. Give Grok, Pi, and OpenCode
  only work you'd run yourself; rex-pack refuses `approvals: ask` for them rather than pretend.
  `agy` with `approvals: ask` runs on its pane transport instead, unless `agy.transport` is pinned
  to `structured`.
- **Workers share your checkout, politely.** Each brief tells the worker other agents may be in
  the same folder, to change only its task's files, and to leave git alone. Your agent reviews and
  integrates. Ask for worktrees when tasks overlap.
- **Trust is opt-in.** `--trust` answers a worker's folder-trust prompt only when it names that
  exact folder.
- **Your sign-ins, your quotas.** Claude workers run on your Claude plan, and rex-pack refuses to
  start one that would use an API key instead.
- **Reports aren't proof.** Agents should check the diff and run the tests before integrating.

## 🏠 Bring your own agent: local and custom models

Got a local model or a custom setup, like a shell alias that starts Pi on your own model server?
Ask your agent to add it to the pack:

```text
Add my `pi-inkling` alias to rex-pack as a worker named `inkling`.
Look at what the alias does, turn it into an executable wrapper script (ending in "$@") in
~/.local/bin, then save it with `rex-pack config set inkling.use pi` and
`rex-pack config set inkling.command <script path>`, and mark it local with
`rex-pack config set inkling.usage local` (so `rex-pack usage` says "local model: no limits").
Run one small test job and show me the report.
```

Then just ask for it: "have an inkling worker write the tests."

Why a script? Workers start in a fresh pane without your shell setup, so an alias or shell
function isn't visible there. The script also loads any keys at run time, so no secret goes into
the config file.

The same recipe works for a wrapper around any CLI in the pack, such as a second Claude account
(`use claude`). An agent can join only if it reports its status to Rex, since that's how rex-pack
knows a job is finished. rex-pack adds that for Pi with a small extension.

## ⌨️ Driving it by hand

Agents do this for you, but it's all plain commands:

```sh
rex-pack doctor                                       # Rex versions and pane controls
rex-pack workers --check                              # who's in the pack, and signed in
A=$(rex-pack launch -w claude -t "…" | jq -r .id)       # runs in the current directory
B=$(rex-pack launch -w agy -d ../wt-b --trust -t "…" | jq -r .id)   # or in another folder
rex-pack wait "$A" "$B"                               # parallel wait
rex-pack result "$A"                                  # the worker's full report; closes its pane
rex-pack cancel "$A"                                  # close its pane
rex-pack run -w codex -e high -t "…"                  # launch + wait + result; archives the Codex thread
rex-pack run -w opencode -m provider/model -e high -t "…"   # OpenCode: pick the provider-qualified model
rex-pack usage                                        # how much each worker has left
rex-pack config set claude.model claude-opus-5-5      # save a default model
rex-pack prune --dry-run                              # finished jobs older than 30 days, and the space they use
rex-pack prune --older-than 30d                       # delete them (open panes and unmerged worktrees stay)
rex-pack wt feat/parser --no-cd                       # create a worktree and print its path
rex-pack wt feat/parser -- npm test                   # run a command in it (no shell integration needed)
rex-pack wt list --json                               # every worktree, its PR, and its jobs
rex-pack wt cleanup feat/parser                       # remove it and its branch (refuses if dirty or unmerged)
rex-pack stack init billing && rex-pack stack add feat/schema   # stacked PRs, one worktree per step
rex-pack stack status                                 # each step's state, PR, and whether it needs a restack
rex-pack stack diff 2                                 # review step 2 in rexdiff beside this pane
rex-pack stack restack && rex-pack stack submit       # rebase bottom to top, push, open draft PRs
rex-pack view --materials '.owner-mode/*'             # this agent session's workers and worktrees, with PR and CI (--all: whole window)
rex-pack log --worktree PATH                          # who made, used and removed a worktree, even after it is gone
```

`log` lists who launched, instructed, answered, stopped, cleaned up or pruned a job, and who made or removed a worktree
through rex-pack: the agent session, the time and the outcome, never the text of a task, instruction or answer. By default it
shows the session that runs it; `--job`, `--worktree`, `--agent-session` and `--all` choose others.

`wait` exits **0** when everything is done, **10** if a worker needs you, **11** if one failed,
**12** if one is waiting out a usage limit, **13** if a pane worker stalled under `--stall-after`, and
**124** if one is still working (just `wait` again).

**Closing a pane after collecting a report.** A script can save the `command_id` from `wait`, collect `result JOB --keep`, then run `rex-pack cleanup JOB --done --if-reopenable COMMAND_ID`.
It closes only a background Pi pane that still matches that report, passes the reopen checks and has had no further input or new run since submission, even from an extension.
Read `pane` and `reason` in the returned array, not just the exit code.
The job, report, conversation and worktree stay in place.

**Following up after closing a Pi pane.** Run `rex-pack send JOB "…"`, then `wait` and `result` as usual.
`send` reopens the original conversation under the same job ID; `resume` is still for interrupted turns.
For a closed Pi pane, `status JOB` reports `reopen.available` and, when false, `reopen.reason`.
A missing conversation, an unverified writer or an explicit `cancel` or `cleanup JOB` stops the follow-up before any input.
See [how reopening works](docs/how-it-works.md#reopening-a-pi-conversation).

`view` shows what the agent session in this pane launched or acted on, grouped by checkout, with the
worktrees it made through rex-pack. `a` (or `--all`) switches to every worker of the Rex session, which is also what it
shows, with the reason, when it cannot tell which agent session runs in the pane.
Each checkout shows its branch, the lines it adds and removes since it left `origin`'s default branch
(uncommitted edits included, untracked files not), its commit, uncommitted files, and the open pull or merge request with
its checks (`gh` for github.com origins, `glab` for others; it warns when the checks ran on another
commit than the one on disk or than the request's head, and a GitLab pipeline that failed as a whole
reads as failed even when every listed job passed). Each worker shows its task, what it is doing or
what it handed back, and how long it has worked or when it finished; this is read from the worker's
log, so it is current before any `wait`. The lower half pages through the selected worker's task and
follow-ups, the report each turn saved, its transcript with what each approval was for, and the
`--materials` folders that hold its task file or mention it: those files are marked and come first, the
folder's other files follow, and a folder that links out of the repository is not read. A report's
first line is not quoted in the list when its turn asked for a secret. `[` and `]` move through the
files, and the selected one is read in the panel itself. `o` opens it in its app: beside the Rex app
through macOS, from another computer through `rex open`, which needs Remote Control turned on in
Rex's settings. A file that is not a document opens as text, so a script is never run.
Enter jumps to the worker's pane, reopening a closed Pi conversation if necessary, or opens the pull request.
The panel never answers, approves, sends, or cancels.
`--once` prints it without file contents and exits.

## 🔌 MCP server

rex-pack also runs as an MCP server, so your agent can call it as typed tools instead of shell
commands. Add it once:

```sh
claude mcp add rex-pack -- rex-pack mcp    # Claude Code
codex mcp add rex-pack -- rex-pack mcp     # Codex
pi mcp add rex-pack -- rex-pack mcp        # Pi
```

If Codex filters the server's environment, forward your pane's identity by adding
`env_vars = ["REX_BLOCK", "REX_SESSION"]` to the `rex-pack` server in `~/.codex/config.toml`.
Never hardcode a `REX_BLOCK` value: it has to be the pane the agent is actually running in.

- **What you get:** the same commands as tools, with the same names and safety rules: `launch`,
  `wait`, `run`, `status`, `result`, `send`, `resume`, `recover`, `approve`, `deny`, `answer`,
  `cancel`, `cleanup`, `ls`, `workers`, `config`, `playbooks`, `usage`, `prune`, `wt`, `stack`, plus a
  read-only `help` tool. The skill is served both as the resource `skill://rex-pack/SKILL.md` and via `help`
  (for clients that don't read MCP resources), with a one-line pointer to them. `doctor` and `update`
  are CLI-only.
- **Nothing outside Rex (stdio).** In default stdio mode, if `REX_BLOCK` is unset or Rex doesn't
  know that pane, the server starts empty: no tools, no instructions, no context cost.
- **Remote clients over HTTP.** Run `rex-pack mcp --http` (or `rex-pack mcp service install` for a
  macOS `launchd` / Linux `systemd --user` background service behind `tailscale serve`) to expose
  the server over Streamable HTTP with bearer auth and lazy on-demand Rex sessions. See
  [docs/http-mcp.md](docs/http-mcp.md) for the full setup guide.
- **Long waits stay alive.** `wait`, `run`, and `resume` send a progress notification every 15
  seconds when the client asks for progress, keeping long calls alive past shorter request timeouts
  when the client resets its timeout on progress and allows enough total time.
- **MCP or CLI?** Prefer MCP when the agent's harness limits shell commands or sandboxes away the
  keychain and local sockets (Codex as the parent, for example), or when you want typed inputs and
  results. The CLI and skill keep working the same way alongside it.

## ⬆️ Keeping the pack up to date

`rex-pack update` updates the agent CLIs (`claude`, `codex`, `agy`, `pi`, `grok`, `muse`) and Rex
Server on this machine and on every Rex host it can reach. Each one is updated the way it was
installed (its own updater, mise, npm, Homebrew, or the official Rex release archive). It shows
the plan and asks before changing anything.

```sh
rex-pack update                          # every reachable host; shows the plan, then asks
rex-pack update --local                  # this machine only
rex-pack update --hosts afk,mini         # only these hosts
rex-pack update --only claude,codex      # only these targets (rex-server is a target too)
rex-pack update --dry-run                # the plan and exact commands; changes nothing
rex-pack update --yes                    # no prompts
rex-pack update --dry-run --json         # for agents: the plan as JSON
rex-pack update --yes --json             # for agents: the report as JSON
```

It never uses `sudo`, never installs a CLI that isn't there, and skips anything a worker or
rex-pack job is using (pass `--force` to update agent CLIs even if they appear in use). A Rex Server with active sessions is restarted only after you confirm;
with `--yes` it is skipped unless you also pass `--force-rex-restart`. Exit codes: **0** ok,
**1** something failed or a host was unreachable, **2** bad flags.

## 🤝 Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the architecture, extension recipes, guardrails, and how to
run the checks.

## Credits

rex-pack's orchestration model borrows from [T3 Code](https://github.com/pingdotgg/t3code), and its
pane handling from [rex-orchestrator](https://github.com/mkltxo/rex-orchestrator). The animations
are generated by [`docs/animations/render.mjs`](docs/animations/render.mjs).

## License

[MIT](LICENSE).

Rex is a product of Superlogical. rex-pack is independent and unaffiliated.
