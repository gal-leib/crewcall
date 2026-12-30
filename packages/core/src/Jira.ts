/** The Jira tickets a task names with `jira=<KEY>[,…]` (and `jira.<n>=`), read as `pr=` is. */
import { Array, Config, Schema } from "effect"
import type { Labels } from "./Domain.ts"
import { listed } from "./Pr.ts"

/** `JIRA_SITE=https://acme.atlassian.net`: where the tickets are. Unset, the app shows none. */
export const site = Config.option(Config.URL("JIRA_SITE").pipe(Config.map((url) => url.href.replace(/\/$/, ""))))

export const Key = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]+-[1-9][0-9]*$/)).pipe(Schema.brand("JiraKey"))
export type Key = typeof Key.Type

/** The tickets a task names, each once; an entry that is no ticket key is left out. */
export const keysOf = (labels: Labels): ReadonlyArray<Key> =>
  Array.dedupe(Array.filter(listed(labels, "jira"), Schema.is(Key)))

/** A ticket's key and its page. */
export const Ticket = Schema.Struct({ key: Key, url: Schema.String })
export type Ticket = typeof Ticket.Type

export const ticketsOf = (site: string, labels: Labels): ReadonlyArray<Ticket> =>
  keysOf(labels).map((key) => ({ key, url: `${site}/browse/${key}` }))
