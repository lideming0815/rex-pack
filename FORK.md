# This fork

rex-pack-ledger is a distribution of [rex-pack](https://github.com/boundsj/rex-pack) for a parent agent that hands out work
and is not watching the panes. On top of upstream it adds three things:

- **A round ledger.** When a turn has ended, what it handed back, and who did what in which round, are facts a
  command can read: kept reports, `rex-pack log`, and a commit and file tree for each launch and follow-up.
- **Answers from the parent.** `answer` and `send` reach structured workers, so a question does not need a person
  at the pane.
- **A session panel.** `rex-pack view` shows a session's workers by checkout and can reopen a closed Pi conversation.

The command name, state folder, environment variables and config file are upstream's, so upstream's docs and skill
still apply. Changes go to this repository only; none are sent upstream.

## Whose job is what

Upstream drives each agent CLI correctly and safely: providers, the host, transports, trust and approvals, pane
rendering, Rex compatibility and MCP sign-in. This fork keeps the books for a parent that is not there to watch.

Every difference from upstream is one of three kinds:

- **Own files.** A file upstream does not have. Change it freely.
- **A patch** to a file upstream has. It is listed below under a name, and is a hook, a fix or a stance:
  - *hook*: a few lines that call into own files, or one more entry in a table upstream keeps. It does nothing
    until something of ours is used.
  - *fix*: upstream broke its own promise. It has a test that failed first. Drop it when upstream fixes the same thing.
  - *stance*: this fork behaves differently on purpose. Each one costs a conflict whenever upstream works nearby,
    so there are few and each has a reason.
- **Left out.** A path upstream has and this fork deletes.

To tell them apart, ask: does someone who used upstream, and passes nothing new, see different behaviour? If not, it
is a hook. If they do and it was a defect, a fix. If they do and we prefer it, a stance, which needs its own decision.

`test/integration/fork-boundary.test.ts` compares the checkout with the `upstream` branch. It fails when a file
upstream has is changed and not listed here, when a listed file no longer differs, and when a left-out path is back.

## Patches

Some patches carry more than one kind, because the commit that made them did; the table names the main one.

| Patch | Kind | What it does, and why |
| --- | --- | --- |
| reply-report | stance | A worker's last reply is its report, and a turn ends only when the background work it started has ended. Upstream has the worker write `result.md`; code can save the reply, so the worker is not asked to. |
| full-access | stance | `--approvals full-access`, opt-in, for a trusted task that must reach outside its folder. Upstream offers only `auto` and `ask`. |
| claude-write-guard | stance | A user-level Edit or Write grant starts Claude with writes confined to the working folder. Upstream refuses to start such a worker. |
| turn-cards | stance | The worker pane shows each turn's instruction, the answers to its questions and its report. `view` replays a worker through the same renderer. |
| operations | hook | The `operations` table and `rex-pack log`: who launched, followed up, answered, resumed, cancelled or cleaned up, and from which agent session. |
| round-facts | hook | Each launch and follow-up logs its instruction ID, commit, file tree and task file. Also reports why a host failed when it dies right after logging the reason. |
| view | hook | Registers the `view` subsystem as a Layer 4 sibling and a command. |
| worker-profiles | hook | Optional `name` and `notes` on a saved worker, and `workers --configured`. |
| identity | hook | The version ends in `+ledger.<upstream commit>`, `doctor` prints it, and the README says what this is. |
| contract | hook | Runs `owner-contract.test.ts` in the fast gate: the JSON fields a parent's scripts read. |
| cli-answer | hook | `answer` reaches structured workers. A question Codex asks in a message while its turn runs becomes a request; this part changes what an upstream user sees. |
| agy-acp | fix | agy's `ask_question` form used to print and end the turn with no report; it is now a question. `send` steers a running agy turn. |
| long-followups | fix | A pane refused a long or multi-line follow-up typed as one line; it is saved in the job folder and read from there. |
| pi-status | fix | A Pi turn stopped in the pane, or a dialog closed after the turn, no longer leaves the worker reported as working. |
| pane-names | stance | A worker's pane and tab are named after its task and worker, not the job ID, which says nothing about the work. `--label` still wins, and the job record is unchanged. |
| pi-reopen | stance | `send` and Enter in `view` reopen verified Pi conversations after pane closure. `view` remembers the launch session, CLI operations by job ID find panes across sessions, and `status` explains refusals. |
| checkout-tabs | hook | `layout.checkoutTabs` groups workers by checkout within the selected session, in tabs named for a linked worktree's branch or else the folder, protecting all main panes while nested workers share a tab. `--block` still identifies the parent; explicitly dedicated tabs and sessions stay separate. |
| collected-pane | hook | `cleanup JOB --done --if-reopenable COMMAND_ID` closes only the verified background pane for that collected Pi round, with no later input or new Pi run, including one started by an extension. Plain `cleanup --done` explains a skipped close. |
| late-done | fix | A second Pi completion status for the same saved report no longer prevents the usual pane close. |
| narrow-pane | fix | A prompt a narrow pane wraps mid-word is still recognised as typed. |

## Files upstream has that this fork changes

| File | Patches |
| --- | --- |
| `.github/workflows/ci.yml` | contract |
| `CONTRIBUTING.md` | contract, view |
| `README.md` | identity, full-access, worker-profiles, contract, view, turn-cards, operations, reply-report, round-facts, pi-reopen, checkout-tabs, collected-pane |
| `docs/how-it-works.md` | operations, reply-report, round-facts, pane-names, pi-reopen, checkout-tabs, collected-pane, late-done |
| `docs/http-mcp.md` | contract, checkout-tabs |
| `docs/live-verification.md` | pi-reopen, checkout-tabs, collected-pane, late-done |
| `docs/protocols.md` | claude-write-guard, cli-answer, agy-acp |
| `package-lock.json` | identity |
| `package.json` | identity |
| `extensions/pi-rex-status.ts` | cli-answer, reply-report, pi-reopen, collected-pane, late-done |
| `scripts/check-guardrails.ts` | view |
| `skills/rex-pack/SKILL.md` | full-access, worker-profiles, cli-answer, agy-acp, contract, operations, reply-report, round-facts, long-followups, pi-reopen, checkout-tabs, collected-pane |
| `src/admin.ts` | worker-profiles |
| `src/cli.ts` | identity, full-access, worker-profiles, agy-acp, view, operations, round-facts, pi-reopen, collected-pane |
| `src/config.ts` | worker-profiles, checkout-tabs |
| `src/doctor.ts` | pi-reopen, checkout-tabs |
| `src/host/dispatch.ts` | reply-report |
| `src/host/host.ts` | cli-answer, reply-report |
| `src/host/reconcile.ts` | reply-report |
| `src/host/render.ts` | turn-cards |
| `src/host/requests.ts` | cli-answer, turn-cards, reply-report |
| `src/host/retry.ts` | reply-report |
| `src/host/state.ts` | turn-cards, reply-report |
| `src/host/steer.ts` | turn-cards |
| `src/host/terminal.ts` | turn-cards |
| `src/jobfiles.ts` | cli-answer, reply-report, round-facts, long-followups, pane-names, late-done |
| `src/jobs.ts` | reply-report, round-facts, pi-reopen, checkout-tabs, collected-pane |
| `src/lifecycle.ts` | cli-answer, operations, reply-report, round-facts, pi-reopen, checkout-tabs |
| `src/mcp/context.ts` | operations |
| `src/mcp/stack-tool.ts` | operations |
| `src/mcp/tools.ts` | full-access, worker-profiles, agy-acp, pi-reopen |
| `src/mcp/wt-tool.ts` | operations |
| `src/ops.ts` | operations, round-facts, collected-pane |
| `src/protocol/common.ts` | full-access |
| `src/protocol/host.ts` | turn-cards |
| `src/protocol/session.ts` | turn-cards, reply-report |
| `src/protocol/terminal.ts` | pi-reopen, checkout-tabs |
| `src/providers/acp.ts` | agy-acp |
| `src/providers/claude-auth.ts` | round-facts |
| `src/providers/claude-frames.ts` | reply-report |
| `src/providers/claude-pane.ts` | full-access |
| `src/providers/claude-settings.ts` | full-access, claude-write-guard |
| `src/providers/claude.ts` | full-access, claude-write-guard, reply-report |
| `src/providers/codex-requests.ts` | cli-answer |
| `src/providers/codex.ts` | full-access, cli-answer, reply-report |
| `src/providers/registry.ts` | full-access, agy-acp |
| `src/providers/tool-summary.ts` | turn-cards |
| `src/prune.ts` | operations |
| `src/rex.ts` | reply-report, pane-names, pi-reopen, checkout-tabs, collected-pane |
| `src/stack/cleanup.ts` | operations |
| `src/stack/ops.ts` | operations |
| `src/stack/types.ts` | operations |
| `src/store.ts` | operations |
| `src/sys/rex-command.ts` | checkout-tabs |
| `src/transport.ts` | round-facts, pi-reopen, collected-pane |
| `src/transports/host-channel.ts` | turn-cards, reply-report, round-facts, pane-names, checkout-tabs |
| `src/transports/host-process.ts` | checkout-tabs |
| `src/transports/host.ts` | turn-cards, checkout-tabs, collected-pane |
| `src/transports/pane-driver.ts` | pi-status, narrow-pane, checkout-tabs |
| `src/transports/pane.ts` | cli-answer, round-facts, long-followups, pane-names, pi-reopen, checkout-tabs, collected-pane, late-done |
| `src/ui/format.ts` | turn-cards |
| `src/workers.ts` | full-access, operations, reply-report, pi-reopen, collected-pane |
| `src/worktrees.ts` | round-facts, checkout-tabs |
| `src/wt-ops.ts` | operations |
| `test/` | every patch above brings its tests |

## Left out

| Path | Why |
| --- | --- |
| `.github/dependabot.yml` | Would open dependency pull requests on this fork. Dependencies arrive with upstream. |
| `.github/workflows/dependabot-auto-merge.yml` | Would merge them without a person. |
| `.cursor/` | Upstream's cloud agent environment. |

## Taking upstream's changes

Sync when an agent CLI update breaks a worker, when upstream tags a release, or after two weeks at most. Take all of
upstream in one merge; do not pick commits, or the two histories part and every later merge conflicts.

```sh
git fetch https://github.com/boundsj/rex-pack.git main
git push origin FETCH_HEAD:refs/heads/upstream
git fetch origin upstream:upstream
git switch -c upstream-sync main
git merge --no-ff --no-commit upstream
git rm -rf --ignore-unmatch .github/dependabot.yml .github/workflows/dependabot-auto-merge.yml .cursor
```

The merge stops before its commit, with or without conflicts. A conflict can only be in a file listed above. Keep
upstream's new meaning and put the patch back on top. Set the version in `package.json` and in both places at the top
of `package-lock.json` to upstream's version, `+ledger.`, and the first seven characters of `git rev-parse upstream`.
Then commit, and only then test: before the commit the boundary test reads upstream's changes as this fork's.

```sh
git commit
npm ci && npm run check && npm test
git push -u origin upstream-sync
gh pr create --repo lideming0815/rex-pack-ledger --base main --head upstream-sync
gh pr merge upstream-sync --repo lideming0815/rex-pack-ledger --merge
```

Name the repository each time: GitHub knows this as a fork, and `gh` may otherwise open the pull request against
upstream. Merge with a merge commit: a squash or a rebase loses the common ancestor, and the next sync sees all of
upstream as new. Work in an ordinary folder: in a checkout under `/tmp` the host refuses to keep its state there and
one agy test fails. A parent that pins a commit of this fork, as owner-stack's `setup.py` does with `PIN` and `TREE`,
moves its pin afterwards.
