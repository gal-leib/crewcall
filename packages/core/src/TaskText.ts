import { Option, Schema } from "effect"
import { ownersNote } from "./Action.ts"
import { firstLine, type Message } from "./Domain.ts"
import * as Labels from "./Labels.ts"
import { splitHeadline } from "./StateNote.ts"

export const TaskText = Schema.Struct({
  title: Schema.NonEmptyString.check(
    Schema.makeFilter((title) => title.trim().length > 0 && !title.includes("\r") && !title.includes("\n"), {
      expected: "a nonblank title on one line",
      toJsonSchema: () => [{}, true]
    })
  ),
  brief: Schema.String
})

export const encode = ({ title, brief }: typeof TaskText.Type) => (brief === "" ? title : `${title}\n${brief}`)

const legacyBrief = (text: string): string => {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const first = lines.findIndex((line) => line.trim().length > 0)
  return lines
    .slice(first + 1)
    .join("\n")
    .trim()
}

// Only marked roots reserve the first physical line. A raw edit can leave it blank.
export const taskText = ({ id, labels, text }: Pick<Message, "id" | "labels" | "text">) => {
  if (!Labels.hasTaskText(labels))
    return {
      title: firstLine(text),
      get brief() {
        return legacyBrief(text)
      }
    }
  const end = text.indexOf("\n")
  const title = end < 0 ? text : text.slice(0, text[end - 1] === "\r" ? end - 1 : end)
  return { title: title.trim() ? title : `#${id}`, brief: end < 0 ? "" : text.slice(end + 1) }
}

/** A thread's title and the text under it: a note of the director's opens with its first sentence, any other root as a task does. */
export const rootText = (root: Message, owner: string): { readonly title: string; readonly brief: string } =>
  Option.match(Option.fromNullOr(ownersNote(root, owner)), {
    onNone: () => taskText(root),
    onSome: (words) => {
      const { lead } = splitHeadline(words.split("\n", 1)[0] ?? "")
      return { title: lead, brief: words.slice(lead.length).trim() }
    }
  })

/** What `submit`'s checks open with, when it posts them on their own after a worker's report. */
export const checksHeading = "**Checks**"

/** A task's result. What `land` wrote before 2026-12-25 reads as it writes now; that reader goes after 2027-01-31. */
export const resultOf = (task: Message["task"]): Option.Option<string> =>
  Option.map(Option.fromNullishOr(task?.result), (result) =>
    result.replace(
      /^Landed: (.*); deployed and healthy$/,
      (_, merged: string) => `Merged and live: ${merged.replaceAll(/ merged as \w+/g, "").replaceAll(";", ",")}`
    )
  )
