/** A test's Rex: the methods it gives, and the rest dying if the code under test calls them. */
import { Effect, Stream } from "effect"
import { Rex } from "../src/Rex.ts"

const unused = (method: string) => () => Effect.die(`Rex.${method} is not used in this test`)

export const rexStandIn = (methods: Partial<Rex["Service"]>): Rex["Service"] =>
  Rex.of({
    events: Stream.die("Rex.events is not used in this test"),
    call: unused("call"),
    open: unused("open"),
    sessionOf: unused("sessionOf"),
    linkOf: unused("linkOf"),
    close: unused("close"),
    configFile: Effect.die("Rex.configFile is not used in this test"),
    reloadConfig: Effect.die("Rex.reloadConfig is not used in this test"),
    ...methods
  })
