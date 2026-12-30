import { afterAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import type { BoardError } from "@orchestration/core/BoardError"
import { Levels, standingLevels } from "@orchestration/core/Levels"
import { ConfigProvider, Effect, Layer, Option, Result, Schema } from "effect"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"
import { Models } from "../src/server/Models.ts"

const dir = repoTestDir("models-")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A home of its own, with the levels file and the programs given. */
const homeWith = (name: string, levels: string, programs: Record<string, string> = {}) => {
  const home = join(dir, name)
  const config = join(home, ".config/orchestration")
  const bin = join(home, ".local/bin")
  for (const folder of [config, bin, join(home, ".codex")]) mkdirSync(folder, { recursive: true })
  if (levels !== "") writeFileSync(join(config, "levels.json"), levels)
  for (const [program, script] of Object.entries(programs)) {
    writeFileSync(join(bin, program), `#!/bin/sh\n${script}\n`)
    chmodSync(join(bin, program), 0o755)
  }
  return { home, config, saved: () => readFileSync(join(config, "levels.json"), "utf8") }
}

const run = <A, E>(home: string, effect: Effect.Effect<A, E, Models>, readOnly = false) =>
  effect.pipe(
    Effect.provide(
      Models.live(readOnly).pipe(
        Layer.provide(BunServices.layer),
        // As the app's service has it: without the home's own programs.
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ HOME: home, PATH: "/usr/bin:/bin" })))
      )
    ),
    Effect.runPromise
  )

const only = (model: string) => Schema.decodeSync(Levels)({ simple: { models: [{ runtime: "claude", model }] } })

const Saved = Schema.fromJsonString(Schema.Struct({ simple: Schema.Struct({ models: Schema.Array(Schema.Unknown) }) }))

const save = (read: Levels, levels: Levels) => Models.use((models) => Effect.result(models.save({ read, levels })))

test("of two saves over the same levels one is refused, and the file holds the other whole", async () => {
  const { home, config, saved } = homeWith("together", "")
  const read = await run(
    home,
    Models.use((models) => models.levels)
  )
  const results = await run(
    home,
    Effect.forEach(["a", "b"], (model) => save(read, only(model)), { concurrency: "unbounded" })
  )
  const [kept = "none", ...others] = ["a", "b"].filter((_, i) => results.map(Result.isSuccess)[i])
  expect(others).toEqual([])
  expect(Schema.decodeSync(Saved)(saved()).simple.models).toEqual([{ runtime: "claude", model: kept }])
  // The next one, over what that left, goes through; no half-written file stays behind.
  expect(Result.isSuccess(await run(home, save(only(kept), only("c"))))).toBe(true)
  expect(readdirSync(config)).toEqual(["levels.json"])
  // An empty On demand is left out.
  expect(saved()).not.toContain("on-demand")
})

const messageOf = Result.match({ onSuccess: () => "saved", onFailure: ({ message }: BoardError) => message })

test("a file that cannot be read is left as it is, and a read-only copy saves nothing", async () => {
  const broken = homeWith("broken", '{ "hard": { "effort": "low" } }')
  expect(messageOf(await run(broken.home, save(standingLevels, only("m"))))).toContain("cannot read the levels in")
  expect(broken.saved()).toBe('{ "hard": { "effort": "low" } }')

  const copy = homeWith("copy", "{}")
  expect(messageOf(await run(copy.home, save(standingLevels, only("m")), true))).toContain("only reads")
  expect(copy.saved()).toBe("{}")
})

const claude = JSON.stringify({
  response: {
    response: {
      models: [
        { value: "default", resolvedModel: "sample-2", displayName: "Default" },
        {
          value: "big",
          resolvedModel: "sample-2",
          displayName: "Sample 2",
          supportedEffortLevels: ["low", "high", "max"]
        },
        { value: "sample-1", resolvedModel: "sample-1", displayName: "Sample 1" }
      ]
    }
  }
})
const codexModel = (slug: string, visibility = "list") => ({
  slug,
  display_name: slug.toUpperCase(),
  visibility,
  supported_reasoning_levels: [{ effort: "medium" }, { effort: "ultra" }]
})
const codex = JSON.stringify({ models: [codexModel("x"), codexModel("z", "hide"), codexModel("y")] })

test("each program lists its own models; one that fails has none, and what is saved stays", async () => {
  const { home, saved } = homeWith("listed", "{}", {
    // Answers the request it is sent, as the real one does, and nothing without it.
    claude: `read -r line; case $line in *initialize*) echo '${claude}';; esac`,
    codex: `[ "$*" = "debug models" ] && echo '${codex}'`,
    agy: `[ "$1" = models ] && printf '%s\\t%s\\n' sol-1-high 'Sol 1 (High)'`
  })
  writeFileSync(join(home, ".codex/config.toml"), 'model = "y"\n')
  mkdirSync(join(home, ".claude"))
  const programs = () =>
    run(
      home,
      Models.use((models) => models.programs)
    )
  const [first, second, third] = await programs()
  expect(first).toMatchObject({
    runtime: "claude",
    models: {
      value: [
        { id: "big", name: "Sample 2", efforts: ["high"] },
        { id: "sample-1", efforts: [] }
      ]
    },
    standard: { value: "big" }
  })
  expect(second).toMatchObject({
    models: { value: [{ id: "x", name: "X", efforts: ["medium"] }, { id: "y" }] },
    standard: { value: "y" }
  })
  expect(third).toMatchObject({ runtime: "antigravity", models: { value: [{ id: "sol-1", efforts: ["high"] }] } })

  // Claude's own settings name another default, and Codex fails.
  writeFileSync(join(home, ".claude/settings.json"), '{ "model": "sample-1" }')
  writeFileSync(join(home, ".local/bin/codex"), "#!/bin/sh\nexit 1\n")
  const later = await programs()
  expect(later[0]).toMatchObject({ standard: { value: "sample-1" } })
  expect(later.map(({ models }) => Option.isSome(models))).toEqual([true, false, true])
  expect(saved()).toBe("{}")
})
