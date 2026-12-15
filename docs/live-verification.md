# Live verification

`npm test` uses scripted fakes. The live suite uses the real Rex Server and signed-in CLIs.
It never runs in CI.

## Rex compatibility

Use the stable channel. Newer terminal features are optional. Run `rex-pack doctor` from
any shell to check the CLI on PATH and the connected server separately. It does not start a
server or send a prompt. Use `--json` for automation. Exit 1 means the CLI or server could
not be identified. A working fallback exits 0.

rex-pack checks the methods and arguments the server advertises. It uses active-screen
capture when available. Atomic submission also requires terminal input support and
API revision 35 or later on both the CLI and server. Older connections can report input
support but reject the write. The check runs before any prompt is sent.
Otherwise it types, checks the echo and sends Enter. A false capability means unsupported.
A null capability means discovery was inconclusive. Both disable the affected optimization.
If a write might have reached the pane, rex-pack stops to avoid a duplicate prompt.

### Checkout tab check

On 2026-12-15 UTC on macOS arm64, Rex CLI and Server 1.0.1 (API 31 on both), Node 26.3.1 and Pi 1.10.0 passed a local-model pane check using scrollback and type, echo, Enter.
`doctor` confirmed `session.new_window` with separate labels and background focus.
In an isolated session, two ordinary launches and one `--session --block` launch produced two checkout tabs, one with two full-width half-height panes and one with a single pane.
The parent kept its full `[0,0,1,1]` layout rectangle, active tab and focus.
After `result`, `send` recreated the single-worker tab by name and rejoined the other tab when a peer remained.
In another session two simultaneous first launches into one checkout created one tab and `view --all` found both jobs.
Enter on a closed Pi job in the interactive panel recreated and focused the checkout tab with the original pane label.
A worker dispatching into its own checkout split its sibling when present, otherwise itself, without adding a tab or changing the main pane.
Two main tabs with older workers kept their rectangles and focus while new workers shared a third tab with an extra shell.
After removal of a nested worktree, its open pane stayed separate from a new worker in the enclosing checkout.
With `layout.checkoutTabs` false, a comparison against the pre-feature build matched all pane rectangles, labels and focus before launch, after three launches and after reopening.
The check restricted Pi discovery to the test session.
Preview, mixed revisions, remote transports and live structured workers were not exercised for this feature.

### Pi reopen check

On 2026-12-15 UTC on macOS arm64, Rex CLI and Server 1.0.1 (API 31 on both), Node 26.3.1 and Pi 1.10.0 passed a targeted local-model pane check using scrollback and type, echo, Enter.
After `result` closed the pane, `send` recovered the original passphrase, Enter in `view` reopened and focused the same conversation without submitting, and two concurrent sends to a closed pane delivered one prompt.
After killing the launch session, explicitly placed and ordinary jobs recovered their passphrases in the new caller's window.
With only the parent closed, an ordinary job launched without `REX_SESSION` reopened in a new tab of the original session.
Enter from another session focused the restored pane without changing the conversation file, and an explicitly placed job with no caller reopened in a dedicated session.
A mixed `wait` on a reopened Pi in another session and a local fake worker timed out with Pi still running, then returned both reports' `done` states; `cleanup --done` closed both panes.
A second Pi in the same directory was identified by `program_resume_records` and blocked the reopen.
The test limited Rex block discovery to isolated sessions and simulated an unreachable Rex CLI without stopping the server.
Preview, mixed versions and remote transports were not exercised for this feature.

### Collected Pi pane check

On 2026-12-15 UTC, macOS arm64, Node 26.3.1, Pi 1.10.0 and Rex CLI and Server 1.0.1 (API 31 on both) used scrollback and type, echo, Enter with a local model in an isolated session.
Two series of 20 fresh jobs each ran `wait` and `result --keep`, then 10 guarded closes, 5 plain `cleanup --done` and 5 `result` closes per series.
Rex listed zero unexpected open panes in either series.
The first series did not force a second status.
In the second a temporary Pi extension emitted a second `done` with a summary after collection, verified in Rex 162 to 377 ms after `finished_at` across all 20 jobs.
This tests a late status, not which component emits it in a normal installation.

Guarded cleanup skipped the focused pane with multiple apps attached, a question dialog, a running turn, a superseded command and a pane-typed follow-up with identical reply text.
After a guarded close, `send` reopened the same Pi ID in a different block and recovered the previous code word.
Rex block discovery was restricted to the test session.
No app-free live session, preview server or remote transport was tested.

A follow-up check on the same setup delayed `before_agent_start`, ran a 20-second shell command, and typed drafts both during a turn and after collection.
Before the input guard, all four panes closed even though Pi still needed the input; appending an unrelated extension entry prevented cleanup.
With the guard, all four stayed open, the submitted prompt reached history once, the shell command finished, both drafts remained visible and the metadata-only case closed.
A probe saw cursor-position, device-attribute and cell-size replies in Pi's input hook; focus reports only reached the underlying terminal stream.
After removing a launch extension, `send` identified a worker startup exit rather than a Rex outage.
Rex confirmed closure for 20 consecutive fresh jobs with guarded cleanup, then `send` recovered the code word and another follow-up in the same pane was eligible for cleanup.
In a separate overlapping run, the existing writer check kept one pane while another Pi shared its directory; guarded cleanup succeeded after the other Pi exited.
Three injected late summaries still allowed `cleanup --done`, guarded cleanup and `result` to close their respective panes.

A second follow-up kept a pasted draft consumed by an earlier extension and a `sendUserMessage` paused in `before_agent_start`.
The latter reached history once whether the pausing handler ran before or after the status extension's handler.
A long follow-up, resize, focus changes, injected wheel reports, light/dark theme changes and batched terminal replies still allowed cleanup.
A separate check sent a bracketed paste and Enter together in one terminal write, not via the preview server's input API.
Rex confirmed all 20 consecutive guarded closes, and reopening the last job recovered its code word.

### Tested combinations

| Date (UTC) | Rex CLI (API) | Rex Server (API) | Detected by doctor (capture / submit) | Coverage |
|---|---|---|---|---|
| 2026-12-12 | 1.0.1 (31) | 1.0.1 (31) | Scrollback / type, check echo, Enter | Full, 24/24 |
| 2026-12-12 | 1.0.2-preview.3 (41) | 1.0.2-preview.3 (41) | Active / atomic | Full, 24/24 |
| 2026-12-12 | 1.0.1 (31) | 1.0.2-preview.3 (41) | Active / type, check echo, Enter | Codex pane, 7/7 |

Full runs used macOS arm64 and Node 26.14.0. Each covered the checks below with agy and
Codex in panes and Codex and Claude Opus on the structured host. These results cover the listed pairs and
workers only. The mixed run used `--workers codex` with pane transport. The table describes
the paths detected before each run. It does not trace individual worker requests. Follow-up
sends, stalls and interactive approval dialogs have automated coverage only in this matrix.

### 2026-12-13 follow-up

On macOS arm64 with Node 26.14.0, the combined pre-release checkout at `b065a65`
used the same three version and API pairs listed above. The matching preview passed
24/24. The mixed pair passed 7/7 and recorded one type, one active-screen echo check
and one Enter for the same Codex pane.

The first stable run passed HTTP, update and the agy pane. The Codex pane timed out
with the prompt still visible in the input box. Report collection failed and cleanup
succeeded. The matrix stopped with a nonzero exit. In a fresh stable session, a
targeted run of the two structured workers and the Codex pane passed 21/21, including
HTTP and update. This covers all four workers across two runs. A single uninterrupted
stable run remains to be verified on the release commit.

## Run the compatibility matrix

Get approval for **nine real turns** before you run this command. Each full pair uses one
agy pane, one Codex pane, one structured Codex turn and one structured Claude Opus turn.
The mixed pair adds one Codex pane turn. Check plan quota and disable paid overages first.
The harness disables rex-pack retries. It cannot enforce provider billing limits.

Use a clean checkout outside `/tmp` on macOS arm64, Node 26+, `npm ci`, and signed-in
`agy`, `codex` and `claude` on PATH. The matrix uses the CLIs' default accounts under
HOME. It does not inherit API keys, alternate account directories or Rex settings.
You can start it outside Rex.

```sh
REX_PACK_LIVE=1 npm run test:live:matrix
```

Without the opt-in it skips even the build and downloads. The command takes no flags.
It builds once, downloads the official stable and preview macOS arm64 archives, and
checks both SHA-256 hashes against their release manifests before starting Rex.
Each pair gets a private socket, server state, session, parent pane, config and job store.
The harness checks the server PID, endpoint and parent identity before worker turns.

| CLI / server | Checks |
|---|---|
| Stable / stable | Full run below, including HTTP MCP and the local update dry run |
| Preview / preview | Same full run |
| Stable / preview | Codex pane only, with prompt delivery recorded |

The mixed run records Rex calls for the worker pane. On API 31/41 it requires one
typed prompt, active-screen echo evidence and one submitting Enter. It also requires
the worker report. The trace stores pane IDs and event names only. It cannot count
requests inside the provider.

Each attempt creates `.agent-artifacts/live-matrix/run-*/`. Check each pair's
`matrix.json` for status and stage, and `live.json` for the verifier receipt when
available. The matrix stops on failure, marks later pairs skipped, and removes the
test server, session, downloads and temporary state. It leaves earlier receipts intact.
A retry can spend another nine turns. Review the failure before you retry.

## Run a single pair

From a Rex pane, choose workers that `rex-pack workers --check` reports as signed in.
The full run uses four real turns and consumes quota. To reproduce the transport mix,
configure `agy` and `codex` with `transport: "pane"`, plus `codex-host` and `opus` as
aliases of `codex` and `claude` with `transport: "structured"`. Keep host state outside
worker-writable directories, including `/tmp`.

```sh
REX_PACK_LIVE=1 npm run test:live -- --http-mcp --update-dry-run --workers agy,codex,codex-host,opus
```

Without `REX_PACK_LIVE=1` the script prints instructions and exits 0. The command builds
`dist/` first. The script uses a temporary working directory and the configured job store.

| Flag | Checks |
|---|---|
| (always) | `doctor --json` with conclusive probes, `rex whoami --json` inside Rex, `workers --check`, `usage --json` validated with `UsageReportSchema` |
| `--update-dry-run` | `update --local --dry-run --json` returns a plan |
| `--http-mcp` | Server with a `0600` token file, 401 without a token, authenticated SDK client, `help` matches `SKILL.md`, `workers`, `usage`, clean exit on `SIGTERM` |
| `--workers a,b` | `run --keep --trust` in a temp folder, exit 0, `Model:` line, `LIVE_OK`, `result` closes the recorded pane, Rex confirms it is gone, `cleanup --done` |

## Read the receipt

Each single-pair run replaces `.agent-artifacts/reduce-reuse-recycle/live-verify.json` (git-ignored).
Save a copy before switching servers. Check `rex.cli`, `rex.server`, `rex.capabilities` and
`rex.pane` for the detected paths. `workerRuns` lists the transport for each successful
worker turn. A capability probe alone does not verify a worker turn.

Report the timestamp, `gitSha`, `gitDirty`, platform, Node version, flags, pass count and any
failed checks in the PR. Use a clean commit for release verification so the receipt identifies
the tested code. The script exits 1 on failure. Keep failed receipts when retrying.
Update the table only with the coverage you verified.
