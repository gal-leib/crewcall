/**
 * `Launches` on a state database: a pane's launch as the database has it now (a close reaches the watcher at its next
 * read), and one start of a task at a time, across processes and within one.
 */
import { expect, test } from "bun:test"
import { BoardId } from "@orchestration/core/Ids"
import { bootId, pidNamespace, startedAt } from "@orchestration/core/Proc"
import { deliberateExit, type Start } from "@orchestration/core/state/Launches"
import { DateTime, Effect, Fiber, Layer, Option } from "effect"
import { launchDatabase, launchRow } from "../../core/test/LaunchRows.ts"
import { holding, Launches, Lease } from "../src/Launches.ts"

const onLaunches = async <A, E>(effect: Effect.Effect<A, E, Launches>) => {
  const { layer, run } = await launchDatabase()
  return {
    run,
    result: () => Effect.runPromise(effect.pipe(Effect.provide(Launches.layer.pipe(Layer.provide(layer)))))
  }
}

test("a pane's launch is the database's now: a close marks it at once", async () => {
  const record = Effect.flatMap(Launches, (launches) => launches.record(Option.some("block:w-1")))
  const { run, result } = await onLaunches(record)
  expect(await result()).toEqual(Option.none())
  await run((launches) => launches.open(launchRow()))
  expect(await result()).toEqual(Option.some(launchRow()))
  await run((launches) => launches.close("block:w-1"))
  const closed = await result()
  expect(Option.map(closed, ({ closed_at }) => Option.isSome(closed_at))).toEqual(Option.some(true))
})

test("no pane is no launch", async () => {
  const { run, result } = await onLaunches(Effect.flatMap(Launches, (launches) => launches.record(Option.none())))
  await run((launches) => launches.open(launchRow()))
  expect(await result()).toEqual(Option.none())
})

test("an abandoned close mark expires when the pane can crash independently again", () => {
  const at = DateTime.makeUnsafe("2026-12-07T08:00:00Z")
  const marked = launchRow({ closing_at: Option.some(at) })
  expect(deliberateExit(DateTime.subtractDuration(at, "1 millis"))(marked)).toBe(false)
  expect(deliberateExit(DateTime.addDuration(at, "15 seconds"))(marked)).toBe(true)
  expect(deliberateExit(DateTime.addDuration(at, "1 minute"))(marked)).toBe(false)
})

test("one start of a task at a time: a second waits until the first lets go, in one process too", async () => {
  const order: Array<string> = []
  const start = (name: string) =>
    Effect.scoped(
      Effect.flatMap(Launches, (launches) => launches.startLock(BoardId.make("77"))).pipe(
        Effect.tap((lease) => Effect.sync(() => order.push(`${name} ${Lease.guards.Taken(lease)}`))),
        Effect.andThen(Effect.sleep("300 millis")),
        Effect.andThen(Effect.sync(() => order.push(`${name} done`)))
      )
    )
  const { result } = await onLaunches(Effect.all([start("a"), start("b")], { concurrency: "unbounded" }))
  await result()
  expect(order).toEqual(["a true", "a done", "b true", "b done"])
})

test("a start that waits is interrupted at once: it waits between tries, not inside one", async () => {
  const lock = Effect.flatMap(Launches, (launches) => launches.startLock(BoardId.make("77")))
  const waiting = Effect.gen(function* () {
    const first = yield* Effect.forkChild(Effect.scoped(Effect.andThen(lock, Effect.never)))
    yield* Effect.sleep("100 millis")
    const second = yield* Effect.forkChild(Effect.scoped(lock))
    yield* Effect.sleep("500 millis")
    const before = Date.now()
    yield* Fiber.interrupt(second)
    const waited = Date.now() - before
    yield* Fiber.interrupt(first)
    return waited
  })
  const { result } = await onLaunches(waiting)
  expect(await result()).toBeLessThan(1000)
})

test("a start a process that no longer runs left is taken over", async () => {
  const lock = (task: BoardId) =>
    Effect.scoped(Effect.flatMap(Launches, (launches) => launches.startLock(task))).pipe(
      Effect.match({ onFailure: (error) => error._tag, onSuccess: (lease) => Lease.guards.Taken(lease) })
    )
  const { run, result } = await onLaunches(lock(BoardId.make("77")))
  const gone = Bun.spawnSync(["true"]).pid
  const at = await Effect.runPromise(DateTime.now)
  const left: Start = {
    task: BoardId.make("77"),
    holder: "gone",
    pid: gone,
    started: Option.some("1"),
    boot: bootId(),
    ns: pidNamespace(),
    at
  }
  await run((launches) => launches.takeStart(left, () => false))
  expect(await result()).toBe(true)
})

test("a holder holds no longer than its process runs when that can be told, and 10 minutes at most", () => {
  const now = DateTime.makeUnsafe("2026-12-07T08:20:00Z")
  const earlier = DateTime.makeUnsafe("2026-12-07T08:15:00Z")
  const tooOld = DateTime.makeUnsafe("2026-12-07T08:09:00Z")
  const me: Start = {
    task: BoardId.make("77"),
    holder: "h",
    pid: process.pid,
    started: Option.fromUndefinedOr(startedAt(process.pid)),
    boot: bootId(),
    ns: pidNamespace(),
    at: earlier
  }
  // This process still runs: held past a waiter's 3 minutes, until 10 have passed (a stuck start).
  expect(holding(now)(me)).toBe(true)
  expect(holding(now)({ ...me, at: tooOld })).toBe(false)
  // Another boot: not this process, so gone.
  expect(holding(now)({ ...me, boot: "another" })).toBe(false)
  // Another PID namespace (a sandbox's), or no start time read: held, until 10 minutes have passed.
  expect(holding(now)({ ...me, boot: "another", ns: "pid:[1]" })).toBe(true)
  expect(holding(now)({ ...me, boot: "another", started: Option.none() })).toBe(true)
  expect(holding(now)({ ...me, ns: "pid:[1]", at: tooOld })).toBe(false)
})
