/** The session a command runs in, by the variable each program names it by in what it runs. */
import { programs } from "@orchestration/core/Program"
import { Config, Option } from "effect"

export const variables = Object.values(programs).map(({ session }) => session)

/** The id the session is bound to its profile by (`sessions/<id>`): what its Stop hook's input calls session_id. */
export const session = Config.all(variables.map((name) => Config.option(Config.NonEmptyString(name)))).pipe(
  Config.map(Option.firstSomeOf)
)
