# The launch path, the watcher, the director's actions and the migrations, end to end

```sh
bun run e2e:launch <checkout>          # or E2E_CHECKOUT=<checkout> bun run e2e:launch
E2E_REPORT=/path/report.md bun run e2e:launch <checkout>
E2E_CASES=watcher,owner bun run e2e:launch <checkout>   # some of launch, watcher, owner, migrate, restart (all by default)
```

Real agents through the tested checkout's `scripts/launch.sh`, its Board app, its `state` commands and its Stop hook:
the suite is this folder, the code under test is `<checkout>`, so the same suite runs against main and a PR's
worktree (installed: `bun install`). It takes about five minutes, a few Haiku turns, one Codex turn and a few of
Antigravity's (Helium, medium). It runs
separately from `bun test`. Host runs use the existing Rex server so the test panes are independent of any agent
running the suite. In a Codex command sandbox, `/usr/bin/rex` starts a private server so the pane PIDs are visible
in the suite's PID namespace.

Settings (env): `E2E_CHECKOUT` (absolute, or relative to this repo's root: `bun run` runs from there); `E2E_TMPDIR` (where the run's folder goes, default the system's); `E2E_REPORT` (a
markdown report); `E2E_LIVE_STATE` (what the migration cases copy, default `~/.local/state`; with nothing installed there, leave `migrate` out of `E2E_CASES`); `E2E_CASES` (which sets of cases run, side by side).
Set `E2E_HOMES=host` to use the existing Rex server and writable CLI homes, or `E2E_HOMES=private` to use the run's
own Rex server and access-only CLI homes. The default is `private` when Codex marks the command as sandboxed, or
for a Linux Codex command tool with `codex` as PID 1. It is `host` otherwise.
Keep `E2E_TMPDIR` outside the Codex fixture worker's configured writable roots, so the checks of its launch policy
can detect roots that cover the run's state. Use a short path to fit the Unix socket path limit.

What one run sets up, as scoped services (`World.ts`, `Board.ts`, `Rex.ts`, `ShadowApp.ts`), and takes down when the
scope closes (checked after: nothing left, or the run fails):

- a folder `e2e-launch-<run>`: the agents' `XDG_STATE_HOME` and its `state.db` (migrated by the checkout), and the agents'
  working folder;
- a throwaway Board: the checkout's `board serve` on a free port, with its own folder; tasks are created in it as the
  owner, in the run's channel `e2e<run>` whose lead is `e2e<run>-lead` (a lead's listener hears `wake=<channel>-lead`),
  so the live Board and its watcher never see them;
- the checkout's Board app on two free ports, on that state and that Board, behind a tap: the agents' MCP URL is the
  tap's, which records which token called which tool, so an MCP reply is told from a `board reply` in a shell;
- a Rex session per case, `e2e-launch-<run>-<case>`, where its panes open. Sandbox runs also own a Rex server with an
  empty configuration and no session restore. Teardown checks the sessions before stopping the private server,
  then checks for processes and files.

The live app, watcher, state and Rex sessions are never touched (but see the started worker's endpoint check: on
main the app's `launch_worker` gives the worker the default endpoint, the live app's, which refuses its token), and no command runs with the suite's own
environment: each gets an allow-listed one (`Env.ts`) and the run's state. Host runs use the existing writable CLI homes
and logins in place. Private runs make their own writable homes. The suite reads the current access
tokens from the file-backed logins. The private Claude credentials contain the access token and its metadata. The
private Codex auth file uses `chatgptAuthTokens` with an empty refresh token. Private runs require at least 20 minutes
left on the Claude access token. Sign in from the host before retrying if the token is too close to expiry. The suite
carries selected Claude onboarding, account and trust fields into the private home. It installs one trusted Codex
Stop hook pointing at the tested checkout's `wake.sh --hook`. The temporary homes and access tokens are removed during
teardown.

Claude agents run `--model haiku` with the run's settings in their folder's `.claude/settings.local.json` (the
checkout's `wake.sh --hook` and the user's Rex hooks) and `--setting-sources project,local`, which a `claude` wrapper in the run's folder adds:
launch.sh's own `--settings` are the agent's runtime profile, which a second `--settings` would replace whole. Codex uses launch.sh's settings in
both modes and its existing hooks in host mode. Those run the live release, which
refuses a newer database: on a branch with a migration, the Codex lead from the app never listens in host mode, and its
case fails. Antigravity would use the user's own sign-in in
either mode, so its case runs in host mode only: a private run reports it as LEFT OUT, which does not fail the run. The
case deletes the worker's conversation from the user's own when it ends.

The cases (`Cases.ts`) are Effects that need the services above: a lead (pane, MCP `park` as its profile and the task
held parked, Stop hook, `launch_worker` through the shadow app, close and its token refused), a Claude worker (pane and
`pane=`, MCP `reply`, Stop hook, close, resume of the same agent session with a new token, a second launch refused),
a Codex worker (its MCP settings and writable roots, its reply), an Antigravity worker (its Board tools, its reply, a
post that starts its next run, a step out of its sandbox it takes to its lead with `ask_lead`, close and resume of the same
conversation). A Stop hook check proves a wake: the hook's listener
registers as the agent, the director (for a lead) or its lead (for a worker) posts on its task, the listener logs the wake
(`wake_log`), and the agent's session transcript takes it as a turn. On the Claude worker's held task a card for the
director and their accept log no wake within 30 seconds, and the lead's send-back (a reply, then the unblock) logs exactly one,
for the unblock, naming the reply (`send-back: #<reply>`, not the card). The checks list check
has the resumed worker's token submit through the shadow app on a task labelled with a PR of a repo that does not
exist (refused: gh could not read it) and then of this repo on GitHub (refused for the checks its
`.agents/submit-checks.json` lists).

The suite supports main and branches of it: a check that fails, or cannot run, fails the run.

## A Rex restart

- **restart** (`RestartCases.ts`): a Rex server of the case's own in `<run>/rr`, with
  `--restore=true`, an empty configuration, its own state and a clean environment (the suite's allowed one and the
  agents' homes: no BOARD_*). A Haiku lead (`e2e<run>r-lead`, its own channel) and worker are launched into it. Rex
  must trust each pane's resume record (`program_resume_records`: chosen, trusted, `claude --resume <session>`). The
  server is stopped with SIGTERM and started again: the same panes must run `claude --resume <session>`. A prompt
  typed into each restored pane (`rex send`, on the case's server alone) then shows its identity came back with its
  command: the worker's `board reply` lands as its profile and its MCP `reply` carries its launch's token, and the
  lead's `command -v rex` is the leads' rex. Last, its lead's post on the worker's task must start a turn by itself
  (the profile's SessionStart hook).

## The watcher, the director's actions, the migrations

The watcher and owner sets each work in a channel of the run's Board of their own (`e2e<run>w`, `e2e<run>o`), so the watcher of
one never acts on the tasks of another, and each has a lead named `<channel>-lead`: the name a lead's listener hears
(`wake=<channel>-lead`, a mention of it).

- **watcher** (`WatchCases.ts`): the checkout's `watch.ts --no-follow` (`ShadowWatcher.ts`) as `e2e<run>-monitor`, on
  its channel alone (`WATCH_PREFIX`) and the run's state, reading the run's Board through a proxy (`Proxy.ts`) with
  the Board's token. A Haiku lead names the tasks. Releases: four tasks parked until the same second, one of them a
  Haiku worker's paused one; the watcher starts just after it, so its first sweep finds them due. A later task and
  the paused one are released; on the other two the proxy changes the hold between the release's two reads (to other
  words, and to the same words with another kind) and neither is lifted. The unblock wakes the lead and
  the paused worker: each listener's `wake_log` row and each session's transcript. Alerts: BLOCKED for a worker at an AskUserQuestion, and CRASHED when the worker pane exits with a
  ready or claimed task.
- **owner** (`OwnerCases.ts`, `Chrome.ts`, `App.ts`): the director's side in the shadow app's own pages, in headless Chrome
  (playwright-core on `/usr/bin/google-chrome`, or `E2E_CHROME`; it downloads no browser). A lead with no agent puts
  asks with the app's MCP tools (or by hand) and a worker `e2e<run>-oworker` submits by
  hand. For each ask, Today's card and the Task page must show it (its question, options, verdict, buttons) and
  `/api/today` and `/api/tasks/:id` must say what it is; the director then clicks or writes their answer on one of the pages
  (an option, both picks of two questions, Accept, Send back with words, an answer in words, Accept by an option,
  Start); after the Undo window the Board has one owner-action reply that mentions the lead, Today has no card and
  lists the answer as pending, and the Task page says it waits for the lead. The lead takes it with
  `answered` or `launch_worker` (a Haiku worker); then the Task page no longer waits, the answer is no longer pending, and
  the task is as the lead left it (completed, sent back, started; `ask=owner` and its hold gone).
- **migrate** (`MigrateCases.ts`): the checkout's `state migrate` on copies (taken whole through SQLite, read only) of
  the live `state.db` and of the newest `state.db.v*.bak` from an older schema version. Each must reach the head's
  version, with the steps and schema of a database the checkout made itself and every row of the tables it keeps, and
  the checkout's own `State` must read every row of each store back (`bun --cwd <checkout>/apps/cli -e`).
