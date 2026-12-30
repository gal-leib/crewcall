/**
 * The director's actions as they take them: in the shadow app's own pages, in a headless browser (Chrome.ts), on asks a lead
 * of the run puts with the tested app's MCP tools and submissions a worker of the run makes by hand, one task each:
 *
 * - a decision (`owner-question@1`) and decisions (`@2`, two questions), answered by option;
 * - reviews with the lead's verdict (`owner-review@2`): one accepted, one sent back with their words;
 * - the other asks: a decision with no question block (Unread, answered in words), a submission the lead put as a
 *   question (Choice, accepted by an option) and one with neither (Submission, accepted);
 * - a later task the director starts, which the lead takes with launch_worker (a Haiku worker, in the run's session).
 *
 * For each: Today's card and the Task page show the ask as what it is (and the API's ask says so, in its `AskBody`);
 * the director clicks or writes their answer there; the page holds it for its Undo, then the Board has one owner-action reply that
 * mentions the lead; the Task page says it waits for the lead, Today has no card for it and lists their answer as
 * pending; the lead takes it with its tool, and then the Task page no longer waits, the Board has the task as it
 * should be (completed, sent back, started) and their answer is no longer pending.
 */
import type * as Lead from "@orchestration/agents/LeadSteps"
import * as Action from "@orchestration/core/Action"
import { Hold } from "@orchestration/core/Domain"
import * as Owner from "@orchestration/core/Owner"
import { AskBody } from "@orchestration/core/Today"
import { Array, Effect, type FileSystem, Layer, Option, Record, Result, Schema, type Scope } from "effect"
import type { Locator, Page } from "playwright-core"
import { newPane, poll } from "./Agents.ts"
import * as App from "./App.ts"
import { blocksOf, Board, repliesByOwner } from "./Board.ts"
import { throwaway } from "./Cases.ts"
import { Chrome, step, WAIT } from "./Chrome.ts"
import { type E2eError, mismatch, TimedOut, undecodable } from "./Errors.ts"
import { leadOf } from "./Mcp.ts"
import { type Group, Recorder } from "./Report.ts"
import { Rex } from "./Rex.ts"
import { World } from "./World.ts"

const group: Group = "the director's actions"

/** The channel of the director cases' tasks, the run's own; its lead is `<channel>-lead`, as a lead's listener hears it. */
const channelOf = (run: string) => `e2e${run}o`

const option = (name: string, happens: string) => ({ name, happens, cost: "Nothing: a test." })
const question = (asked: string, first: string, second: string) => ({
  question: asked,
  why: "An end-to-end test asks it; any answer will do.",
  options: [option(first, "The test goes on with it."), option(second, "The test goes on with it too.")],
  recommend: { option: first, because: "it is the first" },
  know: [],
  dontKnow: []
})
const ONE = question("Which step does the e2e test take?", "Small step", "Big step")
const TWO = question("Which pace does the e2e test keep?", "Keep it", "Speed up")
const ACCEPTED = "The e2e submission is what the test asked for."
const SENT_BACK = "The e2e submission misses a part: send it back."
const BY_HAND = "e2e: a decision put by hand"

/** What a page shows: a button, by its whole name; words, anywhere in it. */
const Sight = Schema.TaggedUnion({ Button: { name: Schema.String }, Words: { text: Schema.String } })
type Sight = typeof Sight.Type
const button = (name: string) => Sight.cases.Button.make({ name })
const words = (text: string) => Sight.cases.Words.make({ text })

/** What the director does on a page: a click on a button; words written in the ask's box, then sent with a button. */
const Move = Schema.TaggedUnion({
  Click: { name: Schema.String },
  Write: { text: Schema.String, send: Schema.String }
})
type Move = typeof Move.Type
const click = (name: string) => Move.cases.Click.make({ name })

/** Where the director acts: on the ask's card on Today, or on its Task page. */
type Where = "today" | "task"

/** How the lead takes their answer: done and completed, sent back to the worker, a worker started. */
type Taken = "complete" | "back" | "start"

/** One ask and the director's answer to it, or a task they start. */
interface Case {
  readonly name: string
  /** What the app's API says it is (its `AskBody`); none for a start. */
  readonly shape: Option.Option<App.Shape>
  /** A worker's submission comes first: the task held for review by the worker. */
  readonly submitted: boolean
  /** How the lead puts the ask, on the task as it stands then; none for a start. */
  readonly ask: Option.Option<(put: Put, task: string) => Effect.Effect<void, E2eError>>
  /** What its card on Today shows (none: no card, a start). */
  readonly today: ReadonlyArray<Sight>
  /** What its Task page shows. */
  readonly taskPage: ReadonlyArray<Sight>
  /** Where the director answers, and how. */
  readonly on: Where
  readonly moves: ReadonlyArray<Move>
  /** The action the director's reply carries. */
  readonly action: Action.Action["_tag"]
  readonly taken: Taken
}

const cases: ReadonlyArray<Case> = [
  {
    name: "a decision",
    shape: Option.some("Decision"),
    submitted: false,
    ask: Option.some((put, task) => put.tool(task, ONE)),
    today: [words(ONE.question), button("Small step"), button("Big step")],
    taskPage: [words(ONE.question), words("Small step"), words("Big step")],
    on: "today",
    moves: [click("Small step")],
    action: "Decision",
    taken: "complete"
  },
  {
    name: "decisions (two questions)",
    shape: Option.some("Decision"),
    submitted: false,
    ask: Option.some((put, task) => put.tool(task, { about: "The e2e test's step and pace", questions: [ONE, TWO] })),
    today: [words(ONE.question), words(TWO.question)],
    taskPage: [words("2 questions, one pick each"), words(ONE.question), words(TWO.question)],
    on: "task",
    moves: [click("Big step"), click("Keep it")],
    action: "Decisions",
    taken: "complete"
  },
  {
    name: "a review with the lead's verdict, accepted",
    shape: Option.some("Review"),
    submitted: true,
    ask: Option.some((put, task) =>
      put.tool(task, {
        verdict: ACCEPTED,
        accept: { happens: "The test task completes.", cost: "Nothing: a test." }
      })
    ),
    today: [words(ACCEPTED), button("Accept"), button("Send back")],
    taskPage: [words("The lead's verdict"), words(ACCEPTED), button("Accept")],
    on: "today",
    moves: [click("Accept")],
    action: "Accept",
    taken: "complete"
  },
  {
    name: "a review with the lead's verdict, sent back with the director's words",
    shape: Option.some("Review"),
    submitted: true,
    ask: Option.some((put, task) => put.tool(task, { verdict: SENT_BACK })),
    today: [words(SENT_BACK), button("Accept"), button("Send back")],
    taskPage: [words("The lead's verdict"), words(SENT_BACK), button("Send back")],
    on: "task",
    moves: [
      Move.cases.Write.make({
        text: "e2e: send it back for the missing part",
        send: "Send back"
      })
    ],
    action: "SendBack",
    taken: "back"
  },
  {
    name: "a decision with no question block (Unread), answered in words",
    shape: Option.some("Unread"),
    submitted: false,
    ask: Option.some((put, task) => put.byHand(task, Option.none(), Option.some("decision"))),
    today: [words("Read the question")],
    taskPage: [words("waiting on you"), words("blocked · decision")],
    on: "today",
    moves: [
      Move.cases.Write.make({
        text: "e2e: my answer, in my words",
        send: "Send as answer"
      })
    ],
    action: "DecisionInWords",
    taken: "complete"
  },
  {
    name: "a submission the lead put as a question (Choice), accepted by an option",
    shape: Option.some("Choice"),
    submitted: true,
    // ask_owner asks a submission only with an owner-review@2: a question on one is a lead's by hand.
    ask: Option.some((put, task) => put.byHand(task, Option.some(ONE), Option.none())),
    today: [button("Accept: Small step"), button("Accept: Big step")],
    taskPage: [words(`Your choice: ${ONE.question}`), button("Accept: Small step")],
    on: "today",
    moves: [click("Accept: Small step")],
    action: "Accept",
    taken: "complete"
  },
  {
    name: "a submission with no verdict or question (Submission), accepted",
    shape: Option.some("Submission"),
    submitted: true,
    ask: Option.some((put, task) => put.byHand(task, Option.none(), Option.none())),
    today: [button("Accept"), button("Send back")],
    taskPage: [button("Accept"), button("Send back")],
    on: "task",
    moves: [click("Accept")],
    action: "Accept",
    taken: "complete"
  },
  {
    name: "a later task the director starts",
    shape: Option.none(),
    submitted: false,
    ask: Option.none(),
    today: [],
    taskPage: [button("Start this task")],
    on: "task",
    moves: [click("Start this task"), click("Start it")],
    action: "Start",
    taken: "start"
  }
]

const encodeQuestion = Schema.encodeEffect(Schema.fromJsonString(Owner.Question))

/**
 * How a lead puts an ask: with ask_owner and the block's data, or by hand (an `owner-question@1` block it writes,
 * `ask=owner`, a hold of that kind).
 */
interface Put {
  readonly tool: (task: string, data: (typeof Lead.AskInput.Encoded)["data"]) => Effect.Effect<void, E2eError>
  readonly byHand: (
    task: string,
    question: Option.Option<Owner.Question>,
    hold: Option.Option<string>
  ) => Effect.Effect<void, E2eError>
}

// --- In the page ----------------------------------------------------------------------------------------------------

/** Waits until `scope` shows `sight`: what it saw, for evidence. */
const see = (scope: Locator, sight: Sight) =>
  Sight.match(sight, {
    Button: ({ name }) =>
      Effect.as(
        step(`a button "${name}"`, () =>
          scope.getByRole("button", { name, exact: true }).first().waitFor({ timeout: WAIT })
        ),
        `[${name}]`
      ),
    Words: ({ text }) =>
      Effect.as(
        step(`"${text}"`, () => scope.getByText(text).first().waitFor({ timeout: WAIT })),
        `"${text}"`
      )
  })

/** Everything `sights` names, in `scope`: what it saw. */
const seeAll = (scope: Locator, sights: ReadonlyArray<Sight>) =>
  Effect.map(
    Effect.forEach(sights, (sight) => see(scope, sight)),
    (seen) => seen.join(", ")
  ).pipe(
    // What it showed instead, for the evidence.
    Effect.catchTag("Mismatch", (error) =>
      Effect.flatMap(
        Effect.orElseSucceed(
          step("what the page shows", () => scope.innerText({ timeout: 5_000 })),
          () => "(unreadable)"
        ),
        (text) => mismatch(`${error.message}; it shows: ${text.split("\n").join(" | ").slice(0, 1200)}`)
      )
    )
  )

/** A button in `scope`, by its whole name. */
const buttonIn = (scope: Locator | Page, name: string) => scope.getByRole("button", { name, exact: true }).first()

/** The director's move in `scope` of `page`. */
const moveOn = (scope: Locator, move: Move) =>
  Move.match(move, {
    Click: ({ name }) => step(`a click on "${name}"`, () => buttonIn(scope, name).click({ timeout: WAIT })),
    Write: ({ text, send }) =>
      Effect.gen(function* () {
        yield* step(`"${text}" written in the box`, () =>
          scope.getByRole("textbox", { name: "Anything to add?", exact: true }).first().fill(text, { timeout: WAIT })
        )
        yield* step(`a click on "${send}"`, () => buttonIn(scope, send).click({ timeout: WAIT }))
      })
  })

/** The card of `task` on Today: the one ask whose links name it. */
const cardOf = (page: Page, task: string) =>
  page
    .locator("article.ask")
    .filter({ has: page.locator(`a[href="/tasks/${task}"], a[href="/?open=${task}"]`) })
    .first()

/** What the lead does once it took the director's answer, in a word for evidence and a check of the task on the Board. */
const leftAs: Record<Taken, string> = { complete: "completed", back: "sent back", start: "started" }

const ownerCases = Effect.gen(function* () {
  const world = yield* World
  const board = yield* Board
  const rex = yield* Rex
  const rec = yield* Recorder
  const browser = yield* Chrome
  const app = yield* App.App
  const session = yield* world.session("owner")
  const channel = channelOf(world.run)
  const lead = `${channel}-lead`
  const worker = `e2e${world.run}-oworker`
  const steps = board.as(lead)
  const call = yield* leadOf(channel, session)
  const taskUrl = (task: string) => `${world.app.site}/tasks/${task}`

  const put: Put = {
    tool: (task, data) => Effect.asVoid(call("ask_owner", { task, data })),
    byHand: (task, question, hold) =>
      Effect.gen(function* () {
        yield* Effect.forEach(Option.toArray(question), (data) =>
          Effect.flatMap(encodeQuestion(data).pipe(undecodable(`the question for #${task}`)), (text) =>
            steps.reply(task, `\`\`\`json#owner-question@1\n${text}\n\`\`\``)
          )
        )
        yield* steps.label(task, { ask: "owner" })
        yield* Effect.forEach(Option.toArray(hold), (kind) => steps.block(task, BY_HAND, Option.some(kind)))
      })
  }

  /** The task, the worker's submission when it has one, and the lead's ask. */
  const prepare = (spec: Case, index: number) =>
    Effect.gen(function* () {
      const task = yield* board.create(
        `${throwaway(world.run)} Action ${index + 1}: ${spec.name}. A worker started on it: end your turn at ` +
          "once, without any tool call.",
        { wake: lead, ...(Option.isNone(spec.ask) ? { later: "1" } : {}) },
        channel
      )
      if (spec.submitted) {
        const by = board.as(worker)
        yield* by.claim(task)
        yield* by.reply(task, `e2e submission ${world.run}: the throwaway result the test asked for.`)
        yield* by.block(task, "e2e: the submission, for review", Option.some("review"))
      }
      yield* Effect.forEach(Option.toArray(spec.ask), (ask) => ask(put, task))
      if (spec.action === "Decisions") {
        const thread = yield* board.read(task)
        const blocks = Array.flatMap(thread.replies, blocksOf).filter((block) => block.schema === "owner-question")
        const hold = thread.message.task?.blocked
        if (
          blocks.length !== 1 ||
          blocks[0]?.version !== 2 ||
          !hold ||
          !Hold.guards.Decision(hold) ||
          hold.words !== "The e2e test's step and pace"
        )
          return yield* mismatch(
            "two questions must produce one owner-question@2 and one decision hold with their subject"
          )
      }
      return task
    })

  /** The card on Today, or the Task page, open in a page of its own until the scope closes. */
  const opened: Record<Where, (task: string) => Effect.Effect<readonly [Page, Locator], E2eError, Scope.Scope>> = {
    today: (task) =>
      Effect.gen(function* () {
        const page = yield* browser.page(`${world.app.site}/?open=${task}`)
        const card = cardOf(page, task)
        yield* step(`#${task}'s card on Today`, () => card.waitFor({ timeout: 60_000 }))
        return [page, card] as const
      }),
    task: (task) => Effect.map(browser.page(taskUrl(task)), (page) => [page, page.locator("body")] as const)
  }

  /** Today's card and the Task page show the ask, and the API says what it is. */
  const shown = (spec: Case, task: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const onToday = Array.isReadonlyArrayNonEmpty(spec.today)
          ? yield* Effect.flatMap(opened.today(task), ([, card]) => seeAll(card, spec.today))
          : "no card (nothing is asked)"
        const [, body] = yield* opened.task(task)
        if (Option.contains(spec.shape, "Unread")) {
          yield* step("open the Board labels when folded", async () => {
            const labels = body.getByText("blocked · decision")
            await labels.first().waitFor({ state: "attached", timeout: WAIT })
            const details = body.locator("details:not([open])").filter({ hasText: "blocked · decision" })
            if (await details.count()) await details.locator("summary").click({ timeout: WAIT })
          })
        }
        const onPage = yield* seeAll(body, spec.taskPage)
        const api = yield* Option.match(spec.shape, {
          onNone: () =>
            Effect.flatMap(app.task(task), (page) =>
              Option.match(App.startOf(page), {
                onNone: () => mismatch(`/api/tasks/${task} offers no start`),
                onSome: (start) => Effect.succeed(`a start, to ${start.lead}`)
              })
            ),
          onSome: (expected) =>
            Effect.gen(function* () {
              const today = yield* poll(
                `#${task} in /api/today`,
                "1 minute",
                Effect.map(app.today, ({ asks }) => App.askOn(asks, task))
              )
              const onPage = Option.fromNullOr((yield* app.task(task)).body)
              const pageWords = Option.match(onPage, { onNone: () => "no ask", onSome: App.bodyWords })
              const said = `/api/today: ${App.bodyWords(today.body)}; /api/tasks: ${pageWords}`
              const right = AskBody.guards[expected]
              return right(today.body) && Option.exists(onPage, right)
                ? said
                : yield* mismatch(`not ${expected}: ${said}`)
            })
        })
        return `Today's card: ${onToday}\nthe Task page: ${onPage}\nthe API: ${api}`
      })
    )

  /** The director's answer on `task` that Today says waits for its lead. */
  const pendingAnswer = (task: string) =>
    Effect.map(app.today, ({ pending }) => Array.findFirst(pending, (answer) => answer.id === task))

  /** The director's moves on their page, held for the Undo and then written: the director's reply on the Board. */
  const act = (spec: Case, task: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [page, scope] = yield* opened[spec.on](task)
        yield* Effect.forEach(spec.moves, (move) => moveOn(scope, move), { discard: true })
        yield* step("the Undo bar (Sent to …)", () => page.getByText("Sent to").first().waitFor({ timeout: WAIT }))
        // The page stays open through the Undo window: one that closes inside it sends nothing.
        const actions = Effect.map(board.read(task), (thread) =>
          Array.filter(repliesByOwner(thread), (reply) =>
            Array.some(blocksOf(reply), (block) => block.schema === "owner-action")
          )
        )
        const first = yield* poll(`The director's reply on #${task}`, "45 seconds", Effect.map(actions, Array.head))
        // The page sends each move once: another action a moment later would be a second send.
        yield* Effect.sleep("3 seconds")
        const all = yield* actions
        return all.length === 1
          ? first
          : yield* mismatch(
              `${all.length} actions of the director's on #${task}: ${Array.map(all, (reply) => `#${reply.id}`).join(" ")}`
            )
      })
    )

  /** launch_worker, in the run's session: what it said, and the worker's pane. */
  const start = (task: string) =>
    Effect.gen(function* () {
      const before = yield* rex.blocks(session)
      const profile = `e2e${world.run}-ostarted`
      const said = yield* call("launch_worker", {
        task,
        profile,
        part_of: "none",
        level: "simple",
        model: "haiku",
        cli: world.claudeArgs
      })
      const pane = yield* newPane(profile, session, before).pipe(
        Effect.catchTag("TimedOut", (error) =>
          Effect.fail(
            new TimedOut({ what: error.what, limit: error.limit, last: `${error.last}; launch_worker said: ${said}` })
          )
        )
      )
      return `${said}; ${pane.block} runs ${profile}`
    })

  /** How the lead takes the director's answer: answered (with complete but on a send-back), or launch_worker. */
  const take: Record<Taken, (task: string) => Effect.Effect<string, E2eError, Rex | FileSystem.FileSystem>> = {
    complete: (task) => call("answered", { task, did: "e2e: done with the director's answer", complete: "e2e: done" }),
    back: (task) => call("answered", { task, did: "e2e: sent back to the worker, as the director asked" }),
    start
  }

  /** The task on the Board after the lead took the answer: no longer asked, not held, and as it is left. */
  const after = (spec: Case, task: string) =>
    Effect.gen(function* () {
      const thread = yield* board.read(task)
      const labels = thread.message.labels
      const root = Option.fromNullishOr(thread.message.task)
      const state = Option.map(root, (each) => each.state)
      const held = Option.isSome(Option.flatMap(root, (each) => Option.fromNullishOr(each.blocked)))
      const said = `#${task} ${Option.getOrElse(state, () => "no task")}${held ? ", held" : ""}; labels ${Record.keys(labels).join(" ")}`
      if (Record.has(labels, "ask")) return yield* mismatch(`still ask=owner: ${said}`)
      if (held) return yield* mismatch(`still held: ${said}`)
      const right: Record<Taken, boolean> = {
        complete: Option.contains(state, "completed"),
        // Back with its worker: open again, neither done nor dropped.
        back: Option.exists(state, (each) => each !== "completed" && each !== "canceled"),
        start: !Record.has(labels, "later")
      }
      return right[spec.taken] ? said : yield* mismatch(`not ${leftAs[spec.taken]}: ${said}`)
    })

  /**
   * The Task page's answer line, opened anew: whether it waits for the lead (`by pending`, which says so) or the lead
   * acted on it (`by quiet`), and its words.
   */
  const answerLine = (task: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const page = yield* browser.page(taskUrl(task))
        const line = page.locator("p.free > span.by").first()
        yield* step("the Task page's answer line", () => line.waitFor({ timeout: WAIT }))
        const classes = yield* step("its class", () => line.getAttribute("class"))
        const text = yield* step("its words", () => line.innerText())
        const pending = Option.exists(Option.fromNullOr(classes), (names) => names.split(" ").includes("pending"))
        return { pending, text }
      })
    )

  const acted = (spec: Case, task: string) =>
    Effect.gen(function* () {
      const reply = yield* act(spec, task)
      const action = Option.fromNullOr(Action.of(reply))
      if (!Option.exists(action, Action.Action.guards[spec.action]))
        return yield* mismatch(
          `#${reply.id} carries ${Option.match(action, { onNone: () => "no action", onSome: Action.label })}, not ${spec.action}`
        )
      const last = Option.getOrElse(Array.last(reply.text.trimEnd().split("\n")), () => "")
      if (!last.includes(`+${lead}]`)) return yield* mismatch(`its last line does not mention ${lead}: ${last}`)
      yield* poll(`the answer on #${task} pending`, "1 minute", pendingAnswer(task))
      const { asks } = yield* app.today
      if (Option.isSome(App.askOn(asks, task)))
        return yield* mismatch(`#${task} is still in Today's asks after the answer`)
      const waits = yield* answerLine(task)
      if (!waits.pending || !waits.text.includes(`waiting for ${lead}`))
        return yield* mismatch(`the Task page's answer line is not waiting for ${lead}: "${waits.text}"`)
      const leadSaid = yield* take[spec.taken](task)
      yield* poll(
        `the answer on #${task} no longer pending`,
        "1 minute",
        Effect.map(pendingAnswer(task), Option.match({ onNone: () => Option.some(true), onSome: () => Option.none() }))
      )
      const onBoard = yield* after(spec, task)
      const quiet = yield* poll(
        `the Task page of #${task} no longer waiting for ${lead}`,
        "1 minute",
        Effect.map(answerLine(task), (line) =>
          line.pending || line.text.includes("waiting for") ? Option.none() : Option.some(line.text)
        )
      )
      return [
        `#${reply.id} by the director, from the page: ${Option.match(action, { onNone: () => "", onSome: Action.label })} (${spec.action}), mentions ${lead}`,
        `then Today: pending, no card; the Task page: "${waits.text}"`,
        `the lead: ${Option.getOrElse(Array.head(leadSaid.split("\n")), () => "")}`,
        `then Today: no longer pending; the Task page: "${quiet}"; the Board: ${onBoard}`
      ].join("\n")
    })

  yield* Effect.forEach(
    cases,
    (spec, index) =>
      Effect.gen(function* () {
        // The ask is put once; when it cannot be, both its checks say why.
        const made = yield* Effect.result(prepare(spec, index))
        const on = <A, R>(run: (id: string) => Effect.Effect<A, E2eError, R>): Effect.Effect<A, E2eError, R> =>
          Result.match(made, { onFailure: (error) => Effect.fail(error), onSuccess: run })
        yield* rec.check(
          { group, name: `${spec.name}: Today's card and the Task page show it` },
          on((id) => Effect.map(shown(spec, id), (said) => ({ value: id, evidence: `#${id}\n${said}` })))
        )
        yield* rec.check(
          {
            group,
            name: `${spec.name}: the director answers on ${spec.on === "today" ? "Today" : "the Task page"}; the lead takes it (${leftAs[spec.taken]})`
          },
          on((id) => Effect.map(acted(spec, id), (said) => ({ value: id, evidence: said })))
        )
      }),
    { concurrency: 4, discard: true }
  )
}).pipe(Effect.scoped)

/** The cases, with a browser and the app's API of their own, closed when they end. */
export const all = Effect.scoped(
  Effect.flatMap(Layer.build(Layer.mergeAll(Chrome.layer, App.App.layer)), (context) =>
    Effect.provideContext(ownerCases, context)
  )
)
