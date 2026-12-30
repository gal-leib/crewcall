import { expect, test } from "bun:test"
import * as Fs from "node:fs"
import { BunServices } from "@effect/platform-bun"
import { GitHub } from "@orchestration/agents/GitHub"
import { Effect, Layer } from "effect"
import { Command } from "effect/cli"
import { TestConsole } from "effect/testing"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"
import * as Reply from "../src/pr-reply.ts"
import * as Review from "../src/pr-review.ts"

const sha = "a".repeat(40)
const revision = { state: "open", base: { sha }, head: { sha } }
const comment = { path: "a file", line: 5, side: "RIGHT", body: "  x\n@literal $HOME ✓  " }
const pages = [
  [
    { filename: "binary" },
    { filename: "short", patch: "@@ -0,0 +4,3 @@\n+four" },
    { filename: "deleted", patch: "@@ -5 +5,0 @@\n-old" }
  ],
  [
    {
      filename: comment.path,
      previous_filename: "old",
      status: "renamed",
      patch: "@@ -4,2 +4,2 @@\n context\n-deleted\n+added\n\\ No newline at end of file\n@@ -22 +21 @@\n-old\n+new"
    }
  ]
]
const footer = "\n\nPosted by an Orchestration agent."
const url = "https://github.com/a/b/pull/1#pullrequestreview-2"

/** A command's exit status and what it printed, as its script has them. */
interface Ended {
  readonly code: number
  readonly out: string
  readonly err: string
}

const review = Command.runWith(Review.command, { version: "1" })
const reply = Command.runWith(Reply.command, { version: "1" })
const inProcess = (ran: ReturnType<typeof review> | ReturnType<typeof reply>): Promise<Ended> =>
  ran.pipe(
    Effect.andThen(TestConsole.logLines),
    Effect.match({
      onSuccess: (lines) => ({ code: 0, out: lines.join("\n"), err: "" }),
      onFailure: (error) => ({ code: 1, out: "", err: String(error) })
    }),
    Effect.provide(Layer.merge(TestConsole.layer, GitHub.layer.pipe(Layer.provideMerge(BunServices.layer)))),
    Effect.runPromise
  )

/** Runs `use` with a stand-in `gh` first on PATH and `comments` in a file; also gives what gh was called with. */
const withGh = async (comments: ReadonlyArray<unknown>, mode: string, use: (file: string) => Promise<Ended>) => {
  const dir = repoTestDir("review-")
  const path = process.env.PATH
  try {
    const bytes = Buffer.from(JSON.stringify(comments))
    if (mode === "bytes") bytes[bytes.indexOf("@")] = 0x96
    Fs.writeFileSync(dir + "/comments", bytes)
    Fs.writeFileSync(
      dir + "/gh",
      `#!/bin/sh
cd "\${0%/*}"
echo "$*" >> calls
case "$*" in
 "api --method POST repos/a/b/issues/1/comments -f body=hello"*|"api --method POST repos/a/b/pulls/1/comments/2/replies -f body=hello"*)
 echo '{"html_url":"${url}"}' ;;
 "api --hostname github.com repos/a/b/pulls/1")
 if [ ${mode} = base ] && [ -f files ]; then
 echo '${JSON.stringify({ ...revision, base: { sha: "b".repeat(40) } })}'
 elif [ ${mode} = moved ] && [ -f files ]; then
 echo '${JSON.stringify({ ...revision, head: { sha: "b".repeat(40) } })}'
 else echo '${JSON.stringify(revision)}'; fi ;;
 "api --hostname github.com repos/a/b/pulls/1/files?per_page=100 --paginate --slurp")
 touch files
 cat <<'EOF2'
${JSON.stringify(pages)}
EOF2
 ;;
 "api --hostname github.com --method POST repos/a/b/pulls/1/reviews --input -")
 cat > payload
 if [ ${mode} = mismatch ]; then
 echo '${JSON.stringify({ state: "COMMENTED", commit_id: "b".repeat(40), html_url: url })}'
 exit 0
 fi
 if [ ${mode} = lost ]; then exit 1; fi
 if [ ${mode} = malformed ]; then echo '{}'; exit 0; fi
 echo '${JSON.stringify({ state: "COMMENTED", commit_id: sha, html_url: url })}' ;;
 *) exit 2 ;;
esac
`,
      { mode: 0o755 }
    )
    process.env.PATH = `${dir}:${path}`
    const ended = await use(`${dir}/comments`)
    const read = (name: string) => (Fs.existsSync(dir + "/" + name) ? Fs.readFileSync(dir + "/" + name, "utf8") : "")
    return { ...ended, calls: read("calls"), payload: read("payload") }
  } finally {
    process.env.PATH = path
    Fs.rmSync(dir, { recursive: true, force: true })
  }
}

const reviewArgs = (file: string) => ["a/b#1", "--commit", sha, "--file", file]
const run = (comments: ReadonlyArray<unknown>, mode = "ok", args: ReadonlyArray<string> = []) =>
  withGh(comments, mode, (file) => inProcess(review([...reviewArgs(file), ...args])))

/** The command as `bun run pr:review` and `pr:reply` start it: a process of its own. */
const script = async (name: string, args: ReadonlyArray<string>): Promise<Ended> => {
  const ran = Bun.spawn([process.execPath, `${import.meta.dir}/../src/${name}`, ...args], {
    env: process.env,
    stdout: "pipe",
    stderr: "pipe"
  })
  const [code, out, err] = await Promise.all([
    ran.exited,
    new Response(ran.stdout).text(),
    new Response(ran.stderr).text()
  ])
  return { code, out: out.trim(), err }
}

test("the scripts print the url and exit 0, or say why not and exit 1", async () => {
  const replied = await withGh([], "ok", () => script("pr-reply.ts", ["a/b#1", "hello"]))
  const refused = await withGh([], "ok", (file) => script("pr-review.ts", reviewArgs(file)))
  expect(replied).toMatchObject({ code: 0, out: url, err: "" })
  expect(refused).toMatchObject({ code: 1, out: "", calls: "" })
  expect(refused.err).not.toBe("")
}, 30_000)

test("one pinned COMMENT with added and context lines across hunks", async () => {
  const comments = [comment, { ...comment, line: 4 }, { ...comment, line: 21 }]
  const result = await run(comments, "ok", ["--body=- item  "])
  expect(result.err).toBe("")
  expect(result.out).toBe(url)
  expect(result.calls.match(/POST/g)).toHaveLength(1)
  expect(result.payload).toBe(
    JSON.stringify({
      commit_id: sha,
      event: "COMMENT",
      body: "- item  " + footer,
      comments: comments.map((c) => ({ ...c, body: c.body + footer }))
    })
  )
})
test("reports every unverifiable line and sends nothing", async () => {
  const result = await run([
    comment,
    { ...comment, line: 6 },
    { ...comment, path: "binary" },
    { ...comment, path: "missing" }
  ])
  expect(result.code).toBe(1)
  for (const label of ["a file:6", "binary:5", "missing:5"]) expect(result.err).toContain(label)
  expect(result.calls).not.toContain("POST")
})
test("rejects invalid input before gh", async () => {
  for (const input of [
    [],
    [{ ...comment, side: "LEFT" }],
    [{ ...comment, event: "APPROVE" }],
    [{ ...comment, body: " " }]
  ]) {
    const result = await run(input)
    expect(result.code).toBe(1)
    expect(result.calls).toBe("")
  }
})
test("refuses a head change during pagination", async () => {
  const result = await run([comment], "moved")
  expect(result.err).toContain("Expected head")
  expect(result.calls).not.toContain("POST")
})
test("missing summary uses attribution and uncertain outcomes never retry", async () => {
  for (const mode of ["lost", "malformed", "mismatch"]) {
    const result = await run([comment], mode)
    expect(result.code).toBe(1)
    expect(result.err).toContain("outcome uncertain")
    expect(result.calls.match(/POST/g)).toHaveLength(1)
    expect(result.payload).toContain(JSON.stringify(footer))
  }
})

test("one invalid location blocks the batch for truncated patches, deletion-only hunks and old rename paths", async () => {
  for (const path of ["short", "deleted", "old"]) {
    const result = await run([comment, { ...comment, path }])
    expect(result.code).toBe(1)
    expect(result.err).toContain(`[1] ${path}:5`)
    expect(result.calls).not.toContain("POST")
  }
})

test("invalid UTF-8 never reaches gh", async () => {
  const result = await run([comment], "bytes")
  expect(result.err).toContain("Expected UTF-8")
  expect(result.calls).toBe("")
})
test("base changed between reads", async () => {
  const result = await run([comment], "base")
  expect(result.err).toContain("PR base changed")
  expect(result.calls).not.toContain("POST")
})
test("reply still trims and attributes both conversation and inline replies", async () => {
  for (const inline of [false, true]) {
    const result = await withGh([], "ok", () =>
      inProcess(reply(["a/b#1", " hello ", ...(inline ? ["--inline", "2"] : [])]))
    )
    expect(result.out).toBe(url)
    const endpoint = inline ? "pulls/1/comments/2/replies" : "issues/1/comments"
    expect(result.calls).toBe(`api --method POST repos/a/b/${endpoint} -f body=hello${footer}\n`)
  }
})
