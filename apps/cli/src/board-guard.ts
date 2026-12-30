/** Refuses a board write with no profile, in the CLI's own process (`node --import`). `scripts/board` says when. */
import { refusal } from "./BoardWrites.ts"

const reason = refusal(process.argv.slice(2))
if (reason !== undefined) {
  process.stderr.write(`error: ${reason}\n`)
  process.exit(1)
}
