/**
 * The Settings page's Models section: what new workers run on. What is left of each program's allowance, a list of
 * models for each level of difficulty, and the models no level uses. A model moves by drag, or by the buttons that
 * tapping it opens.
 */
import { nearlyUsed } from "@orchestration/core/Allowance"
import {
  Effort,
  Entry,
  keyOf,
  Level,
  type Levels,
  move,
  type Program,
  Save,
  standingLevels,
  Where,
  withLevel
} from "@orchestration/core/Levels"
import { runtimeName } from "@orchestration/core/Owner"
import { defaultTimeZone, timeOf, weekdayOf } from "@orchestration/core/Time"
import { Array, DateTime, Equal, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Outbox, OutboxMessage } from "../outbox.ts"
import { GetLevels, GetPrograms, lastRead } from "../queries.ts"

const levelName: Record<Level, string> = {
  "on-demand": "On demand",
  hard: "Hard",
  normal: "Normal",
  simple: "Simple"
}

const hints: Record<Level, string> = {
  "on-demand": "Used only when you ask for it.",
  hard: "Reviews, design, research, an unknown cause, or when unsure.",
  normal: "The design is agreed or the cause is found.",
  simple: "Config, docs, small chores."
}

const effortName: Record<Effort, string> = { medium: "Medium", high: "High", xhigh: "Extra high" }

/** A model where the page shows it. */
const Chip = Schema.Struct({ entry: Entry, where: Where })
type Chip = typeof Chip.Type

/** Where a drag would land: above the model at `before`, or after the last. */
const Place = Schema.Struct({ where: Where, before: Schema.Finite })
type Place = typeof Place.Type

const ChipType = "application/x-model"
const ChipText = Schema.fromJsonString(Chip)
const chipText = Schema.encodeSync(ChipText)
const chipOf = Schema.decodeUnknownOption(ChipText)

const M = UiSchema.TaggedEnum({
  Tapped: { chip: Chip },
  Changed: { save: Save },
  DraggedOver: { place: Schema.OptionFromNullOr(Place) }
})

const changed = (read: Levels, levels: Levels) => M.Changed({ save: { read, levels } })

/** The models to choose from: every program's own, then the ones it lists. */
const offersOf = (programs: ReadonlyArray<Program>) =>
  programs.flatMap(({ runtime, models, standard }) => {
    const offer = (model: Option.Option<string>, name: string, efforts: ReadonlyArray<Effort>) => ({
      entry: { runtime, model, effort: Option.none() },
      name,
      efforts
    })
    const listed = Option.getOrElse(models, () => [])
    const own = Option.flatMap(standard, (id) => Array.findFirst(listed, (one) => one.id === id))
    const ownName = Option.orElse(
      Option.map(own, ({ name }) => name),
      () => standard
    )
    return [
      offer(
        Option.none(),
        Option.match(ownName, { onNone: () => "Default", onSome: (name) => `Default (${name})` }),
        Option.match(own, { onNone: () => Effort.literals, onSome: ({ efforts }) => efforts })
      ),
      ...listed.map(({ id, name, efforts }) => offer(Option.some(id), name, efforts))
    ]
  })

type H = Html.H<typeof M.Type>

interface Shown {
  readonly levels: Levels
  readonly programs: ReadonlyArray<Program>
  readonly offers: ReturnType<typeof offersOf>
  readonly open: Option.Option<Chip>
  readonly over: Option.Option<Place>
}

/** A model its program does not list, or whose list was not read, goes by the name that is saved. */
const offerOf = ({ offers }: Shown, entry: Entry) =>
  Option.getOrElse(
    Array.findFirst(offers, (offer) => keyOf(offer.entry) === keyOf(entry)),
    () => ({ entry, name: Option.getOrElse(entry.model, () => "Default"), efforts: Effort.literals })
  )

const has = (levels: Levels, level: Level, entry: Entry) =>
  levels[level].models.some((one) => keyOf(one) === keyOf(entry))

/** The last model of a level stays, also one a hand-edited file has twice; only On demand may be empty. */
const isLast = (levels: Levels, where: Where) =>
  where !== "unused" && where !== "on-demand" && new Set(levels[where].models.map(keyOf)).size === 1

/** The chip: its program, its model, and in a level the button that takes it out. */
const ChipView = (h: H, shown: Shown, chip: Chip) => {
  const { entry, where } = chip
  const { name } = offerOf(shown, entry)
  const isOpen = Option.exists(shown.open, Equal.equals(chip))
  const stays = isLast(shown.levels, where)
  const element = h.span.class("model", isOpen && "open")
  return (stays ? element : element.draggable({ [ChipType]: chipText(chip) }, { effectAllowed: "move" })).children(
    h.button
      .attr("type", "button")
      .attr("aria-expanded", `${isOpen}`)
      .on("click", M.Tapped({ chip }))
      .children(h.span.class("muted").children(runtimeName[entry.runtime]), " ", h.strong.children(name)),
    where !== "unused" &&
      !stays &&
      h.button
        .attr("type", "button")
        .class("x")
        .attr("aria-label", `Remove ${name} from ${levelName[where]}`)
        .on("click", changed(shown.levels, move(shown.levels, entry, where, "unused")))
        .children("×")
  )
}

/** What tapping a chip opens: the levels it is in, and in a level its place in the order. */
const Panel = (h: H, shown: Shown, chip: Chip) => {
  const { levels } = shown
  if (!Option.exists(shown.open, Equal.equals(chip))) return null
  const { entry, where } = chip
  const button = (label: string, next: Levels) =>
    h.button.attr("type", "button").class("chip").on("click", changed(levels, next)).children(label)
  const at = where === "unused" ? 0 : levels[where].models.findIndex((one) => keyOf(one) === keyOf(entry))
  return h.div.class("panel").children(
    h.span.class("by quiet").children(`Use ${runtimeName[entry.runtime]} ${offerOf(shown, entry).name} for`),
    h.div.class("chips").children(
      Level.literals.map((level) => {
        const on = has(levels, level, entry)
        return button(
          levelName[level],
          on ? move(levels, entry, level, "unused") : move(levels, entry, "unused", level)
        )
          .attr("aria-pressed", `${on}`)
          .disabled(on && isLast(levels, level))
      })
    ),
    where !== "unused" &&
      h.div.class("chips").children(
        button("↑ Move up", move(levels, entry, where, where, at - 1)).disabled(at === 0),
        // Past its neighbour.
        button("↓ Move down", move(levels, entry, where, where, at + 2)).disabled(
          at === levels[where].models.length - 1
        )
      )
  )
}

const effortOf = Schema.decodeUnknownOption(Effort)

const effortOptions = (h: H, efforts: ReadonlyArray<Effort>) =>
  efforts.map((one) => h.option.attr("value", one).children(effortName[one]))

/** Makes an element take the chips dropped on it. */
const droppable = (
  element: ReturnType<H["li"]["class"]> | ReturnType<H["section"]["class"]>,
  { levels }: Shown,
  place: Place
) =>
  element
    .dropTarget({ accepts: [ChipType], dropEffect: "move" })
    .on("drop", ({ data }) =>
      Option.getOrUndefined(
        Option.map(chipOf(data[ChipType]), ({ entry, where }) =>
          changed(levels, move(levels, entry, where, place.where, place.before))
        )
      )
    )
    .on("dragenter", M.DraggedOver({ place: Option.some(place) }))
    .on("dragleave", M.DraggedOver({ place: Option.none() }))

const Row = (h: H, shown: Shown, level: Level, entry: Entry, index: number) => {
  const { levels, over } = shown
  const { name, efforts } = offerOf(shown, entry)
  const chip: Chip = { entry, where: level }
  const place: Place = { where: level, before: index }
  return droppable(
    h.li.key(keyOf(entry)).class(Option.exists(over, Equal.equals(place)) && "before"),
    shown,
    place
  ).children(
    h.span.class("by quiet").children(String(index + 1)),
    ChipView(h, shown, chip),
    h.select
      .class("field")
      .attr("aria-label", `Effort of ${name}`)
      .value(Option.getOrElse(entry.effort, () => ""))
      .on("change", ({ value }) => {
        const models = levels[level].models.with(index, { ...entry, effort: effortOf(value) })
        return changed(levels, withLevel(levels, level, { models }))
      })
      .children(
        h.option.attr("value", "").children("Auto"),
        // One saved before its program stopped taking it still shows.
        effortOptions(
          h,
          Effort.literals.filter((one) => efforts.includes(one) || Option.contains(entry.effort, one))
        )
      ),
    Panel(h, shown, chip)
  )
}

/** Every program's models under its name, in the phone's own picker; the ones the level has are greyed. */
const AddModel = (h: H, { levels, offers, programs }: Shown, level: Level) =>
  h.select
    .class("link")
    .attr("aria-label", `Add a model to ${levelName[level]}`)
    .value("")
    .on("change", ({ value }) =>
      Option.getOrUndefined(
        Option.map(
          Array.findFirst(offers, ({ entry }) => keyOf(entry) === value),
          ({ entry }) => changed(levels, move(levels, entry, "unused", level))
        )
      )
    )
    .children(
      h.option.attr("value", "").children("+ Add model"),
      programs.map(({ runtime }) =>
        h.optgroup.attr("label", runtimeName[runtime]).children(
          offers
            .filter(({ entry }) => entry.runtime === runtime)
            .map(({ entry, name }) =>
              h.option
                .attr("value", keyOf(entry))
                .disabled(has(levels, level, entry))
                .children(name)
            )
        )
      )
    )

const BARS = "▂▄▆█"

const LevelCard = (h: H, shown: Shown, level: Level) => {
  const { levels, over } = shown
  const { effort, models } = levels[level]
  const bars = BARS.length - Level.literals.indexOf(level)
  return droppable(
    h.section
      .key(level)
      .attr("aria-label", levelName[level])
      .class("section level", Option.exists(over, ({ where }) => where === level) && "over"),
    shown,
    { where: level, before: models.length }
  ).children(
    h.div.class("row-between").children(
      h.h3.children(
        // One bar for Simple, all four for On demand.
        h.span
          .class("glyph", level)
          .attr("aria-hidden", "true")
          .children(BARS.slice(0, bars), h.i.children(BARS.slice(bars))),
        levelName[level]
      ),
      h.label.class("by quiet").children(
        "Effort",
        h.select
          .class("field")
          .attr("aria-label", `${levelName[level]}: effort`)
          .value(effort)
          // An empty On demand is not in the file, so it keeps no effort.
          .disabled(models.length === 0)
          .on("change", ({ value }) =>
            changed(levels, withLevel(levels, level, { effort: Option.getOrElse(effortOf(value), () => effort) }))
          )
          .children(effortOptions(h, Effort.literals))
      )
    ),
    h.p.children(hints[level]),
    h.ol.class("rows").children(models.map((entry, index) => Row(h, shown, level, entry, index))),
    AddModel(h, shown, level)
  )
}

const WhatIsLeft = (h: H, programs: ReadonlyArray<Program>) =>
  h.section
    .attr("aria-label", "What is left")
    .class("section level")
    .children(
      h.h3.children("What is left"),
      h.ol.class("rows left").children(
        programs.map(({ runtime, allowance, installed }) =>
          h.li.key(runtime).children(
            h.span.children(runtimeName[runtime]),
            !installed
              ? h.span.class("by quiet").children("Not installed")
              : Option.match(allowance, {
                  onNone: () => h.span.class("by quiet").children("Not known"),
                  onSome: (one) => {
                    const window = Option.getOrElse(nearlyUsed(one), () => one.week)
                    const at = DateTime.formatIso(window.resets)
                    return [
                      h.strong.children(
                        `${Math.round(window.left)}% of its ${window === one.week ? "week" : "5 hours"}`
                      ),
                      h.span
                        .class("by quiet")
                        .children(
                          `resets ${weekdayOf(window.resets.epochMilliseconds, defaultTimeZone)} ${timeOf(at, defaultTimeZone)}`
                        )
                    ]
                  }
                })
          )
        )
      )
    )

/** How many of a program's models Not in use shows before "more". */
const FIRST = 4

const NotInUse = (h: H, shown: Shown) => {
  const { levels, offers, over, programs } = shown
  const chips = (some: Shown["offers"]) =>
    h.div.class("chips").children(
      some.flatMap(({ entry }) => {
        const chip: Chip = { entry, where: "unused" }
        return [ChipView(h, shown, chip), Panel(h, shown, chip)]
      })
    )
  return droppable(
    h.section
      .attr("aria-label", "Not in use")
      .class("section level", Option.exists(over, ({ where }) => where === "unused") && "over"),
    shown,
    { where: "unused", before: 0 }
  ).children(
    h.div.children(h.h3.children("Not in use")),
    h.p.children("Never picked on their own. Drag one to a level, or tap it."),
    programs.length === 0 && h.p.children("Reading what the programs can run…"),
    programs.flatMap(({ runtime, models }) => {
      const unused = offers.filter(
        ({ entry }) => entry.runtime === runtime && !Level.literals.some((level) => has(levels, level, entry))
      )
      return [
        Option.isNone(models) &&
          h.p
            .class("note-small stuck")
            .children(`${runtimeName[runtime]} did not list its models. What is saved for it stays.`),
        chips(unused.slice(0, FIRST)),
        unused.length > FIRST &&
          h.details.children(
            h.summary.class("link").children(`${unused.length - FIRST} more`),
            chips(unused.slice(FIRST))
          )
      ]
    })
  )
}

export const ModelsPage = Html.component({
  name: "ModelsPage",
  model: Schema.Struct({ open: Schema.OptionFromNullOr(Chip), over: Schema.OptionFromNullOr(Place) }),
  message: M,
  queries: {
    levels: { query: GetLevels, args: () => ({}) },
    programs: { query: GetPrograms, args: () => ({}) }
  }
}).make({
  init: () => ({ open: Option.none(), over: Option.none() }),
  update: {
    Tapped: ($, { chip }) =>
      $.evolve({ open: Option.exists($.model.open, Equal.equals(chip)) ? Option.none() : Option.some(chip) }),
    Changed: ($, { save }) => $.evolve({ over: Option.none() }).send(Outbox, OutboxMessage.ChangedLevels({ save })),
    DraggedOver: ($, { place }) => $.evolve({ over: place })
  },
  view: (h, model) =>
    h.section.children(
      h.div
        .class("settings-head")
        .children(
          h.h2.children("Models"),
          h.p
            .class("direction")
            .children(
              "A lead marks each task hard, normal or simple. In that list, the program with the most allowance about to go to waste comes first, and one with 10% or less left comes last. When they are close, the list's order decides. A lead names one only when the task needs it, never one not in the list."
            )
        ),
      AsyncResult.match(lastRead(h.queries.levels), {
        onInitial: () => h.div.class("loading").children("Reading the models…"),
        onFailure: (failed) =>
          h.div
            .class("loading")
            .attr("role", "alert")
            .children(Option.toArray(AsyncResult.error(failed)).map(({ message }) => message)),
        onSuccess: ({ value: levels }) => {
          // The levels do not wait for the programs, which may be slow to list their models.
          const programs = Option.getOrElse(AsyncResult.value(h.queries.programs), () => [])
          const shown: Shown = { ...model, levels, programs, offers: offersOf(programs) }
          return h.div.class("columns today models").children(
            h.div.class("main").children(
              programs.length > 0 && WhatIsLeft(h, programs),
              Level.literals.map((level) => LevelCard(h, shown, level))
            ),
            h.div
              .class("rail")
              .children(
                NotInUse(h, shown),
                h.button
                  .attr("type", "button")
                  .class("link")
                  .on("click", changed(levels, standingLevels))
                  .children("Back to the starting models")
              )
          )
        }
      })
    )
})
