/**
 * Processes as `/proc` names them, free of Effect (the Stop hook's entry reads them before it loads anything): a
 * process's name, parent and start, and this boot's id. A pid with its start (clock ticks since boot) and the boot
 * names one process for good, so a pid the kernel gave to something else is never taken for the one that held it:
 * a wake listener (apps/cli's `Registry`) and a start of a task (packages/agents' `Launches`) are held that way.
 */
import * as Fs from "node:fs"

/** A process's name, its parent, and when it started (clock ticks since boot), from `/proc/<pid>/stat`. */
export const statOf = (pid: number) => {
  try {
    const stat = Fs.readFileSync(`/proc/${pid}/stat`, "utf8")
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    return {
      name: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")),
      parent: Number(fields[1]),
      started: fields[19]
    }
  } catch {
    return undefined
  }
}

/** When a process started, in clock ticks since boot (field 22 of `/proc/<pid>/stat`). */
export const startedAt = (pid: number): string | undefined => statOf(pid)?.started

/** This boot's id, read once: a process from another boot is gone. */
let boot: string | undefined
export const bootId = (): string => {
  if (boot === undefined) {
    try {
      boot = Fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
    } catch {
      boot = "unknown"
    }
  }
  return boot
}

/**
 * This process's PID namespace (`/proc/self/ns/pid`), read once: a pid from another (a sandbox's) names nothing
 * here, so whether it runs cannot be told.
 */
let namespace: string | undefined
export const pidNamespace = (): string => {
  if (namespace === undefined) {
    try {
      namespace = Fs.readlinkSync("/proc/self/ns/pid")
    } catch {
      namespace = "unknown"
    }
  }
  return namespace
}

/** A process named for good: its pid, its start, and its boot. */
export interface Held {
  readonly pid: number
  readonly started: string
  readonly boot: string
}

/** This process, named for good. */
export const me = (): Held => ({ pid: process.pid, started: startedAt(process.pid) ?? "", boot: bootId() })

/** Whether the process still runs: the same boot, and its pid started when it did. */
export const isRunning = (
  { pid, started, boot }: Held,
  currentBoot: () => string = bootId,
  startOf: typeof startedAt = startedAt
) => boot === currentBoot() && startOf(pid) === started
