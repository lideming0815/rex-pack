# How rex-pack works

rex-pack is a small CLI that your coding agent calls. It doesn't run models or hold credentials.
It opens worker agents in Rex panes, hands each one a brief, keeps track of the job, and brings the
report back. Rex does the heavy lifting: panes, status, input, and screen capture.

This page covers the parts in order: what Rex provides, the life of a job, the two ways rex-pack
talks to a worker, approvals, and where everything is kept. For which agent uses which protocol,
and why, see [protocols.md](protocols.md).

## What Rex provides

[Rex](https://www.superlogical.com/rex) is a terminal multiplexer built for agents. Every pane
(Rex calls it a *block*) has an ID, and the `rex` CLI can act on any of them. rex-pack uses these
pieces, all through the `rex` command:

| Rex feature | What rex-pack uses it for |
|---|---|
| `REX_BLOCK` | Each Rex pane gets this variable. rex-pack reads it to know which pane your agent is in, so workers open beside it and `cleanup` closes only your workers. |
| `rex split` | Opens each worker's pane next to yours, without taking focus. It is named after the first line of the task and the worker, such as `Review the parser · codex`, or your `--label`. |
| Program Status Protocol | Agents running in Rex report their own state: idle, working, done, blocked, or error, plus *why* they're blocked (a permission, a question, sign-in). rex-pack reads it with `rex block call program_status`. This is how a pane worker's turn is known to be over without guessing from the screen. |
| `rex events` | A live stream of status changes for the session. `wait` follows it instead of polling. |
| `rex block call process` | Whether the worker's process is still alive, so a crash shows up as `exited`, not as a worker that never finishes. |
| `rex api describe` | Checks the server's schemas for active screen reads and atomic input. Input also requires CLI and server API 35 or later. A failed screen probe is retried on a later read. |
| `rex block call format` | Reads the active screen with soft wraps joined to check readiness, dialogs and activity. |
| `rex block call input -` | Takes JSON on stdin and sends the prompt as a paste followed by Enter in one write. |
| `rex send` and `rex send-key` | If Rex lacks active-screen reads or atomic input, types the prompt, checks for its echo, then presses Enter. Separate key presses also handle authorized trust and write prompts. |
| `rex capture` | Includes scrollback for diagnostics. rex-pack saves the last 400 lines to `screen.txt`. This command also supplies live reads when active area support is unavailable. |
| `rex block close` | Closes a finished worker's pane. |

A worker must report its status to Rex for the pane path to work. Claude Code, Codex, agy, grok,
and muse do it natively. rex-pack ships a small extension that adds it to Pi.

## The life of a job

1. **Brief.** Your agent calls `rex-pack launch -w WORKER -t "task"`. rex-pack makes a job folder,
   `~/.local/state/rex-pack/jobs/<id>/`, and writes `brief.md`: the task, plus the rules every
   worker gets. Those rules say to share the folder politely, touch only the task's files, leave
   git alone, and end with a complete report as the last reply.
2. **Pane.** `rex split` opens a pane beside yours. What runs in it depends on the worker (see
   below).
3. **Work.** The worker reads the brief and does the task. You can watch it in its pane.
   A turn is over once its main agent has replied and the background commands and subagents it
   started have ended too. A command that never ends, such as a dev server, holds the turn for at
   most 10 minutes; the report then names it. If the host dies while a turn waits like this,
   `rex-pack resume` has the agent finish the task instead of taking its interim reply.
4. **Wait.** `rex-pack wait` returns when every job is settled. It exits `0` when all are done,
   `10` if one needs you, `11` if one failed, `12` if one is waiting out a usage limit, or `124`
   if one is still working. It returns as soon as any job is blocked or waiting.
5. **Report.** rex-pack saves the worker's last reply as `result.md`, and `rex-pack result` prints
   it. If background work woke the agent and it went on working, only what it says afterwards counts;
   when it says nothing, the turn is `no_result`. Once
   `wait` finds a Pi round done, its report stays as it is, whatever a person goes on to ask in the pane. Claude Code, Codex, and agy in pane mode write that file themselves, because rex-pack can't
   read their replies there. For structured workers, the first line,
   `Model: …`, comes from the agent itself, so it names the model that actually ran.
6. **Close.** `result` and `run` close the worker's pane once the report is read. Pass `--keep` to
   leave it open for a follow-up with `rex-pack send`. In structured mode, closing an idle worker's
   pane also tries to archive its Claude session or Codex thread. Claude keeps the transcript.
   To turn this off, run `rex-pack config set claude.archiveThreads false` or
   `rex-pack config set codex.archiveThreads false`. See [when sessions are archived](protocols.md#archiving-on-pane-close).

## Two ways to talk to a worker

![How rex-pack talks to each agent](transports.gif)

**Structured.** For agents with a programmable mode, rex-pack starts a small *host* process in the
worker's pane. The host runs the agent in that mode and talks to it over a protocol: start a turn,
stream events, answer approval requests, end the turn. The pane shows a live transcript of what
the worker is doing. Claude, Codex, muse, agy, grok, and OpenCode work this way.

What you get:

- The turn ends on the agent's own completion event for the turn rex-pack started.
- Approvals arrive as requests with the exact command, folder, and reason.
- Failures are typed: `sign_in`, `usage_limit` (with the reset time when known),
  `model_unavailable`, `overloaded`, `transport`, or `provider`.
- `workers --check` can check sign-in without sending a prompt.

The host writes everything to an event log, `~/.local/state/rex-pack/hosts/<id>/events.jsonl`.
`wait` and `status` read that log, so they keep working if the host dies. The log lives outside
every folder the worker can write to, so a worker can't rewrite its own history.

**Pane.** For agents with no structured mode, rex-pack runs the agent's normal app in the pane. It
handles folder trust when you pass `--trust`, submits the brief and follows the agent's Rex status
until the turn is over. Before atomic submission, rex-pack checks the active screen for a dialog
even if the worker reports idle. If it cannot confirm the screen, it leaves the prompt unsent.
If Rex does not confirm the write, check the pane before retrying. rex-pack does not resend it.
Pi works this way today. Any
structured worker that has a pane form (including agy) can be switched to it with
`rex-pack config set WORKER.transport pane`. For those workers, the same folder and project hook
checks apply before either transport starts, including when saved arguments or ask-first approvals
select pane mode. Folder trust alone never approves project hooks.

### Reopening a Pi conversation

`send` and Enter in `view` can reopen a closed Pi pane, including one closed by `result`, `run` or `cleanup --done`.
Enter only focuses the conversation; `send` starts a new round with the same job ID.
Neither retries an interrupted turn or overrides an explicit `cancel` or `cleanup JOB`.

`view --all` keeps an ordinary Pi job in its recorded launch session after both the worker and parent panes close.
By default, reopening first uses the original parent window, or a new tab in the recorded Rex session if only the parent closed.
With [checkout tabs](#worker-placement), it uses the same session selection but groups the worker by checkout.
If that session is gone, `send` uses the verified caller's window and Enter uses the panel's own window.
Without a verifiable caller, rex-pack opens a separate Rex session rather than guessing from focus or an inherited `REX_BLOCK`.
Older ordinary jobs without a recorded session use the same fallback when the parent disappears.

The job keeps the resolved command, argument boundaries and ordinary launch session in `launch.json` instead of resolving today's worker profile.
Older `launch.log` files work only for recognizable built-in Pi launches whose arguments can be reconstructed without guessing.
Startup messages, unknown options and jobs without a recorded Pi ID cannot be reopened safely.
Pi's session file must still match the original directory and ID and contain conversation history.
The new pane uses `--session`, never the create-if-missing `--session-id`.
Before any prompt, the bundled extension confirms the block, file, session ID, loaded history, model and thinking level, and rex-pack checks for extra tools when it recorded the original list.

`status JOB` returns `reopen: { available, reason }` for a closed Pi pane; `send` checks again under the job lock.
Rex resume records identify an open Pi conversation by ID or file, even when Pi started in another directory.
Without a usable record, another Pi in the working directory blocks reopening; close it before retrying.
A manually started Pi outside Rex that opened the file from a different directory may be invisible, so close it first.
If Rex explicitly rejects a missing target, check the location and retry.
If the new pane disappears during startup, check the original launch arguments (including extension paths), session file and worker settings before retrying.
An unconfirmed pane creation leaves a `reopening` file in the job directory to prevent another open.
Inspect Rex, close any pane left by the attempt and only then remove that file.
If submission itself was uncertain, inspect the conversation rather than resending the prompt.
Overlapping sends that found the pane closed cannot both start a follow-up; sends to an open pane retain the usual busy-worker check.

### Closing only the pane for a collected report

Save `command_id` from the job's `done` row in `wait`, read `result JOB --keep`, then run `cleanup JOB --done --if-reopenable COMMAND_ID`.
Use the ID from the round you collected, not a fresh lookup that might name a follow-up.
This CLI option takes exactly one job and cannot be combined with `--force`.
It keeps the job, report, worktree and conversation, and returns the usual cleanup array with `pane` and `reason`.
A skipped close is `none`, not an error; `unconfirmed` means to inspect Rex before acting.

Under the same lock as `send`, automatic cleanup requires a finished Pi job with no pending send and runs the reopen checks, excluding only the closing pane's own process from the writer check.
The submitting Enter consumes a one-use command ID in the bundled Pi extension.
The extension watches raw terminal input, so even a key or paste consumed by another extension marks the round as touched.
This includes drafts typed while the first answer is arriving and shell commands that have not yet finished.
Only complete focus, mouse, theme and other known terminal reports are ignored; partial or unknown input keeps the pane open.
A new Pi run also invalidates the marker, even if an extension started it without a keystroke.
Retries and continuations after compaction stay in the same run.
The marker stores the command ID, never the input.
A later `send` arms its own round; `wait` never clears a touch.

Pi replaces `result.md` for each reply, even when the text repeats.
When `wait` keeps the report it saves the block, the reply file's identity, size and modification time and the Pi history byte offset in `round-COMMAND_ID.json`.
A repeated `done` with a summary or an extension appending metadata isn't another message.
A changed report, new conversation message, later input, missing evidence or unverified live status prevents automatic closure.
Ordinary closes still use the status timestamp, accepting a late Pi `done` only with evidence for the same untouched round.

Rex reports a shared focus for the active tab of each session, not which app is looking at it.
The automatic check protects that pane even with no app attached or multiple devices, and skips when focus is unknown.
Focus inspection and closure are separate Rex commands, so a last-instant focus change can race the close.
If Pi's main thread is blocked, the guard cannot see input waiting in the terminal until Pi reads it.
`result` and `run` without `--keep`, and plain `cleanup --done`, don't apply this focus check.
Closing the last pane can leave an empty session, including after `--new-session`; rex-pack does not destroy sessions.

## Durability and recovery

Structured workers (protocol 2) are built so a crash never loses a turn or sends it twice.

- **Turn record.** The host saves each turn's input to disk, then logs `turn.accepted`. It logs
  `turn.dispatching` (flushed to disk) just before handing the input to the agent, and
  `turn.confirmed` once the agent acknowledges it with its own turn ID. A later host can tell
  "never sent" from "sent" from "maybe sent", and replays original input only when it was never
  sent.
- **Epochs and fencing.** Each host generation is an epoch. A new host atomically claims
  `hosts/<id>/epochs/<n>.lease` before it writes anything, so only one host can own a job. Older
  epochs can't append to the log, answer approvals, or delete the new host's socket. A resumed
  host also checks the agent's account and model match the original before it continues.
- **Trust on resume.** Before opening a replacement pane, rex-pack checks the original folder and
  reads the worker's current trust and project settings. A redirected folder, lost trust, or new
  hooks without explicit `--trust-hooks` approval put the job on hold. For older jobs without a
  separate record of `--trust`, the worker must still have saved folder trust or be in a worktree
  rex-pack created for that job.
- **Usage limits.** On a usage limit with a known reset time, the host logs `turn.waiting`, shows
  a countdown, and sends one fixed continuation message at the reset. The job's status is
  `waiting` with `reset_at`, and `wait` exits `12` at once so the calling agent can choose to wait,
  do other work, or tell the user. Transient errors (overloaded, retryable transport) back off
  inside the host for up to 10 minutes. `retry.usageLimits` turns waiting off.
- **Interruptions.** If the host or agent dies mid-turn, rex-pack confirms the old agent process
  group is gone, then starts a new epoch in a new pane on the same conversation. The new host
  reconciles before taking input: it restores a saved wait, follows a turn still running, collects
  a finished report, or sends one continuation message. `wait` does this by itself for jobs its
  parent launched, at most 3 times per job in 5 minutes (`retry.afterInterruption` turns it off).
  `rex-pack resume JOB` does it by hand and doesn't count toward that cap. `rex-pack recover`
  scans for a parent's interrupted jobs after the parent restarts.
- **Held for inspection.** When rex-pack can't tell what happened (an approval or `send` that may
  or may not have reached the agent, an ambiguous pane close, an agent that won't confirm exit), it
  marks the job `held_for_inspection` and leaves its pane open. Nothing replays or closes it by
  itself.
- **One stop authority.** `cancel` and `cleanup` write a private stop record in
  `~/.local/state/rex-pack/stops/` before they touch the pane. Every dispatch, wakeup, and resume
  checks it first, so a stopped job stays stopped.

Claude and Codex get all of this. agy (ACP), Grok, OpenCode, muse, and Pi are held for inspection
when interrupted. In pane mode (`agy.transport = pane`), agy survives Rex outages and reports an
unexpected exit clearly, with `screen.txt` when captured, but rex-pack can't resume it (run
`agy --resume <id>` yourself).

## Approvals

![How approvals work](approvals.gif)

People use workers so they don't have to approve every routine step. So by default, each worker
runs in its agent's own automatic mode, which still has a safety check:

| Agent | Default (`approvals: auto`) | With `approvals: ask` |
|---|---|---|
| Claude | auto permission mode (Claude's classifier) | asks before tools |
| Codex | sandbox (workspace writes, no network) plus Codex's automatic reviewer | asks when the sandbox would block |
| muse | `onRequest` mode with muse's own reviewer, plus its sandbox | `promptUnmatched`: asks about anything its rules don't cover |
| agy | ACP `mode: auto` (pane: `--mode auto`) | refused over ACP (pane: agy's default mode via `agy.transport pane`) |
| grok | runs without asking (see below) | refused |
| OpenCode | its own permission rules (may ask) | refused |
| Pi | runs without asking | refused |

When an agent's own reviewer escalates something, it comes to you as a request in the worker's
pane. Type `y` to approve once or `n` to decline (or `s` for this session / `a` always when the
request explicitly offers persistent grants, such as Codex Computer Use). rex-pack never grants
persistence unprompted and never switches a worker into a bypass mode. The only thing rex-pack
approves by itself is a worker writing its own `result.md`.

Grok (1.0.92, in its ACP mode) and Pi never ask before acting. They act with your full user
permissions. OpenCode follows its own permission rules instead of rex-pack's gate, so it may ask
on its own terms but cannot be forced into ask-first. Over ACP, `agy`'s own allow rules and
`toolPermission` settings take precedence over ACP's `default` mode, so ask-first cannot be
enforced there either. rex-pack refuses `approvals: ask` for Grok, Pi, and OpenCode rather than
pretending there's a gate; for `agy` it runs the pane transport instead, which does ask first
(and refuses if `agy.transport` is pinned to `structured`).

To ask a person first: `rex-pack config set WORKER.approvals ask`, or `--approvals ask` on one
launch.

## Where workers run

By default, in your current directory and branch, side by side, each on the files its task covers.
Ask for worktrees ("each in its own worktree", or `--worktree`) and rex-pack makes one per worker in
`~/.rex-pack/worktrees/<repo>/<id>/`, on a new branch `rex-pack/<id>` from your current commit. That
is the same place `rex-pack wt` keeps your own worktrees (`~/.rex-pack/worktrees/<repo>/<name>`).
Uncommitted changes in your checkout aren't in it, and `launch` warns you if there are any.

`rex-pack cleanup` closes your workers' panes and removes each worktree and branch rex-pack made,
but only once every file the worker changed matches your checkout. Anything not yet combined is
kept, with the reason. `--force` throws it away.

## Worker placement

By default, `launch` and `run` keep the parent on the left. The first worker splits to its
right. Later workers stack below the newest open worker in the same window and session.
Workers moved to other windows are skipped. Replacing a worker in place keeps its position.
This applies to every playbook. With a reliable Rex parent, omit placement flags.

### Checkout tabs (opt-in)

Run `rex-pack config set layout.checkoutTabs true` to keep the main pane's size and focus unchanged.
`rex-pack config unset layout.checkoutTabs` restores the default for future opens without moving existing panes.
The same rule applies to launches, structured replacements and Pi conversations reopened with `send` or Enter in `view`.
The setting changes where a worker appears within a session, not which session a launch or recovery uses.
Enter still focuses the conversation after opening it and reads only the layout setting, not today's worker profiles.

Within the target Rex session, workers in subdirectories of one Git checkout share a tab; linked worktrees are separate.
Outside Git, the working directory itself identifies the group.
The first worker opens a background tab, with the usual task name on its pane.
A linked worktree's tab is named for its branch without any prefix (`codex/12-fix` becomes `12-fix`), or its short commit when detached; any other tab is named for the folder.
An open tab keeps its name if the branch changes.
Later workers split below the newest matching worker, even if another parent launched it.
If a worker dispatches more work for its own checkout, it splits a peer in its tab first, or its own pane if it has no peer there.
Rex-pack checks open job panes, not tab names, under the layout lock.
A tab containing a main pane (a dispatcher that is not itself a worker) is never a checkout tab, even if it still has workers from the default layout.
An extra shell in a worker tab is fine.
Rex-pack leaves moved panes alone and skips removed worktrees and workers launched with `--tab` or `--new-session`.
When the last worker closes, the next open creates a new tab, named the same way.

Creating a background tab with separate tab and pane labels requires API 31 or later on both ends and the advertised `session.new_window` arguments.
If `rex-pack doctor` cannot confirm support, new checkout tabs fail before opening rather than resizing the main pane.

### Explicit placement

For a shared backend such as Codex, ask for the intended session and full parent block ID.
With checkout tabs enabled, `--block` still identifies the verified parent; rex-pack chooses the split target.
Reuse both for each worker. Focus, `rex whoami` and inherited IDs can belong to another pane.

```sh
rex-pack launch --session "$session" --block "$parent" -w claude -t "Review the diff"
rex-pack run --session "$session" --block "$parent" -w codex -t "Check test coverage"
```

Use a full `session:<uuid>` or exact unique label and a full `block:<uuid>`. Without
`--block`, the session must contain exactly one pane. Use `--session "$session" --tab`
for a separate background tab or `--new-session` alone for a fresh session. Save job IDs for
follow-up outside Rex. Targeting a pane does not give you control of its jobs.
With job IDs, the CLI looks up each worker across Rex sessions, even in a mixed `wait` or `cleanup`.
Without IDs, `cleanup` still selects only the current pane's jobs.
If Rex confirms that the specified parent pane is gone, `resume` opens a tab in the
recorded session. It cannot recreate a missing session.
MCP uses `session`, `block`, `tab` and `new_session`. Untargeted HTTP launches still
create a session on demand.

## Where things live

| Path | What |
|---|---|
| `~/.local/state/rex-pack/jobs/<id>/` | `brief.md`, `result.md`, `screen.txt`, `launch.log` |
| `~/.local/state/rex-pack/jobs.sqlite` | Job metadata, and the log of operations that `rex-pack log` reads |
| `~/.local/state/rex-pack/hosts/<id>/` | A structured job's event log, epoch leases, and control socket |
| `~/.local/state/rex-pack/stops/` | Private stop records for cancelled jobs |
| `~/.config/rex-pack/config.json` | Saved workers, default models, effort, approvals, transport, retry |
