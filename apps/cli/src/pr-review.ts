import { BunServices } from "@effect/platform-bun"
import { Commit, GitHub, ReviewComments, ReviewText } from "@orchestration/agents/GitHub"
import { Pr } from "@orchestration/core"
import { Console, Effect, FileSystem, Layer, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

class InvalidEncoding extends Schema.TaggedError<InvalidEncoding>()("InvalidEncoding", { message: Schema.String }) {}

export const command = Command.make(
  "pr-review",
  {
    pr: Argument.String("owner/repo#n").pipe(Argument.withSchema(Pr.CommentRef)),
    commit: Flag.String("commit").pipe(Flag.withSchema(Commit), Flag.withDescription("The PR's full head SHA now")),
    file: Flag.String("file").pipe(
      Flag.withDescription('JSON: [{"path":"src/a.ts","line":12,"side":"RIGHT","body":"approved text"}]')
    ),
    body: Flag.String("body").pipe(Flag.withSchema(ReviewText), Flag.optional)
  },
  Effect.fnUntraced(function* ({ pr, commit, file, body }) {
    const fs = yield* FileSystem.FileSystem
    const bytes = yield* fs.readFile(file)
    const source = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => new InvalidEncoding({ message: "Expected UTF-8 comments file" })
    })
    const comments = yield* Schema.decodeEffect(Schema.fromJsonString(ReviewComments))(source, {
      onExcessProperty: "error",
      errors: "all"
    })
    const github = yield* GitHub
    const url = yield* github.review(pr, commit, comments, body)
    yield* Console.log(url)
  })
).pipe(
  Command.withDescription(
    "Starts inline threads on a PR, as one COMMENT review marked as an agent's. Only for a target and text the director approved. " +
      "When it is unclear whether it was posted, look at GitHub before running it again."
  )
)

if (import.meta.main) {
  const program = Command.runWith(command, { version: "1" })(process.argv.slice(2)).pipe(
    Effect.provide(GitHub.layer.pipe(Layer.provideMerge(BunServices.layer)))
  )
  await Effect.runPromise(program).catch((error: unknown) => {
    process.stderr.write(`${String(error)}\n`)
    process.exitCode = 1
  })
}
