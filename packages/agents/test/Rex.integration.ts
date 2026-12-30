/**
 * The live Rex service against a stand-in `rex` on PATH: a Rex failure told apart from a pane that is gone, and Rex's
 * answers decoded.
 */
import { afterEach, describe, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { RexSessionId } from "@orchestration/core/Ids"
import { Effect, Layer, Logger, Option, Predicate, Schema, Stream } from "effect"
import { tempDir } from "../../core/test/LocalBoard.ts"
import { processOf, Rex, type RexError, statusRecordsOf } from "../src/Rex.ts"
import rules from "./fixtures/rex-config-check-resume-rules.json"
import { rexStandIn } from "./RexStandIn.ts"

const dirs: Array<string> = []
afterEach(() => {
  for (const dir of dirs.splice(0)) Fs.rmSync(dir, { recursive: true, force: true })
})

describe("Rex.layer", () => {
  const call = (script: string) => {
    const dir = tempDir("rex-")
    dirs.push(dir)
    Fs.writeFileSync(Path.join(dir, "rex"), `#!/bin/bash\n${script}\n`, { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${dir}:${path}`
    return Effect.gen(function* () {
      const rex = yield* Rex
      return yield* rex.call("block:1", "process")
    }).pipe(
      Effect.provide(Rex.layer.pipe(Layer.provide(BunServices.layer))),
      Effect.match({
        onSuccess: (answer) => ({ answer }),
        onFailure: (error) => ({ reason: error.reason._tag, message: error.message })
      }),
      Effect.ensuring(Effect.sync(() => (process.env.PATH = path))),
      Effect.runPromise
    )
  }

  test("tells a pane Rex no longer knows from a Rex that did not say", async () => {
    expect(await call(`echo '{"child":{"pid":1}}'`)).toEqual({ answer: '{"child":{"pid":1}}' })
    expect(await call(`echo 'Error: block target "block:1" not found' >&2; exit 3`)).toEqual({
      reason: "NotFound",
      message: 'Error: block target "block:1" not found'
    })
    expect(await call(`echo 'Error: no Rex server is running' >&2; exit 4`)).toEqual({
      reason: "Unavailable",
      message: "Error: no Rex server is running"
    })
    // Exit 3 alone: Rex's words are not read.
    expect(await call(`echo 'Error: session "block:1" gone' >&2; exit 3`)).toMatchObject({ reason: "NotFound" })
    expect(await call(`echo 'Error: block has no method "process"' >&2; exit 1`)).toMatchObject({
      reason: "Unavailable"
    })
  })

  test("events: each line decoded as the watcher reads it; one that does not decode said once for its kind", async () => {
    const dir = tempDir("rex-")
    dirs.push(dir)
    const session = (event: unknown) => JSON.stringify({ type: "session_event", payload: { event } })
    const block = (block_id: string, name: string, payload: unknown) =>
      session({ type: "block_event", payload: { block_id, name, payload } })
    const status = (record: unknown, id = "") =>
      block("block:1", "program_status_changed", { id, record, reason: "report" })
    const lines = [
      status({ state: "working", app: "claude-code", owner: { pid: 1 } }),
      JSON.stringify({ type: "client_joined", payload: { client: { client_id: "client:1" } } }),
      status({ state: 3 }),
      status({ msg: "no state" }, "bq1"),
      "not json",
      block("block:1", "child_exited", { exit_code: 0 }),
      session({ type: "block_closed", payload: { block_id: "block:2" } }),
      block("block:3", "child_exited", null)
    ]
    Fs.writeFileSync(Path.join(dir, "lines"), `${lines.join("\n")}\n`)
    Fs.writeFileSync(Path.join(dir, "rex"), `#!/bin/bash\ncat ${JSON.stringify(Path.join(dir, "lines"))}\n`, {
      mode: 0o755
    })
    const path = process.env.PATH
    process.env.PATH = `${dir}:${path}`
    const logs: Array<string> = []
    const [events, ended] = await Effect.gen(function* () {
      const rex = yield* Rex
      const events: Array<unknown> = []
      const ended = yield* rex.events.pipe(
        Stream.runForEach((event) => Effect.sync(() => events.push(event))),
        Effect.flip
      )
      return [events, ended.message] as const
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Rex.layer.pipe(Layer.provide(BunServices.layer)),
          Logger.layer([Logger.make(({ message }) => logs.push(String(message)))])
        )
      ),
      Effect.ensuring(Effect.sync(() => (process.env.PATH = path))),
      Effect.runPromise
    )
    expect(events).toEqual([
      {
        _tag: "StatusChanged",
        block: "block:1",
        id: "",
        record: { state: "working", app: "claude-code" }
      },
      { _tag: "Other", kind: "client_joined" },
      { _tag: "Ended", block: "block:1", kind: "child_exited", exit: { exit_code: 0 } },
      { _tag: "Ended", block: "block:2", kind: "block_closed", exit: undefined },
      { _tag: "Ended", block: "block:3", kind: "child_exited", exit: undefined }
    ])
    expect(ended).toBe("rex events ended")
    expect(logs).toHaveLength(2)
    // The status line's own issue, not every other kind's the union tried.
    expect(logs[0]).toStartWith(
      'rex events program_status_changed: Expected string at ["payload","event","payload","payload","record","state"]; answer '
    )
    expect(logs[0]).toEndWith("; lines of this kind are left out")
    expect(logs[1]).toStartWith("rex events unreadable: ")
  })

  test("no output is the empty answer", async () => {
    expect(await call("exit 0")).toEqual({ answer: "{}" })
  })
})

describe("Rex.layerWith: a launch's calls", () => {
  test("opens and labels a tab in one call, resolving the current session if none is given", async () => {
    const dir = tempDir("rex-")
    dirs.push(dir)
    const log = Path.join(dir, "log")
    const rexBin = Path.join(dir, "rex")
    const session = RexSessionId.make("session:01a21745-0000-7000-8000-000000000001")
    Fs.writeFileSync(
      rexBin,
      `#!/bin/bash
printf '%s\n' "$*" >> ${JSON.stringify(log)}
case "$2 $3" in
  "api call") echo '{"block_ids":["block:new"],"window_id":"window:1","revision":2}' ;;
  "session inspect") echo '{"session_id":"${session}"}' ;;
  "block inspect") echo '{"session_id":"${session}","block":{"block_id":"block:new"}}' ;;
esac
`,
      { mode: 0o755 }
    )
    const run = <A>(use: (rex: Rex["Service"]) => Effect.Effect<A, RexError>) =>
      Effect.flatMap(Rex, use).pipe(
        Effect.provide(
          Rex.layerWith({ command: rexBin, args: ["--x"], autostart: true }).pipe(Layer.provide(BunServices.layer))
        ),
        Effect.match({ onSuccess: (answer) => ({ answer }), onFailure: (error) => ({ reason: error.reason._tag }) }),
        Effect.runPromise
      )
    const window = {
      title: "A tab",
      cwd: "/w",
      argv: ["env", "BOARD_PROFILE=a-worker", "bash", "-c", "x y"],
      newSession: Option.none()
    }
    for (const target of [Option.some(session), Option.none()]) {
      expect(await run((rex) => rex.open({ ...window, session: target }))).toEqual({
        answer: { pane: "block:new", session }
      })
    }
    expect(await run((rex) => rex.sessionOf("block:new"))).toEqual({ answer: session })
    expect(await run((rex) => rex.close("block:new"))).toEqual({ answer: undefined })
    const request = JSON.stringify({
      session_id: session,
      window_label: "A tab",
      focus: false,
      layout: {
        block: {
          flavor: "com.superlogical.terminal.shell",
          label: "A tab",
          options: {
            cwd: "/w",
            command: window.argv,
            exit: { on_completion: false }
          }
        }
      }
    })
    expect(Fs.readFileSync(log, "utf8").trimEnd().split("\n")).toEqual([
      `--x api call session.new_window ${request}`,
      "--x session inspect --json",
      `--x api call session.new_window ${request}`,
      "--x block inspect --json -s block:new block:new",
      "--x block close -s block:new block:new"
    ])
    // Given an environment, rex runs with it and nothing else of this process's.
    Fs.writeFileSync(rexBin, `#!/bin/bash\necho "{\\"session_id\\":\\"\${OWNER_LOGIN:-none}\\"}"\n`, { mode: 0o755 })
    process.env.OWNER_LOGIN = "owner@example.com"
    const withEnv = await Effect.flatMap(Rex, (rex) => rex.sessionOf("block:new")).pipe(
      Effect.provide(
        Rex.layerWith({ command: rexBin, args: [], autostart: true, env: { PATH: process.env.PATH } }).pipe(
          Layer.provide(BunServices.layer)
        )
      ),
      Effect.runPromise
    )
    expect([await run((rex) => rex.sessionOf("block:new")), withEnv]).toEqual([
      { answer: RexSessionId.make("owner@example.com") },
      RexSessionId.make("none")
    ])
    delete process.env.OWNER_LOGIN
    // An answer of another shape is Rex's, unrecognised.
    Fs.writeFileSync(rexBin, "#!/bin/bash\necho '{}'\n", { mode: 0o755 })
    expect(await run((rex) => rex.sessionOf("block:new"))).toEqual({ reason: "Unrecognised" })
    expect(await run((rex) => rex.open({ ...window, session: Option.some(session) }))).toEqual({
      reason: "Unrecognised"
    })
    Fs.writeFileSync(rexBin, `#!/bin/bash\necho '{"window_id":"window:1","block_ids":[null]}'\n`, { mode: 0o755 })
    const missingPane = await Effect.flip(
      Effect.flatMap(Rex, (rex) => rex.open({ ...window, session: Option.some(session) }))
    ).pipe(
      Effect.provide(
        Rex.layerWith({ command: rexBin, args: [], autostart: true }).pipe(Layer.provide(BunServices.layer))
      ),
      Effect.runPromise
    )
    expect(missingPane.message).toContain("window:1")
  })
})

describe("Rex.layerWith: configFile", () => {
  test("the init.lua Rex reads, as config check gives it", async () => {
    const dir = tempDir("rex-")
    dirs.push(dir)
    const log = Path.join(dir, "log")
    const rexBin = Path.join(dir, "rex")
    const answer = (json: string) =>
      Fs.writeFileSync(
        rexBin,
        `#!/bin/bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\ncat <<'EOF'\n${json}\nEOF\n`,
        {
          mode: 0o755
        }
      )
    const run = Effect.flatMap(Rex, (rex) => rex.configFile).pipe(
      Effect.provide(
        Rex.layerWith({ command: rexBin, args: ["--x"], autostart: false }).pipe(Layer.provide(BunServices.layer))
      ),
      Effect.match({ onSuccess: (file) => ({ file }), onFailure: (error) => ({ reason: error.reason._tag }) })
    )
    answer(JSON.stringify(rules))
    expect(await Effect.runPromise(run)).toEqual({ file: rules.path })
    expect(Fs.readFileSync(log, "utf8").trimEnd().split("\n")[0]).toBe("--x config check --json")
    answer('{"path": 4}')
    expect(await Effect.runPromise(run)).toEqual({ reason: "Unrecognised" })
  })
})

describe("processOf and statusRecordsOf", () => {
  /** A Rex that answers this text, or this value as JSON. */
  const rexAnswering = (answer: unknown) =>
    rexStandIn({
      events: Stream.never,
      call: () => Effect.succeed(Predicate.isString(answer) ? answer : JSON.stringify(answer))
    })
  const read = <A>(effect: Effect.Effect<A, RexError>) =>
    effect.pipe(
      Effect.match({ onSuccess: (value) => ({ value }), onFailure: (error) => ({ reason: error.reason._tag }) }),
      Effect.runPromise
    )

  test("a running program, none, and an answer of another shape", async () => {
    const process = async (answer: unknown) => read(processOf(rexAnswering(answer), "block:1"))
    expect(await process({ last_exit: null, child: { pid: 7, name: "claude" } })).toEqual({
      value: { state: "alive", pid: 7 }
    })
    expect(await process({ child: { name: "claude" } })).toEqual({
      value: { state: "alive", pid: undefined }
    })
    // A child with a last exit has exited; its pid is still the one Codex keeps its session open in.
    expect(await process({ last_exit: { exit_code: 0 } })).toEqual({
      value: { state: "stopped", pid: undefined }
    })
    expect(await process({ child: { pid: 7 }, last_exit: { code: 0 } })).toEqual({
      value: { state: "unknown", pid: 7 }
    })
    for (const none of [{}, { child: null }, null])
      expect(await process(none)).toEqual({ value: { state: "unknown", pid: undefined } })
    for (const last_exit of [{ exit_code: "1" }, {}, "bad", 0]) {
      expect(await process({ child: { pid: 7 }, last_exit })).toEqual({ value: { state: "unknown", pid: 7 } })
    }
    // Recorded around a Rex restart: a pane Rex left at its shell, and one whose program it started again from there.
    const shell = { pid: 7, name: "fish", argv0: "-fish" }
    const agent = { pid: 8, name: "codex", argv0: "/usr/local/bin/codex" }
    expect(await process({ last_exit: null, child: shell, foreground: shell })).toEqual({
      value: { state: "shell", pid: 7 }
    })
    for (const foreground of [agent, null])
      expect(await process({ last_exit: null, child: shell, foreground })).toEqual({
        value: { state: "alive", pid: 7 }
      })
    expect(await process({ last_exit: null, child: agent, foreground: agent })).toEqual({
      value: { state: "alive", pid: 8 }
    })
    // The parts only a shell is told by do not cost the rest its answer.
    expect(await process({ last_exit: null, child: { pid: 7, argv0: null }, foreground: "fish" })).toEqual({
      value: { state: "alive", pid: 7 }
    })
    // Text that is not JSON, or JSON of another shape.
    for (const odd of ['{"child":', "[]", '"x"', { child: "claude" }])
      expect(await process(odd)).toEqual({ reason: "Unrecognised" })
  })

  test("what Rex said that does not decode keeps Schema's issue as the cause", async () => {
    const failed = await processOf(rexAnswering({ child: "claude" }), "block:1").pipe(Effect.flip, Effect.runPromise)
    expect(failed.reason._tag).toBe("Unrecognised")
    expect(Schema.isSchemaError(failed.reason.cause)).toBe(true)
    expect(failed.message).toBe('rex process: Expected object | null at ["child"]; answer "{\\"child\\":\\"claude\\"}"')
  })

  test("status records, none, and an answer of another shape", async () => {
    expect(await read(statusRecordsOf(rexAnswering({ records: [{ state: "done" }] }), "b"))).toEqual({
      value: [{ state: "done" }]
    })
    for (const none of [{}, null]) expect(await read(statusRecordsOf(rexAnswering(none), "b"))).toEqual({ value: [] })
    // Null is a field left out.
    expect(
      await read(statusRecordsOf(rexAnswering({ records: [{ id: null, state: "done", msg: null }] }), "b"))
    ).toEqual({
      value: [{ id: undefined, state: "done", msg: undefined }]
    })
    // One record that does not fit makes the whole answer Rex not saying: none is dropped.
    for (const bad of [
      { state: "done", msg: 3 },
      { id: "1", app: "claude-code" }
    ]) {
      const records = [bad, { id: "2", state: "working", app: "codex" }]
      expect(await read(statusRecordsOf(rexAnswering({ records }), "b"))).toEqual({ reason: "Unrecognised" })
    }
    for (const odd of [[], { records: "none" }])
      expect(await read(statusRecordsOf(rexAnswering(odd), "b"))).toEqual({ reason: "Unrecognised" })
  })
})

describe("Rex.layer's link to a pane's tab", () => {
  const session = "session:00000000-0000-4000-8000-000000000001"
  const window = "window:00000000-0000-4000-8000-000000000002"
  const answer = (tab: { readonly session: string; readonly window: string }) =>
    `echo '${JSON.stringify({ session_id: tab.session, block: { window_id: tab.window } })}'`
  const linkWith = (body: string) => {
    const dir = tempDir("rex-")
    dirs.push(dir)
    const rexBin = Path.join(dir, "rex")
    Fs.writeFileSync(rexBin, `#!/bin/bash\n${body}\n`, { mode: 0o755 })
    return Effect.flatMap(Rex, (rex) => rex.linkOf("block:a")).pipe(
      Effect.provide(
        Rex.layerWith({ command: rexBin, args: [], autostart: false }).pipe(Layer.provide(BunServices.layer))
      ),
      Effect.match({ onSuccess: (link) => ({ link }), onFailure: (error) => ({ reason: error.reason._tag }) }),
      Effect.runPromise
    )
  }

  test("a live pane's session and window, a gone pane, and Rex not answering in 2 seconds", async () => {
    expect(await linkWith(answer({ session, window }))).toEqual({
      link: "rex://session/session:00000000-0000-4000-8000-000000000001?window_id=window:00000000-0000-4000-8000-000000000002"
    })
    expect(await linkWith("exit 3")).toEqual({ reason: "NotFound" })
    const started = performance.now()
    expect(await linkWith("exec sleep 30")).toEqual({ reason: "Unavailable" })
    expect(performance.now() - started).toBeLessThan(5000)
  })

  test("an ID with anything but a UUID is no link", async () => {
    expect(await linkWith(answer({ session, window: `${window}&x=1` }))).toEqual({ reason: "Unrecognised" })
    expect(await linkWith(answer({ session: "session:../settings", window }))).toEqual({ reason: "Unrecognised" })
  })
})
