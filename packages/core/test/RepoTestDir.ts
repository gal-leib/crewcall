import { mkdirSync, mkdtempSync } from "node:fs"
import { join, resolve } from "node:path"

export const repoTestDir = (prefix: string) => {
  const base = resolve(import.meta.dir, "../../../.test-tmp")
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, prefix))
}

/** Git in a throwaway repo, as nobody in particular: its output, or its error thrown. */
export const git = (cwd: string, ...args: ReadonlyArray<string>) => {
  const ran = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd })
  if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.toString()}`)
  return ran.stdout.toString().trim()
}
