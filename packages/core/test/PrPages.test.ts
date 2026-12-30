/**
 * The PR follower on the app's pages: the Project rail's PR words, the Task page's PR strip,
 * and Today's Quiet PRs.
 */

import { describe, expect, test } from "bun:test"
import { DateTime, Option, Schema } from "effect"
import * as Owner from "../src/Owner.ts"
import * as Pages from "../src/Pages.ts"
import * as Pr from "../src/Pr.ts"
import type { Week } from "../src/Time.ts"
import * as Today from "../src/Today.ts"
import { blocked, message, task, thread } from "./fixtures.ts"

const israel: Week = { zone: "Asia/Jerusalem", weekend: ["Fri", "Sat"] }

const now = "2026-12-03T13:00:00.000Z"
const a = "acme/uploader#87"
const b = "acme/pages#412"
const ref = Schema.decodeUnknownSync(Pr.RefInput)

const status = (pr: string, fields: Partial<Owner.PrStatus> = {}): Owner.PrStatus => ({
  pr,
  url: `https://github.com/${pr.replace("#", "/pull/")}`,
  title: `The PR ${pr}`,
  word: "CI running",
  tone: "plain",
  state: "open",
  head: "b3e4bd8",
  checks: { state: "pending", failing: [] },
  review: { decision: "none", requested: [], unresolved: 0 },
  queue: null,
  merge: "clean",
  quiet: null,
  changed: [],
  at: "2026-12-03T12:00:00.000Z",
  ...fields
})

describe("the Project rail", () => {
  test("each task's PR facts in label order; a PR not read yet is left out", () => {
    const first = status(a, { word: "in merge queue, position 2", tone: "accent" })
    const second = status(b, { word: "approved" })
    const statuses = new Map([
      [a, first],
      [b, second]
    ])
    const groups = Pages.work(
      [thread({ id: "1", labels: { pr: `${b},${a},acme/console#9` }, task: task("claimed") })],
      now,
      undefined,
      undefined,
      undefined,
      statuses
    )
    expect(groups[0]?.items[0]?.prs).toEqual([
      { ref: ref(b), status: second },
      { ref: ref(a), status: first }
    ])
  })

  test("a task waiting on others' PRs (after=) is Held as Waiting on them, not Working", () => {
    const groups = Pages.work(
      [
        thread({ id: "1", labels: { after: `${a},${b}` }, task: task("claimed") }),
        thread({ id: "2", labels: { after: b }, task: blocked("external", "after the hotfix") }),
        // A worker's question comes first.
        thread({ id: "4", labels: { after: b }, task: blocked("question", "Which schema version?") }),
        thread({ id: "3", labels: { pr: a }, task: task("claimed") })
      ],
      now
    )
    expect(groups.map((group) => [group.kind, group.items.map((item) => item.id)])).toEqual([
      ["working", ["3"]],
      ["held", ["1", "2", "4"]]
    ])
    const { AfterPrs, Words } = Pages.HeldWhy.cases
    expect(groups[1]?.items.map((item) => item.standing)).toEqual([
      Pages.Standing.cases.Held.make({ why: AfterPrs.make({ prs: [ref(a), ref(b)] }), on: null }),
      Pages.Standing.cases.Held.make({ why: AfterPrs.make({ prs: [ref(b)] }), on: null }),
      Pages.Standing.cases.Held.make({ why: Words.make({ words: "Which schema version?" }), on: "recipes-lead" })
    ])
    const root = message({ id: "1", text: "Task: after the hotfix", labels: { after: b }, task: task("claimed") })
    const page = Pages.taskPage({ message: root, replies: 0, last: null }, undefined, now, {
      launchedWorker: Option.none(),
      thread: { message: root, replies: [] },
      owner: "local:user:dev"
    })
    expect(page.standing).toEqual(Pages.TaskStanding.cases.WaitingOnPrs.make({ worker: null, prs: [ref(b)] }))
  })
})

describe("the Task page", () => {
  const github = (text: string, at: string, id: string) =>
    message({
      id,
      re: "50",
      text,
      createdAt: at,
      by: { actor: "local:user:dev+github", principal: "local:user:dev", profile: "github" }
    })

  test("a PR strip in label order, and the follower's lines are no worker's report", () => {
    const root = message({
      id: "50",
      text: "Task: land the hotfix",
      labels: { pr: a, wake: "uploader-lead" },
      task: task("claimed", { claim: { actor: "local:user:dev+uploader-worker" } })
    })
    const report = message({
      id: "51",
      re: "50",
      text: "Pushed the fix, waiting on the queue.",
      createdAt: "2026-12-03T12:50:00.000Z",
      by: { actor: "local:user:dev+uploader-worker", principal: "local:user:dev", profile: "uploader-worker" }
    })
    const line = github(
      "@[local:user:dev+uploader-worker] uploader#87: approved by reviewer-a",
      "2026-12-03T12:55:00.000Z",
      "52"
    )
    const page = Pages.taskPage({ message: root, replies: 2, last: line }, undefined, now, {
      launchedWorker: Option.none(),
      thread: { message: root, replies: [report, line] },
      owner: "local:user:dev",
      statuses: new Map([[a, status(a, { word: "in merge queue, position 2" })]])
    })
    expect(page.prs).toEqual([{ ref: ref(a), status: status(a, { word: "in merge queue, position 2" }) }])
    // The follower's line is a marker in the thread, like the task's own events, without its mention: the director sees
    // what happened on GitHub between the messages.
    expect(page.thread.filter(Pages.ThreadRow.guards.Event).map((row) => row.event)).toContainEqual(
      Pages.ThreadEvent.cases.PrNews.make({ text: "uploader#87: approved by reviewer-a" })
    )
    expect(page.thread.filter(Pages.ThreadRow.guards.Message).map((row) => row.id)).toEqual(["51"])
    expect(page.worker?.profile).toBe("uploader-worker")
  })

  test("a stored pr-line@1 reply supplies a typed timeline event and preserves the comment text", () => {
    const root = message({ id: "50", task: task("claimed") })
    const at = "2026-12-03T12:55:00.000Z"
    const text = 'uploader#87: reviewer-a commented: "Literal @[example]"'
    const data = {
      _tag: "Commented",
      pr: a,
      by: "reviewer-a",
      count: 1,
      at,
      url: "https://github.com/acme/uploader/pull/87#discussion_r1"
    } satisfies typeof Owner.PrLine.Encoded
    const line = message({
      ...github(
        `\`\`\`json#pr-line@1\n${JSON.stringify(data)}\n\`\`\`\n\n@[local:user:dev+uploader-worker] ${text}`,
        at,
        "52"
      ),
      blocks: [{ schema: "pr-line", version: 1, data }]
    })
    const page = Pages.taskPage({ message: root, replies: 1, last: line }, undefined, now, {
      launchedWorker: Option.none(),
      owner: "local:user:dev",
      thread: { message: root, replies: [line] }
    })
    expect(page.thread.filter(Pages.ThreadRow.guards.Event).map(({ event }) => event)).toContainEqual(
      Pages.ThreadEvent.cases.PrCommented.make({
        ref: ref(a),
        text,
        comment: Owner.PrLine.cases.Commented.make({ ...data, at: DateTime.makeUnsafe(at) })
      })
    )
  })
})

describe("Today's Quiet PRs", () => {
  const quiet = (since: string, what: "review" | "merge" | "changes" = "review", on = ["reviewer-b"]) => ({
    since,
    on,
    what
  })

  test("only those quiet for a working day, longest first, with the task, whom it waits on and since when", () => {
    const open = [
      thread({
        id: "2901",
        channel: "uploader",
        text: "Task: Upload fix",
        labels: { pr: a },
        task: task("claimed")
      }),
      thread({
        id: "1800",
        channel: "console",
        text: "Task: tidy",
        labels: { pr: b },
        task: task("claimed")
      }),
      thread({
        id: "1900",
        channel: "console",
        text: "Task: chart",
        labels: { pr: "acme/console#9" },
        task: task("ready")
      })
    ]
    const statuses = new Map([
      [a, status(a, { word: "review requested", quiet: quiet("2026-12-01T10:00:00.000Z") })],
      // Quiet for two hours.
      [b, status(b, { quiet: quiet("2026-12-03T11:00:00.000Z") })],
      [
        "acme/console#9",
        status("acme/console#9", { word: "approved", quiet: quiet("2026-11-30T20:00:00.000Z", "merge", []) })
      ]
    ])
    expect(Today.quietPrs(open, statuses, now, israel)).toEqual([
      expect.objectContaining({ ref: ref("acme/console#9"), what: "merge", on: [], task: "1900" }),
      {
        ref: ref(a),
        url: "https://github.com/acme/uploader/pull/87",
        title: `The PR ${a}`,
        task: "2901",
        taskTitle: "Upload fix",
        channel: "uploader",
        since: "2026-12-01T10:00:00.000Z",
        on: ["reviewer-b"],
        what: "review"
      }
    ])
  })

  test("a merged or closed PR, or one no open task names, is not listed", () => {
    const open = [thread({ id: "1", labels: { pr: a }, task: task("claimed") })]
    const merged = new Map([[a, status(a, { state: "merged", quiet: quiet("2026-12-01T10:00:00.000Z") })]])
    expect(Today.quietPrs(open, merged, now, israel)).toEqual([])
    expect(
      Today.quietPrs([], new Map([[a, status(a, { quiet: quiet("2026-12-01T10:00:00.000Z") })]]), now, israel)
    ).toEqual([])
  })

  test("Today carries them", () => {
    const open = [thread({ id: "1", labels: { pr: a }, task: task("claimed") })]
    const day = Today.make({
      now,
      open,
      notes: [],
      statuses: new Map([[a, status(a, { quiet: quiet("2026-12-01T10:00:00.000Z") })]])
    })
    expect(day.quiet.map((item) => item.ref.key)).toEqual([a])
    expect(Today.make({ now, open, notes: [] }).quiet).toEqual([])
  })
})
