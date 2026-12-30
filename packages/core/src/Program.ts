/**
 * The programs an agent runs in, by the name launches, levels and the Board know each. The first whose
 * session variable is set names a command's session: a Codex run inside a Claude session is Claude's. The Stop hook's
 * entry reads this, so it is free of Effect.
 */
export interface Program {
  /** As the director reads it. */
  readonly name: string
  readonly command: string
  /** The variable it names its session by, in the commands the session runs. */
  readonly session: string
  /** Its own folder under the user's, and the variable that names another. */
  readonly home: { readonly folder: string; readonly variable?: string }
  /** Whether its pane reads the Board token once, so that nothing holds it when the pane's program ends. */
  readonly readsTokenOnce: boolean
}

export const programs = {
  claude: {
    name: "Claude",
    command: "claude",
    session: "CLAUDE_CODE_SESSION_ID",
    home: { folder: ".claude" },
    readsTokenOnce: false
  },
  codex: {
    name: "Codex",
    command: "codex",
    session: "CODEX_THREAD_ID",
    home: { folder: ".codex", variable: "CODEX_HOME" },
    readsTokenOnce: true
  },
  antigravity: {
    name: "Antigravity",
    // The pane's own program (`apps/cli`'s `AgyRunner`) runs under this name too.
    command: "agy",
    session: "ANTIGRAVITY_CONVERSATION_ID",
    home: { folder: ".gemini" },
    readsTokenOnce: false
  }
} as const satisfies Record<string, Program>

/** The variables that name a program's own folder. */
export const homeVariables = Object.values(programs).flatMap(({ home }: Program) => home.variable ?? [])
