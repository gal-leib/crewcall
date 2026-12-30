import { expect, test } from "bun:test"
import * as Path from "node:path"
import { definitions } from "../src/Owner.ts"

test("registration fails if the same Board still omits a schema after accepting creation", async () => {
  const schema = "pr-line@1"
  const installed = definitions.map(({ name, version }) => ({ id: `${name}@${version}` }))
  let registered = false
  let expose = false
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname)
      if (request.method === "POST" && path === "/schemas") {
        registered = true
        return Response.json({ created: true })
      }
      if (path === "/schemas") {
        return Response.json({ schemas: installed.filter(({ id }) => id !== schema || expose) })
      }
      if (path === `/schemas/${schema}` && !registered) {
        return Response.json({ error: { code: "schema_not_found", message: "missing fixture" } }, { status: 404 })
      }
      return Response.json({ schema: { id: path.slice("/schemas/".length) } })
    }
  })
  const register = async () => {
    const child = Bun.spawn(
      [process.execPath, Path.resolve(import.meta.dir, "../scripts/board-schemas.ts"), "register"],
      {
        env: { ...process.env, BOARD_URL: server.url.origin, BOARD_TOKEN: "fixture-token", BOARD_PROFILE: "" },
        stdout: "pipe",
        stderr: "pipe"
      }
    )
    const [, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited
    ])
    return { stderr, code }
  }
  try {
    const missing = await register()
    expect(registered).toBe(true)
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain(`Board schemas still missing after registration: ${schema}`)
    expose = true
    expect(await register()).toEqual({ code: 0, stderr: "" })
  } finally {
    await server.stop(true)
  }
}, 10_000)
