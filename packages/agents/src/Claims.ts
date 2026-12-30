/**
 * A worker's writes that need its claim, made through the board CLI as the worker's profile. A claim's token is the
 * CLI's to keep (a file per board, task and profile under its config directory): a claim taken here is the one the
 * watcher renews (apps/cli Leases.ts, the same CLI) and the one `board tasks block` in the worker's pane finds.
 */
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import * as Path from "node:path"
import { Domain } from "@orchestration/core"
import { board as makeBoardClient } from "@vercel/board"
import { Config, Context, Effect, FileSystem, Layer, Option, Schema, String as Str } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { bun, checkout } from "./Checkout.ts"
import { run } from "./Run.ts"

/** The board CLI this checkout installs, which Bun runs: `@vercel/board`'s `dist/cli.mjs`. */
export const BOARD_CLI = Path.join(checkout, "apps/cli/node_modules/@vercel/board/dist/cli.mjs")

/** The board CLI a claim's writes and the watcher's renew run: `BOARD_CLI`, else this checkout's. */
export const boardCli = Config.NonEmptyString("BOARD_CLI").pipe(Config.withDefault(BOARD_CLI))

/** The CLI's refusal, its `--json` failure document: why (the Board's code) and its sentence. */
export class ClaimError extends Schema.TaggedError<ClaimError>()("ClaimError", {
  reason: Schema.String,
  message: Schema.String
}) {}

const Failure = Schema.fromJsonString(Schema.Struct({ reason: Schema.String, message: Schema.String }))
const Claimed = Schema.fromJsonString(Schema.Struct({ claim: Schema.Struct({ epoch: Schema.Finite }) }))

export class Claims extends Context.Service<
  Claims,
  {
    /** Claims the task; its epoch, the round. */
    claim(task: string): Effect.Effect<number, ClaimError>
    /** Holds the claimed task for a person, `hold` written as its block (`Domain.blockOf`); the claim ends. */
    block(task: string, hold: Domain.PurposeHold): Effect.Effect<void, ClaimError>
    fail(task: string, reason: string): Effect.Effect<void, ClaimError>
    release(task: string): Effect.Effect<void, ClaimError>
  }
>()("@orchestration/agents/Claims") {
  /** `cli` (by this Bun) as `profile`, on the Board at `board`. */
  static readonly make = (
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
    cli: string,
    profile: string,
    board: Option.Option<string>
  ): Claims["Service"] => {
    const boardEnv = Option.match(board, { onNone: () => ({}), onSome: (BOARD_URL) => ({ BOARD_URL }) })
    const tasks = (...args: ReadonlyArray<string>) =>
      run(spawner, bun, [cli, "tasks", ...args, "--as", profile, "--json"], {
        limit: "30 seconds",
        extendEnv: true,
        // `--as` names the profile; the service's own environment names none to it.
        env: { BOARD_PROFILE: undefined, ...boardEnv }
      }).pipe(
        Effect.catch((cause) => Effect.succeed({ code: -1, out: "", err: String(cause) })),
        Effect.flatMap(({ code, out, err }) =>
          code === 0
            ? Effect.succeed(out)
            : Schema.decodeEffect(Failure)(err.trim()).pipe(
                Effect.orElseSucceed(() => ({ reason: "unknown", message: err.trim() || `board exited ${code}` })),
                Effect.flatMap((failure) => Effect.fail(new ClaimError(failure)))
              )
        )
      )
    return Claims.of({
      claim: (task) =>
        tasks("claim", task).pipe(
          Effect.flatMap((out) =>
            Schema.decodeEffect(Claimed)(out).pipe(
              Effect.mapError((cause) => new ClaimError({ reason: "unknown", message: cause.message }))
            )
          ),
          Effect.map(({ claim }) => claim.epoch)
        ),
      block: (task, hold) => {
        const { kind, reason } = Domain.blockOf(hold)
        return Effect.asVoid(tasks("block", task, reason, "--kind", kind))
      },
      fail: (task, reason) => Effect.asVoid(tasks("fail", task, reason)),
      release: (task) => Effect.asVoid(tasks("release", task))
    })
  }
}

/** What the Board checks on a claim's writes. */
export const HeldClaim = Schema.Struct({ epoch: Schema.Int, token: Schema.NonEmptyString })
export type HeldClaim = typeof HeldClaim.Type

const claimBoardUrl = (url: string): string => (Str.endsWith(url, "/") ? claimBoardUrl(url.slice(0, -1)) : url)

const savedClaim = Schema.decodeUnknownOption(Schema.fromJsonString(HeldClaim))

/** A local worker claim, as used by completion and deliberate pane close. */
export class ReleaseClaim extends Context.Service<
  ReleaseClaim,
  {
    /** The claim the board CLI saved; its file's name and shape are the pinned CLI's. */
    saved(key: { task: string; profile: string }): Effect.Effect<Option.Option<HeldClaim>>
    release(key: { board: string; task: string; profile: string }): Effect.Effect<void, ClaimError>
  }
>()("@orchestration/agents/ReleaseClaim") {
  static readonly layer = (cli: string, configured: Option.Option<string> = Option.none()) =>
    Layer.effect(
      ReleaseClaim,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const fs = yield* FileSystem.FileSystem
        const fromEnv = yield* Config.option(Config.String("BOARD_URL"))
        const configHome = yield* Config.option(Config.String("XDG_CONFIG_HOME"))
        const config = Option.getOrElse(Option.filter(configHome, Str.isNonEmpty), () =>
          Path.join(homedir(), ".config")
        )
        const url = Option.orElse(configured, () => Option.filter(fromEnv, Str.isNonEmpty))
        const board = Option.match(url, {
          onSome: Effect.succeed,
          onNone: () =>
            Effect.tryPromise({
              try: async () => (await makeBoardClient().discovery()).url,
              catch: () => new ClaimError({ reason: "unknown_board", message: "cannot resolve the lead's Board URL" })
            })
        }).pipe(Effect.map(claimBoardUrl))
        return ReleaseClaim.of({
          saved: ({ task, profile }) =>
            board.pipe(
              Effect.flatMap((url) => {
                const name = createHash("sha256")
                  .update(JSON.stringify([url, task, profile]))
                  .digest("hex")
                  .slice(0, 32)
                return fs.readFileString(Path.join(config, "board", "claims", `${name}.json`))
              }),
              Effect.map(savedClaim),
              Effect.orElseSucceed(Option.none)
            ),
          release: ({ board, task, profile }) => Claims.make(spawner, cli, profile, Option.some(board)).release(task)
        })
      })
    )
}
