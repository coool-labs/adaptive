/**
 * Scheduler types (ADP-013/015/016/022, ADP-069): the pure decision core's
 * vocabulary. The core is total over routing, demand, inventory, health and
 * capacity, and never performs effects. OBSERVE wraps the same core decision.
 */
import type { ModelRef } from "../work-unit/types.js"
import { DEFER_REASONS } from "../set-policy/types.js"
import type { RouteRef, RoutingDecision } from "../set-policy/types.js"
import type { CandidateModel, Demand } from "../compatibility/types.js"
import type { Assessment } from "../../health/resource-health/types.js"
import type { CapacitySignals } from "../../health/capacity/types.js"
import { INCOMPATIBILITY_REASONS } from "../compatibility/types.js"
import { BLOCKED_REASONS } from "../../health/resource-health/types.js"
import { resourceKeyID } from "../../health/resource-health/key.js"

export const OPERATING_MODES = ["off", "observe", "active"] as const satisfies readonly string[]

export type OperatingMode = (typeof OPERATING_MODES)[number]

export const APPLY_REASONS = [
  "pin",
  "preferred",
  "fallback",
  "probe",
  "draining",
] as const satisfies readonly string[]

export type ApplyReason = (typeof APPLY_REASONS)[number]

export const SCHEDULER_DEFER_REASONS = [
  "routing-defer",
  ...DEFER_REASONS,
  "pin-unverifiable",
  "pin-incompatible",
  "adaptive-off",
] as const satisfies readonly string[]

export type SchedulerDeferReason = (typeof SCHEDULER_DEFER_REASONS)[number]

/** Why work parks instead of applying: the set has no usable model or is broken. */
export const PARK_REASONS = [
  "broken-pin",
  "no-candidates",
  "no-compatible-resource",
  "all-blocked",
] as const satisfies readonly string[]

export type ParkReason = (typeof PARK_REASONS)[number]

export const SKIP_REASONS = [
  "not-in-inventory",
  "capacity-exhausted",
  ...INCOMPATIBILITY_REASONS,
  ...BLOCKED_REASONS,
] as const satisfies readonly string[]

export type SkipReason = (typeof SKIP_REASONS)[number]

export interface SkippedCandidate {
  readonly ref: ModelRef
  readonly why: SkipReason
}

export interface ApplyEvidence {
  readonly skipped: readonly SkippedCandidate[]
  readonly probeId?: string | undefined
}

export interface ApplyDecision {
  readonly kind: "apply"
  readonly model: ModelRef
  /** Required set route; `undefined` for exact-model pin routing. */
  readonly route?: RouteRef | undefined
  readonly reason: ApplyReason
  readonly evidence: ApplyEvidence
}

export interface DeferDecision {
  readonly kind: "defer"
  readonly reason: SchedulerDeferReason
  readonly detail?: string | undefined
}

export interface ParkDecision {
  readonly kind: "park"
  readonly reason: ParkReason
  readonly detail?: string | undefined
}

export interface ObserveOnlyDecision {
  readonly kind: "observe-only"
  readonly would: Decision
}

export type Decision = ApplyDecision | DeferDecision | ParkDecision | ObserveOnlyDecision

export type AdmissionDecision = ApplyDecision | DeferDecision | ParkDecision

export interface SchedulerInput {
  readonly routing: RoutingDecision
  readonly demand: Demand
  readonly inventory: readonly CandidateModel[]
  readonly candidates: readonly ModelRef[]
  readonly health: Readonly<Record<string, Assessment>>
  readonly capacity: Readonly<Record<string, CapacitySignals>>
}

export const MAX_EVIDENCE_SKIPPED = 8

export function schedulerHealthKey(ref: ModelRef): string {
  return resourceKeyID(
    ref.variant === undefined
      ? { providerID: ref.providerID, modelID: ref.id }
      : { providerID: ref.providerID, modelID: ref.id, variantID: ref.variant },
  )
}
