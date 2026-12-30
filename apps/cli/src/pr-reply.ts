import { BunServices } from "@effect/platform-bun"
import { GitHub } from "@orchestration/agents/GitHub"
import { Pr } from "@orchestration/core"
import { Console, Effect, Layer, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

const ReplyArgs = Schema.Struct({
  pr: Pr.CommentRef,
  body: Schema.Trim.pipe(Schema.decodeTo(Schema.NonEmptyString)),
  inline: Schema.Option(Schema.Int.check(Schema.isGreaterThan(0)))
})

export const command = Command.make(
  "pr-reply",
  {
    pr: Argument.String("owner/repo#n"),
    body: Argument.String("body"),
    inline: Flag.Int("inline").pipe(Flag.withDescription("The review comment ID to reply under"), Flag.optional)
  },
  Effect.fnUntraced(function* (args) {
    const { pr: ref, body: text, inline } = yield* Schema.decodeEffect(ReplyArgs)(args)

    const github = yield* GitHub
    const url = yield* github.reply(ref, Pr.agentReply(text), inline)
    yield* Console.log(url)
  })
).pipe(Command.withDescription("Comments on a PR, or replies in a review thread, marked as an agent's."))

if (import.meta.main) {
  const program = Command.runWith(command, { version: "1" })(process.argv.slice(2)).pipe(
    Effect.provide(GitHub.layer.pipe(Layer.provideMerge(BunServices.layer)))
  )
  await Effect.runPromise(program).catch((error: unknown) => {
    process.stderr.write(`${String(error)}\n`)
    process.exitCode = 1
  })
}
