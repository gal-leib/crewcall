/**
 * The Board app's server: the pages' API and the page, on 127.0.0.1.
 *
 *   PORT=4180 bun apps/app/src/server/main.ts            # the live Board
 *   bun apps/app/src/server/main.ts --sample[=verbatim]  # sample pages, no Board
 *
 * `SAMPLE=trimmed|verbatim|empty` does the same as `--sample`. On the live Board it also serves the agents' MCP
 * endpoint (packages/mcp's `Mcp.ts`) on its own listener when `MCP_PORT` is set (the unit sets 4181); sample and
 * read-only copies do not.
 */

import { BunHttpServer, BunRuntime, BunServices } from "@effect/platform-bun"
import { launchRex } from "@orchestration/agents/AppLaunch"
import { Rex } from "@orchestration/agents/Rex"
import { Actions, Board, PageSource, Sample } from "@orchestration/core"
import { timeDrain } from "@orchestration/core/ListenerDrain"
import { State } from "@orchestration/core/State"
import type { Today } from "@orchestration/core/Today"
import * as Mcp from "@orchestration/mcp/Mcp"
import { serialized } from "@orchestration/mcp/TaskActions"
import { Config, DateTime, Effect, Layer, Option, Schema, Stream } from "effect"
import { HttpRouter } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api/Api.ts"
import { ClientAssets } from "./ClientAssets.ts"
import { Files } from "./Files.ts"
import * as Guard from "./Guard.ts"
import { LastLooked } from "./LastLooked.ts"
import { Leads } from "./Leads.ts"
import { Models } from "./Models.ts"
import { Draining, untilShutdown } from "./TodayEvents.ts"

// `OWNER_NAME=Sam`: the director's name, which Today greets them by.
const ownerName = Config.option(Config.NonEmptyString("OWNER_NAME"))

// A window's start as the page sent it: an ISO time, or the default day when it is not one.
const sinceOf = (since: string | undefined) =>
  since === undefined ? undefined : Option.getOrUndefined(Option.map(DateTime.make(since), DateTime.formatIso))

const PagesHandlers = HttpApiBuilder.group(Api, "pages", (handlers) =>
  Effect.gen(function* () {
    const pages = yield* PageSource
    const draining = yield* Draining
    const events = untilShutdown(pages.watchToday, draining)
    const lastLooked = yield* LastLooked
    const leads = yield* Leads
    const rex = yield* Rex
    const name = yield* ownerName
    const named = (today: Today): Today => ({ ...today, ownerName: name })
    return (
      handlers
        .handle("today", () => Effect.map(pages.today, named))
        .handle("folders", () => leads.folders)
        .handle("lead", ({ params }) => leads.state(params.channel, params.lead))
        .handle("todayEvents", () => Effect.succeed(Stream.map(events, named)))
        .handle("project", ({ params, query }) => pages.project(params.channel, sinceOf(query.since)))
        .handle("looked", ({ params }) => lastLooked.look(params.channel))
        .handle("task", ({ params }) => pages.task(params.id))
        // A gone pane and a Rex that does not answer are the same to the page: no link.
        .handle("rexLink", ({ params }) =>
          rex.linkOf(params.pane).pipe(
            Effect.tapError((error) => Effect.logInfo(`No Rex link for ${params.pane}: ${error.message}`)),
            Effect.option
          )
        )
    )
  })
)

const ActionsHandlers = HttpApiBuilder.group(Api, "actions", (handlers) =>
  Effect.gen(function* () {
    const actions = yield* Actions
    const leads = yield* Leads
    return handlers
      .handle("send", ({ payload }) =>
        actions
          .send(payload)
          .pipe(
            Effect.tap((sent) =>
              Effect.logInfo(`Sent #${sent.id} in ${sent.channel}${sent.re ? ` on #${sent.re}` : ""}`)
            )
          )
      )
      .handle("createProject", ({ payload }) => leads.create(payload))
      .handle("changeProject", ({ params, payload }) => leads.setOpen(params.channel, payload.open, payload.shown))
      .handle("changeLead", ({ params, payload }) => leads.act(params.channel, params.lead, payload))
  })
)

const ModelsHandlers = HttpApiBuilder.group(Api, "models", (handlers) =>
  Effect.map(Models, (models) =>
    handlers
      .handle("levels", () => models.levels)
      .handle("save", ({ payload }) => models.save(payload))
      .handle("programs", () => models.programs)
  )
)

// `--sample` or `--sample=<scenario>` on the command line, else `SAMPLE`.
const sampleScenario = Effect.gen(function* () {
  const flag = process.argv.find((arg) => arg === "--sample" || arg.startsWith("--sample="))
  const fromEnv = yield* Config.option(Config.String("SAMPLE"))
  const name = flag === undefined ? Option.getOrUndefined(fromEnv) : (flag.split("=")[1] ?? "trimmed")
  if (name === undefined || name === "" || name === "0") return Option.none()
  return Option.some(yield* Schema.decodeUnknownEffect(Sample.Scenario)(name === "1" ? "trimmed" : name))
})

const Pages = Layer.unwrap(
  Effect.gen(function* () {
    const scenario = yield* sampleScenario
    if (Option.isSome(scenario)) {
      yield* Effect.logInfo(`Sample pages: ${scenario.value}`)
      return Layer.mergeAll(
        Sample.layer(scenario.value),
        Actions.sample,
        LastLooked.memory,
        Models.sample,
        Leads.sample
      )
    }
    // A review copy beside the real app: it reads the live Board and refuses every action.
    const readOnly = yield* Config.Boolean("READ_ONLY").pipe(Config.withDefault(false))
    if (readOnly) yield* Effect.logInfo("Read-only: actions are refused")
    return Layer.mergeAll(
      Layer.merge(PageSource.live, readOnly ? Actions.readOnly : serialized.pipe(Layer.provide(Actions.live))).pipe(
        Layer.provide(Board.layer)
      ),
      readOnly ? LastLooked.memory : LastLooked.layer,
      Models.live(readOnly).pipe(Layer.provide(BunServices.layer)),
      Leads.live(readOnly).pipe(
        Layer.provide([Board.layer, launchRex.pipe(Layer.provide(BunServices.layer))]),
        Layer.provide(BunServices.layer)
      ),
      // The agents' MCP endpoint, on the live Board only: its own loopback listener, which Serve never publishes,
      // and none of the app's Guard (it checks its own callers).
      readOnly ? Layer.empty : Mcp.layer.pipe(Layer.provide(BunServices.layer))
    ).pipe(
      // One connection to the state database: the launches (the Task page, the endpoint's tokens), and the app's
      // memory. A review copy only reads it, and starts without it.
      Layer.provide(readOnly ? State.forReading : State.fromConfig())
    )
  })
)

const ApiRoutes = HttpApiBuilder.layer(Api).pipe(Layer.provide([PagesHandlers, ActionsHandlers, ModelsHandlers]))

const Address = Effect.gen(function* () {
  const port = yield* Config.Port("PORT").pipe(Config.withDefault(4180))
  const hostname = yield* Config.String("HOST").pipe(Config.withDefault("127.0.0.1"))
  // Other names the page is served as (the Serve name, host:port), comma-separated.
  const extra = yield* Config.String("ALLOWED_HOSTS").pipe(Config.withDefault(""))
  // The director's tailnet login: when set, only requests Serve names as theirs get in.
  const login = yield* Config.String("OWNER_LOGIN").pipe(Config.withDefault(""))
  const hosts = Guard.allowedHosts(port, hostname, extra.split(","))
  return { port, hostname, policy: { hosts, login: login.trim() === "" ? null : login.trim() } }
})

const Server = Layer.unwrap(
  Effect.gen(function* () {
    const { port, hostname } = yield* Address
    yield* Effect.logInfo(`Board app on http://${hostname}:${port}`)
    return BunHttpServer.layer({ hostname, port })
  })
)

const GuardLayer = Layer.unwrap(
  Effect.gen(function* () {
    const { policy } = yield* Address
    const proxies = Guard.proxyHosts(policy.hosts)
    // A proxy name without OWNER_LOGIN would let anyone the proxy serves in.
    if (policy.login === null && proxies.length > 0) {
      return yield* Effect.die(new Error(`ALLOWED_HOSTS names ${proxies.join(", ")} but OWNER_LOGIN is not set`))
    }
    yield* Effect.logInfo(policy.login === null ? "No sign-in: local use only" : `Only ${policy.login}, through Serve`)
    return Guard.layer(policy)
  })
)

const Main = HttpRouter.serve(Layer.mergeAll(ApiRoutes, Files, ClientAssets.routes, GuardLayer)).pipe(
  timeDrain("app"),
  Layer.tap(() => Draining.onShutdown),
  Layer.provide(Draining.layer),
  Layer.provide([Pages, Rex.layer.pipe(Layer.provide(BunServices.layer))]),
  Layer.provide(Server)
)

Layer.launch(Main).pipe(BunRuntime.runMain)
