/**
 * The launch path end to end, on real agents: `bun run e2e:launch <checkout>` (or E2E_CHECKOUT=<checkout>).
 *
 * It runs the tested checkout's launch.sh, Board app, state commands and hooks, never this one's: the same suite runs
 * against main and against a PR's worktree. Claude agents run Haiku; the Codex agent its configured model at low
 * effort. The Board is the run's own (a throwaway `board serve`), the Rex sessions, the state and the folder too, and a
 * run leaves none of them (checked during teardown). In a command sandbox the Rex server is a child of the suite.
 *
 * Settings (env): E2E_CHECKOUT, E2E_LIVE_STATE (~/.local/state, which the migration cases copy), E2E_TMPDIR (where
 * the run's folder goes), E2E_REPORT (a markdown report written there), E2E_CASES (which sets run, comma separated:
 * launch, watcher, owner, migrate, restart; all by default). Exit 0 when every check passed.
 */
import * as Crypto from "node:crypto"
import * as Path from "node:path"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Array, Clock, ConfigProvider, Console, Effect, FileSystem, Layer, Option, Ref, Result, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { Board } from "./Board.ts"
import * as Cases from "./Cases.ts"
import * as Env from "./Env.ts"
import { Mismatch, Undecodable } from "./Errors.ts"
import * as LeadCases from "./LeadCases.ts"
import { Mcp } from "./Mcp.ts"
import * as MigrateCases from "./MigrateCases.ts"
import * as OwnerCases from "./OwnerCases.ts"
import * as Proc from "./Proc.ts"
import * as Report from "./Report.ts"
import * as RestartCases from "./RestartCases.ts"
import { Rex } from "./Rex.ts"
import { runOk } from "./Run.ts"
import * as WatchCases from "./WatchCases.ts"
import { labelOf, Root, rootOf, Settings, World } from "./World.ts"

/** The sets of cases a run can take (E2E_CASES): each runs beside the others. */
const CaseName = Schema.Literals(["launch", "watcher", "owner", "migrate", "restart"])
type CaseName = typeof CaseName.Type
const suites = {
  launch: Effect.all([Cases.all, LeadCases.all], { concurrency: "unbounded", discard: true }),
  watcher: Cases.caseOf("watcher", WatchCases.all),
  owner: Cases.caseOf("the director's actions", OwnerCases.all),
  migrate: Cases.caseOf("state migrations", MigrateCases.all),
  restart: RestartCases.restart
} satisfies Record<CaseName, unknown>

/** E2E_CASES's names, each once. */
const casesOf = (names: string) =>
  Schema.decodeUnknownEffect(Schema.Array(CaseName))(
    Array.filter(
      Array.map(names.split(","), (name) => name.trim()),
      (name) => name !== ""
    )
  ).pipe(
    Effect.map(Array.dedupe),
    Effect.mapError((error) => new Undecodable({ what: "E2E_CASES", issue: error.message }))
  )

/** What the tested checkout is: its commit and branch. */
const describe = (checkout: string) =>
  runOk("git", ["-C", checkout, "log", "-1", "--format=%h %s (%D)"], { env: Env.base() }).pipe(
    Effect.map((line) => line.trim()),
    Effect.orElseSucceed(() => "(not a git checkout)")
  )

/** A part that cannot be checked is said as such, and counts as left. */
const part = <E extends { readonly message: string }, R>(
  what: string,
  found: Effect.Effect<ReadonlyArray<string>, E, R>
) => Effect.catch(found, (error) => Effect.succeed([`(could not check ${what}: ${error.message})`]))

/** Check after the case scopes close and before the run's Rex server stops. */
const sessionsLeft = (run: string) =>
  Effect.gen(function* () {
    const rex = yield* Rex
    return yield* part(
      "the Rex sessions",
      Effect.map(rex.labels, (labels) =>
        Array.map(
          Array.filter(labels, (label) => label.startsWith(labelOf(run))),
          (label) => `Rex session ${label}`
        )
      )
    )
  })

/** What a run must not leave on disk or in the process table after the run's scope closes. */
const leftovers = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const parts = yield* Effect.all([
      part(
        "the folder",
        Effect.map(fs.exists(root), (there) => (there ? [`folder ${root}`] : []))
      ),
      part(
        "the processes",
        Effect.map(Effect.all([Proc.startedUnder(root), Proc.mentioning(root)]), ([started, mentioning]) =>
          Array.map(Array.dedupe([...started, ...mentioning]), (pid) => `process ${pid}`)
        )
      )
    ])
    return Array.flatten(parts)
  })

const program = Effect.gen(function* () {
  const settings = yield* Settings
  const checkout = Path.resolve(settings.checkout)
  const run = Crypto.randomBytes(3).toString("hex")
  const root = rootOf(settings, run)
  const started = yield* Clock.currentTimeMillis
  const commit = yield* describe(checkout)
  yield* Console.log(`e2e launch run ${run}: ${checkout} at ${commit}; folder ${root}`)

  const world = World.layer(settings, run).pipe(Layer.provideMerge(Board.layer(checkout, Path.join(root, "board"))))
  const services = Layer.mergeAll(Report.Recorder.layer, Mcp.layer).pipe(Layer.provideMerge(world))
  // Close the cases and their services first, check the sessions, then stop Rex and remove the run's folder.
  const sessions = yield* Ref.make<ReadonlyArray<string>>([])
  const cases = Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(services)
      return yield* Effect.gen(function* () {
        const { app } = yield* World
        const rec = yield* Report.Recorder
        yield* Console.log(`shadow app ${app.endpoint} behind the tap ${app.url}`)
        const chosen = yield* casesOf(settings.cases)
        yield* Effect.all(
          Array.map(chosen, (name) => suites[name]),
          { concurrency: "unbounded", discard: true }
        )
        return yield* rec.all
      }).pipe(Effect.provideContext(context))
    })
  )
  const outcome = yield* Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(Rex.layer(root, checkout).pipe(Layer.provide(Root(root))))
      return yield* cases.pipe(
        Effect.ensuring(Effect.flatMap(sessionsLeft(run), (left) => Ref.set(sessions, left))),
        Effect.provideContext(context)
      )
    })
  ).pipe(Effect.result)

  const filesAndProcesses = yield* leftovers(root)
  const openSessions = yield* Ref.get(sessions)
  const left = [...openSessions, ...filesAndProcesses]
  const minutes = ((yield* Clock.currentTimeMillis) - started) / 60_000
  const teardown =
    (left.length === 0 ? "Teardown: no session, process or folder left." : `Left behind: ${left.join(", ")}.`) +
    ` ${minutes.toFixed(1)} minutes.`

  return yield* Result.match(outcome, {
    onFailure: (error) =>
      Effect.andThen(
        Console.error(`The run could not start: ${error.message}\n${teardown}`),
        Effect.fail(new Mismatch({ message: "the run could not start" }))
      ),
    onSuccess: (checks) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* Console.log(["", ...Report.lines(checks), "", teardown].join("\n"))
        const now = new Date(yield* Clock.currentTimeMillis).toISOString()
        yield* Effect.forEach(Option.toArray(settings.report), (file) =>
          fs.writeFileString(
            file,
            Report.markdown(
              [
                `# e2e launch: ${Path.basename(checkout)}`,
                "",
                `Checkout \`${checkout}\` at \`${commit}\`. Run \`${run}\`, ${now}.`,
                "",
                teardown
              ],
              checks
            )
          )
        )
        if (Report.failed(checks) || left.length > 0)
          return yield* new Mismatch({ message: "checks failed or the run left something behind" })
      })
  })
})

/** E2E_CHECKOUT, or the first argument. */
const config = ConfigProvider.fromEnv({
  env: { ...process.env, ...(process.argv[2] === undefined ? {} : { E2E_CHECKOUT: process.argv[2] }) }
})

program.pipe(
  Effect.provide(
    Layer.mergeAll(FetchHttpClient.layer, ConfigProvider.layer(config)).pipe(Layer.provideMerge(BunServices.layer))
  ),
  BunRuntime.runMain
)
