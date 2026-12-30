/** Close and Open again on a throwaway local Board, with a stand-in Rex: what a tap must not do. */
import { expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Rex } from "@orchestration/agents/Rex"
import { Board, Today } from "@orchestration/core"
import { Channel, Profile } from "@orchestration/core/Ids"
import { State } from "@orchestration/core/State"
import { Effect, Layer } from "effect"
import { rexStandIn } from "../../../packages/agents/test/RexStandIn.ts"
import { leadLaunchRow } from "../../../packages/core/test/LaunchRows.ts"
import { fileBoard } from "../../../packages/core/test/LocalBoard.ts"
import { Leads } from "../src/server/Leads.ts"

const local = await fileBoard()

const note = (channel: string, profile: string) =>
  local.exec(profile, "post", channel, "Sample project", "--label", "state=current", "--label", `wake=${profile}`)

const run = <A, E>(body: Effect.Effect<A, E, Leads | Board | State | Rex>, closedPanes: Array<string> = []) =>
  Effect.runPromise(
    body.pipe(
      Effect.provide(
        Leads.live(false).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              State.memory,
              Board.layer,
              Layer.succeed(
                Rex,
                rexStandIn({
                  // A Claude mid-turn in the lead's pane.
                  call: (_, method) =>
                    Effect.succeed(
                      method === "process"
                        ? `{"child":{"pid":122,"argv0":"claude"}}`
                        : `{"records":[{"state":"working"}]}`
                    ),
                  close: (pane) => Effect.sync(() => void closedPanes.push(pane))
                })
              ),
              BunServices.layer
            )
          )
        )
      ),
      Effect.scoped
    )
  )

const shown = (channel: string, state: "current" | "closed-project" = "current") =>
  Effect.gen(function* () {
    const board = yield* Board
    const [found] = yield* board.stateNotes(channel, state)
    return found === undefined ? "" : Today.shownNote(found)
  })

test("a lead that also leads another project keeps running: that project's Close is refused", async () => {
  await note("home", "home-lead")
  await note("sibling", "home-lead")
  const closedPanes: Array<string> = []
  const refused = await run(
    Effect.gen(function* () {
      const { launches } = yield* State
      yield* launches.open(leadLaunchRow({ profile: Profile.make("home-lead"), channel: Channel.make("home") }))
      const leads = yield* Leads
      const seen = yield* shown("home")
      return yield* Effect.flip(leads.setOpen("home", false, seen))
    }),
    closedPanes
  )
  expect(refused.message).toBe("Its lead also leads sibling, so nothing was closed.")
  expect(closedPanes).toEqual([])
})

test("a Close or Open again from a page showing an older note does nothing", async () => {
  await note("stale", "stale-lead")
  await run(
    Effect.gen(function* () {
      const board = yield* Board
      const leads = yield* Leads
      const first = yield* shown("stale")
      yield* leads.setOpen("stale", false, first)
      const whileClosed = yield* shown("stale", "closed-project")
      yield* leads.setOpen("stale", true, whileClosed)
      const late = yield* Effect.flip(leads.setOpen("stale", false, first))
      expect(late.message).toContain("changed since")
      const seen = yield* shown("stale")
      yield* leads.setOpen("stale", false, seen)
      const reversed = yield* Effect.flip(leads.setOpen("stale", true, whileClosed))
      expect(reversed.message).toContain("changed since")
      expect(yield* board.stateNotes("stale")).toEqual([])
    })
  )
})
