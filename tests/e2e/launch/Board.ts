/**
 * The run's own Board: a throwaway local Board (`board serve` on a free port, the way `packages/core/test/LocalBoard.ts`
 * starts one), started with the tested checkout's `scripts/board` and given its block schemas, until the scope
 * closes. A real Board, and none the live watcher or app reads. The suite posts its tasks on it as the Board's owner.
 */
import * as Path from "node:path"
import { type Block, type Message, Thread } from "@orchestration/core/Domain"
import { Array, Context, Deferred, Effect, Layer, Option, Ref, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import * as Env from "./Env.ts"
import { type E2eError, TimedOut, Unavailable, undecodable } from "./Errors.ts"
import { runOk } from "./Run.ts"

const Created = Schema.Struct({ task: Schema.Struct({ id: Schema.String }) })
const Posted = Schema.Struct({ message: Schema.Struct({ id: Schema.String }) })

/** A profile's own writes on a task. */
export interface Steps {
  /** Holds the task: `kind` none is the Board's plain hold. */
  readonly block: (id: string, reason: string, kind: Option.Option<string>) => Effect.Effect<void, E2eError>
  readonly unblock: (id: string) => Effect.Effect<void, E2eError>
  readonly claim: (id: string) => Effect.Effect<void, E2eError>
  /** Gives a held task back: ready again. */
  readonly release: (id: string) => Effect.Effect<void, E2eError>
  /** A reply: its ID. */
  readonly reply: (id: string, text: string) => Effect.Effect<string, E2eError>
  /** Sets labels on the task. */
  readonly label: (id: string, set: Readonly<Record<string, string>>) => Effect.Effect<void, E2eError>
}

/** The url in `board serve`'s "serving a local board at <url> as ..." line. */
const servedAt = (line: string) =>
  line.startsWith("serving a local board at ") ? Option.fromUndefinedOr(line.split(" ")[5]) : Option.none()

export class Board extends Context.Service<
  Board,
  {
    /** The Board's API url: every tested command's BOARD_URL. */
    readonly url: string
    /** A new task in `channel` with these labels, posted as the Board's owner: its ID. */
    readonly create: (
      text: string,
      labels: Readonly<Record<string, string>>,
      channel: string
    ) => Effect.Effect<string, E2eError>
    /** A reply on a task, posted as the Board's owner: its ID. */
    readonly post: (id: string, text: string) => Effect.Effect<string, E2eError>
    /** A task's whole thread. */
    readonly read: (id: string) => Effect.Effect<Thread, E2eError>
    /** The steps `profile` takes by hand, as a lead or a worker does them with the board CLI. */
    readonly as: (profile: string) => Steps
  }
>()("e2e/Board") {
  /** `board serve` from `checkout` on a free port, its files in `dir`, with `checkout`'s block schemas. */
  static readonly layer = (checkout: string, dir: string) =>
    Layer.effect(
      Board,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const cli = Path.join(checkout, "scripts", "board")
        const served = yield* Deferred.make<string>()
        const errors = yield* Ref.make("")
        const server = yield* spawner
          .spawn(
            ChildProcess.make(cli, ["serve", "--port", "0", "--dir", dir, "--no-inspect", "--no-open"], {
              env: Env.base(),
              stdin: "ignore",
              forceKillAfter: "3 seconds"
            })
          )
          .pipe(Effect.mapError((error) => new Unavailable({ what: "board serve", cause: error.message })))
        // Both streams are read to their end, so a full pipe never blocks the Board; the url once it says it.
        yield* server.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((line) =>
            Option.match(servedAt(line), {
              onNone: () => Effect.void,
              onSome: (url) => Effect.asVoid(Deferred.succeed(served, url))
            })
          ),
          Effect.ignore,
          Effect.forkScoped
        )
        yield* server.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach((text) => Ref.update(errors, (all) => (all + text).slice(-4096))),
          Effect.ignore,
          Effect.forkScoped
        )
        const exited = server.exitCode.pipe(
          Effect.ignore,
          Effect.andThen(Ref.get(errors)),
          Effect.flatMap((said) =>
            Effect.fail(new Unavailable({ what: "board serve", cause: `exited: ${said.trim()}` }))
          )
        )
        const url = yield* Effect.raceFirst(Deferred.await(served), exited).pipe(
          Effect.timeoutOrElse({
            duration: "1 minute",
            orElse: () =>
              Effect.fail(new TimedOut({ what: "board serve's url", limit: "1 minute", last: "no serving line" }))
          })
        )
        const env = { ...Env.base(), BOARD_URL: url }
        yield* runOk(
          process.execPath,
          [Path.join(checkout, "packages", "core", "scripts", "board-schemas.ts"), "register"],
          {
            env,
            limit: "1 minute"
          }
        )
        const board = (args: ReadonlyArray<string>) =>
          runOk(cli, ["--url", url, "--json", ...args], { env, limit: "1 minute" }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
          )
        return Board.of({
          url,
          create: (text, labels, channel) =>
            board([
              "tasks",
              "create",
              channel,
              text,
              ...Array.flatMap(Object.entries(labels), ([key, value]) => ["--label", `${key}=${value}`])
            ]).pipe(
              Effect.flatMap((out) =>
                Schema.decodeEffect(Schema.fromJsonString(Created))(out).pipe(undecodable("tasks create"))
              ),
              Effect.map(({ task }) => task.id)
            ),
          post: (id, text) =>
            board(["reply", id, text]).pipe(
              Effect.flatMap((out) =>
                Schema.decodeEffect(Schema.fromJsonString(Posted))(out).pipe(undecodable(`reply ${id}`))
              ),
              Effect.map(({ message }) => message.id)
            ),
          read: (id) =>
            Effect.flatMap(board(["read", id]), (out) =>
              Schema.decodeEffect(Schema.fromJsonString(Thread))(out).pipe(undecodable(`read ${id}`))
            ),
          as: (profile) => {
            const step = (args: ReadonlyArray<string>) => board([...args, "--as", profile])
            return {
              block: (id, reason, kind) =>
                Effect.asVoid(
                  step([
                    "tasks",
                    "block",
                    id,
                    reason,
                    ...Option.match(kind, { onNone: () => [], onSome: (each) => ["--kind", each] })
                  ])
                ),
              unblock: (id) => Effect.asVoid(step(["tasks", "unblock", id])),
              claim: (id) => Effect.asVoid(step(["tasks", "claim", id])),
              release: (id) => Effect.asVoid(step(["tasks", "release", id])),
              reply: (id, text) =>
                step(["reply", id, text]).pipe(
                  Effect.flatMap((out) =>
                    Schema.decodeEffect(Schema.fromJsonString(Posted))(out).pipe(undecodable(`reply ${id}`))
                  ),
                  Effect.map(({ message }) => message.id)
                ),
              label: (id, set) =>
                Effect.asVoid(
                  step(["label", id, ...Array.map(Object.entries(set), ([key, value]) => `${key}=${value}`)])
                )
            }
          }
        })
      })
    )
}

/** A message's blocks: none when it carries none. */
export const blocksOf = (message: Message) =>
  Option.getOrElse(Option.fromUndefinedOr(message.blocks), () => Array.empty<Block>())

/** The director's replies in a thread: those by no profile (the director writes as themselves). */
export const repliesByOwner = (thread: Thread) =>
  Array.filter(thread.replies, (reply) => Option.isNone(Option.fromNullOr(reply.by.profile)))

/** `profile`'s replies in a thread. */
export const repliesBy = (thread: Thread, profile: string) =>
  Array.filter(thread.replies, (reply) => reply.by.profile === profile)
