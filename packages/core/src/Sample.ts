/**
 * Sample pages, so every screen can be shown filled without a Board.
 *
 * Every project, name and number is made up. The recipes project comes in two versions: `verbatim`, whose words
 * overflow the limits of `owner-format.md` in places, and `trimmed`, cut to them.
 * `empty` is a day with nothing waiting.
 *
 * Times are relative to now, so the page always reads as today.
 */
import { Array, Effect, Layer, Option, Schema, Stream } from "effect"
import { Action } from "./Action.ts"
import { FileError } from "./BoardError.ts"
import { actorOf, Hold, type Message, type TaskState } from "./Domain.ts"
import * as Jira from "./Jira.ts"
import type { PrStatus } from "./Owner.ts"
import {
  type Attachment,
  type Decided,
  filesOf,
  HeldWhy,
  NotFound,
  partCounts,
  type ProjectPage,
  Standing,
  Start,
  type TaskPage,
  TaskStanding,
  ThreadRow,
  UpNext,
  withRequests,
  type WorkGroup,
  type WorkItem
} from "./Pages.ts"
import * as Pr from "./Pr.ts"
import { type Asked, askedTitle, type Question, type Review } from "./Question.ts"
import * as SampleFiles from "./SampleFiles.ts"
import { NoteBody, type StructuredNote } from "./StateNote.ts"
import * as Steps from "./Steps.ts"
import { defaultTimeZone } from "./Time.ts"
import {
  type Ask,
  AskBody,
  askedIn,
  askKind,
  asksReview,
  parkWords,
  type Project,
  stateOf,
  type Today
} from "./Today.ts"
import { PageSource } from "./TodaySource.ts"

export const Scenario = Schema.Literals(["trimmed", "verbatim", "empty"])
export type Scenario = typeof Scenario.Type

const minutesAgo = (now: number, minutes: number) => new Date(now - minutes * 60_000).toISOString()

// --- recipes ------------------------------------------------------------

const kitchens = "birch, cedar, maple, alder, hazel, rowan, aspen, linden, willow, juniper"

const recipesNote: Record<"verbatim" | "trimmed", StructuredNote> = {
  verbatim: {
    direction:
      "Get the recipe book out, then try it in a few real kitchens. Small kitchens go first, large ones follow.",
    stuck: [
      "The first three chapters (#21, #22, #24) are not tasted yet, and nothing after them can be printed. All three cooks are asked."
    ],
    next: "Ask the cooks about those three again tomorrow. Once you pick kitchens, order their printed copies.",
    leadNotes: null
  },
  trimmed: {
    direction:
      "Get the recipe book out, then try it in a few real kitchens. Small kitchens go first, large ones follow.",
    stuck: [
      "Printing waits for the first three chapters (#21, #22, #24): not tasted yet.",
      "All three cooks are asked."
    ],
    next: "Ask the three cooks again tomorrow, and order the printed copies once you pick kitchens.",
    leadNotes: "Cursor 1103. Workers: recipes-photo-design (parked), recipes-price-list."
  }
}

const kitchenQuestion: Record<"verbatim" | "trimmed", Question> = {
  verbatim: {
    question: "Which kitchens should try the recipe book first?",
    why: "Real cooks work from it, and you know which kitchens have a calm week.",
    options: [
      {
        name: `My 10 (${kitchens})`,
        happens: "Broad mix of sizes; their copies are printed right away.",
        cost: "Two busy kitchens in the first batch."
      },
      {
        name: "Start with 3 small ones",
        happens: "Safer if a recipe is wrong; fewer cooks to call.",
        cost: "Fewer dishes cooked, so the trial proves less."
      },
      { name: "Your own list on the page", happens: null, cost: "A few minutes of your time." }
    ],
    recommendation: {
      option: `My 10 (${kitchens})`,
      reason: "They span sizes and ovens, which is what the trial has to show."
    },
    know: ["26 kitchens asked; the 10 were picked for spread across size and oven."],
    dontKnow: ["Which kitchens close for a holiday that month."],
    details: null
  },
  trimmed: {
    question: "Which kitchens should try the recipe book first?",
    why: "Real cooks work from it, and you know which kitchens have a calm week.",
    options: [
      {
        name: "My 10 kitchens",
        happens: "Broad mix of sizes; their copies are printed right away.",
        cost: "Two busy kitchens in the first batch."
      },
      {
        name: "Start with 3 small ones",
        happens: "Safer if a recipe is wrong; fewer cooks to call.",
        cost: "Fewer dishes cooked, so the trial proves less."
      },
      {
        name: "Your own list",
        happens: "You pick kitchens on the trial page; the printing waits for it.",
        cost: "A few minutes of your time."
      }
    ],
    recommendation: { option: "My 10 kitchens", reason: "they span sizes and ovens, which the trial has to show." },
    know: ["26 kitchens asked; the 10 were picked for spread across size and oven."],
    dontKnow: ["Which kitchens close for a holiday that month."],
    details: `The 10: ${kitchens}.`
  }
}

// --- invented reviews, as on the canvas --------------------------------------

const photoJobReview: Review = {
  verdict: "The design is sound. One choice is yours: the retry limit.",
  detail:
    "The design is sound. I checked it against the upload steps and the lock's rules. One choice is yours: what the job does after repeated failures.",
  accept: null,
  choice: {
    question: "the retry limit",
    why: null,
    options: [
      {
        name: "Stop after 3 tries and alert",
        happens: "A failing kitchen stops and you hear about it the same day.",
        cost: "One manual restart per failure."
      },
      {
        name: "Keep retrying with backoff",
        happens: "The job never stops on its own. No manual restarts.",
        cost: "A broken kitchen can go unnoticed until the missed-run alert fires."
      }
    ],
    recommendation: { option: "Stop after 3 tries and alert", reason: "you hear about a broken kitchen the same day." },
    know: [],
    dontKnow: [],
    details: null
  }
}

const boardAppReview: Review = {
  verdict: "It covers what you asked for, with three open questions listed.",
  detail:
    "It covers what you asked for: four screens, light and dark, Mac and iPhone. Three questions are left open and listed at the end; none blocks a first build.",
  accept: {
    happens: "A worker starts the first build from this design: four screens, light and dark.",
    cost: "The three open questions wait for the build; one may mean redoing a screen."
  },
  choice: null
}

const orchestrationNote: StructuredNote = {
  direction: "Build the Board app on Effect, then move the orchestration scripts onto its shared core.",
  stuck: [],
  next: "Review milestone 2 with you when it submits; then build the note parser.",
  leadNotes: [
    "Lead: orchestration-lead. Owns orchestration flow and fixes, Board management, and the Board app.",
    "Repo: acme/orchestration (~/work/orchestration). Bun workspace: packages/core, apps/app, apps/cli later.",
    "Design: the summary is attached to #287.",
    "Milestones: 1 done (#340). 2 look (#344, worker orchestration-app-colors). 3 note and question format: parser next. 4 actions. 5 phone. 6 scripts on the core.",
    "Active workers: #344. Parked: none. Later tasks: none."
  ].join("\n")
}

// --- projects --------------------------------------------------------------

type ProjectSeed = {
  readonly channel: string
  readonly note: StructuredNote
  readonly noteAge: number
  readonly active: number
  readonly parked: number
}

const project = (now: number, seed: ProjectSeed, asks: ReadonlyArray<Ask>): Project => {
  const owner = asks.filter((ask) => ask.channel === seed.channel && ask.waitingOn === "owner").length
  return {
    channel: seed.channel,
    lead: `${seed.channel}-lead`,
    noteId: `${seed.channel}-note`,
    shown: `${seed.channel}-note@1`,
    noteUpdatedAt: minutesAgo(now, seed.noteAge),
    note: NoteBody.cases.Structured.make(seed.note),
    ...stateOf({ asks: owner, stuck: seed.note.stuck.length > 0, active: seed.active }),
    asks: owner,
    active: seed.active,
    ready: [],
    parked: seed.parked
  }
}

const note = (fields: Partial<StructuredNote> & Pick<StructuredNote, "direction">): StructuredNote => ({
  stuck: [],
  next: null,
  leadNotes: null,
  ...fields
})

const errandsSeed: ProjectSeed = {
  channel: "errands",
  noteAge: 2 * 24 * 60 + 60,
  active: 0,
  parked: 0,
  note: note({ direction: "Small one-off jobs. Nothing open." })
}

const busySeeds = (version: "verbatim" | "trimmed"): ReadonlyArray<ProjectSeed> => [
  { channel: "recipes", note: recipesNote[version], noteAge: 14, active: 2, parked: 4 },
  {
    channel: "billing",
    noteAge: 180,
    active: 0,
    parked: 1,
    note: note({
      direction: "Get the three billing fixes to customers in a release they already expect.",
      next: "Cherry-pick onto the release you pick, then watch CI."
    })
  },
  { channel: "orchestration", noteAge: 40, active: 1, parked: 0, note: orchestrationNote },
  errandsSeed
]

const emptySeeds: ReadonlyArray<ProjectSeed> = [
  {
    channel: "recipes",
    noteAge: 10,
    active: 2,
    parked: 0,
    note: note({
      direction: "Try the recipe book in the 10 kitchens you picked.",
      next: "Run the second test upload once the page change merges."
    })
  },
  {
    channel: "billing",
    noteAge: 60,
    active: 0,
    parked: 1,
    note: note({
      direction: "Fixes are queued for the 3.9 cut.",
      next: "Watch the release's CI on Friday."
    })
  },
  {
    channel: "orchestration",
    noteAge: 30,
    active: 1,
    parked: 0,
    note: note({
      direction: "The worker is redrawing the Board app mock.",
      next: "Send the redrawn mock for your review."
    })
  },
  errandsSeed
]

// --- asks ------------------------------------------------------------------

// Two related decisions put as one ask (`owner-question@2`): one pick each, sent together.
const rolloutAbout = "New search rollout: who gets it first, and how long they soak"
const rolloutAsk: Asked = {
  version: { message: "sample-rollout", revision: Option.some(1), editedAt: Option.none(), reasked: Option.none() },
  about: rolloutAbout,
  questions: [
    {
      question: "Which kitchens get the new search first?",
      why: "It decides which kitchens see the change before the others.",
      options: [
        {
          name: "Small ones first",
          happens: "Five small kitchens get it Monday; the rest after the soak.",
          cost: "The big kitchens wait for the soak."
        },
        {
          name: "Everyone at once",
          happens: "All kitchens get it Monday.",
          cost: "No soak: a bug reaches every kitchen."
        }
      ],
      recommendation: { option: "Small ones first", reason: "a bad week costs least there." },
      know: ["Search passed load tests at twice today's traffic."],
      dontKnow: ["How the kitchen with the most recipes behaves."],
      details: "The five: the smallest kitchens by search volume, one per region."
    },
    {
      question: "How long do the first kitchens soak before the rest?",
      why: "A longer soak is safer but holds the new search back from the rest.",
      options: [
        {
          name: "One week",
          happens: "The rest get it a week after the first kitchens.",
          cost: "One weekly report cycle seen, not two."
        },
        { name: "Two weeks", happens: "The rest get it two weeks later.", cost: "A week's more wait for the rest." },
        { name: "No soak", happens: "The rest get it the next day.", cost: "Weekly reports untested before everyone." }
      ],
      recommendation: { option: "One week", reason: "it covers one weekly report cycle." },
      know: ["The weekly reports are the heaviest search users."],
      dontKnow: ["Whether one cycle shows the slow queries."],
      details: null
    }
  ]
}

const mockFiles = filesOf({ attachments: SampleFiles.mock })
// A decision, or a review with nothing to show beside its verdict.
const noResult = { pictures: [], prs: [], word: Option.none() }

// A request of the director's, and the tasks that serve it beside the trial's question.
const bookRequest = { id: "221", title: "Get the recipe book ready for a trial in real kitchens." }
const bookParts = ["266", "269", "233", "227"]

const asks = (now: number, version: "verbatim" | "trimmed"): Array<Ask> => [
  {
    id: "308",
    channel: "recipes",
    title: "Try the recipe book in real kitchens",
    reason: kitchenQuestion[version].question,
    body: AskBody.cases.Decision.make({
      asked: {
        version: {
          message: "sample-kitchen",
          revision: Option.some(1),
          editedAt: Option.none(),
          reasked: Option.none()
        },
        about: null,
        questions: [kitchenQuestion[version]]
      }
    }),
    waitingOn: "owner",
    state: "blocked",
    lead: "recipes-lead",
    request: Option.some(bookRequest),
    replies: 14,
    since: minutesAgo(now, 50),
    responseVersion: Option.none(),
    ...noResult,
    lastActivityAt: minutesAgo(now, 50),
    links: [
      { label: "The trial page", task: null, href: null },
      { label: "#299: the trial draft", task: "299", href: null }
    ]
  },
  {
    id: "311",
    channel: "recipes",
    title: rolloutAbout,
    reason: rolloutAbout,
    body: AskBody.cases.Decision.make({ asked: rolloutAsk }),
    waitingOn: "owner",
    state: "blocked",
    lead: "recipes-lead",
    request: Option.none(),
    replies: 9,
    since: minutesAgo(now, 40),
    responseVersion: Option.none(),
    ...noResult,
    // The director asked first, and the lead answered.
    word: Option.some({
      action: Action.cases.QuestionFirst.make({ text: "Does the old search stay on while the new one soaks?" }),
      at: minutesAgo(now, 38),
      reply: Option.some({
        text: Option.some("Yes. Both run side by side, and one switch brings everyone back to the old one."),
        at: minutesAgo(now, 37)
      })
    }),
    lastActivityAt: minutesAgo(now, 37),
    links: []
  },
  {
    id: "236",
    channel: "recipes",
    title: "Design for the recipe book's photo job",
    reason: "photo job design",
    body: AskBody.cases.Review.make({ review: photoJobReview, at: minutesAgo(now, 50) }),
    waitingOn: "owner",
    state: "blocked",
    lead: "recipes-lead",
    request: Option.none(),
    replies: 23,
    since: minutesAgo(now, 60),
    responseVersion: Option.none(),
    ...noResult,
    // It came back after the director sent it back.
    word: Option.some({
      action: Action.cases.SendBack.make({ text: "Say what the job does after repeated failures." }),
      at: minutesAgo(now, 300),
      reply: Option.none()
    }),
    lastActivityAt: minutesAgo(now, 50),
    links: []
  },
  {
    id: "287",
    channel: "orchestration",
    title: "Requirements and mock for the Board app",
    reason: "Board app requirements and mock",
    body: AskBody.cases.Review.make({ review: boardAppReview, at: minutesAgo(now, 25) }),
    waitingOn: "owner",
    state: "blocked",
    lead: "orchestration-lead",
    request: Option.none(),
    replies: 31,
    since: minutesAgo(now, 25),
    responseVersion: Option.none(),
    ...noResult,
    pictures: mockFiles,
    prs: [samplePr("acme/board-app#58", now)],
    lastActivityAt: minutesAgo(now, 25),
    links: []
  }
]

// --- project rails -----------------------------------------------------------

const S = Standing.cases
const w = (id: string, title: string, standing: Standing): WorkItem => ({ id, title, standing, starting: false })

type Rails = Record<string, ReadonlyArray<WorkGroup>>

const group = (kind: WorkGroup["kind"], items: ReadonlyArray<WorkItem>): WorkGroup => ({ kind, items })

// The follower's PR threads, as the sample's tasks name them.
const samplePrs = (now: number): Record<string, PrStatus> => {
  const pr = (key: string, fields: Partial<PrStatus>): PrStatus => ({
    pr: key,
    url: `https://github.com/${key.replace("#", "/pull/")}`,
    title: "",
    word: "open",
    tone: "plain",
    state: "open",
    head: "b3e4bd8",
    checks: { state: "success", failing: [] },
    review: { decision: "none", requested: [], unresolved: 0 },
    queue: null,
    merge: "clean",
    quiet: null,
    changed: [],
    at: minutesAgo(now, 20),
    ...fields
  })
  return {
    "acme/board-app#58": pr("acme/board-app#58", { title: "Mock the Board app on a phone" }),
    "acme/book-printer#212": pr("acme/book-printer#212", {
      title: "Alert on stale runs",
      word: "review requested",
      review: { decision: "review_required", requested: ["reviewer-a"], unresolved: 0 },
      quiet: { since: minutesAgo(now, 4 * 24 * 60), on: ["reviewer-a"], what: "review" },
      at: minutesAgo(now, 4 * 24 * 60)
    }),
    "acme/uploader#87": pr("acme/uploader#87", {
      title: "Read each kitchen once per run",
      word: "in merge queue, position 2",
      review: { decision: "approved", requested: [], unresolved: 0 },
      queue: { state: "QUEUED", position: 2, since: minutesAgo(now, 12) },
      changed: ["approved by reviewer-b", "in merge queue, position 2"],
      at: minutesAgo(now, 12)
    }),
    "acme/pages#41": pr("acme/pages#41", {
      title: "Upload page: how often it reads a kitchen",
      word: "CI red: page-lint",
      tone: "stuck",
      checks: { state: "failure", failing: ["page-lint"] },
      at: minutesAgo(now, 30)
    })
  }
}
const samplePr = (key: string, now: number) => {
  const ref = Pr.parseRef(key)
  const status = samplePrs(now)[key]
  if (ref === undefined || status === undefined) throw new Error(`Unknown sample PR: ${key}`)
  return { ref, status }
}

// The sample's rails, as of `now`: where each task stands, as the Board would have it; `busy` or the empty day.
const railsAt = (now: number, busy: boolean): Rails => {
  const ago = (minutes: number) => minutesAgo(now, minutes)
  const ahead = (minutes: number) => minutesAgo(now, -minutes)
  return busy
    ? {
        recipes: [
          group("working", [
            w(
              "254",
              "Price list: test run and report",
              S.Failed.make({ reason: "Run finished clean; crashed while writing the report.", at: ago(12) })
            ),
            {
              ...w("266", "Book printer: missed-run alerts", S.Working.make({ at: ago(9) })),
              prs: [samplePr("acme/book-printer#212", now)]
            }
          ]),
          group("ongoing", [
            w(
              "257",
              "Kitchen screens put up: north 61%, south 35%",
              S.Ongoing.make({ start: Start.cases.Words.make({ words: "The numbers update every hour" }) })
            ),
            ...[
              { id: "260", title: "Weekly price check", words: "the next check of each recipe's price" },
              { id: "263", title: "Weekly look", words: "the look at the whole project" }
            ].map(({ id, title, words }) =>
              w(id, title, S.Ongoing.make({ start: Start.cases.Dated.make({ until: ahead(4 * 24 * 60), words }) }))
            )
          ]),
          group("review", [
            w(
              "236",
              "Design for the photo job",
              S.InReview.make({ waitingOn: "owner", why: "Lead passed it. One open choice.", at: ago(60) })
            ),
            w("269", "Uploader: find new kitchens", S.InReview.make({ waitingOn: "lead", why: null, at: ago(20) }))
          ]),
          group("held", [
            {
              ...w("275", "Uploader: land the reading fix", S.Held.make({ why: null, on: null })),
              prs: [samplePr("acme/uploader#87", now), samplePr("acme/pages#41", now)]
            },
            w(
              "278",
              "Uploader: when to try again",
              S.Held.make({
                why: HeldWhy.cases.Words.make({ words: "Try a failed kitchen again on the next upload, or skip it?" }),
                on: "recipes-lead"
              })
            )
          ]),
          group("notStarted", [
            w("281", "Uploader: log each kitchen's recipe count", S.NotStarted.make({ needs: [] })),
            w("272", "Page change for the photo job", S.NotStarted.make({ needs: needs["272"] ?? [] }))
          ]),
          group("done", [
            w(
              "233",
              "Price list test setup",
              S.Done.make({ result: "Merged; the scheduled run uses it.", at: ago(120) })
            ),
            w("227", "Test the upload lock", S.Done.make({ result: "Two uploads at once never mixed.", at: ago(240) }))
          ]),
          // Later tasks that are ready, wait only on work in progress, or are due within a day, in Later's order.
          group("upNext", [
            w(
              "215",
              "Renew the uploader's test key",
              S.UpNext.make({
                why: UpNext.cases.Due.make({ until: ahead(120), overdue: false, words: "the old key expires" })
              })
            ),
            w(
              "203",
              "Fill in last year's prices",
              S.UpNext.make({
                why: UpNext.cases.AfterInProgress.make({ ids: ["269"], words: "the test report" })
              })
            ),
            w("209", "Tidy the photo job's charts", S.UpNext.make({ why: UpNext.cases.Ready.make({}) }))
          ]),
          // Soonest first: dated, then after other tasks in chains, then on words only.
          group("later", [
            w(
              "212",
              "Drop the old photo settings",
              S.Later.make({
                start: Start.cases.Dated.make({
                  until: ahead(8 * 24 * 60),
                  words: "when the photo job has run a week"
                })
              })
            ),
            w(
              "206",
              "Check last year's prices",
              S.Later.make({ start: Start.cases.After.make({ needs: ["203"], words: "the prices are in" }) })
            ),
            w(
              "218",
              "Print a second edition",
              S.Later.make({ start: Start.cases.Words.make({ words: "a Start in the app" }) })
            )
          ])
        ],
        billing: [
          group("review", [
            w(
              "296",
              "Cherry-pick or wait for 3.9",
              S.InReview.make({ waitingOn: "owner", why: "Your call on the release.", at: ago(180) })
            )
          ]),
          group("done", [
            w("290", "Third billing fix", S.Done.make({ result: "Merged to main (#118).", at: ago(300) }))
          ]),
          group("later", [
            w(
              "293",
              "Cherry-pick onto the release",
              S.Later.make({ start: Start.cases.Words.make({ words: "Starts when you pick." }) })
            )
          ])
        ],
        orchestration: [
          group("working", [w("302", "Put the new words into the mock", S.Working.make({ at: ago(5) }))]),
          group("review", [
            w(
              "287",
              "Requirements and mock for the Board app",
              S.InReview.make({ waitingOn: "owner", why: "Lead passed it.", at: ago(25) })
            ),
            // The director accepted it; the lead has not taken the accept yet.
            w(
              "284",
              "Rail: say who has it after you answer",
              S.Answered.make({ action: Action.cases.Accept.make({ option: null, note: null }), at: ago(3) })
            )
          ])
        ],
        errands: []
      }
    : {
        recipes: [
          group("working", [
            w("272", "Page change for the photo job", S.Working.make({ at: ago(4) })),
            w("266", "Book printer: missed-run alerts", S.Working.make({ at: ago(20) }))
          ]),
          group("done", [
            w(
              "236",
              "Design for the photo job",
              S.Done.make({ result: "You accepted it, with a stop after 3 tries.", at: ago(60) })
            )
          ])
        ],
        billing: [
          group("later", [
            w(
              "293",
              "Cherry-pick onto the release",
              S.Later.make({ start: Start.cases.Words.make({ words: "Waits for 3.9." }) })
            )
          ])
        ],
        orchestration: [group("working", [w("302", "Redraw the Board app mock", S.Working.make({ at: ago(8) }))])],
        errands: []
      }
}

// --- task pages ----------------------------------------------------------------

const sampleMessage = (
  id: string,
  by: string,
  role: "lead" | "worker",
  at: string,
  text: string,
  files: ReadonlyArray<Attachment> = []
): ThreadRow => ThreadRow.cases.Message.make({ id, by, role, at, text, data: [], files })

const photoJobFiles = filesOf({ attachments: SampleFiles.files })

const photoJobTask = (now: number, { lastActivityAt, pictures, word }: Ask): TaskPage => ({
  request: Option.none(),
  partOf: Option.none(),
  files: [],
  responseVersion: Option.none(),
  pictures,
  word,
  generatedAt: new Date(now).toISOString(),
  zone: defaultTimeZone,
  id: "236",
  channel: "recipes",
  title: "Design for the recipe book's photo job",
  state: "blocked",
  hold: Hold.cases.Review.make({ words: "Design doc for the photo job" }),
  standing: TaskStanding.cases.Asked.make({ kind: "review", since: minutesAgo(now, 60), answeredAt: null }),
  body: AskBody.cases.Review.make({ review: photoJobReview, at: minutesAgo(now, 50) }),
  waitingOn: "owner",
  since: minutesAgo(now, 60),
  lastActivityAt,
  lead: "recipes-lead",
  answer: null,
  steps: Option.none(),
  submission: {
    id: "251",
    text: "The photo job runs once per kitchen after each upload. It reads the new recipes, finds a photo for each, and writes them all in one transaction. It holds the upload lock for the write only.",
    files: photoJobFiles
  },
  brief:
    "Design the job that adds photos to a kitchen's new recipes, so the page change and the first test run can follow. Done when a design doc covers the trigger, the write path, locking and failure handling.\n\nLimits: no code yet; the design doc goes in the thread as an attachment. Read the upload steps (uploader/steps.md) and the lock's rules (#227) first. Keep the job idempotent per kitchen: a rerun after a crash must not double-write.\n\nCheck: the lead reads the doc against the upload steps and the lock's rules, then passes the open choices to the director.",
  messages: 23,
  fromYou: 0,
  thread: [
    sampleMessage("239", "recipes-lead", "lead", minutesAgo(now, 360), "Task created. Brief above."),
    sampleMessage(
      "242",
      "recipes-photo-design",
      "worker",
      minutesAgo(now, 355),
      "Plan: read the upload steps and the lock's rules, draft the trigger and write path, then failure handling."
    ),
    sampleMessage(
      "245",
      "recipes-photo-design",
      "worker",
      minutesAgo(now, 200),
      "Question: should a failed kitchen block the next upload? Recommend no."
    ),
    sampleMessage("248", "recipes-lead", "lead", minutesAgo(now, 190), "Agreed: no. Carry on."),
    sampleMessage(
      "251",
      "recipes-photo-design",
      "worker",
      minutesAgo(now, 60),
      "Submitted for review: photo-job-design.md and sequence.svg attached.\n\nThe design covers the trigger (after each upload, once per kitchen), the write path (one transaction per kitchen), locking (the upload lock, held for the write only) and failure handling (three tries, then the kitchen stops and alerts). Two choices are left open: the retry limit, and whether a failed kitchen blocks the next upload. The lock's rules in #227 hold as written; nothing in it changes.",
      photoJobFiles
    ),
    sampleMessage(
      "254",
      "recipes-lead",
      "lead",
      minutesAgo(now, 50),
      "@[local:user:dev+recipes-photo-design] Checked against the upload steps and the lock's rules. Passing the retry limit to the director."
    )
  ],
  waitingOnThis: [{ id: "272", title: "Page change for the photo job" }],
  worker: { profile: "recipes-photo-design", state: "awaitingReview", pane: Option.some("block:sample") },
  labels: [
    { key: "ask", value: "owner" },
    { key: "jira", value: "DEMO-41,DEMO-42" },
    { key: "wake", value: "recipes-lead" }
  ],
  jira: Jira.ticketsOf("https://acme.atlassian.net", { jira: "DEMO-41,DEMO-42" })
})

const askBrief = (ask: Ask): string => {
  return Option.match(askedIn(ask.body), {
    onNone: () => "Write the Board app's requirements and a mock of its screens, light and dark, Mac and iPhone.",
    onSome: (asked) => askedTitle(asked) ?? ask.title
  })
}

const fromAsk = (now: number, ask: Ask): TaskPage => ({
  request: Option.none(),
  partOf: ask.request,
  files: [],
  jira: [],
  generatedAt: new Date(now).toISOString(),
  zone: defaultTimeZone,
  id: ask.id,
  channel: ask.channel,
  title: ask.title,
  state: ask.state,
  hold: asksReview(ask.body)
    ? Hold.cases.Review.make({ words: ask.title })
    : Hold.cases.Decision.make({ words: ask.title }),
  standing:
    ask.waitingOn === "owner"
      ? TaskStanding.cases.Asked.make({ kind: askKind(ask.body), since: ask.since, answeredAt: null })
      : asksReview(ask.body)
        ? TaskStanding.cases.InReview.make({ worker: null, at: ask.lastActivityAt })
        : TaskStanding.cases.Held.make({ why: null }),
  body: ask.body,
  responseVersion: ask.responseVersion,
  pictures: ask.pictures,
  word: ask.word,
  prs: ask.prs,
  waitingOn: ask.waitingOn,
  since: ask.since,
  lastActivityAt: ask.lastActivityAt,
  lead: ask.lead,
  answer: null,
  steps: Option.none(),
  submission: null,
  brief: askBrief(ask),
  messages: ask.replies,
  fromYou: 0,
  // The message its pictures came on, which their file pages read them from.
  thread:
    ask.pictures.length === 0
      ? []
      : [
          sampleMessage(
            `${ask.id}-submitted`,
            "orchestration-mock",
            "worker",
            ask.since,
            "Submitted for review: the phone's Today, before and after.",
            ask.pictures
          )
        ],
  waitingOnThis: [],
  worker: null,
  labels: [
    { key: "ask", value: "owner" },
    { key: "wake", value: ask.lead }
  ]
})

// Briefs for the sample's tasks the director can start; any other task's brief is its title.
const briefs: Record<string, string> = {
  "212":
    "Remove the photo job's old settings and the code behind them, now that the job runs for every kitchen.\n\nLimits: one PR; keep the old names readable in old logs. Check: the job's tests pass and a test run is clean.",
  "281":
    "Log each kitchen's recipe count at the end of an upload, so a short upload shows in the logs.\n\nCheck: a test upload logs one count per kitchen."
}

// The unfinished tasks a sample task waits on.
const needs: Record<string, ReadonlyArray<string>> = { "272": ["236"] }

type SampleTask = Pick<TaskPage, "state" | "hold" | "standing">

/** What the workers posted: one its steps, one only words. */
const workerPosts: Record<string, { readonly worker: string; readonly text: string }> = {
  "302": {
    worker: "orchestration-mock",
    text: "- [x] Read the new words\n- [x] Cut it to one screen\n- [ ] Put it into the mock\n- [ ] Check it on a phone\n- [ ] Pictures for the review"
  },
  "266": { worker: "recipes-alerts", text: "The alert fires when a run stops. Next, a run that is only slow." }
}

/** A worker's post as the Board has it, so the sample reads it as the live pages do. */
const postOf = (now: number, id: string) =>
  Option.map(Option.fromUndefinedOr(workerPosts[id]), ({ text, worker }) => {
    const actor = actorOf("local:user:dev", worker)
    const post: Message = {
      id: `${id}1`,
      channel: "sample",
      re: id,
      text,
      labels: {},
      by: { actor, principal: "local:user:dev", profile: worker },
      createdAt: minutesAgo(now, 6),
      editedAt: null,
      deleted: false
    }
    return { worker, replies: [post] }
  })

const sampleTask = (state: TaskState, standing: TaskStanding, hold: Hold | null = null): SampleTask => ({
  state,
  hold,
  standing
})

const parkedTask = (standing: TaskStanding, start: Start) =>
  sampleTask("blocked", standing, Hold.cases.Park.make({ words: start.words ?? "" }))

// A sample task's state, its hold and where its Task page says it stands, from its rail row.
const taskOf = (now: number, item: WorkItem): SampleTask => {
  const since = minutesAgo(now, 120)
  const review = Hold.cases.Review.make({ words: item.title })
  return Standing.match(item.standing, {
    Working: ({ at }) => sampleTask("claimed", TaskStanding.cases.Working.make({ worker: null, lastReportAt: at })),
    // A request's own page is `requestPage`.
    Failed: ({ at }) => sampleTask("failed", TaskStanding.cases.Failed.make({ at })),
    InReview: ({ waitingOn, at }) =>
      sampleTask(
        "blocked",
        waitingOn === "owner"
          ? TaskStanding.cases.Asked.make({ kind: "review", since: at, answeredAt: null })
          : TaskStanding.cases.InReview.make({ worker: null, at }),
        review
      ),
    WithYou: () =>
      sampleTask(
        "blocked",
        TaskStanding.cases.Asked.make({ kind: "decision", since, answeredAt: null }),
        Hold.cases.Decision.make({ words: item.title })
      ),
    Answered: ({ at }) =>
      sampleTask("blocked", TaskStanding.cases.Asked.make({ kind: "review", since, answeredAt: at }), review),
    Held: ({ why }) =>
      sampleTask("blocked", TaskStanding.cases.Held.make({ why }), Hold.cases.Other.make({ kind: null, words: "" })),
    Paused: ({ start }) => parkedTask(TaskStanding.cases.Paused.make({ start }), start),
    Later: ({ start }) => parkedTask(TaskStanding.cases.Later.make({ start }), start),
    Ongoing: ({ start }) => parkedTask(TaskStanding.cases.Ongoing.make({ start }), start),
    UpNext: ({ why }) =>
      UpNext.match(why, {
        Ready: () => sampleTask("ready", TaskStanding.cases.Queued.make({ worker: null })),
        Due: ({ until, words }) =>
          sampleTask(
            "blocked",
            TaskStanding.cases.Later.make({ start: Start.cases.Dated.make({ until, words }) }),
            Hold.cases.Park.make({ words: parkWords({ when: words ?? item.title, until }) })
          ),
        AfterInProgress: ({ ids, words }) =>
          sampleTask("waiting", TaskStanding.cases.Later.make({ start: Start.cases.After.make({ needs: ids, words }) }))
      }),
    NotStarted: ({ needs }) =>
      needs.length > 0
        ? sampleTask("waiting", TaskStanding.cases.Waiting.make({ needs }))
        : sampleTask("ready", TaskStanding.cases.Queued.make({ worker: null })),
    Done: ({ at }) => sampleTask("completed", TaskStanding.cases.Done.make({ at }))
  })
}

const fromItem = (now: number, channel: string, item: WorkItem): TaskPage => {
  const task = taskOf(now, item)
  const post = postOf(now, item.id)
  // A task nobody holds and no question holds is one the director can start: a later one, or one not started yet.
  const startable = Standing.isAnyOf(["Later", "UpNext", "NotStarted"])(item.standing)
  return {
    request: Option.none(),
    partOf: bookParts.includes(item.id) ? Option.some(bookRequest) : Option.none(),
    files: [],
    jira: [],
    generatedAt: new Date(now).toISOString(),
    zone: defaultTimeZone,
    id: item.id,
    channel,
    title: item.title,
    ...task,
    body: null,
    responseVersion: Option.none(),
    pictures: [],
    word: Option.none(),
    waitingOn: null,
    since: minutesAgo(now, 120),
    lastActivityAt: minutesAgo(now, 120),
    lead: `${channel}-lead`,
    answer: null,
    steps: Option.flatMap(post, ({ replies }) => Steps.stepsOf(replies)),
    submission: null,
    brief: briefs[item.id] ?? item.title,
    messages: 6,
    fromYou: 0,
    thread: [],
    waitingOnThis: [],
    worker: Option.getOrNull(
      Option.map(post, ({ worker }) => ({ profile: worker, state: "working", pane: Option.none() }))
    ),
    start: startable
      ? {
          trigger: TaskStanding.guards.Later(task.standing) ? task.standing.start : null,
          blockedBy: needs[item.id] ?? [],
          lead: `${channel}-lead`
        }
      : null,
    labels: [
      { key: "wake", value: `${channel}-lead` },
      ...(item.prs === undefined ? [] : [{ key: "pr", value: item.prs.map(({ ref }) => ref.key).join(",") }])
    ],
    ...(item.prs === undefined ? {} : { prs: item.prs })
  }
}

const requestPage = (now: number, asks: ReadonlyArray<Ask>, groups: ReadonlyArray<WorkGroup>): TaskPage => {
  const at = minutesAgo(now, 480)
  const words = "Show me what the trial needs before it starts, and keep the upload as fast as it is."
  const latest = {
    id: "305",
    by: "recipes-lead",
    at: minutesAgo(now, 50),
    text: "The uploader finds its kitchens and the printer's alerts are close. The kitchens are the last thing to settle. The photo job's design is in #251, and its plan in #242."
  }
  const thread = [
    ThreadRow.cases.Message.make({
      ...{ id: "224", by: "recipes-lead", role: "lead", at: minutesAgo(now, 470), data: [], files: [] },
      text: "Two workers started: the upload lock and the price list come first."
    }),
    ThreadRow.cases.Message.make({ ...latest, role: "lead", data: [], files: [] })
  ]
  const decided = (task: string, asked: string, option: string, note: string | null, minutes: number): Decided => ({
    task,
    asked,
    questions: [asked],
    action: Action.cases.Decision.make({ option, note }),
    at: minutesAgo(now, minutes)
  })
  return {
    ...bookRequest,
    request: Option.some({
      asks: asks.filter(({ request }) => Option.isSome(request)).map((ask) => ({ ...ask, request: Option.none() })),
      decided: [
        decided("260", "Should a failed kitchen stop the upload?", "No, skip it", "But tell me which one.", 190),
        {
          task: "236",
          asked: "The photo job's first run",
          questions: ["When does it run?", "Who hears of a failure?"],
          action: Action.cases.Decisions.make({ options: ["At night", "The team's channel"], note: null }),
          at: minutesAgo(now, 300)
        },
        decided("230", "Try it on made-up recipes first?", "Yes, one week", null, 400)
      ],
      work: groups.flatMap(({ kind, items }) => {
        const parts = items.filter(({ id }) => bookParts.includes(id))
        return parts.length === 0 ? [] : [group(kind, parts)]
      }),
      files: photoJobFiles.map((file) => ({ task: "236", file }))
    }),
    partOf: Option.none(),
    files: [],
    generatedAt: new Date(now).toISOString(),
    zone: defaultTimeZone,
    channel: "recipes",
    state: null,
    hold: null,
    standing: TaskStanding.cases.NotATask.make({}),
    body: null,
    responseVersion: Option.none(),
    pictures: [],
    word: Option.none(),
    waitingOn: null,
    since: at,
    lastActivityAt: latest.at,
    lead: "recipes-lead",
    answer: null,
    steps: Option.none(),
    submission: null,
    brief: words,
    messages: thread.length,
    fromYou: 0,
    thread,
    waitingOnThis: [],
    worker: null,
    labels: [{ key: "wake", value: "recipes-lead" }],
    jira: []
  }
}

// --- the whole sample ----------------------------------------------------------

export interface Sample {
  readonly today: Today
  readonly projects: ReadonlyMap<string, ProjectPage>
  readonly tasks: ReadonlyMap<string, TaskPage>
}

/** The sample as of `now` (ms since the epoch). */
export const make = (scenario: Scenario, now: number): Sample => {
  const generatedAt = new Date(now).toISOString()
  const busy = scenario !== "empty"
  const version = scenario === "verbatim" ? "verbatim" : "trimmed"
  const todayAsks = busy ? asks(now, version) : []
  const seeds = busy ? busySeeds(version) : emptySeeds
  const projectRails = railsAt(now, busy)
  const projects = seeds.map((seed) => project(now, seed, todayAsks))
  const request = requestPage(now, todayAsks, projectRails.recipes ?? [])
  const bookLine = {
    ...bookRequest,
    parts: Option.getOrThrow(Option.map(request.request, partCounts))
  }
  const lineOf = new Map(bookParts.map((id) => [id, bookLine] as const))
  const work = Object.entries(projectRails).flatMap(([channel, groups]) =>
    groups.flatMap((group) => group.items.map(({ id, title, standing }) => ({ channel, id, title, standing })))
  )
  const today: Today = {
    ownerName: Option.none(),
    feedLost: false,
    assigned: work.flatMap(({ standing, ...item }) => {
      const line = { ...item, ...lineOf.get(item.id) }
      if (Standing.guards.Answered(standing))
        return [
          {
            ...line,
            at: standing.at,
            worker: Option.some(`${item.channel}-lead`),
            answer: Option.some(standing.action),
            steps: Option.none(),
            said: Option.none()
          }
        ]
      if (!Standing.guards.Working(standing)) return []
      const post = postOf(now, item.id)
      return [
        {
          ...line,
          at: standing.at,
          worker: Option.map(post, ({ worker }) => worker),
          answer: Option.none(),
          steps: Option.flatMap(post, ({ replies }) => Steps.stepsOf(replies)),
          said: Option.flatMap(post, ({ replies }) => Steps.saidIn(replies))
        }
      ]
    }),
    completed: work.flatMap(({ standing, ...item }) =>
      Standing.guards.Done(standing)
        ? [{ ...item, at: standing.at, result: Option.fromNullishOr(standing.result) }]
        : []
    ),
    generatedAt,
    asks: todayAsks,
    pending: [],
    projects,
    closed: busy ? [{ channel: "price-watch", questions: 2, shown: "price-watch-note@1" }] : [],
    quiet: busy
      ? [
          {
            ref: samplePr("acme/book-printer#212", now).ref,
            url: "https://github.com/acme/book-printer/pull/212",
            title: "Alert on stale runs",
            task: "266",
            taskTitle: "Book printer: missed-run alerts",
            channel: "recipes",
            since: minutesAgo(now, 4 * 24 * 60),
            on: ["reviewer-a"],
            what: "review"
          }
        ]
      : []
  }
  const projectPages = new Map(
    projects.map((p): [string, ProjectPage] => [
      p.channel,
      {
        generatedAt,
        since: new Date(now - 24 * 3_600_000).toISOString(),
        project: p,
        asks: todayAsks.filter((ask) => ask.channel === p.channel),
        work: withRequests(projectRails[p.channel] ?? [], lineOf),
        zone: defaultTimeZone,
        closing: { workers: 2, tasks: 5 }
      }
    ])
  )
  const tasks = new Map<string, TaskPage>()
  for (const [channel, groups] of Object.entries(projectRails)) {
    for (const g of groups) for (const item of g.items) tasks.set(item.id, fromItem(now, channel, item))
  }
  for (const ask of todayAsks) tasks.set(ask.id, fromAsk(now, ask))
  for (const ask of todayAsks) if (ask.id === "236") tasks.set(ask.id, photoJobTask(now, ask))
  if (busy) tasks.set(bookRequest.id, request)
  return { today, projects: projectPages, tasks }
}

/** A PageSource over the sample as of the server's start: a time that moved with each read would look like new posts. */
export const layer = (scenario: Scenario) =>
  Layer.sync(PageSource, () => {
    const { today, projects, tasks } = make(scenario, Date.now())
    return PageSource.of({
      today: Effect.succeed(today),
      // The sample never changes: one Today, then the stream stays open.
      watchToday: Stream.concat(Stream.succeed(today), Stream.never),
      // The sample's rails are fixed: the window only changes what the page says it covers.
      project: (channel, since) => {
        const page = projects.get(channel)
        return page
          ? Effect.succeed(since === undefined ? page : { ...page, since })
          : Effect.fail(new NotFound({ what: `project ${channel}` }))
      },
      task: (id) => {
        const holds = (row: ThreadRow) => ThreadRow.guards.Message(row) && row.id === id
        const page = Array.findFirst(tasks.values(), (page) => page.id === id || page.thread.some(holds))
        return Effect.fromOption(page, () => new NotFound({ what: `task #${id}` }))
      },
      file: (id) =>
        Effect.fromOption(
          Array.findFirst([...SampleFiles.files, ...SampleFiles.mock], (file) => file.id === id),
          () => new FileError({ id, reason: "Missing", message: `no attachment ${id} in the sample` })
        )
    })
  })
