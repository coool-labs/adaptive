/**
 * Status snapshot for the control surfaces (ADP-033): a bounded, secret-free
 * view of the settings and the resource-health state of every configured
 * resource. Pure — the supervisor (or any future caller) gathers the inputs.
 *
 * Manual model sets (ADP-066) are listed beside the capability tiers. A set
 * referenced by parked work or a live route request but missing from settings
 * is included with `exists: false` so the surface can explain why the work is
 * held or the session keeps deferring.
 */
import type { OperatingMode } from "./routing/scheduler/types.js"
import { schedulerHealthKey } from "./routing/scheduler/index.js"
import type { ModelRef } from "./routing/work-unit/types.js"
import type { RouteRef, TierName } from "./routing/tier-policy/types.js"
import { TIERS } from "./routing/tier-policy/types.js"
import type { ResourceRecord } from "./health/resource-health/types.js"
import type { CapacityReading } from "./health/capacity/types.js"
import { resourceKeyID } from "./health/resource-health/index.js"
import type { Settings } from "./state/settings/index.js"

export interface ResourceStatus {
  ref: ModelRef
  health: ResourceRecord["health"]
  breaker: ResourceRecord["breaker"]["state"]
  windowed: boolean
  /**
   * Wall-clock deadline of the active window (ms epoch); null when unwindowed.
   * Null — not undefined: the host RPC encoder rejects JSON objects carrying a
   * present-but-undefined key ("Expected JSON value"), which 500'd every
   * status.get once any resource was configured.
   */
  windowUntil: number | null
  /** Used capacity as a rounded whole percent; null when no reading exists. */
  usedPercent: number | null
  /** Wall-clock capacity reset deadline (ms epoch); null when unread. */
  resetAt: number | null
}

/** One manually named model set and the health of its resources. */
export interface SetStatus {
  id: string
  /** User label; falls back to the id when the set was deleted. */
  label: string
  resources: readonly ResourceStatus[]
  /** True while the set exists in settings (an empty set still exists). */
  exists: boolean
}

/** A session whose parked work waits for its route to recover (ADP-024). */
export interface WaitingSession {
  sessionID: string
  route: RouteRef
  /** When the wake resumes it (ms epoch); null when no resource states a reset. */
  resumeAt: number | null
}

/** A parked session the wake cannot resume: deleted set, spent attempts, or mode off/observe. */
export interface HeldWork {
  sessionID: string
  route: RouteRef
}

export interface StatusSnapshot {
  mode: OperatingMode
  pin: ModelRef | null
  tiers: Readonly<Record<TierName, readonly ResourceStatus[]>>
  sets: readonly SetStatus[]
  parked: number
  waiting: readonly WaitingSession[]
  /**
   * Parked sessions the wake cannot resume. They stay visible so the user can
   * cancel or restore the route instead of wondering why "parked" is nonzero
   * with an empty waiting list (ADP-066).
   */
  held: readonly HeldWork[]
  receipts: number
}

export function buildStatus(input: {
  settings: Settings
  health: readonly ResourceRecord[]
  capacity: Readonly<Record<string, CapacityReading | null>>
  parked: number
  waiting: readonly WaitingSession[]
  /**
   * Parked records the wake cannot resume (a deleted set, a per-session
   * override, spent attempts). Held work must stay visible: the doctor, the
   * Parked-work dialog and the status table explain it, and it is never
   * silently dropped or rerouted (ADP-066).
   */
  held: readonly HeldWork[]
  /**
   * Routes named by live per-session route requests. A request to a deleted
   * set still steers the session, so the set must stay visible as missing
   * even when no parked work references it.
   */
  requestedRoutes: readonly RouteRef[]
  receipts: number
}): StatusSnapshot {
  const byKey = new Map<string, ResourceRecord>()
  for (const record of input.health) byKey.set(resourceKeyID(record.key), record)

  const resourceStatus = (ref: ModelRef): ResourceStatus => {
    const record = byKey.get(schedulerHealthKey(ref))
    const capacityReading = input.capacity[schedulerHealthKey(ref)] ?? null
    return {
      ref,
      health: record?.health ?? "healthy",
      breaker: record?.breaker.state ?? "closed",
      windowed: record?.window !== undefined,
      windowUntil: record?.window?.until ?? null,
      usedPercent: capacityUsedPercent(capacityReading),
      resetAt: capacityReading?.resetAt ?? null,
    }
  }

  const tiers = {} as Record<TierName, ResourceStatus[]>
  for (const tier of TIERS) {
    tiers[tier] = input.settings.tiers[tier].map(resourceStatus)
  }

  const sets: SetStatus[] = input.settings.sets.map((set) => ({
    id: set.id,
    label: set.label,
    resources: set.resources.map(resourceStatus),
    exists: true,
  }))
  const known = new Set(sets.map((set) => set.id))
  const referenced = [
    ...input.waiting.map((entry) => entry.route),
    ...input.held.map((entry) => entry.route),
    ...input.requestedRoutes,
  ]
  for (const route of referenced) {
    if (route.kind !== "set" || known.has(route.id)) continue
    known.add(route.id)
    sets.push({
      id: route.id,
      label: route.id,
      resources: [],
      exists: false,
    })
  }

  return {
    mode: input.settings.mode,
    pin: input.settings.pin,
    tiers,
    sets,
    parked: input.parked,
    waiting: input.waiting,
    held: input.held,
    receipts: input.receipts,
  }
}

/**
 * Derives the used-capacity percentage from a reading. Readings may carry any
 * subset of the two ratios: usedRatio directly, or the remainder inferred from
 * remainingRatio. A reading with neither ratio is still present (confidence,
 * resetAt may be set) but yields no percentage — null, not undefined.
 */
function capacityUsedPercent(reading: CapacityReading | null): number | null {
  if (reading?.usedRatio !== undefined) return Math.round(reading.usedRatio * 100)
  if (reading?.remainingRatio !== undefined) return Math.round((1 - reading.remainingRatio) * 100)
  return null
}
