import { expect, test } from "bun:test"
import { rmSync, writeFileSync } from "node:fs"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Duration, Effect, Layer } from "effect"
import { TestConsole } from "effect/testing"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"
import { Commit, serviceUnits } from "../src/DeployUnits.ts"

/** Runs `body` with these commands first on PATH. */
const withCommands = async (commands: Record<string, string>, body: (dir: string) => Promise<void>) => {
  const dir = repoTestDir("deploy-units-")
  const path = process.env.PATH
  try {
    for (const [name, contents] of Object.entries(commands))
      writeFileSync(Path.join(dir, name), `#!/bin/sh\ncd "\${0%/*}"\n${contents}\n`, { mode: 0o700 })
    process.env.PATH = `${dir}:${path}`
    await body(dir)
  } finally {
    process.env.PATH = path
    rmSync(dir, { recursive: true, force: true })
  }
}

test.each([
  ["error-log", ["board-app  ERRORS in its new log:", "  Error: bad migration", "  another ERROR"]],
  ["journal-fails", ["board-app  could not verify restart health"]],
  ["restart-fails", ["board-app  RESTART FAILED"]],
  ["exits", ["board-app  EXITED and systemd started it again:", "  process exited"]],
  ["inactive", ["board-app  NOT ACTIVE (inactive)"]]
])("checks unit health for %s", (scenario, expected) =>
  withCommands(
    {
      systemctl: `case "$*" in
      '--user restart board-app.service') test ${scenario} != restart-fails ;;
      '--user show -P ActiveState board-app.service')
        if [ ${scenario} = inactive ]; then echo inactive; else echo active; fi ;;
      '--user show -P InvocationID board-app.service')
        if [ ${scenario} = exits ] && [ -f invoked ]; then
          echo second-invocation
        else
          touch invoked
          echo fixture-invocation
        fi ;;
      *) exit 2 ;;
    esac`,
      journalctl: `test "$*" = '--user -q --no-pager -o cat _SYSTEMD_INVOCATION_ID=fixture-invocation' || exit 2
    case ${scenario} in
      journal-fails) exit 1 ;;
      error-log) printf '%s\\n' 'terror: ignored' 'Error: bad migration' 'another ERROR' ;;
      exits) echo 'process exited' ;;
    esac`
    },
    (dir) =>
      Effect.gen(function* () {
        const units = yield* serviceUnits(dir, "releases", Duration.zero)
        const healthy = yield* units.restart("board-app", Commit.make("a".repeat(40)))
        expect(healthy).toBe(false)
        const errors = yield* TestConsole.errorLines
        const lines = yield* TestConsole.logLines
        expect(errors).toEqual([])
        expect(lines).toEqual(expected)
      }).pipe(Effect.provide(Layer.merge(BunServices.layer, TestConsole.layer)), Effect.runPromise)
  )
)
