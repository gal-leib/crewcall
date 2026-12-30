import { Schema } from "effect"

/** A Board call that failed, or answered something the domain can't decode. */
export class BoardError extends Schema.TaggedError<BoardError>()("BoardError", {
  operation: Schema.String,
  message: Schema.String,
  // The Board's refusal code when it answered one (`newer_message`, `post_not_found`).
  code: Schema.optionalKey(Schema.String),
  // The HTTP status it answered with; none when it never answered (a refused connection, a timeout).
  status: Schema.optionalKey(Schema.Int),
  cause: Schema.optionalKey(Schema.Defect())
}) {}

/** Why an attachment could not be served: no such file for us, or a Board that is down, which a later try may cure. */
export const FileFailure = Schema.Literals(["Missing", "Unavailable"])
export type FileFailure = typeof FileFailure.Type

export class FileError extends Schema.TaggedError<FileError>()("FileError", {
  id: Schema.String,
  reason: FileFailure,
  message: Schema.String
}) {}
