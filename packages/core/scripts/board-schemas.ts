/**
 * The block schemas (`Owner.definitions`) on the Board that `BOARD_URL` names:
 *
 *   bun run board:schemas            # which the Board has, and each definition
 *   bun run board:schemas register   # register the missing ones
 *
 * A registered version never changes and is never removed: a change to a
 * schema here is the next version. Registering needs `manage` on the Board.
 */
import { board } from "@vercel/board"
import * as Owner from "../src/Owner.ts"

const client = board()
const register = process.argv[2] === "register"

for (const definition of Owner.definitions) {
  const id = `${definition.name}@${definition.version}`
  const found = await client.schema(id).then(
    (schema) => schema,
    () => null
  )
  if (found !== null) {
    console.log(`${id}  on the Board`)
  } else if (register) {
    const { created } = await client.createSchema(definition)
    console.log(`${id}  ${created ? "registered" : "already there"}`)
  } else {
    console.log(`${id}  missing: bun run board:schemas register`)
    console.log(JSON.stringify(definition.schema, null, 2))
  }
}

if (register) {
  const schemas = new Set((await client.schemas()).map(({ id }) => id))
  const missing = Owner.definitions.map(({ name, version }) => `${name}@${version}`).filter((id) => !schemas.has(id))
  if (missing.length > 0) throw new Error(`Board schemas still missing after registration: ${missing.join(", ")}`)
}
