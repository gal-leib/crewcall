/** A message's files, as the app lists and opens them. */
import { Schema } from "effect"
import type { Message } from "./Domain.ts"

// What a file is, as the page words it and opens it: a picture, a markdown document, an HTML page, a diff, a table
// (CSV), other text, or anything else, which the page names by its MIME subtype.
export const FileKind = Schema.Literals(["image", "document", "page", "diff", "table", "text", "other"])
export type FileKind = typeof FileKind.Type

// A file on a message: its name, what it is, its size in bytes, and where the app serves its bytes.
export const Attachment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: FileKind,
  // The MIME type's subtype (`pdf` of `application/pdf`), null when the Board does not know the type.
  subtype: Schema.NullOr(Schema.String),
  bytes: Schema.Finite,
  href: Schema.String
})
export type Attachment = typeof Attachment.Type

/** The images a browser draws, by MIME type: the app shows these, and any other is a download. */
const imageTypes: ReadonlyArray<string> = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/svg+xml"
]

const untyped = "application/octet-stream"

/** A MIME type without its parameters (`; charset=utf-8`). */
export const mediaType = (type: string): string => type.split(";")[0]?.trim().toLowerCase() ?? ""

/** What a file is, from its `mediaType`. */
export const kindOfType = (type: string): FileKind => {
  if (imageTypes.includes(type)) return "image"
  if (type === "text/markdown") return "document"
  if (type === "text/html") return "page"
  if (type === "text/csv") return "table"
  return type.startsWith("text/") || type === "application/json" ? "text" : "other"
}

// The Board types no `.diff` or `.patch`, so those go by name.
const kindOfFile = (name: string, type: string): FileKind =>
  /\.(?:diff|patch)$/i.test(name) ? "diff" : kindOfType(type)

/** A message's files as the app lists them, the bytes of each served at `/files/<id>/<name>`. */
export const filesOf = (message: Pick<Message, "attachments">): Array<Attachment> =>
  (message.attachments ?? []).map((file) => {
    const type = mediaType(file.type)
    return {
      id: file.id,
      name: file.name,
      kind: kindOfFile(file.name, type),
      subtype: type === untyped ? null : type.split("/")[1] || null,
      bytes: file.size,
      href: `/files/${encodeURIComponent(file.id)}/${encodeURIComponent(file.name)}`
    }
  })
