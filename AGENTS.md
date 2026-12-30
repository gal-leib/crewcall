# Crewcall

Crewcall (`orchestration` in paths, packages and tools) is Board orchestration for one person, on Effect 4 and Bun: the
Board app (`apps/app`), the agents' CLIs, watcher and Stop-hook listener (`apps/cli`), their Board steps
(`packages/agents`, served over MCP by `packages/mcp`), the shared domain (`packages/core`) and the leads' skill
(`skills/orchestrator`). How to install, run and recover it is `scripts/README.md`.

**The director**, here and in what agents read, is the one person an install works for, and the decisions are theirs.
Someone who reviews a PR, leads a project or made a task is not the director for that reason. `owner` in `ask_owner`,
`ask=owner`, the `owner-…` blocks, `Owner.ts`, `OWNER_…` and `BOARD_OWNER` means the director. The Board's owner is the
account every agent's profile belongs to, and `<owner>/<repo>` names the GitHub account that has the repo.

## The live release

- The local Board, the watcher, the app and new agents run from `~/work/orchestration-live`, a link to one release
  folder that `scripts/deploy.sh` builds and moves (`scripts/README.md`, "Deploy"). Never edit a release.
- `~/work/orchestration` is the git checkout deploy updates, and the orchestrator skill is linked from it. Keep it on a clean
  main and do branch work in a worktree under `~/work/orchestration-worktrees/`.
- Test on throwaway copies: `board serve`, the app with `--sample` or `READ_ONLY=1` on its own `PORT`, a temporary
  `XDG_STATE_HOME`, `bun run e2e:launch`. Restarting a live unit is the lead's or the director's call. To test the Board
  client's reconnect, restart the app's unit: restarting `local-board.service` breaks every running Board wait.

## Writing Effect code

- Read `node_modules/effect/AGENTS.md` before writing Effect code, then the topic guide it links under
  `node_modules/effect/ai-docs/src/`, instead of guessing or searching the web. The source is `node_modules/effect/src`;
  `@effect/platform-bun` and `@effect/sql-sqlite-bun` have theirs in the `node_modules` of the packages that use them.
- Effect UI ships inside `effect` (`effect/ui`; Effect-TS/ui was archived): for UI read
  `node_modules/effect/ai-docs/src/90_ui/01_basics/LLMS.md` and the task's guide; its source is
  `node_modules/effect/src/ui`.
- The director reviews every diff against `docs/effect-bar.md`: read it before writing Effect code.

## Everything pushed here is public

This repo is public, and a copy cannot be taken back: that goes for branches, commits, PR texts, comments and pictures.

- Names are made up ("Data", below). No Board links, and nothing of a private task or project: say what the change does
  and why, not whose work it came from.
- No link to an agent's session in a commit or a PR text, even when your tools ask for one (`Claude-Session:`,
  `claude.ai/code/…`). Keep the co-author line. `.claude/settings.json` turns the link off only for a Claude started in
  this repo.
- Review screenshots show sample data only (the app with `--sample`). They go in the PR's text, from a `pr-assets`
  branch, never in the diff; `/pr-assets/` is ignored, for local copies.

## Before a PR

`.agents/submit-checks.json` lists the checks a result must pass. On a task whose `pr=` names a PR of this repo, the
worker's `submit` refuses a result that does not report each of them. The list is read from main, so a change to it
applies once it merges.

- `bun run lint`, `bun run typecheck`, `bun test` and `bun run test:integration` pass. Every enabled lint rule is an error:
  fix the code; the rare disable comment says why after `--`.
- A change to the core path (`launch.sh` launch, resume or close, the Stop hook, the watcher, a state database
  migration, the app's actions, `launch_worker`) also passes `bun run e2e:launch <checkout>` on the PR's worktree, once
  the reviews' findings are fixed, with the `E2E_CASES` its change needs (`tests/e2e/launch/README.md`). Only if a case
  fails, run the same set on main, to see whether the failure is the PR's.
- After a Claude Code or Codex CLI update, run both real-agent canaries with `bun run e2e:canary`.

`bun run format` formats and orders imports; turn off an editor's own format-on-save and organize-imports here.

## Board contracts

- The app writes to the Board only as the director's actions (a reply on a task, a new thread labelled `wake=<lead>`, or the
  `state` label of a project's note), with handles narrowed to them in core's `Board`, and New project's first note, below. Adding an app write takes the director's decision. Agents write as their own
  profiles through `packages/agents` (`LeadBoard`, `Claims`).
- The app also stops and resumes a project's lead on this machine (`apps/app/src/server/Leads.ts`), as `launch.sh close`
  and `resume` do. Close on a project stops its lead and its worker panes the same way, then labels the project's note
  `state=closed-project`; Open again labels it `state=current` and resumes the lead. Both label writes are the director's.
- New project posts the project's first state note as the new lead (`<name>-lead`, `state=current`, `wake=`, and
  `made=<its folder>`), then launches that lead as `launch.sh lead` does, on the Hard list. Start does the same when a
  lead's conversation is gone, without a new note. Neither starts one while a copy of it runs or listens.
- A typed block's schema (`packages/core/src/Owner.ts`) is on the Board before any code writes it: `bun run
  board:schemas register`. A registered version is permanent, so a change is a new version (`@2`). Keep `Owner.ts`
  in step with `skills/orchestrator/owner-format.md`.

## Data

Nothing in the repo names a real person, company, customer, private repo or machine: samples, fixtures and tests use
made-up names and made-up commit, PR and session IDs, and what differs between installs is a setting
(`scripts/README.md`, "Settings").

## Reading the Board

Read it whenever code touches the Board client, the `board` CLI, `board serve`, events or schemas. The npm package,
`apps/cli/node_modules/@vercel/board`, has its docs (`docs/index.md`), types and built code. Its `SPEC.md`, changelog
(`packages/board/CHANGELOG.md`) and source are only in its repo. This puts them, at the installed version, in
`node_modules/.cache/board`, which git, the tests and the linters skip, in a second or two:

```sh
d=node_modules/.cache/board v=$(jq -r .version apps/cli/node_modules/@vercel/board/package.json)
rm -rf $d && git clone --depth 1 --branch "@vercel/board@$v" https://github.com/vercel/board.git $d
```

Code imports the npm package. The clone's own `AGENTS.md` and `.claude/skills` are for working on the Board itself.

## Bumping Effect or the Board

Both are pinned exactly. A bump is one change: `bun add -E` the new version in every workspace package that lists it (for
Effect: `effect`, `@effect/platform-bun`, `@effect/sql-sqlite-bun`; `-d` where it is a dev dependency). Deploying a
Board bump also restarts the units that run it. For a Bun bump see `scripts/README.md`, "A new Bun version".
