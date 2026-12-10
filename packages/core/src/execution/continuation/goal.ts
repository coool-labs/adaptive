/**
 * Host goal snapshots the supervisor reads (structural mirror; the adapter
 * converts the host's goal payload).
 */
export interface GoalSnapshot {
  readonly status: string
  readonly reason?: string | undefined
}

/**
 * The host goal engine pauses with this prefix when the session's execution
 * failed — exactly the failure Adaptive recovers from (limit hit, model
 * switch).
 */
const SESSION_FAILED_PREFIX = "The session failed: "

/**
 * The host goal engine's stall detector pauses the goal when the session
 * produced no message while it waited on background work (subagents, jobs).
 * The host writes the count itself, so this is machine-generated like the
 * session-failure pause — not a user pause, and the work being waited on is
 * still there for a continuation to resume.
 */
const STALLED_ON_BACKGROUND_WORK =
  /^Nothing ran for \d+ minutes? while the goal waited on background work$/

/**
 * Pauses the host writes on its own, with no user intent behind them:
 *
 * - `The server restarted while the goal was active` — the boot guard of the
 *   goal plugin; a plugin reload or host restart is exactly the moment nobody
 *   else will bring the goal back.
 * - `The goal stopped after an error` — the goal idle hook (reviewer or
 *   continuation delivery) threw, e.g. the reviewer's own provider call hit
 *   the quota window Adaptive is recovering from.
 * - `The goal reviewer gave no usable verdict` — the reviewer returned text
 *   outside its verdict grammar; retrying is the only recovery the host has.
 *
 * Deliberate pauses are never overridden: `Paused by the user`,
 * `Stopped by the user`, `Not making progress: …`, `Reached the limit of N
 * rounds`, and `The goal reviewer's request is too large for the model` all
 * need a human decision (or a state change Adaptive cannot supply).
 */
const MACHINE_PAUSES: readonly string[] = [
  "The server restarted while the goal was active",
  "The goal stopped after an error",
  "The goal reviewer gave no usable verdict",
]

/** Whether a goal in this state may be brought back by an owned continuation. */
export function shouldResumeGoal(snapshot: GoalSnapshot | null | undefined): boolean {
  if (snapshot === undefined || snapshot === null) return false
  if (snapshot.status !== "paused") return false
  const reason = snapshot.reason
  if (reason === undefined) return false
  return (
    reason.startsWith(SESSION_FAILED_PREFIX) ||
    STALLED_ON_BACKGROUND_WORK.test(reason) ||
    MACHINE_PAUSES.includes(reason)
  )
}

/** Resume attempts a goal watch may spend back to back. */
export const GOAL_RESUME_BURST = 3

/** One resume token comes back per quiet period of this length. */
export const GOAL_RESUME_REFILL_MS = 30 * 60_000

/**
 * A goal's remaining automatic resumes. The watch is eventless: it cannot
 * tell a goal that will start cleanly from one paused over and over for the
 * same unresolved reason, so it spends a bounded burst and then waits.
 */
export interface GoalResumeBudget {
  readonly tokens: number
  readonly at: number
}

/**
 * The budget at `now`: a fresh goal starts full, elapsed quiet time refills
 * one token per period up to the burst. The anchor advances only by whole
 * periods so a partial period is never lost.
 */
export function goalResumeTokens(
  budget: GoalResumeBudget | undefined,
  now: number,
): GoalResumeBudget {
  if (budget === undefined) return { tokens: GOAL_RESUME_BURST, at: now }
  if (now <= budget.at) return budget
  const periods = Math.floor((now - budget.at) / GOAL_RESUME_REFILL_MS)
  if (periods === 0) return budget
  return {
    tokens: Math.min(GOAL_RESUME_BURST, budget.tokens + periods),
    at: budget.at + periods * GOAL_RESUME_REFILL_MS,
  }
}
