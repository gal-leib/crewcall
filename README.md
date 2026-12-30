# Crewcall

Crewcall runs a team of coding agents (Claude Code, Codex and Antigravity) on your own Linux machine. You talk to a
**lead** per project. The lead plans the work as tasks on a [Vercel Board](https://github.com/vercel/board), starts
**workers** in [Rex](https://www.superlogical.com/rex) terminal tabs, checks what they submit, and brings you only the
decisions that are yours.

- **The app** (`apps/app`) shows what needs you today, each project and each task, on your phone or desktop. You answer,
  accept or send back from there, start and close projects, and choose in Settings which models take hard, normal and
  simple work. It calls itself Board.
- **The agents' tools** (`packages/agents`, `packages/mcp`): leads and workers claim, ask, submit and launch through an MCP
  endpoint, each as its own profile.
- **The watcher and the Stop hook** (`apps/cli`) wake an agent when its task changes, follow its PRs, and report one that
  exited or is stuck.
- **The orchestrator skill** (`skills/orchestrator`) is how a lead works.

## Look at it first

On sample data, with `git`, `curl` and `unzip`:

```sh
curl -fsSL https://bun.sh/install | bash -s bun-v1.5.0 && export PATH="$HOME/.bun/bin:$PATH"      # unless you have Bun 1.5.0
git clone https://github.com/gal-leib/crewcall.git orchestration && cd orchestration
bun install --frozen-lockfile
bun run --cwd apps/app start --sample      # http://127.0.0.1:4180
```

## Install

You need a Linux machine with systemd that stays on and that only you log in to,
[Rex](https://www.superlogical.com/rex/docs/linux/installation) (it holds the agents' terminals),
[mise](https://mise.jdx.dev), a Tailscale network (free for one person), a GitHub account, and a Claude Code or Codex
login. Antigravity is optional and runs workers only.

[scripts/README.md](scripts/README.md#install) has the steps, the settings, and how to run, update and recover it.

**What runs without asking you:** leads start workers, and agents wake each other and go on while you are away. Each runs
as your user, with your files and your GitHub login, and most of its commands run with no prompt:

- Claude agents run in auto mode, with no sandbox.
- Codex agents run in its workspace sandbox, with network access. They can write in the folder their lead starts in and all
  below it, so start a lead in a repo, not in your home. The app offers both.
- Antigravity workers run in its sandbox without network. Only plain pushes and pull request commands leave it.

All this stops accidents, not a hostile agent. Rules in their instructions, not a lock, keep them from pushing or merging
without your go, and from acting as one another.

**Where your work goes:** the Board and its data stay on the machine. What an agent reads, such as your code, its task and
what its commands print, goes to the maker of the program it runs in, under your account there: Anthropic for Claude Code,
OpenAI for Codex, Google for Antigravity. Settings says which of them may take work: Claude and Codex until you change it.

**Who else can act as you:** any other account on the machine can read the Board and answer as you, so do not install it
on a shared one. From your other devices, the app answers only your own Tailscale login.

## Work on it

`AGENTS.md` is the guide to the code, for people and agents. `bun run lint`, `bun run typecheck`, `bun test` and
`bun run test:integration` must pass.

## License

[MIT](LICENSE).
