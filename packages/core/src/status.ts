/**
 * Status snapshot for the control surfaces (ADP-033): a bounded, secret-free
 * view of the settings and the resource-health state of every configured
 * model set. Pure — the supervisor gathers the inputs.
 *
 * Every model set is listed, including empty ones. A set referenced by
 * parked work or a live pin but missing from settings is included with
 * `exists: false` so the surface can explain why the work is held and why
 * the pin is broken.
 */
import type { OperatingMode } from "./routing/scheduler/types.js"
import { schedulerHealthKey } from "./routing/scheduler/index.js"
import type { ModelRef } from "./routing/work-unit/types.js"
import type { Pin, RouteRef } from "./routing/set-policy/types.js"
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

/** One model set and the health of its ordered resources. */
export interface SetStatus {
  id: string
  /** User label; falls back to the id when the set was deleted. */
  label: string
  /** Bounded user description; empty for a missing set. */
  description: string
  /** True while the set exists in settings (an empty set still exists). */
  exists: boolean
  /** True for the configured default set (an empty default still holds the marker). */
  isDefault: boolean
  /** Whether the agent may choose this set automatically. */
  agentSelectable: boolean
  resources: readonly ResourceStatus[]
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
  /** Global pin (tri-state: off, exact model, or model set). */
  pin: Pin
  /** Configured default set id, or null when none is set. */
  defaultSetId: string | null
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
  held: readonly HeldWork[]
  /**
   * Routes named by live pins (global or per-session) and parked work. A pin
   * to a deleted set still steers the session, so the missing set must stay
   * visible even when nothing else references it.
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

  const sets: SetStatus[] = input.settings.sets.map((set) => ({
    id: set.id,
    label: set.label,
    description: set.description,
    exists: true,
    isDefault: input.settings.defaultSetId === set.id,
    agentSelectable: set.agentSelectable,
    resources: set.models.map(resourceStatus),
  }))
  const known = new Set(sets.map((set) => set.id))
  const referenced = [
    ...input.waiting.map((entry) => entry.route),
    ...input.held.map((entry) => entry.route),
    ...input.requestedRoutes,
  ]
  for (const route of referenced) {
    if (known.has(route.id)) continue
    known.add(route.id)
    sets.push({
      id: route.id,
      label: route.id,
      description: "",
      exists: false,
      isDefault: false,
      agentSelectable: false,
      resources: [],
    })
  }

  return {
    mode: input.settings.mode,
    pin: input.settings.pin,
    defaultSetId: input.settings.defaultSetId,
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
