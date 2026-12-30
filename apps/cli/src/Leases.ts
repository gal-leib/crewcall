/**
 * The watcher's one write as another profile: it renews a worker's claim, as the worker, while the worker's pane
 * lives. A claim's token is the board CLI's to keep (a file per board, task and profile under its config directory),
 * so the renew runs the same CLI, bundled with this repo, as the worker's profile: it finds the claim the worker took.
 */
import { bun } from "@orchestration/agents/Checkout"
import { boardCli } from "@orchestration/agents/Claims"
import { run } from "@orchestration/agents/Run"
import { Context, Duration, Effect, Layer } from "effect"
import { ChildProcessSpawner } from "effect/process"

export interface Renewed {
  readonly ok: boolean
  readonly stderr: string
}

export class Leases extends Context.Service<
  Leases,
  {
    /** `board tasks renew <task> --lease <lease> --as <profile>`. */
    renew(task: string, profile: string, lease: Duration.Duration): Effect.Effect<Renewed>
  }
>()("@orchestration/cli/Leases") {
  /** `BOARD_CLI` names the CLI's script; by default the `@vercel/board` this repo installs, run by this Bun. */
  static readonly layer = Layer.effect(
    Leases,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const cli = yield* Effect.orDie(boardCli)
      const renew = (task: string, profile: string, lease: Duration.Duration) => {
        const seconds = Math.max(1, Math.round(Duration.toSeconds(lease)))
        const args = [cli, "tasks", "renew", task, "--lease", `${seconds}s`, "--as", profile]
        // `--as` names the profile; one in the environment would be ignored, but it is not the watcher's to pass.
        return run(spawner, bun, args, {
          limit: "10 seconds",
          extendEnv: true,
          env: { BOARD_PROFILE: undefined },
          stdout: "ignore"
        }).pipe(
          Effect.map((ran) => ({ ok: ran.code === 0, stderr: ran.err.trim() })),
          Effect.catch((cause) => Effect.succeed({ ok: false, stderr: String(cause) }))
        )
      }
      return Leases.of({ renew })
    })
  )
}
