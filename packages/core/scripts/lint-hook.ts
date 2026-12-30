/**
 * Lints only the files an agent or a commit changes, so lint errors are caught where they are made:
 *
 *   bun packages/core/scripts/lint-hook.ts           # an agent's hook after an edit: the event's JSON on stdin
 *   bun packages/core/scripts/lint-hook.ts --user    # the same from user-level settings, for sessions started elsewhere
 *   bun packages/core/scripts/lint-hook.ts --staged  # the pre-commit hook: the staged files
 *
 * As a hook it takes Claude Code's PostToolUse input (`tool_input.file_path`, Edit and Write) or Codex's
 * (`tool_input.command`, the apply_patch text). Each edited file is linted in its own checkout or worktree of this repo
 * (found by walking up from the file), with that checkout's config and node_modules; a file in any other repo is
 * left alone. On an error it writes it to stderr and exits 2, which both feed back to the agent. With --staged it also
 * runs Bun's format check, as `bun run lint` does. Warnings are left to `bun run lint`.
 */
import { existsSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"

const linted = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/

/** The checkout of this repo that holds `path`: the nearest directory up with the lint config and this script. */
const checkoutOf = (path: string): string | undefined => {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir))
    if (existsSync(resolve(dir, ".oxlintrc.json")) && existsSync(resolve(dir, "packages/core/scripts/lint-hook.ts")))
      return dir
  return undefined
}

/** The files among `paths` (absolute) that are in `root`, relative to `root`. */
const ours = (root: string, paths: ReadonlyArray<string>) =>
  paths
    .filter((path) => existsSync(path))
    .map((path) => relative(root, path))
    .filter((path) => path !== "" && path !== ".." && !path.startsWith("../"))

/** A PostToolUse hook's input: Claude Code's Edit or Write, or Codex's apply_patch. */
interface HookInput {
  readonly cwd?: string
  readonly tool_input?: { readonly file_path?: unknown; readonly command?: unknown }
}

/** The files an edit wrote: Claude Code's `file_path`, or each file an apply_patch adds, updates or moves to. */
const editedFiles = (input: HookInput) => {
  const { file_path, command } = input.tool_input ?? {}
  if (typeof file_path === "string") return [file_path]
  if (typeof command !== "string") return []
  return [...command.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm)]
    .map((match) => match[1]?.trim() ?? "")
    .filter((path) => path !== "")
}

const run = (root: string, command: ReadonlyArray<string>) => {
  const result = Bun.spawnSync([...command], { cwd: root, stdout: "pipe", stderr: "pipe" })
  return { ok: result.exitCode === 0, output: `${result.stdout.toString()}${result.stderr.toString()}`.trim() }
}

const oxlint = (root: string, files: ReadonlyArray<string>) =>
  run(root, ["node_modules/.bin/effect-tsgo", "oxlint", "--quiet", "-f", "unix", ...files.map((path) => `./${path}`)])

// Bun.spawnSync throws on a missing program: say what to do instead.
const installed = (root: string) => existsSync(resolve(root, "node_modules/.bin/effect-tsgo"))
const notInstalled = (root: string) => `The linters are not installed: run \`bun install\` in ${root}.`

const mode = process.argv[2]
if (mode === "--staged") {
  const root = resolve(import.meta.dir, "../../..")
  const refuse = (why: string) => {
    console.error(`${why}\n\nCommit refused.`)
    process.exit(1)
  }
  const names = (...args: ReadonlyArray<string>) => {
    const result = Bun.spawnSync(["git", "diff", "--name-only", "-z", ...args], {
      cwd: root,
      stdout: "pipe",
      stderr: "inherit"
    })
    if (result.exitCode !== 0) refuse("Could not read the paths changed in Git.")
    return result.stdout.toString().split("\0")
  }
  const staged = ours(
    root,
    names("--cached", "--diff-filter=ACMR").map((path) => resolve(root, path))
  )
  if (staged.length === 0) process.exit(0)
  if (!installed(root)) refuse(notInstalled(root))
  // The linters read the files on disk, so those must be what is committed.
  const unstaged = new Set(names())
  const partial = staged.filter((path) => unstaged.has(path))
  if (partial.length > 0)
    refuse(
      `These files have unstaged changes, and the hook lints the files on disk: stage or stash them.\n${partial.join("\n")}`
    )
  const files = staged.filter((path) => linted.test(path))
  const lint = files.length === 0 ? { ok: true, output: "" } : oxlint(root, files)
  const format = run(root, [process.execPath, "fmt", "--check", "--staged"])
  if (!(lint.ok && format.ok))
    refuse(
      `${[lint, format].flatMap(({ ok, output }) => (ok ? [] : [output])).join("\n")}\n\nFix the errors above (\`bun run lint:fix\` fixes some).`
    )
} else {
  const input = JSON.parse(await Bun.stdin.text()) as HookInput
  const cwd = input.cwd ?? process.cwd()
  const edited = editedFiles(input)
    .map((path) => resolve(cwd, path))
    .filter((path) => linted.test(path))
  // From user-level settings, a Claude Code session started in a checkout leaves its files to that checkout's own hook.
  const project = process.env.CLAUDE_PROJECT_DIR
  const skipped =
    mode === "--user" && project !== undefined && existsSync(resolve(project, ".claude/settings.json"))
      ? resolve(project)
      : undefined
  const byCheckout = new Map<string, Array<string>>()
  for (const path of edited) {
    const root = checkoutOf(path)
    if (root !== undefined && root !== skipped) byCheckout.set(root, [...(byCheckout.get(root) ?? []), path])
  }
  const errors: Array<string> = []
  for (const [root, paths] of byCheckout) {
    const files = ours(root, paths)
    if (files.length === 0) continue
    if (!installed(root)) {
      errors.push(notInstalled(root))
      continue
    }
    const lint = oxlint(root, files)
    if (!lint.ok) errors.push(`In ${root}:\n${lint.output}`)
  }
  if (errors.length > 0) {
    console.error(`oxlint found errors in what you just wrote; fix them:\n${errors.join("\n\n")}`)
    process.exit(2)
  }
}
