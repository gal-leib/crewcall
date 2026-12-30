/**
 * The agents' Board steps as one Streamable HTTP MCP endpoint.
 * The Board app mounts it on a second listener, on 127.0.0.1, which Tailscale Serve never publishes; the code is here,
 * beside the steps it serves.
 *
 * Who calls is the launch's, never the model's: launch.sh gives each pane a token and keeps who it names under the
 * token's SHA-256 in the state database (`tokens`) before the pane opens. Every request carries the token as a
 * bearer; one with no
 * known token gets 401, and one from a browser (an `Origin`) 403. No tool takes the caller's profile or channel: the
 * steps run as the profile the facts name, and the role decides which tools it is shown.
 *
 * A refusal is a tool result marked as an error, with the step's sentence. A step can be sent again, as a
 * client may after a call cut off by a restart: each LeadSteps and WorkerSteps write is keyed or checked first (a
 * worker's against its round, the task's claim epoch), a rerun finishes what an earlier one began, and two starts of
 * one task run one after the other. A process death between Rex opening a pane and SQLite recording it can
 * still leave an unrecorded pane.
 */
import * as Os from "node:os"
import { BunHttpServer } from "@effect/platform-bun"
import * as Allowances from "@orchestration/agents/Allowances"
import { launchRex, launchSettings } from "@orchestration/agents/AppLaunch"
import * as Checkouts from "@orchestration/agents/Checkouts"
import { boardCli, Claims, ReleaseClaim } from "@orchestration/agents/Claims"
import { GitHub } from "@orchestration/agents/GitHub"
import {
  closeWorker,
  Endpoint,
  failedOn,
  type Finished,
  LaunchBoard,
  LaunchError,
  launchWorker,
  Request,
  resumeWorker,
  type Settings,
  settings,
  toolsOf
} from "@orchestration/agents/Launch"
import { Launches } from "@orchestration/agents/Launches"
import { layerAs, LeadBoard } from "@orchestration/agents/LeadBoard"
import * as Lead from "@orchestration/agents/LeadSteps"
import * as Levels from "@orchestration/agents/Levels"
import * as Programs from "@orchestration/agents/Programs"
import type { Rex } from "@orchestration/agents/Rex"
import { RepoChecks } from "@orchestration/agents/SubmitChecks"
import * as WorkerPane from "@orchestration/agents/WorkerPane"
import * as Worker from "@orchestration/agents/WorkerSteps"
import { Board } from "@orchestration/core"
import { type Role, tokenHash } from "@orchestration/core/LaunchRecord"
import { inFlight, timeDrain } from "@orchestration/core/ListenerDrain"
import type { Pane } from "@orchestration/core/Pane"
import { State } from "@orchestration/core/State"
import { Token } from "@orchestration/core/state/Launches"
import {
  Config,
  Context,
  Effect,
  type FileSystem,
  Latch,
  Layer,
  LayerMap,
  Option,
  Predicate,
  Schema,
  SchemaAST,
  Stream
} from "effect"
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai"
import { type Headers, HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChildProcessSpawner } from "effect/process"
import type { SchemaError } from "effect/Schema"
import type { SqlError } from "effect/sql"

/** Who a request is from, as its launch's token names it: a lead, or a worker on its task. */
export class Agent extends Context.Service<Agent, Token>()("@orchestration/mcp/Mcp/Agent") {}

/** A bearer token in an `Authorization` header, as launch.sh makes them (base64url). */
const decodeBearer = Schema.decodeUnknownOption(
  Schema.TemplateLiteralParser(["Bearer ", Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{16,}$/u))])
)

/**
 * The caller a bearer token names, or none: no token, an unknown one (never given, or forgotten since: a resume, a
 * close), or a launch on another Board than `board`, this server's.
 */
const callerFrom = (
  state: State["Service"],
  board: string,
  authorization: string | undefined
): Effect.Effect<Option.Option<Token>, SqlError.SqlError | SchemaError> =>
  Option.match(decodeBearer(authorization), {
    onNone: () => Effect.succeedNone,
    onSome: ([, token]) =>
      Effect.map(
        state.launches.token(tokenHash(token)),
        Option.filter((known) => known.board === board)
      )
  })

export const endSubscription = (
  headers: Headers.Headers,
  response: HttpServerResponse.HttpServerResponse,
  stopping: Effect.Effect<void>
) => {
  // Effect checks the 2026 routing headers against the JSON-RPC request. A tool may also return SSE.
  const body = response.body
  if (
    headers["mcp-protocol-version"] !== McpProtocol.v2026_07_28.protocolVersion ||
    headers["mcp-method"] !== "subscriptions/listen" ||
    !Predicate.isTagged(body, "Stream")
  ) {
    return response
  }
  return HttpServerResponse.setBody(
    response,
    HttpBody.stream(Stream.interruptWhen(body.stream, stopping), body.contentType, body.contentLength)
  )
}

/**
 * Looks the caller up on every request: a launch removed since (a resume, a close) is refused at once (401). A
 * database that cannot be read is 503, and logged: the token may be good.
 */
const authenticate = (board: string, stopping: Effect.Effect<void>) =>
  HttpRouter.middleware<{ provides: Agent }>()(
    Effect.gen(function* () {
      const state = yield* State
      return (effect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const response = yield* callerFrom(state, board, request.headers.authorization).pipe(
            Effect.matchEffect({
              onFailure: (error) =>
                Effect.as(
                  Effect.logWarning(`MCP: cannot read the launch tokens: ${error.message}`),
                  HttpServerResponse.text("The Board app cannot read its launch tokens now: try again.", {
                    status: 503
                  })
                ),
              onSuccess: Option.match({
                onSome: (caller) => Effect.provideService(effect, Agent, caller),
                onNone: () =>
                  Effect.succeed(
                    HttpServerResponse.text("No Board launch is known for this token.", {
                      status: 401,
                      headers: { "www-authenticate": 'Bearer realm="orchestration"' }
                    })
                  )
              })
            })
          )
          return endSubscription(request.headers, response, stopping)
        })
    })
  )

/** A role is shown, and may call, the tools its launch lists. */
const RoleOnly = McpServer.visibility(({ target }) => Effect.map(Agent, ({ role }) => toolsOf(role).includes(target)))
/** A step of the other role's, which its visibility hides: refused all the same. */
const notYours = (role: Role) => Effect.fail(new Lead.LeadError({ message: `this step is a ${role}'s` }))

/**
 * A step as a tool: its input Schema (with its description, the tool's), extra properties refused at decode, a
 * refusal as an error result, and safe to send again.
 */
const step = <const Name extends string, P extends Schema.Top, S extends Schema.Top = typeof Schema.String>(
  name: Name,
  parameters: P,
  success?: S
) =>
  Tool.make(name, {
    description: SchemaAST.resolveDescription(parameters.ast) ?? name,
    parameters,
    success: success ?? Schema.String,
    failure: Lead.LeadError,
    dependencies: [Agent]
  })
    .annotate(Tool.Strict, true)
    .annotate(Tool.Idempotent, true)

const { LeadInputs: inputs } = Lead

export const LeadTools = Toolkit.make(
  step("ask_owner", inputs.ask_owner),
  step("answered", inputs.answered),
  step("withdraw", inputs.withdraw),
  step("note_show", inputs.note_show, Lead.NoteShown).annotate(Tool.Readonly, true),
  step("note_write", inputs.note_write),
  step("launch_worker", inputs.launch_worker).annotate(Tool.Idempotent, false),
  step("resume_worker", inputs.resume_worker).annotate(Tool.Idempotent, false),
  step("close_worker", inputs.close_worker).annotate(Tool.Destructive, true),
  step("wait_on_prs", inputs.wait_on_prs),
  step("park", inputs.park),
  step("accept", inputs.accept)
)

const { WorkerInputs: worker } = Worker

export const WorkerTools = Toolkit.make(
  step("task", worker.task, Worker.TaskView).annotate(Tool.Readonly, true),
  step("claim", worker.claim),
  step("reply", worker.reply),
  step("submit", worker.submit),
  step("ask_lead", worker.ask_lead),
  step("track_pr", worker.track_pr),
  step("fail", worker.fail),
  // A lead has it too (`toolsOf`): one name takes one registration.
  step("make_checkout", worker.make_checkout)
)

export const endpointOf = (port: number) => `http://127.0.0.1:${port}/mcp`

/** What launch_worker's launch needs besides its settings and the lead's Board: the files, Rex and the launches. */
type Outside = ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Rex | State
type Launching = Context.Context<Outside>

/**
 * Use the caller's own Board clients. The lead's PATH, which a pane may write to, is only the new pane's.
 * The worker gets this app's MCP endpoint, including when the app runs on a disposable port.
 */
const runWorker = (
  launching: Launching,
  endpoint: string,
  agent: Token,
  expected: Option.Option<Pane>,
  run: (env: Settings) => Effect.Effect<Finished, LaunchError, Outside | LaunchBoard | Endpoint>
) =>
  Effect.gen(function* () {
    const env = yield* launchSettings({
      BOARD_PROFILE: agent.profile,
      BOARD_URL: agent.board,
      BOARD_PANE_PATH: agent.path,
      BOARD_MCP_URL: endpoint
    }).pipe(Effect.mapError(failedOn("cannot read the launch's settings")))
    const board = yield* Board
    const lead = yield* LeadBoard
    return yield* run(env).pipe(
      Effect.provideService(LaunchBoard, LaunchBoard.clients(board, lead, expected)),
      Effect.provideService(Endpoint, Endpoint.self),
      Effect.provide(launching),
      Effect.uninterruptible
    )
  })

const launcherOf = (launching: Launching, endpoint: string, agent: Token): Lead.Launcher => ({
  channel: agent.channel,
  levels: Effect.suspend(() => Levels.read(process.env.HOME ?? Os.homedir())).pipe(Effect.provide(launching)),
  allowances: (of) =>
    settings.pipe(
      Effect.orDie,
      Effect.flatMap((env) => Allowances.read(env, of)),
      Effect.provide(launching)
    ),
  installed: settings.pipe(
    Effect.orDie,
    Effect.map((env) => Programs.installed({ ...env, panePath: agent.path })),
    Effect.provide(launching)
  ),
  inspect: (root, worker) => WorkerPane.inspect(agent, root, worker).pipe(Effect.provide(launching)),
  follows: (earlier, next, profile) =>
    WorkerPane.follows(agent, earlier, next, profile).pipe(Effect.provide(launching)),
  launch: (worker, beforeOpen, follows) =>
    runWorker(launching, endpoint, agent, Option.none(), (env) =>
      Option.match(agent.rex_session, {
        onNone: () => refuse("your launch's Rex session is not recorded yet: try again in a moment"),
        onSome: (session) =>
          launchWorker(
            Request.cases.Worker.make({
              ...worker,
              cwd: Option.some(agent.cwd),
              session: Option.some(session)
            }),
            env,
            beforeOpen.pipe(Effect.mapError(failedOn("rechecking worker task"))),
            follows
          )
      })
    )
})

const manage = (launching: Launching, endpoint: string, agent: Token, ...request: WorkerPane.Operation) => {
  const [operation, input] = request
  return Lead.withTaskLock(
    input.task,
    Effect.gen(function* () {
      const resolved = yield* WorkerPane.resolve(agent, request).pipe(Effect.provide(launching))
      if (Option.isNone(resolved)) return `#${input.task} was already resumed. Restored its pane label`
      const record = resolved.value
      const { launched, notes } = yield* runWorker(launching, endpoint, agent, Option.some(record.block), (env) => {
        if (operation === "resume") return resumeWorker(record, env, input.session)
        return closeWorker(record, env)
      }).pipe(Effect.mapError((error) => new Lead.LeadError({ message: error.sentence })))
      return [...notes, `${operation}d #${input.task} (${launched.pane})`].join("\n")
    })
  )
}

const refuse = (message: string) => Effect.fail(new LaunchError({ message, notes: [] }))

/** The Board as each profile (`layerAs`), built at its first call and let go after an idle hour: one per role. */
const profileBoards = () => LayerMap.make(layerAs, { idleTimeToLive: "1 hour" })
type ProfileBoards = Effect.Success<ReturnType<typeof profileBoards>>

/** `step` as `profile`: its Board and its own writes, and `extra`, what its role's steps need besides. */
const asProfile = <A, R>(
  tools: ReturnType<typeof inFlight>,
  boards: ProfileBoards,
  profile: string,
  step: Effect.Effect<A, Lead.LeadError, Board | LeadBoard | R>,
  extra: Context.Context<R>
): Effect.Effect<A, Lead.LeadError> =>
  Effect.scoped(
    Effect.flatMap(boards.contextEffect(profile), (services) =>
      Effect.provideContext(step, Context.merge(services, extra))
    )
  ).pipe(tools.track)

const leadHandlers = (endpoint: string, tools: ReturnType<typeof inFlight>) =>
  LeadTools.toLayer(
    Effect.gen(function* () {
      const launching: Launching = yield* Effect.context<Outside>()
      const services = yield* Effect.context<Launches | ReleaseClaim | GitHub | Checkouts.Needs>()
      const boards = yield* profileBoards()
      /** A step as the caller: its profile's Board, its channel. */
      const asCaller = <A>(
        step: (
          agent: Token
        ) => Effect.Effect<A, Lead.LeadError, Board | LeadBoard | Launches | ReleaseClaim | GitHub | Checkouts.Needs>
      ): Effect.Effect<A, Lead.LeadError, Agent> =>
        Effect.flatMap(
          Agent,
          Token.match({
            lead: (token) => asProfile(tools, boards, token.profile, step(token), services),
            worker: () => notYours("lead")
          })
        )
      return {
        ask_owner: (input) => asCaller((agent) => Lead.ask({ ...input, channel: agent.channel })),
        answered: (input) => asCaller(() => Lead.answered(input)),
        withdraw: (input) => asCaller(() => Lead.withdraw(input)),
        note_show: () => asCaller((agent) => Lead.show(agent.channel)),
        note_write: (input) => asCaller((agent) => Lead.note({ ...input, channel: agent.channel })),
        launch_worker: (input) => asCaller((agent) => Lead.start(input, launcherOf(launching, endpoint, agent))),
        resume_worker: (input) => asCaller((agent) => manage(launching, endpoint, agent, "resume", input)),
        close_worker: (input) =>
          asCaller((agent) => Lead.closeThenClear(input.task, manage(launching, endpoint, agent, "close", input))),
        wait_on_prs: (input) => asCaller(() => Lead.waitOnPrs(input)),
        park: (input) => asCaller(() => Lead.park(input)),
        accept: (input) => asCaller(() => Lead.accept(input))
      }
    })
  )

const workerHandlers = (cli: string, tools: ReturnType<typeof inFlight>) =>
  WorkerTools.toLayer(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const state = yield* State
      const locks = yield* Launches
      const repoChecks = yield* RepoChecks
      const checkouts = yield* Effect.context<Checkouts.Needs>()
      const boards = yield* profileBoards()
      /** A step as the caller, on the task its launch names: its profile's Board and claims, and the repos' checks. */
      const asCaller = <A>(
        step: (
          worker: typeof Token.cases.worker.Type
        ) => Effect.Effect<A, Lead.LeadError, Board | LeadBoard | Claims | RepoChecks | State | Launches>
      ): Effect.Effect<A, Lead.LeadError, Agent> =>
        Effect.flatMap(
          Agent,
          Token.match({
            worker: (token) =>
              asProfile(
                tools,
                boards,
                token.profile,
                step(token),
                Context.make(Claims, Claims.make(spawner, cli, token.profile, Option.some(token.board))).pipe(
                  Context.add(RepoChecks, repoChecks),
                  Context.add(State, state),
                  Context.add(Launches, locks)
                )
              ),
            lead: () => notYours("worker")
          })
        )
      return {
        task: (input) => asCaller((at) => Worker.view(input, at)),
        claim: () => asCaller((worker) => Lead.withTaskLock(worker.task, Worker.claim(worker))),
        reply: (input) => asCaller((at) => Worker.reply(input, at)),
        submit: (input) => asCaller((at) => Worker.submit(input, at)),
        ask_lead: (input) => asCaller((at) => Worker.askLead(input, at)),
        track_pr: (input) => asCaller((at) => Worker.trackPr(input, at)),
        fail: (input) => asCaller((at) => Worker.fail(input, at)),
        make_checkout: (input) =>
          Effect.flatMap(Agent, (agent) => {
            const task = Token.match(agent, { lead: () => Option.none(), worker: ({ task }) => Option.some(task) })
            return asProfile(tools, boards, agent.profile, Lead.makeCheckout(task, input), checkouts)
          })
      }
    })
  )

export interface Options {
  /** The Board this server writes to (its BOARD_URL): a launch's facts must name the same. */
  readonly board: string
  /** Rex as launch_worker's launch uses it. */
  readonly launching: Layer.Layer<Rex, never, ChildProcessSpawner.ChildProcessSpawner>
  /** The board CLI, which a worker's claim, hold and failure run (`Claims`). */
  readonly cli: string
  /** This endpoint's own URL: the one a worker launch_worker launches is given. */
  readonly endpoint: string
  /** The PR heads ask_owner records, read with gh. */
  readonly github: Layer.Layer<GitHub, never, ChildProcessSpawner.ChildProcessSpawner>
  /** The repos' checks lists, which a worker's submit reads (`RepoChecks.layer`: with gh). */
  readonly repoChecks: Layer.Layer<RepoChecks, never, ChildProcessSpawner.ChildProcessSpawner>
}

/** The endpoint, `POST /mcp`, for an `HttpRouter`. */
export const routes = (options: Options, tools = inFlight(), stopping: Effect.Effect<void> = Effect.never) =>
  McpServer.layerHttp({
    name: "orchestration",
    version: "1.0.0",
    instructions:
      "Your Board steps, each done whole as your profile: who you are, and a worker's task, are your launch's, so " +
      "no tool asks for them. A worker's replace the board CLI's writes on its task, but " +
      "files: post those with `board reply --attach` and name that reply in submit. A refusal says why. A call cut " +
      "off may be sent again. Before retrying a launch or resume check the task and rex window list. A crash " +
      "before recording a pane can leave a tab the retry cannot see. Never retarget a stale close or resume.",
    path: "/mcp",
    // The newest revision is sessionless (Claude Code speaks it); the 2025 ones keep a session in this server, which
    // Codex still opens: a restart forgets it, and Codex opens another by itself.
    protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25, McpProtocol.v2025_06_18],
    registrations: McpServer.toolkit(Toolkit.merge(LeadTools, WorkerTools)).pipe(
      Layer.provide(RoleOnly.layer),
      Layer.provide([leadHandlers(options.endpoint, tools), workerHandlers(options.cli, tools)]),
      Layer.provide([
        Launches.layer,
        options.launching,
        options.github,
        options.repoChecks,
        ReleaseClaim.layer(options.cli, Option.some(options.board))
      ])
    )
  }).pipe(Layer.provide(authenticate(options.board, stopping).layer))

/** Configured listener address, or none when this app has no MCP port. */
export const listenerConfig = Effect.gen(function* () {
  const port = yield* Config.option(Config.Port("MCP_PORT"))
  if (Option.isNone(port)) return Option.none()
  const board = yield* Config.schema(Schema.Trimmed.check(Schema.isNonEmpty()), "BOARD_URL")
  return Option.some({ board, port: port.value })
})

/**
 * The endpoint on its own listener, `http://127.0.0.1:$MCP_PORT/mcp`, reading the tokens launch.sh keeps in the state
 * database; nothing without `MCP_PORT` (board-app.service sets 4181), so a second copy of the app does not take the
 * live one's port. With it, `BOARD_URL` must be set: the Board clients read it too, and without it they would pick
 * a Board of their own. `BOARD_CLI` names another board CLI for a worker's claim writes, as it does for the
 * watcher's renew. Needs a `ChildProcessSpawner`, a `FileSystem` and the `State`.
 */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const listen = yield* listenerConfig
    if (Option.isNone(listen)) return Layer.empty
    const { board, port } = listen.value
    const cli = yield* boardCli
    yield* Effect.logInfo(`Agents' MCP endpoint on http://127.0.0.1:${port}/mcp`)
    const tools = inFlight()
    const stopping = yield* Latch.make()
    return HttpRouter.serve(
      routes(
        {
          board,
          cli,
          endpoint: endpointOf(port),
          github: GitHub.layer,
          repoChecks: RepoChecks.layer.pipe(Layer.provide(GitHub.layer)),
          launching: launchRex
        },
        tools,
        stopping.await
      )
    ).pipe(
      Layer.provide(Checkouts.WorkDir.layer),
      timeDrain("mcp", Option.some(tools)),
      // Open before Bun drains. A subscription admitted during shutdown sees the same open latch.
      Layer.tap(() => Effect.addFinalizer(() => stopping.open)),
      Layer.provide(BunHttpServer.layer({ hostname: "127.0.0.1", port }))
    )
  })
)
