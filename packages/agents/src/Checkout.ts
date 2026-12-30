import { homedir } from "node:os"
import * as Path from "node:path"

export const checkout = Path.resolve(import.meta.dir, "../../..")
export const bun = process.execPath

/** The link to the release of `repo` that is live. */
export const liveOf = (repo: string) => `${repo}-live`

/** Where deploy keeps the git checkout, one folder per commit, the link to the live one, and the Stop hook Codex runs. */
export const placesIn = (home: string) => {
  const repo = Path.join(home, "work/orchestration")
  return {
    repo,
    releases: `${repo}-releases`,
    live: liveOf(repo),
    codexHook: Path.join(home, ".local/bin/orch-hooks")
  }
}
const places = placesIn(homedir())
const deployed = checkout === places.repo || Path.dirname(checkout) === places.releases
/** What outlives this process names this path, which the next deploy moves on: a release's own folder is deleted. */
export const live = deployed ? places.live : checkout
/** The git checkout: a release has no `.git`. */
export const repository = deployed ? places.repo : checkout
