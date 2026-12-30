import { describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { repoTestDir } from "../../../packages/core/test/RepoTestDir.ts"
import { approved, fakeGitHub, key, open, recorder, repo, syncAndRead, task, withFollower } from "./FollowerFixtures.ts"

describe("a restart", () => {
  test("what changed while it was down is told once; what did not is not told again", async () => {
    const github = fakeGitHub()
    const board = recorder()
    const dir = repoTestDir("follower-state-")
    const database = join(dir, "state.db")
    try {
      github.nodes.set(key, open())
      await withFollower(github, board, (follower) => syncAndRead(follower, [task()]), { database })
      const before = board.writes.length
      await withFollower(github, board, (follower) => syncAndRead(follower, [task()]), { database })
      await withFollower(github, board, (follower) => follower.poll, { database })
      expect(board.writes.slice(before)).toEqual([])
      github.nodes.set(key, approved(open()))
      await withFollower(
        github,
        board,
        (follower) =>
          Effect.gen(function* () {
            yield* follower.sync([task()])
            yield* follower.poll
          }),
        { database }
      )
      expect(board.writes.slice(before).filter((write) => write.startsWith("reply"))).toEqual([
        "reply m1 approved by reviewer-a",
        `reply 100 @[owner+app-test-worker] ${repo}: approved by reviewer-a`
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
