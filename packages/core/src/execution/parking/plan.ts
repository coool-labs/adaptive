import type { ParkedRecord } from "../../state/parked-work/types.js"

/**
 * Resume-attempt budget (ADP-011): a record whose continuation prompt kept
 * failing is dropped once its attempts reach this count — the idle loop
 * must be provably bounded, not "as long as idle events keep firing".
 *
 * Sized for provider blackouts, not flaky prompts: a quota error rarely
 * states its reset, so every wake probes again on the fixed default quota
 * window (15 minutes) and a subscription outage of hours spends one attempt
 * per probe. 96 probes cover a full day of a single blocked window.
 */
export const MAX_PARKED_ATTEMPTS = 96

/**
 * Predicates supplied by the wiring at each safe boundary. Kept as
 * injected predicates so this module stays host-agnostic and fully
 * unit-testable with fakes.
 */
export interface ResumeContext {
  /** Whether the parked record's route still has configured resources. */
  routeConfigured(route: ParkedRecord["route"]): boolean
  /** Whether the session the record belongs to still exists. */
  sessionAlive(sessionID: string): boolean
}

export interface ResumePlan {
  /**
   * Records worth a fresh routing attempt now, oldest parked first (ties
   * keep park order). The wiring re-runs routing for each; a successful
   * route pops the record via the store and starts a clean continuation.
   */
  readonly attempt: readonly ParkedRecord[]
  /** Tier or set no longer configured — keep parked until the user reconfigures it. */
  readonly hold: readonly ParkedRecord[]
  /**
   * Session gone, or the record exhausted its resume-attempt budget while its
   * route was still configured — the record can never (or may no longer)
   * resume; the wiring drops it.
   */
  readonly drop: readonly ParkedRecord[]
}

/**
 * Parked-work resume selection at a safe boundary (ADP-024). Total,
 * deterministic, pure: partitions the parked list by resumability without
 * consulting health (routing re-decides with fresh health per attempt).
 */
export function selectResumable(
  records: readonly ParkedRecord[],
  context: ResumeContext,
): ResumePlan {
  const attempt: ParkedRecord[] = []
  const hold: ParkedRecord[] = []
  const drop: ParkedRecord[] = []
  const byAge = [...records].sort((a, b) => a.parkedAt - b.parkedAt)
  for (const record of byAge) {
    if (!context.sessionAlive(record.sessionID)) {
      drop.push(record)
      continue
    }
    // Hold before the attempt budget: deleting a set must never turn its
    // parked work into a silent drop, even when earlier probes spent the
    // budget. Held records are not woken, so this cannot create a loop.
    if (!context.routeConfigured(record.route)) {
      hold.push(record)
      continue
    }
    if ((record.attempts ?? 0) >= MAX_PARKED_ATTEMPTS) {
      drop.push(record)
      continue
    }
    attempt.push(record)
  }
  return { attempt, hold, drop }
}
