// covers: ["ADP-002", "ADP-004", "ADP-005", "ADP-009", "ADP-013", "ADP-017", "ADP-022", "ADP-057"]
import { admit } from "@coool/adaptive-core/routing/scheduler/admit"
import type {
  SchedulerInput,
  AdmissionDecision,
} from "@coool/adaptive-core/routing/scheduler/types"
import type { RoutingDecision, SetRoute } from "@coool/adaptive-core/routing/set-policy/types"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"
import type { Settings } from "@coool/adaptive-core/state/settings/types"

export const VIRTUAL_IDS = ["auto"] as const
export type VirtualID = (typeof VIRTUAL_IDS)[number]
export const LEGACY_VIRTUAL_IDS = ["quick", "standard", "advanced"] as const

export interface RouteInput {
  readonly routing: RoutingDecision
  readonly settings: Settings
  readonly inventory: SchedulerInput["inventory"]
  readonly demand: SchedulerInput["demand"]
  readonly health: SchedulerInput["health"]
  readonly capacity: SchedulerInput["capacity"]
  /** Models this unit already failed over from (within-set recovery). */
  readonly exclude: readonly ModelRef[]
}

function excluded(exclude: readonly ModelRef[], ref: ModelRef): boolean {
  return exclude.some((tried) => tried.providerID === ref.providerID && tried.id === ref.id)
}

/** The ordered models an admission may dispatch, before exclusions. */
export function routingCandidates(
  settings: Settings,
  routing: RoutingDecision,
): readonly ModelRef[] {
  if (routing.kind === "pin") return [routing.model]
  if (routing.kind !== "set") return []
  return settings.sets.find((set) => set.id === routing.id)?.models ?? []
}

export function routeOf(routing: RoutingDecision): SetRoute | undefined {
  if (routing.kind === "set") return { kind: "set", id: routing.id }
  if (routing.kind === "broken-pin") return { kind: "set", id: routing.setId }
  return undefined
}

/**
 * Admit within the resolved route, never across sets. Recovery first avoids
 * the models this unit already failed on; when nothing else in the set can
 * take the work, the failed model stays eligible so Pi's own backoff retry
 * proceeds unless health blocks it. Exact model pins are never excluded.
 */
export function routeAdmission(input: RouteInput): AdmissionDecision {
  const base = {
    routing: input.routing,
    inventory: input.inventory,
    demand: input.demand,
    health: input.health,
    capacity: input.capacity,
  }
  const decide = (exclude: readonly ModelRef[]) =>
    admit({
      ...base,
      candidates: routingCandidates(input.settings, input.routing).filter(
        (ref) => !excluded(exclude, ref),
      ),
    })
  const decision = decide(input.exclude)
  if (decision.kind === "apply" || input.exclude.length === 0) return decision
  return decide([])
}
