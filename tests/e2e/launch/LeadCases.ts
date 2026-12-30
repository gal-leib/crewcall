/**
 * A project's lead stopped and started from the app's page, and its project closed and opened again, for Claude and
 * Codex: each starts by launch.sh on a channel of its own, is told a word, and after each says it from the same
 * conversation. And a project made from the app's New project, whose Claude lead does its first turn.
 */

import * as Os from "node:os"
import * as Path from "node:path"
import { LeadAction, LeadState } from "@orchestration/core/LeadState"
import { Pane } from "@orchestration/core/Pane"
import { Array, Effect, FileSystem, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { closed, listenerOf, newPane, orScreen, poll, replyOf } from "./Agents.ts"
import { Board } from "./Board.ts"
import { caseOf, launched, throwaway } from "./Cases.ts"
import { mismatch, unavailable, undecodable } from "./Errors.ts"
import * as Proc from "./Proc.ts"
import { type Group, proved, Recorder } from "./Report.ts"
import { Rex } from "./Rex.ts"
import * as ShadowApp from "./ShadowApp.ts"
import * as StateDb from "./StateDb.ts"
import { World } from "./World.ts"

const Bound = Schema.Struct({ agent_session: Schema.String })
const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(LeadState))
const Shown = Schema.Struct({ channel: Schema.String, shown: Schema.String })
const decodeToday = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ projects: Schema.Array(Shown), closed: Schema.Array(Shown) }))
)

/** The page's read of the lead, or its Stop or Start with `action`. */
const ask = (channel: string, lead: string, action?: LeadAction) =>
  Effect.gen(function* () {
    const { app } = yield* World
    const client = yield* HttpClient.HttpClient
    const url = `${app.site}/api/projects/${channel}/lead/${lead}`
    const request =
      action === undefined
        ? HttpClientRequest.get(url)
        : HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeader("origin", app.site),
            HttpClientRequest.bodyJsonUnsafe(action)
          )
    const text = yield* client.execute(request).pipe(
      Effect.flatMap((response) => response.text),
      unavailable(url)
    )
    return yield* decodeState(text).pipe(undecodable(`${url}: ${text}`))
  })

/** The page's Close (`open` false) or Open again of the note Today shows, then the channels Today says are closed. */
const setOpen = (channel: string, open: boolean) =>
  Effect.gen(function* () {
    const { app } = yield* World
    const client = yield* HttpClient.HttpClient
    const url = `${app.site}/api/projects/${channel}`
    const today = client.get(`${app.site}/api/today`).pipe(
      Effect.flatMap((response) => response.text),
      unavailable(url),
      Effect.flatMap((body) => decodeToday(body).pipe(undecodable(url)))
    )
    const before = yield* today
    const shown = (open ? before.closed : before.projects).find((project) => project.channel === channel)
    if (shown === undefined) return yield* mismatch(`Today does not show ${channel} to ${open ? "open" : "close"}`)
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeader("origin", app.site),
      HttpClientRequest.bodyJsonUnsafe({ open, shown: shown.shown })
    )
    const answered = yield* client.execute(request).pipe(unavailable(url))
    if (answered.status >= 300) {
      const body = yield* answered.text.pipe(unavailable(url))
      return yield* mismatch(`${url} answered ${answered.status}: ${body}`)
    }
    const { closed: list } = yield* today
    return list.map((project) => project.channel)
  })

/** What each program's case is named, and what its lead is launched with. */
const harness = {
  claude: {
    suffix: "a",
    group: "lead from the app (Claude)",
    args: (claudeArgs: ReadonlyArray<string>) => ["--model", "haiku", "--", ...claudeArgs]
  },
  codex: {
    suffix: "x",
    group: "lead from the app (Codex)",
    args: () => ["--runtime", "codex", "--", "-c", "model_reasoning_effort=low"]
  }
} as const satisfies Record<
  string,
  { suffix: string; group: Group; args: (claudeArgs: ReadonlyArray<string>) => ReadonlyArray<string> }
>

const stopOf = (block: string) =>
  Schema.decodeUnknownEffect(Pane)(block).pipe(
    Effect.map((pane) => LeadAction.cases.Stop.make({ pane })),
    undecodable(block)
  )

const fromApp = (runtime: keyof typeof harness) =>
  Effect.gen(function* () {
    const world = yield* World
    const rec = yield* Recorder
    const board = yield* Board
    const rex = yield* Rex
    const { suffix, group, args } = harness[runtime]
    const channel = `${world.channel}${suffix}`
    const profile = `${channel}-lead`
    const word = `teapot-${world.run}-${runtime}`
    const session = yield* world.session(`app-${runtime}`)
    yield* rec.check(
      { group, name: "the app's Stop and Start, then its Close and Open again, keep the conversation" },
      Effect.gen(function* () {
        const goal =
          `This lead is an automated end-to-end test, not a project: do not load any skill, do not do a start routine, ` +
          `do not write a state note. The word to remember is ${word}: when a post on your Board asks for it, ` +
          `post it there as your reply. End this turn at once without any tool call.`
        // The app acts only for the lead the project's note names.
        yield* board.create(`${throwaway(world.run)} The project's note.`, { state: "current", wake: profile }, channel)
        const first = yield* launched(
          profile,
          session,
          [
            "lead",
            profile,
            channel,
            "--cwd",
            world.work,
            "--session",
            session,
            "--prompt",
            goal,
            ...args(world.claudeArgs)
          ],
          profile
        )
        const pid = yield* listenerOf(world.state.db, profile, "4 minutes")
        const rows = yield* StateDb.rows(
          world.state.db,
          Bound,
          "SELECT agent_session FROM launches WHERE profile = ? AND closed_at IS NULL",
          profile
        )
        const bound = Array.head(rows)
        if (Option.isNone(bound)) return yield* mismatch(`${profile} has no bound session after its first turn`)
        const stop = yield* stopOf(first.pane.block)
        const stopped = yield* ask(channel, profile, stop)
        if (!LeadState.guards.Stopped(stopped)) return yield* mismatch(`Stop answered ${stopped._tag}`)
        yield* closed(first.pane.block)
        const before = yield* rex.blocks(session)
        const started = yield* ask(channel, profile, LeadAction.cases.Start.make({ pane: stop.pane }))
        if (LeadState.guards.Stopped(started)) return yield* mismatch("Start left it stopped")
        const pane = yield* newPane(profile, session, before)
        const argv = yield* Proc.argvOf(pane.pid)
        const { agent_session } = bound.value
        if (!argv.includes(agent_session))
          return yield* mismatch(`${pane.block} does not resume ${agent_session}: ${argv.join(" ")}`)
        yield* listenerOf(world.state.db, profile, "6 minutes", pid).pipe(orScreen(pane.block))
        const task = yield* board.create(
          `${throwaway(world.run)} Lead: reply once, with the word you were told to remember at your start.`,
          { wake: profile },
          channel
        )
        yield* board.post(task, "Reply on this task with that word now, then end your turn.")
        const reply = yield* replyOf(task, profile, word, "5 minutes").pipe(orScreen(pane.block))
        const state = yield* poll(
          "the lead waits again",
          "3 minutes",
          Effect.map(ask(channel, profile), (now) => (LeadState.guards.Waiting(now) ? Option.some(now) : Option.none()))
        )
        // The listener of the lead as it runs now: the one Open again starts is another.
        const listened = yield* listenerOf(world.state.db, profile, "1 minute")
        const shut = yield* setOpen(channel, false)
        if (!shut.includes(channel)) return yield* mismatch(`Today does not list ${channel} as closed`)
        yield* closed(pane.block)
        const others = yield* rex.blocks(session)
        const stillShut = yield* setOpen(channel, true)
        if (stillShut.includes(channel)) return yield* mismatch(`Today still lists ${channel} as closed`)
        const reopened = yield* newPane(profile, session, others)
        const command = yield* Proc.argvOf(reopened.pid)
        if (!command.includes(agent_session))
          return yield* mismatch(`${reopened.block} does not resume ${agent_session}: ${command.join(" ")}`)
        yield* listenerOf(world.state.db, profile, "6 minutes", listened).pipe(orScreen(reopened.block))
        const later = yield* board.create(
          `${throwaway(world.run)} Lead: reply once, with the word you were told to remember at your start.`,
          { wake: profile },
          channel
        )
        yield* board.post(later, "Reply on this task with that word now, then end your turn.")
        const recalled = yield* replyOf(later, profile, word, "5 minutes").pipe(orScreen(reopened.block))
        const again = yield* stopOf(reopened.block)
        yield* ask(channel, profile, again)
        yield* closed(reopened.block)
        return proved(
          `${first.pane.block} stopped; ${pane.block} resumes ${agent_session}; #${reply.id}: ${reply.text}; ` +
            `the page then read ${state._tag}; Close closed it, and after Open again ${reopened.block} resumed it ` +
            `(#${recalled.id}: ${recalled.text})`
        )
      })
    )
  }).pipe(Effect.scoped)

const MADE = "lead from New project (Claude)"
const Opened = Schema.Struct({ block: Schema.String, rex_session: Schema.String, cwd: Schema.String })

/**
 * New project in an app of its own, whose home holds a Hard list of one haiku: the lead starts in a new Rex session
 * and ends its first turn, and a second tap starts no second lead.
 */
const fromNewProject = Effect.gen(function* () {
  const world = yield* World
  const rec = yield* Recorder
  const rex = yield* Rex
  const client = yield* HttpClient.HttpClient
  const fs = yield* FileSystem.FileSystem
  const channel = `${world.channel}n`
  const profile = `${channel}-lead`
  // The throwaway work folder is the home here: the form takes home or a listed repo.
  const home = world.work
  const levels = Path.join(home, ".config", "orchestration")
  yield* fs.makeDirectory(levels, { recursive: true }).pipe(unavailable(levels))
  yield* fs
    .writeFileString(
      Path.join(levels, "levels.json"),
      JSON.stringify({ hard: { effort: "medium", models: [{ runtime: "claude", model: "haiku" }] } })
    )
    .pipe(unavailable(levels))
  // The Board's client keeps a local board's key in the user's own config folder.
  const config = world.env.XDG_CONFIG_HOME ?? Path.join(Os.homedir(), ".config")
  const env = { ...world.env, HOME: home, XDG_CONFIG_HOME: config }
  const app = yield* ShadowApp.start(world.checkout, env, Path.join(world.root, "new.log"))
  yield* rec.check(
    { group: MADE, name: "the project is made, and its lead does its first turn" },
    Effect.gen(function* () {
      const url = `${app.site}/api/projects`
      const purpose = "An automated end-to-end test, not a project: start no routine and end your turn at once."
      const request = HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeader("origin", app.site),
        HttpClientRequest.bodyJsonUnsafe({ name: channel, purpose })
      )
      // The app's MCP endpoint, which `start` waits for, answers before its pages do.
      yield* poll(
        "the app serves its pages",
        "1 minute",
        client.get(`${app.site}/api/today`).pipe(
          Effect.map((response) => (response.status === 200 ? Option.some(true) : Option.none())),
          unavailable(url)
        )
      )
      const tap = client.execute(request).pipe(
        Effect.flatMap((response) => Effect.map(response.text, (text) => `${response.status} ${text}`)),
        unavailable(url)
      )
      const [first, second] = yield* Effect.all([tap, tap], { concurrency: "unbounded" })
      const rows = yield* StateDb.rows(
        world.state.db,
        Opened,
        "SELECT block, rex_session, cwd FROM launches WHERE profile = ?",
        profile
      )
      const made = `200 {"channel":"${channel}"}`
      const row = Array.head(rows)
      if (Option.isNone(row)) return yield* mismatch(`no lead was launched: ${first} ${second}`)
      const { block, rex_session, cwd } = row.value
      yield* Effect.addFinalizer(() => rex.drop(rex_session))
      if (first !== made || second !== made) return yield* mismatch(`the taps answered ${first} and ${second}`)
      if (rows.length !== 1) return yield* mismatch(`two taps made ${rows.length} leads: ${first} ${second}`)
      if (cwd !== world.work) return yield* mismatch(`the lead runs in ${cwd}`)
      const pid = yield* rex.program(block)
      if (Option.isNone(pid)) return yield* mismatch(`${block} runs nothing`)
      const argv = yield* Proc.argvOf(pid.value)
      if (!argv.includes("haiku")) return yield* mismatch(`${block} does not run haiku: ${argv.join(" ")}`)
      yield* listenerOf(world.state.db, profile, "4 minutes")
      return proved(`${block} in ${rex_session} ended its first turn and listens; both taps answered ${made}`)
    })
  )
}).pipe(Effect.scoped)

export const all = Effect.all(
  [
    caseOf(harness.claude.group, fromApp("claude")),
    caseOf(harness.codex.group, fromApp("codex")),
    caseOf(MADE, fromNewProject)
  ],
  { concurrency: "unbounded", discard: true }
)
