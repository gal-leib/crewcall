/**
 * The state note's revision as a rewrite names it: an integer decoded once, and a note the Board gave without one
 * is refused, never edited at a made-up revision.
 */
import { describe, expect, test } from "bun:test"
import { Board, BoardError, type Domain, Owner } from "@orchestration/core"
import { Cause, Effect, Exit, Layer, Schema, Stream } from "effect"
import { message } from "../../core/test/fixtures.ts"
import { LeadBoard } from "../src/LeadBoard.ts"
import * as Lead from "../src/LeadSteps.ts"

const channel = "demo"
const profile = "demo-lead"

const draft: Owner.Note = { direction: "Ship it once it soaks.", stuck: [], next: "Watch staging." }

const current = (revision?: number) =>
  message({
    id: "40",
    channel,
    text: `${Owner.block("owner-note", { ...draft, next: "Wait." }, Owner.noteVersion)}\n`,
    labels: { state: "current", wake: profile },
    ...(revision === undefined ? {} : { revision })
  })

/** A Board whose only state note is `note`, and the edits the lead made. */
const boardWith = (note: Domain.Message, closed = false) => {
  const edits: Array<{ readonly id: string; readonly revision: number | undefined }> = []
  const unused = () => Effect.fail(new BoardError({ operation: "unused", message: "not in this test" }))
  const board = Board.of({
    tasks: () => Effect.succeed([]),
    hasThreads: () => Effect.succeed(true),
    relabel: () => Effect.void,
    stateNotes: (_, state) => Effect.succeed((state === "closed-project") === closed ? [note] : []),
    prStatuses: () => Effect.succeed(new Map()),
    events: () => Stream.empty,
    tail: () => Stream.empty,
    wait: () => Effect.undefined,
    poll: () => Effect.succeed({ events: [], cursor: "0" }),
    head: Effect.succeed("0"),
    threadEvents: () => Effect.succeed([]),
    posted: () => Effect.succeed(null),
    download: () => Effect.succeed({ bytes: new Uint8Array(), type: "text/plain" }),
    me: Effect.succeed({ actor: profile, principal: profile, profile }),
    thread: unused,
    threadsBy: () => Effect.succeed([]),
    reply: unused,
    post: unused
  })
  const lead = LeadBoard.of({
    profile,
    reply: unused,
    post: unused,
    createTask: unused,
    label: () => Effect.void,
    block: () => Effect.void,
    unblock: () => Effect.void,
    needs: () => Effect.void,
    assign: unused,
    complete: () => Effect.void,
    edit: (id, _text, revision) => Effect.sync(() => edits.push({ id, revision }))
  })
  const layer = Layer.merge(Layer.succeed(Board, board), Layer.succeed(LeadBoard, lead))
  return { edits, layer }
}

/** `note_write` as the MCP and lead.sh give it: the input decoded at the boundary, then the step. */
const write = (note: Domain.Message, input: unknown) => {
  const { edits, layer } = boardWith(note)
  return Effect.runPromiseExit(
    Schema.decodeUnknownEffect(Lead.NoteInput)(input).pipe(
      Effect.flatMap((decoded) => Lead.note({ ...decoded, channel })),
      Effect.provide(layer)
    )
  ).then((exit) => ({ exit, edits }))
}

/** What a failed step said; empty when it succeeded. */
const refusal = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return ""
  const error = Cause.squash(exit.cause)
  return error instanceof Error ? error.message : String(error)
}

describe("a closed project", () => {
  test("its lead's first note is refused, not posted beside the closed one", async () => {
    const exit = await Effect.runPromiseExit(
      Lead.note({ channel, file: JSON.stringify(draft) }).pipe(Effect.provide(boardWith(current(7), true).layer))
    )
    expect(refusal(exit)).toContain("is closed: open it again")
  })
})

describe("the state note's revision", () => {
  test("a rewrite from the revision it was drafted on edits at that revision", async () => {
    const { exit, edits } = await write(current(7), { file: JSON.stringify(draft), notes: "", base: 7 })
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(edits).toEqual([{ id: "40", revision: 7 }])
  })

  test("a base that is not a positive integer is refused at decode", async () => {
    for (const base of ["", "7", 7.5, 0, -3]) {
      const { exit, edits } = await write(current(7), { file: JSON.stringify(draft), notes: "", base })
      expect(Exit.isFailure(exit)).toBe(true)
      expect(edits).toEqual([])
    }
  })

  test("a note the Board gave without its revision is refused, not edited at revision 0", async () => {
    const { exit, edits } = await write(current(), { file: JSON.stringify(draft), notes: "", base: 7 })
    expect(refusal(exit)).toContain("without its revision")
    expect(edits).toEqual([])
  })

  test("show refuses a note without its revision, and gives an integer otherwise", async () => {
    const show = (note: Domain.Message) =>
      Effect.runPromiseExit(Lead.show(channel).pipe(Effect.provide(boardWith(note).layer)))
    expect(refusal(await show(current()))).toContain("without its revision")
    const shown = await show(current(7))
    expect(Exit.isSuccess(shown) && shown.value.revision).toBe(7)
  })
})
