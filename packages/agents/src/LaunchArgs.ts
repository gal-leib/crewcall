/**
 * The words of a launch, as data and with no I/O: a new agent's and a resumed one's prompts, its standing lines filled
 * in, its tab's title, and which CLI arguments after `--` a launch refuses. The command lines
 * themselves are the programs' (`Program`).
 */
import type { BoardId, Channel } from "@orchestration/core/Ids"
import { Agent, type Role, type Runtime } from "@orchestration/core/LaunchRecord"
import { Option } from "effect"
import { nameOf } from "./Program.ts"
import { programs } from "./Programs.ts"

/**
 * Why CLI arguments after `--` are refused, when they are: a launch takes only the few its program names, a value only
 * as the next word, and refuses every other spelling, so none can switch off a sandbox or replace what the launch sets.
 * The model goes in `--model`.
 */
export const refusedCliArg = (runtime: Runtime, cli: ReadonlyArray<string>): Option.Option<string> => {
  const { takes } = programs[runtime]
  const only = Array.from(takes.values(), ({ said }) => said).join(", ")
  const refused = (given: string) =>
    Option.some(`CLI argument ${given} is refused: after -- launch.sh takes for ${runtime} only ${only}`)
  for (let at = 0; at < cli.length; at++) {
    const arg = cli[at] ?? ""
    const name = nameOf(arg)
    if (name === "-m" || name === "--model") return Option.some("the model goes in launch.sh's --model, not after --")
    const taken = takes.get(arg)
    if (taken === undefined) return refused(name)
    if (Option.isNone(taken.value)) continue
    const value = cli[++at] ?? ""
    if (!taken.value.value.test(value)) return refused(`${name} ${nameOf(value)}`)
  }
  return Option.none()
}

/**
 * A role's standing lines with who and where the agent is filled in, as its system prompt takes them. `user` is the
 * Board's name for the director, which a mention starts with.
 */
export const standingText = (template: string, agent: Agent, user: string) => {
  const filled = template
    .trimEnd()
    .replaceAll("{profile}", agent.profile)
    .replaceAll("{channel}", agent.channel)
    .replaceAll("{user}", user)
  return `${Agent.match(agent, { lead: () => filled, worker: ({ task }) => filled.replaceAll("{task}", task) })}\n`
}

/** The project a channel names, for a title: its first part, without `-lead`, capitalised. */
export const projectOf = (channel: Channel) => {
  const first = channel.split("/", 1)[0] ?? channel
  const project = first.endsWith("-lead") ? first.slice(0, -"-lead".length) : first
  return project.charAt(0).toUpperCase() + project.slice(1)
}

/** A worker's tab title: `<Project> · <the task's first line>`, without its `Task:` or `Ask:`, 40 characters. */
export const workerTitle = (channel: Channel, text: string) => {
  const line = text.split("\n", 1)[0] ?? ""
  const prefix = ["Task:", "Ask:"].find((p) => line.startsWith(p))
  const words = prefix === undefined ? line : line.slice(prefix.length).trimStart()
  return `${projectOf(channel)} · ${Array.from(words).slice(0, 40).join("")}`
}

/** A new lead's first prompt: the orchestrator skill's start routine, and its goal when given. */
export const leadPrompt = (runtime: Runtime, home: string, goal: Option.Option<string>) =>
  `Load the orchestrator skill (${programs[runtime].skill("orchestrator", home)}) and do its start routine now.${Option.match(
    goal,
    { onNone: () => "", onSome: (goal) => ` Goal: ${goal}` }
  )}`

/** A new worker's first prompt. */
export const workerPrompt = (task: BoardId) => `Task #${task} is yours: read it and its thread, claim it, and do it.`

/** A follow-up's first message: the worker's saved conversation, resumed on a new task. */
export const followUpPrompt = (earlier: BoardId, task: BoardId) =>
  `Your earlier task #${earlier} is finished. Your task is now #${task}: read it and its thread, claim it, and do it. ` +
  `Do not post on #${earlier}.`

/** A resumed agent's message, unless the resume gives its own. */
export const resumedPrompt = (role: Role) =>
  `You were resumed after your pane died. ${
    {
      lead: "Do your start routine again (the orchestrator skill) and reread the Board.",
      worker: "Read your task and its thread again and carry on."
    }[role]
  }`
