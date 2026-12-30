import * as Os from "node:os"
import * as Path from "node:path"

/** `$XDG_STATE_HOME`, or its default. */
export const stateHome = () => process.env.XDG_STATE_HOME || Path.join(Os.homedir(), ".local/state")

/** board-launch: the standing lines and the leads' rex a launch writes. */
export const launchesDir = (home = stateHome()) => Path.join(home, "board-launch")

/** Where a launch hands its pane the MCP token (`<sha256>.token`), outside board-launch. */
export const mcpDir = (home = stateHome()) => Path.join(home, "board-mcp")
