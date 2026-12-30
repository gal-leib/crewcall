/**
 * A lead's own writes, as its profile: what `lead` does on the Board besides reading it. Core's `Board` keeps only
 * the app's two writes (AGENTS.md, "Board contracts"); a lead's steps need more (labels, a task's hold, a note's text), and they live
 * here. `lead` uses them as the lead's profile; the watcher's PR follower and its release of parks (Release.ts) as their
 * own; the app, to post a new project's first note as its lead.
 */
import { createHash } from "node:crypto"
import { Board, boardCaller, BoardError, Domain } from "@orchestration/core"
import { type Board as BoardClient, board as makeBoardClient } from "@vercel/board"
import { Context, Effect, Layer, Option, Predicate, Schema } from "effect"
import type { HeldClaim } from "./Claims.ts"

const decodeMessage = Schema.decodeUnknownEffect(Domain.Message)

/**
 * The claim token every step of `profile` brings to complete task `id`: the same each time, so a rerun can
 * finish through a claim an earlier run made. A claim token is 32 bytes in base64url.
 */
const completionToken = (profile: string, id: string) =>
  createHash("sha256").update(`lead.sh complete ${profile} ${id}`).digest("base64url")

export interface LabelChange {
  readonly set?: Readonly<Record<string, string>>
  readonly unset?: ReadonlyArray<string>
  readonly if?: Readonly<Record<string, string | null>>
}

export class LeadBoard extends Context.Service<
  LeadBoard,
  {
    /** Who writes: the lead's profile. */
    readonly profile: string
    /** A reply in the thread of `id`. `key` makes a rerun return the earlier reply instead of posting again. */
    reply(
      id: string,
      text: string,
      key: string,
      options?: { readonly labels?: Domain.Labels }
    ): Effect.Effect<Domain.Message, BoardError>
    /** A new thread in `channel`, with labels on its root. */
    post(
      channel: string,
      text: string,
      labels: Readonly<Record<string, string>>,
      key: string
    ): Effect.Effect<Domain.Message, BoardError>
    /** A new task in `channel`, owned by the lead. */
    createTask(
      channel: string,
      text: string,
      labels: Readonly<Record<string, string>>,
      key: string
    ): Effect.Effect<Domain.Message, BoardError>
    label(id: string, change: LabelChange): Effect.Effect<void, BoardError>
    /** Holds an unclaimed task for a person, as its owner: `hold` written as its block (`Domain.blockOf`). */
    block(id: string, hold: Domain.PurposeHold): Effect.Effect<void, BoardError>
    unblock(id: string): Effect.Effect<void, BoardError>
    /** Replaces what a task waits for (the Board's `needs`): ready once they complete, or at once with none. */
    needs(id: string, ids: ReadonlyArray<string>): Effect.Effect<void, BoardError>
    /** Assigns an open task to an actor, who alone can claim it. */
    assign(id: string, actor: string): Effect.Effect<void, BoardError>
    /** Completes a task with `result`: through `held`, a live claim, or one claimed for a moment. */
    complete(id: string, result: string, held: Option.Option<HeldClaim>): Effect.Effect<void, BoardError>
    /** Replaces a message's text, only while it is at `revision` when one is given. */
    edit(id: string, text: string, revision?: number): Effect.Effect<void, BoardError>
  }
>()("@orchestration/agents/LeadBoard") {
  static readonly make = (connect: () => BoardClient, profile: string): LeadBoard["Service"] => {
    const { call } = boardCaller(connect(), connect)
    const message = (operation: string) => (found: unknown) =>
      decodeMessage(found).pipe(
        Effect.mapError((cause) => new BoardError({ operation, message: cause.message, cause }))
      )

    const claimed = (id: string) => {
      const token = completionToken(profile, id)
      return call("claim", async (c) => {
        try {
          return { epoch: (await c.tasks.claim(id, { lease: 60, token })).epoch, token }
        } catch (error) {
          if (!Predicate.hasProperty(error, "code") || error.code !== "task_claimed") throw error
          const task = (await c.thread(id)).message.task
          if (task?.state !== "claimed" || !Domain.claimedBy(task, profile)) throw error
          return { epoch: task.epoch, token }
        }
      })
    }

    return LeadBoard.of({
      profile,
      reply: (id, text, key, { labels = {} } = {}) =>
        call("reply", (c) =>
          c.reply(id, {
            text,
            labels: { ...labels },
            id: key,
            noSync: true
          })
        ).pipe(Effect.flatMap(message("reply"))),
      post: (channel, text, labels, key) =>
        call("post", (c) => c.post(channel, { text, labels: { ...labels }, id: key, noSync: true })).pipe(
          Effect.flatMap(message("post"))
        ),
      createTask: (channel, text, labels, key) =>
        call("createTask", (c) => c.tasks.create(channel, { text, labels: { ...labels }, id: key, noSync: true })).pipe(
          Effect.flatMap((created) => message("createTask")(created.task))
        ),
      label: (id, change) =>
        call("label", (c) =>
          c.label(id, {
            ...(change.set === undefined ? {} : { set: { ...change.set } }),
            ...(change.unset === undefined ? {} : { unset: [...change.unset] }),
            ...(change.if === undefined ? {} : { if: { ...change.if } })
          })
        ).pipe(Effect.asVoid),
      block: (id, hold) => {
        const { kind, reason } = Domain.blockOf(hold)
        return call("block", (c) => c.tasks.block(id, reason, { kind })).pipe(Effect.asVoid)
      },
      unblock: (id) => call("unblock", (c) => c.tasks.unblock(id)).pipe(Effect.asVoid),
      needs: (id, ids) => call("needs", (c) => c.tasks.needs(id, [...ids])).pipe(Effect.asVoid),
      assign: (id, actor) => call("assign", (c) => c.tasks.assign(id, actor)).pipe(Effect.asVoid),
      complete: (id, result, held) =>
        Effect.gen(function* () {
          const claim = yield* Option.match(held, { onSome: Effect.succeed, onNone: () => claimed(id) })
          // A reconnect repeats this callback: the handle belongs to this attempt.
          yield* call("complete", (c) => c.tasks.held(id, claim).complete(result))
        }),
      edit: (id, text, revision) =>
        call("edit", (c) => c.edit(id, text, revision === undefined ? {} : { revision })).pipe(Effect.asVoid)
    })
  }

  /** The Board `BOARD_URL` names, written as `profile`. */
  static readonly writingAs = (profile: string) => LeadBoard.make(() => makeBoardClient().as(profile), profile)

  static readonly layerAs = (profile: string) => Layer.sync(LeadBoard, () => LeadBoard.writingAs(profile))
}

/** Reads and the lead's own writes, both as `profile`. */
export const layerAs = (profile: string) => Layer.merge(Board.layerAs(profile), LeadBoard.layerAs(profile))
