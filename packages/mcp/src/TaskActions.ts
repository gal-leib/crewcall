import { Launches, Lease } from "@orchestration/agents/Launches"
import { ActionRejected, ActionStale } from "@orchestration/core/ActionRequest"
import { Actions } from "@orchestration/core/Actions"
import { isBoardId } from "@orchestration/core/Ids"
import { Effect, Layer } from "effect"

const busy = () => new ActionStale({ busy: true, message: "This task is changing. Check it again before sending." })
export const serialized = Layer.effect(
  Actions,
  Effect.gen(function* () {
    const actions = yield* Actions
    const launches = yield* Launches
    return Actions.of({
      send: Effect.fnUntraced(function* (request) {
        if (request.task === null) return yield* actions.send(request)
        if (!isBoardId(request.task)) return yield* new ActionRejected({ message: "Use a numeric task ID without #." })
        const lease = yield* launches.startLock(request.task, "try").pipe(Effect.mapError(busy))
        if (Lease.guards.Held(lease)) return yield* busy()
        return yield* actions.send(request)
      }, Effect.scoped)
    })
  })
).pipe(Layer.provide(Launches.layer))
