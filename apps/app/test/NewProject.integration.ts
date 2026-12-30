/** New project on a throwaway local Board, with a stand-in Rex and a home of its own. */
import { afterAll, expect, test } from "bun:test"
import * as Fs from "node:fs"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { type NewWindow, Rex, RexError, Unavailable } from "@orchestration/agents/Rex"
import { Board, Owner } from "@orchestration/core"
import { Channel, Profile, RexSessionId, SessionId } from "@orchestration/core/Ids"
import { LeadAction } from "@orchestration/core/LeadState"
import { Pane } from "@orchestration/core/Pane"
import { me } from "@orchestration/core/Proc"
import { State } from "@orchestration/core/State"
import { Effect, Layer, Option } from "effect"
import { rexStandIn } from "../../../packages/agents/test/RexStandIn.ts"
import { leadLaunchRow } from "../../../packages/core/test/LaunchRows.ts"
import { fileBoard, tempDir } from "../../../packages/core/test/LocalBoard.ts"
import { Leads } from "../src/server/Leads.ts"

const local = await fileBoard()

const home = tempDir("new-project-")
const set = {
  HOME: home,
  XDG_STATE_HOME: Path.join(home, "state"),
  BOARD_PANE_PATH: process.env.PATH ?? "",
  HIDDEN_CHANNELS: "app-test"
}
const before = Object.fromEntries(Object.keys(set).map((name) => [name, process.env[name]]))
Object.assign(process.env, set)
afterAll(() => {
  for (const [name, value] of Object.entries(before))
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
})
Fs.mkdirSync(Path.join(home, ".claude/projects"), { recursive: true })
Fs.mkdirSync(Path.join(home, ".local/bin"), { recursive: true })
Fs.writeFileSync(Path.join(home, ".local/bin/claude"), "#!/bin/sh\n", { mode: 0o755 })
Fs.mkdirSync(Path.join(home, ".config/orchestration"), { recursive: true })
Fs.writeFileSync(
  Path.join(home, ".config/orchestration/levels.json"),
  JSON.stringify({ hard: { effort: "high", models: [{ runtime: "claude" }] } })
)

/** A process that reads as a bare `claude` running as `profile`, started by hand; returns its end. */
const running = async (profile: string) => {
  const child = Bun.spawn({
    cmd: ["/bin/sh"],
    argv0: "claude",
    env: { BOARD_PROFILE: profile, REX_BLOCK: "block:restored" },
    stdin: "pipe",
    stdout: "pipe"
  })
  void child.stdin.write("echo up; read line\n")
  void child.stdin.flush()
  await child.stdout.getReader().read()
  return async () => {
    child.kill()
    await child.exited
  }
}

/** Runs `body` with a Rex that keeps what it is asked to open, or refuses while `down`. */
const run = <A, E>(
  body: Effect.Effect<A, E, Leads | Board | State | Rex>,
  opened: Array<NewWindow>,
  down: { rex: boolean } = { rex: false }
) =>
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
                  open: (window) =>
                    Effect.suspend(() => {
                      if (down.rex)
                        return Effect.fail(new RexError({ reason: new Unavailable({ message: "Rex is down" }) }))
                      opened.push(window)
                      return Effect.succeed({ pane: Pane.make("block:new"), session: RexSessionId.make("session:new") })
                    }),
                  // An ended program in every pane.
                  call: () => Effect.succeed(`{"last_exit":{"exit_code":0}}`),
                  close: () => Effect.void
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

const asked = (name: string, purpose = "Sell wooden toys online.") => ({
  name,
  purpose,
  folder: Option.none<string>()
})

test("one New project makes a note and a lead, also when tapped twice", async () => {
  const opened: Array<NewWindow> = []
  await run(
    Effect.gen(function* () {
      const leads = yield* Leads
      const board = yield* Board
      const taps = yield* Effect.all([leads.create(asked("Toy shop")), leads.create(asked("Toy shop"))], {
        concurrency: "unbounded"
      })
      expect(taps).toEqual([{ channel: "toy-shop" }, { channel: "toy-shop" }])
      const notes = yield* board.stateNotes("toy-shop")
      expect(notes.map((note) => [note.labels.wake, note.labels.made])).toEqual([["toy-shop-lead", home]])
      expect(Option.getOrUndefined(Owner.noteOf(notes[0] ?? { blocks: [] }))?.direction).toBe(asked("").purpose)
      expect(opened.map((window) => [window.newSession, window.cwd])).toEqual([[Option.some("Toy-shop"), home]])
      const other = yield* Effect.flip(leads.create(asked("toy shop", "Something else.")))
      expect(other.message).toBe("The name toy-shop is taken: choose another.")
    }),
    opened
  )
})

test("a closed project's name is refused, pointing to Open again", async () => {
  await local.exec("old-lead", "post", "old", "An old project", "--label", "state=closed-project")
  const refused = await run(Effect.flip(Effect.flatMap(Leads, (leads) => leads.create(asked("Old")))), [])
  expect(refused.message).toContain("open it again")
})

test("a lead that does not start leaves the project, and its Start tries again", async () => {
  const opened: Array<NewWindow> = []
  const down = { rex: true }
  await run(
    Effect.gen(function* () {
      const leads = yield* Leads
      expect(yield* leads.create(asked("Price watch"))).toEqual({ channel: "price-watch" })
      const failed = yield* leads.state("price-watch", "price-watch-lead")
      expect(failed).toMatchObject({ _tag: "Unstarted" })
      expect(JSON.stringify(failed)).toContain("Rex did not start the pane")
      down.rex = false
      yield* leads.act("price-watch", "price-watch-lead", LeadAction.cases.StartFirst.make({}))
      expect(opened.length).toBe(1)
    }),
    opened,
    down
  )
})

test("a lead that still runs gets no second one, and no new project's note", async () => {
  const opened: Array<NewWindow> = []
  const end = await running("tea-lead")
  await run(
    Effect.gen(function* () {
      const refused = yield* Effect.flip((yield* Leads).create(asked("Tea")))
      expect(refused.message).toBe("tea-lead is already running, so no lead was started.")
      expect(yield* (yield* Board).stateNotes("tea")).toEqual([])
    }),
    opened
  ).finally(end)
  expect(opened).toEqual([])
})

test("a lead run by hand that listens gets no second one", async () => {
  const opened: Array<NewWindow> = []
  await run(
    Effect.gen(function* () {
      const { wake } = yield* State
      yield* wake.register({
        ...me(),
        profile: Profile.make("ink-lead"),
        pane: Pane.make("block:manual"),
        agent_session: SessionId.make("33333333-3333-4333-8333-333333333333"),
        by_hook: true,
        cancelled: false,
        registered_at: new Date().toISOString()
      })
      const refused = yield* Effect.flip((yield* Leads).create(asked("Ink")))
      expect(refused.message).toContain("already running")
    }),
    opened
  )
  expect(opened).toEqual([])
})

test("a folder is Home or a listed repo, and a retry with another one is not the same tap", async () => {
  const repo = Path.join(home, "repo")
  Fs.mkdirSync(Path.join(repo, ".git"), { recursive: true })
  await run(
    Effect.gen(function* () {
      const leads = yield* Leads
      const unlisted = yield* Effect.flip(leads.create({ ...asked("Kites"), folder: Option.some(repo) }))
      expect(unlisted.message).toContain(`not ${repo}`)
      yield* (yield* State).launches.open(leadLaunchRow({ profile: Profile.make("repo-lead"), cwd: repo }))
      expect(yield* leads.create(asked("Kites"))).toEqual({ channel: "kites" })
      const other = yield* Effect.flip(leads.create({ ...asked("Kites"), folder: Option.some(repo) }))
      expect(other.message).toBe("The name kites is taken: choose another.")
    }),
    []
  )
})

test("a name a closed project's lead, the PR channel or a hidden channel holds is taken", async () => {
  await local.exec("jam-lead", "post", "my-jam", "Old", "--label", "state=closed-project", "--label", "wake=jam-lead")
  await run(
    Effect.gen(function* () {
      const leads = yield* Leads
      for (const name of ["jam", "prs", "app-test"]) {
        const refused = yield* Effect.flip(leads.create(asked(name)))
        expect(refused.message).toBe(`The name ${name} is taken: choose another.`)
      }
    }),
    []
  )
})

test("Start on a lead whose conversation is gone starts a new one from the note", async () => {
  await local.exec("gone-lead", "post", "gone", "A project", "--label", "state=current", "--label", "wake=gone-lead")
  const opened: Array<NewWindow> = []
  const start = LeadAction.cases.Start.make({ pane: Pane.make("block:w-1") })
  const body = Effect.gen(function* () {
    const { launches } = yield* State
    yield* launches.open(
      leadLaunchRow({
        profile: Profile.make("gone-lead"),
        channel: Channel.make("gone"),
        agent_session: Option.some(SessionId.make("22222222-2222-4222-8222-222222222222")),
        cwd: home
      })
    )
    const leads = yield* Leads
    const end = yield* Effect.promise(() => running("gone-lead"))
    const refused = yield* Effect.flip(leads.act("gone", "gone-lead", start)).pipe(Effect.ensuring(Effect.promise(end)))
    expect(refused.message).toContain("already running")
    yield* leads.act("gone", "gone-lead", start)
    expect(opened.length).toBe(1)
    expect(opened[0]?.argv.join(" ")).toContain("conversation is gone")
    expect(opened[0]?.argv).not.toContain("--resume")
  })
  await run(body, opened)
})

test("a name whose lead already leads another project is taken", async () => {
  await local.exec("app-lead", "post", "my-app", "A project", "--label", "state=current", "--label", "wake=app-lead")
  const refused = await run(Effect.flip(Effect.flatMap(Leads, (leads) => leads.create(asked("App")))), [])
  expect(refused.message).toBe("The name app is taken: choose another.")
})
