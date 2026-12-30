# Install and run Crewcall

Crewcall's folders, packages and tools are named `orchestration`. Leads and workers coordinate through the local Vercel
Board; Rex only hosts their panes. This file is how to install, run and recover the system. How a lead works is the
`orchestrator` skill (`skills/`). "The director", here and in what agents read, is you: the one person this install
works for.

Run the scripts from the live release, `~/work/orchestration-live/scripts/`. Each takes `--help`.

| Script | What it is for |
|---|---|
| `launch.sh` | Starts, resumes, restarts or closes a lead or worker, each in its own Rex tab. See [launch.sh](#launchsh). |
| `lead.sh` | The steps a lead runs from its shell: `note`, `land` (trial, merge, deploy and complete, on the director's go for it or, with `--undoable`, their standing one if it is on), `join` (a session made a lead by hand). |
| `deploy.sh` | Makes `origin/main` the live release. See [Deploy](#deploy). |
| `lead/` | What only leads have: the `check` agent, and `look`, the read-only shell it works in. |
| `trial-merge.sh` | The check before a merge: merges the PRs onto `origin/main` in a throwaway worktree, installs and typechecks. Only `--test PATH` runs tests. |
| `board` | The board CLI, at the server's version; `~/.local/bin/board` and `vb` link to it. |
| `board-backup.sh` | The nightly backup. See [Backups](#backups). |
| `wake.sh` | The Stop hook that wakes agents. Nobody runs it by hand. |

| Unit (`systemctl --user`) | What it runs |
|---|---|
| `local-board` | The Board, `http://127.0.0.1:4100/api/board`, data in `~/.board`. A restart breaks every running Board wait; the listeners try again. |
| `board-app` | The director's app on `127.0.0.1:4180` (tailnet: `https://<this machine>:8443`, their login only) and the agents' MCP endpoint on `127.0.0.1:4181`. |
| `board-watcher` | Keeps live workers' claims, reports a worker that exited or is at a prompt, releases timed parks, follows PRs. |
| `board-inspect` | The stock Board inspector on `http://127.0.0.1:4174`, for this machine only: it has no login, and whoever opens it acts as you. From another computer: `ssh -L 4174:127.0.0.1:4174 <this machine>`. |
| `board-backup.timer` | `board-backup.sh` at 03:30; a missed run catches up at boot. |

| Path | What it holds |
|---|---|
| `~/work/orchestration-live` | The link to the live release, `~/work/orchestration-releases/<commit>/`. Never edit a release. |
| `~/work/orchestration` | The git checkout that deploy updates. Keep it on a clean main, or deploy refuses. |
| `~/.local/state/orchestration/state.db` | Launches, MCP tokens, listeners and their log, the app's and watcher's state. `ORCH_DB` points a trial at another. |
| `~/.local/state/board-launch/agents/<profile>/`, `~/.codex/board-<profile>.config.toml` | Each agent's settings, written again by each launch and resume: do not edit them. |
| `~/.config/orchestration/levels.json` | The models and effort of each level, once you change them in the app's Settings ("Levels", below). |
| `~/.config/board/claims` | The board CLI's saved claims. |

Every pane runs as the same user: profiles and tokens keep honest agents apart, and do not stop a hostile one.

Any other account on the machine can read the Board and answer as you: the Board and the app trust every local process.
Do not install it on a shared machine.

## launch.sh

```sh
launch.sh lead   shop-lead shop --cwd ~/work/shop --prompt "the goal"
launch.sh worker shop-search-design 1234 --title "Shop · Search design" --model fable
launch.sh worker shop-import-checks 1234 --runtime codex -- -c model_reasoning_effort=medium
launch.sh worker shop-orders 2345 --runtime antigravity -- --effort high
launch.sh resume 1234             # or a profile: reopen it with its context
launch.sh close  1234             # its session stays resumable
```

- A lead does this with its `launch_worker`, `resume_worker` and `close_worker` tools. The script is for the director, and for
  a session with no MCP tools.
- A profile is `<project>-<slug>`, 32 characters at most, and has one open launch at a time.
- `close` does not ask whether the agent is in a turn: look at the pane first.
- After `--`, a launch takes only `--effort <level>` and `--strict-mcp-config` for `claude`, `-c model_reasoning_effort=<level>` for `codex` and `--effort <level>` for `agy`, and refuses everything else.
- A Codex agent launched while the MCP endpoint is down runs without its Board tools, and `launch.sh` says so. Resume it
  once `board-app` is up.
- **Where an agent can write.** Its folder is `--cwd`; a lead's workers start in the lead's.
  - Claude: no sandbox limits it. Auto mode judges each step.
  - Codex: its folder and all in it, `/tmp`, the `~/work/*-worktrees` there were at its launch, and `~/.config/board`. A
    lead also writes its workers' settings, their tokens and the state database.
  - Antigravity: a folder of its own, `/tmp` and those worktrees, whatever `--cwd` says.
  - Resume a Codex or Antigravity agent after a repo's first checkout, to add its worktrees.
- A resumed Claude agent reads changed standing lines only after its next compaction.
- `make_checkout` puts worktrees in `~/work/<repo>-worktrees/<task>-<what>`. Completing the task removes the clean ones.
  One its worker's open pane kept goes when `close_worker` closes the pane, not `launch.sh close`; both steps say which
  stay. A canceled or failed task leaves them all.

### An Antigravity worker

Antigravity runs workers only, and in no level until you add it ("Levels"). Its pane runs our own program
(`scripts/agy.sh`), which waits for the Board and starts `agy` once per message, all in one conversation.

- **In the pane:** a line you type is its next message, at once or after the run in hand. Ctrl-C stops that run and drops
  its message. A message whose run did not end is sent again after a crash and `launch.sh resume`, and a failed one
  about every 15 minutes, unless the task is held. When a run fails before its first step, the worker's lead is told on
  the task, once until a run takes a step.
- **What it may do:** its commands run in Antigravity's sandbox, with no network. It writes in its own folder, `/tmp` and
  the worktrees. Only these leave the sandbox, signed in as you: `git push --no-verify … origin …` (not a forced one),
  `gh pr create` with `--head`, `gh pr edit` of a title or body, and `gh pr view|checks|diff|list`. Any other step that needs your yes ends the run, and the worker asks its lead. It cannot attach a
  file to its task either: it names the file, and its lead attaches it.
- **Repos with a `pre-push` hook:** `--no-verify` skips it, so that no hook runs outside the sandbox, nor the checks or the
  Git LFS upload it does. The worker asks its lead before it pushes there.
- **What that does not stop:** the git config of a repo can name a program that a push runs (`core.sshCommand`). A worker
  cannot write your clones' config, but one that makes a repo of its own can run anything that way. The rules stop
  accidents, not a hostile worker.
- **What of yours it uses:** your sign-in and allowance, and your skills, rules, hooks and MCP servers in `~/.gemini`. It does not
  read your Antigravity settings or permissions (`~/.gemini/antigravity-cli/settings.json`), and changes none of them.
- **Where it is kept:** its conversations are with yours, in `~/.gemini/antigravity-cli/conversations`. Its own folder is
  `board-launch/agents/<profile>/`, and it works in `work/` there, whatever `--cwd` says.
- **Allowance used up:** its lead is told on the task, with the time of the reset. It runs nothing until then, whatever is
  posted, and then goes on by itself. A line typed in its pane makes it look at once whether there is more. Before it
  goes on it reads its task: a finished one runs nothing, and on a held one the interrupted work waits until it is given
  back.
- **When it is picked:** `agy usage` says what is left. When that gives no number, as when `agy` is missing or signed out,
  every other program of the level goes before it.

### After updating Claude Code or Codex

```sh
launch.sh restart --all --dry-run            # who runs an older CLI; the run itself may skip a few more
launch.sh restart --all                      # restart them, one at a time; run it again for those skipped
launch.sh restart shop-lead app-fix          # these, whatever CLI they run
```

They keep their conversation, folder, tab's session, and their launch's model and arguments (not a later `/model`).
Check the panes first: text typed and not sent is lost, and a pane where `/clear` or `/new` was typed goes back to the
conversation before it.

- **Skipped:** an agent that is busy, at a prompt or not listening, or whose folder is gone. The line says why.
- **Closed and not listening again within 2 minutes:** the run stops there with exit status 2, so a broken CLI does not
  take the others down. Look at the pane it names, then `launch.sh resume <profile>`.
- **"Trust this folder?":** trust the folder itself, in both CLIs. Codex's sandbox leaves empty `.git`, `.codex` and
  `.agents` folders in one that is not a repository, and both CLIs then stop taking it for part of a parent they trust.
- `--all` leaves out leads made by hand (`lead.sh join`). After going back to an older CLI it can find nobody: name the
  agents.

## Deploy

`lead.sh land` deploys what it merges. By hand:

```sh
~/work/orchestration/scripts/deploy.sh --dry-run    # what it would build and restart
~/work/orchestration/scripts/deploy.sh              # expect: verdict: OK
```

It builds and typechecks the release, migrates the state database, moves the live link, updates the checkout and the
unit files, and restarts each unit whose files changed. A unit you stopped is started again, so do not deploy while one
must stay down. A new unit file also needs `systemctl --user enable <unit>` once.

**A deploy failed or was killed:** read its last lines.

- `verdict: <step> failed`, or no verdict: fix what it printed and run it again. Nothing live changes before
  `state-migrate`. Killed between that and the link, it leaves the live code refusing the newer database until the
  second run.
- `verdict: <unit> failed (...); the new release stays live`: read `journalctl --user -u <unit> -n 50`. Run deploy again
  if the cause has passed; else go back.
- Then resume an agent that stopped listening meanwhile: `launch.sh resume <profile>`.

**Go back:** `scripts/deploy.sh --to <commit>`, which the failed deploy prints. A release still on disk (the newest five,
and any in use) needs neither GitHub nor the Board. The next plain deploy goes to `origin/main` again, so revert the
bad commit too.

### Rollback across a migration

`--to` a release from before a migration fails at `state-migrate`, with the live release unchanged. Going back then
means restoring the copy deploy made, `~/.local/state/orchestration/state.db.v<N>.bak` (N is the version the failed
`--to` says it expected), and **everything written to that database since is lost**: get the director's approval. Let the agents
finish their turns, then:

```sh
cd ~/work/orchestration-live
COPY=~/.local/state/orchestration/state.db.v<N>.bak COMMIT=<commit>    # fill in both first
ls "$COPY" && git -C ~/work/orchestration cat-file -e "$COMMIT" &&
  systemctl --user stop board-app board-watcher &&
  scripts/bun.sh run state stop-listeners &&
  scripts/bun.sh run state restore "$COPY" && scripts/deploy.sh --to "$COMMIT"
```

The checkout stays on main and refuses the older database until main is reverted. In Rex, close the pane of each agent
launched since the copy, then launch it again: the restored database does not know it. Give every other idle agent a
turn, so that it listens again. Some alerts may repeat.

## Recovery

### After a reboot or a Rex restart

```sh
systemctl --user --no-pager status local-board board-app board-watcher board-inspect
journalctl --user -u board-watcher -b -g START -n 1    # expect: START * workers <n>
rex block ls -A --short=false                          # every pane, by its full ID
```

The units start by themselves. Rex reopens the launched Claude panes, and they listen again without a turn. Resume
each agent whose pane is missing or at a shell, Codex ones above all, as below. A lead made by hand runs
`lead.sh join` again, as it does after `/clear`.

### A crashed agent

The watcher reports a worker that exited on its task (`monitor`, "worker pane ... exited"). A lead's exit is not
reported.

1. Look at the pane and check that no copy of the agent still runs: two copies answer each wake twice.
2. Read a worker's task. Resume it while the task is ready or claimed. If it is held (a review, a question, a park),
   leave it, and resume it yourself after the unblock.
3. `launch.sh resume <task>`, or `launch.sh resume <profile>` for a lead.

- **"reporting no status" or "is at a shell":** once you see that nothing runs in the pane, `launch.sh close <task>`
  (`close_worker` refuses an open task) and resume again.
- **Its Rex session is gone:** add `--session <session_id>`, from `rex ls --json --short=false`.
- **"has no bound session"** (a Codex agent that never ended a turn, or an Antigravity one that never began): launch it
  again with `launch.sh worker <profile> <task> --runtime <codex or antigravity>` (`launch_worker` refuses).
- **"runs ... outside Rex":** stop the process it names, then resume.
- **A launch or resume was cut off:** compare `rex block ls -A --short=false` with the task's `pane=` before you try
  again: it can leave a pane nobody recorded.
- **An `accept` that failed halfway:** run it again. To send the task back instead, first run
  `board tasks assign <id> --pool`.

### An agent that does not wake

```sh
cd ~/work/orchestration-live
scripts/bun.sh run state log <profile>    # what its listeners did; a month is kept
journalctl --user -t board-wake           # a listener that cannot register (a full disk)
```

A Claude agent whose turn failed on a usage limit sleeps until a minute past its reset, also when it is resumed meanwhile, and
gets its Board news then; the app shows one alert for all who stopped. Its log says `tries again in …m`.

A plain post by another agent wakes nobody: only a mention, a post by its lead (for a worker) or by the director (for a lead), or a
change of the task does (`packages/core/src/Wake.ts`). A listener starts when a turn ends, so an interrupted turn may leave none: give the
agent a turn, or resume it if its pane is closed. Never kill its Board wait.

For a Codex lead, `queued:` means Codex accepted the wake, and `queue failed,` that it did not: check `PATH` (it needs
`codex queue`) and `CODEX_HOME`. Codex shows "Board wakes stalled" after three failures. A wake
can arrive twice after a hard kill: reread the thread before acting.

## Backups

`~/.local/share/board-backups/` keeps 14 nights: `local-<date>.db`, and `local-<date>.attachments/`, since attachments
are files and not rows. The state database is not in it. To restore a night, which loses every post since:

```sh
backup=~/.local/share/board-backups/local-2026-01-31
systemctl --user stop local-board
cp "$backup.db" ~/.board/local.db && rm -f ~/.board/local.db-wal ~/.board/local.db-shm
rsync -a "$backup.attachments/" ~/.board/local/board/attachments/
systemctl --user start local-board
```

## Install

It runs on Linux with systemd, as one user, from fixed places in that user's home: `~/work/orchestration` and
`~/work/orchestration-live`. Install these first:

- [mise](https://mise.jdx.dev), as your user. Bun and Node come from it.
- [Rex](https://www.superlogical.com/rex/docs/linux/installation) 1.0 or later, which holds the agents' terminals, with
  your own server on: `rex server install`.
- Claude Code or Codex, signed in. The leads and workers are these. Antigravity (`agy`) can run workers too, once
  you add it to a level.
- [`gh`](https://github.com/cli/cli/blob/trunk/docs/install_linux.md) 2.48 or later (Ubuntu 24.04's own is older).
  Only pull requests and merges need its sign-in: `gh auth login`, to an account that can push to your agents' repos.
  Merging stacked PRs also takes `gh extension install github/gh-stack`.
- [Tailscale](https://tailscale.com/download/linux), logged in, with MagicDNS and HTTPS certificates on in its admin
  console. It is how your phone reaches the app. If your tailnet has its own access rules, they must let your devices
  reach this machine on port 8443: if the app does not open, ask its admin.
- The tools the scripts and Node need. On Ubuntu 24.04: `sudo apt install git curl jq bubblewrap sqlite3 rsync libatomic1`.

```sh
git clone https://github.com/gal-leib/crewcall.git ~/work/orchestration && cd ~/work/orchestration   # this repo, or your fork
mise install node@lts bun@1.5.0
tools=$HOME/.local/share/mise/installs
export PATH="$HOME/.local/bin:$tools/bun/1.5.0/bin:$tools/node/lts/bin:$PATH"   # in your shell's profile too, ~/.local/bin first
bun install --frozen-lockfile
scripts/board serve --dir ~/.board --port 4100 --no-open &   # the first deploy writes its schemas to a running Board
scripts/deploy.sh                 # expect the units to fail: the port is taken and the app has no settings yet
sudo tailscale set --operator=$USER
kill %1; deploy/install.sh        # the app's settings, unit and tailnet address; on a tagged machine, add your login
scripts/deploy.sh                 # expect: verdict: OK
loginctl enable-linger            # the units start at boot, with nobody logged in
systemctl --user enable --now local-board board-watcher board-inspect board-backup.timer
mkdir -p ~/.agents/skills ~/.claude/skills
ln -s ~/work/orchestration/skills/orchestrator ~/.agents/skills/orchestrator      # Codex reads it here
ln -s ../../.agents/skills/orchestrator ~/.claude/skills/orchestrator
mise x node@lts -- npx -y skills add vercel/board --skill board -g   # last: it asks questions
```

The last command asks which agents, then shows a security scan of the skill (Snyk rates it medium risk) and asks whether
to go on, with No selected. That is your call: No cancels the install.

`deploy.sh` also makes `board` and `vb` in `~/.local/bin` links to its own, and adds a block to Rex's `init.lua`, so that
Rex restores the agents' panes. It always builds `origin/main`, and `lead.sh land` lands PRs of the repo `origin` names,
so to change the code clone your own fork. A lead asks you before every merge, unless you turn on the standing go
(`STANDING_GO`, below). To move to another repo whose main holds the commit you run (deploy only goes forward):
`git remote set-url origin <url>`, then deploy.

Then the hooks below, and check:

```sh
command -v board      # ~/.local/bin/board; else: mise unuse -g npm:@vercel/board; mise reshim
board --url http://127.0.0.1:4100/api/board whoami
journalctl --user -u board-watcher -b -g START -n 1    # START * workers <n>
systemctl --user start board-backup && ls ~/.local/share/board-backups
```

### Settings

`~/.config/orchestration/board-app.env` holds the app's settings, one `NAME=value` a line. `deploy/install.sh` writes the
first two and keeps the rest. After a change: `systemctl --user restart board-app`.

| Setting | What it is |
|---|---|
| `OWNER_LOGIN` | Your (the director's) tailnet login: the only one the app answers. With `ALLOWED_HOSTS` set and this one missing, it does not start. |
| `ALLOWED_HOSTS` | This machine's name on the tailnet and the app's port there, `<machine>.<tailnet>.ts.net:8443`. |
| `OWNER_NAME` | Your name, such as `Sam`: Today greets you by it. Unset: by no name. |
| `BOARD_TIME_ZONE` | The zone your days fall in, such as `Europe/London`. Unset: the machine's. |
| `BOARD_WEEKEND` | The days a quiet PR's wait does not count, such as `Fri,Sat`. Unset: `Sat,Sun`. |
| `JIRA_SITE` | Where the tickets of a task's `jira=` label are, such as `https://acme.atlassian.net`. Unset: the app shows none. |
| `STANDING_GO` | `on`: a lead lands a reviewed fix, deletion, test or upgrade of this repo that a plain revert undoes without asking you first. Unset: it asks before every merge. Needs no restart. |
| `HIDDEN_CHANNELS` | Channels Today leaves out, comma-separated. |

### Levels

A lead starts each worker at a level: `hard`, `normal`, `simple` or, only when the director asks for it, `on-demand`.
Set what each one runs with in the app's Settings, which writes `~/.config/orchestration/levels.json`, read at every
start. You can also edit it:

```json
{
  "hard": { "effort": "high", "models": [{ "runtime": "claude", "model": "<model>" }, { "runtime": "codex", "effort": "xhigh" }] },
  "normal": { "effort": "medium", "models": [{ "runtime": "claude" }] }
}
```

- `models` is in order of preference. A start takes the program that would leave the most of its week's allowance unused,
  and one with 10% or less left comes last. Within 5 points, or when a number is not known, the order decides. A CLI the
  lead names wins, and is refused when the level has none of it. A model the lead names replaces the entry's; the
  director's pick at Start goes past the list.
- Claude's number comes from the cache of [ccstatusline](https://github.com/sirmalloc/ccstatusline), a status line for
  Claude Code. Without it that number is not known.
- `model` is the CLI's own name for it; left out, the CLI's default.
- `effort` is `medium`, `high` or `xhigh`, and a model's beats its level's. Left out of a level, it is medium for `normal` and
  `simple`, high for the others.
- A level left out runs on Claude's or Codex's default model, Claude first; `on-demand` left out refuses the start.
- A file that does not fit refuses the start and says why.

### Hooks

Without them no agent wakes. Write your own home for `/home/you`: the paths are absolute. Keep the other hooks in each file.

Claude Code, a group in `hooks.Stop` of `~/.claude/settings.json`:

```json
{
  "hooks": [
    {
      "type": "command",
      "command": "WAKE_REFRESH_SECONDS=518400 /home/you/work/orchestration-live/scripts/wake.sh --hook",
      "asyncRewake": true,
      "timeout": 604800
    }
  ]
}
```

The refresh (6 days) must come before the timeout (7 days), which ends the listener without a word: change both together.

Codex, a group in `hooks.Stop` of `~/.codex/hooks.json`:

```json
{
  "hooks": [
    { "type": "command", "command": "/home/you/.local/bin/orch-hooks wake --hook --workers", "timeout": 86400 },
    { "type": "command", "command": "/home/you/.local/bin/orch-hooks wake --hook --queue", "async": true, "timeout": 31536000 }
  ]
}
```

Trust both in Codex's `/hooks`, once: a deploy keeps the path. Install both, only on
`Stop`: a plain `wake.sh --hook` keeps a lead busy, and a listener on another event competes with this one.

To check, launch a lead and let its turn end. A launch opens a tab in a Rex session, so make one first if `rex ls` is
empty:

```sh
rex new default
~/work/orchestration-live/scripts/launch.sh lead shop-lead shop --cwd ~/work/shop --prompt "the goal"
```

With Codex only, add `--runtime codex`. The first launch in a folder can wait at "Trust this folder?" (Claude Code
selects No), though `launch.sh` reports success: answer it in the lead's tab.

From then on talk to that lead: it posts the tasks and starts the workers. To check the hooks, its `state log` says `listening:`. Mention it in a
test post, and the log says `woke:` (Claude) or `queued:` (Codex).

### Projects

- **Make one** in the app: Projects, New project. It starts a lead on the Hard list. The folders are your home and the
  repos an agent was started in before: the first lead in another repo starts with `launch.sh lead`, as above. Pick a
  repo when you can: with your home, a Codex lead and its Codex workers can write to nearly all your files. If the lead
  does not start, its project page says why.
- **Stop or start its lead**, or **close it**, on its page. Close stops the lead and its workers at once, even mid-turn.
  Tasks stay as they are, its cards leave Today, and Projects opens it again.

### A new Bun version

Install it before landing the change of the pins (`git grep -n 1.5.0 -- README.md scripts deploy package.json`), and give that
one land both selectors:

```sh
version=1.5.0
bin="$HOME/.local/share/mise/installs/bun/$version/bin"
test "$("$bin/bun" --version)" = "$version" &&
  PATH="$bin:$PATH" ORCH_BUN="$bin/bun" scripts/lead.sh land "$task"
```

Then check that `/proc/<MainPID>/exe` of `board-app` and `board-watcher` is the new Bun. Keep the old version while a
release on disk pins it.
