/**
 * Admission routing (ADP-013/016/022): pick the model for a fresh work unit,
 * or decide to defer (OpenCode's choice stands) or park (wait for recovery).
 *
 * Selection, after the compatibility gate (ADP-017) filters candidates: the
 * first candidate in user order that is ready or due for its half-open probe
 * wins; draining only when none is. Rationale: a due probe at a preferred
 * position is how that resource returns (ADP-018/019) — passing it over for a
 * later ready sibling would keep it out forever; a draining resource is being
 * retired, so depending on it is the last resort. Breaker single-flight is
 * enforced by the resource-health registry, not here.
 */
import { checkCompatibility } from "../compatibility/gate.js"
import type { CandidateModel } from "../compatibility/types.js"
import type { RouteRef, RoutingDecision } from "../tier-policy/types.js"
import { sameModelRef, type ModelRef } from "../work-unit/types.js"
import type { Assessment } from "../../health/resource-health/types.js"
import type { CapacitySignals } from "../../health/capacity/types.js"
import type {
  AdmissionDecision,
  ApplyDecision,
  ApplyReason,
  SchedulerInput,
  SkippedCandidate,
  SkipReason,
} from "./types.js"
import { MAX_EVIDENCE_SKIPPED, schedulerHealthKey } from "./types.js"

/** The health/capacity view of one candidate, resolved to an admission bucket. */
type Bucket =
  | { readonly kind: "ready" }
  | { readonly kind: "probe"; readonly probeId: string }
  | { readonly kind: "draining" }
  | { readonly kind: "skip"; readonly why: SkipReason }

function refOfCandidate(candidate: CandidateModel): ModelRef {
  return {
    providerID: candidate.providerID,
    id: candidate.modelID,
    variant: candidate.variant,
  }
}

function lookup(inventory: readonly CandidateModel[], ref: ModelRef): CandidateModel | undefined {
  return inventory.find((candidate) => sameModelRef(refOfCandidate(candidate), ref))
}

function classify(
  assessment: Assessment | undefined,
  signals: CapacitySignals | undefined,
): Bucket {
  if (signals?.exhausted === true) {
    return { kind: "skip", why: "capacity-exhausted" }
  }
  if (assessment === undefined) {
    return signals?.draining === true ? { kind: "draining" } : { kind: "ready" }
  }
  if (assessment.kind === "probe") {
    return { kind: "probe", probeId: assessment.ticket.id }
  }
  if (assessment.kind === "available") {
    return signals?.draining === true ? { kind: "draining" } : { kind: "ready" }
  }
  return assessment.reason === "draining"
    ? { kind: "draining" }
    : { kind: "skip", why: assessment.reason }
}

function apply(
  model: ModelRef,
  route: RouteRef | undefined,
  reason: ApplyReason,
  skipped: readonly SkippedCandidate[],
  probeId: string | undefined,
): ApplyDecision {
  return {
    kind: "apply",
    model,
    ...(route === undefined ? {} : { route }),
    reason,
    evidence: {
      skipped: skipped.slice(0, MAX_EVIDENCE_SKIPPED),
      ...(probeId === undefined ? {} : { probeId }),
    },
  }
}

function admitPin(input: SchedulerInput, pin: ModelRef): AdmissionDecision {
  const entry = lookup(input.inventory, pin)
  if (entry === undefined) {
    return { kind: "defer", reason: "pin-unverifiable" }
  }
  const verdict = checkCompatibility(entry, input.demand)
  if (!verdict.compatible) {
    return { kind: "defer", reason: "pin-incompatible", detail: verdict.reasons.join(",") }
  }
  const key = schedulerHealthKey(pin)
  const bucket = classify(input.health[key], input.capacity[key])
  if (bucket.kind === "skip") {
    return { kind: "park", reason: "pin-blocked", detail: bucket.why }
  }
  // Manual intent wins (GOAL): a pinned model is applied even while draining;
  // a probe admission is recorded for observability but never overrides intent.
  return apply(pin, undefined, "pin", [], bucket.kind === "probe" ? bucket.probeId : undefined)
}

function admitRouted(input: SchedulerInput, route: RouteRef): AdmissionDecision {
  if (input.candidates.length === 0) {
    // The route was reported configured but has an empty list — a configuration
    // discrepancy; park rather than invent resources (ADP-005).
    return { kind: "park", reason: "no-candidates" }
  }
  // Candidates passed over before the winner (or all of them, when none won).
  const seen: { ref: ModelRef; bucket: Extract<Bucket, { kind: "draining" | "skip" }> }[] = []
  let gateSkipped = 0
  const skipWhys: string[] = []
  let chosen: { ref: ModelRef; bucket: Extract<Bucket, { kind: "ready" | "probe" }> } | undefined
  for (const ref of input.candidates) {
    const entry = lookup(input.inventory, ref)
    if (entry === undefined) {
      seen.push({ ref, bucket: { kind: "skip", why: "not-in-inventory" } })
      skipWhys.push("not-in-inventory")
      gateSkipped += 1
      continue
    }
    const verdict = checkCompatibility(entry, input.demand)
    if (!verdict.compatible) {
      // The gate reports incompatible only when at least one reason exists; the
      // non-null assertion is the only way to express that invariant locally.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const why = verdict.reasons[0]!
      seen.push({ ref, bucket: { kind: "skip", why } })
      skipWhys.push(why)
      gateSkipped += 1
      continue
    }
    const key = schedulerHealthKey(ref)
    const bucket = classify(input.health[key], input.capacity[key])
    if (bucket.kind === "ready" || bucket.kind === "probe") {
      // The first ready or probe candidate wins; later candidates are
      // irrelevant, so the scan stops and the evidence stays an honest prefix
      // of the user order.
      chosen = { ref, bucket }
      break
    }
    seen.push({ ref, bucket })
    if (bucket.kind === "skip") {
      skipWhys.push(bucket.why)
    }
  }
  const first = input.candidates[0]
  const evidenceBefore = (until: number): SkippedCandidate[] =>
    seen.slice(0, until).map((e): SkippedCandidate => ({
      ref: e.ref,
      why: e.bucket.kind === "skip" ? e.bucket.why : "draining",
    }))
  if (chosen?.bucket.kind === "probe") {
    return apply(chosen.ref, route, "probe", evidenceBefore(seen.length), chosen.bucket.probeId)
  }
  if (chosen !== undefined) {
    return apply(
      chosen.ref,
      route,
      first !== undefined && sameModelRef(chosen.ref, first) ? "preferred" : "fallback",
      evidenceBefore(seen.length),
      undefined,
    )
  }
  const drainIndex = seen.findIndex((e) => e.bucket.kind === "draining")
  const drainEntry = drainIndex >= 0 ? seen[drainIndex] : undefined
  if (drainEntry !== undefined) {
    return apply(drainEntry.ref, route, "draining", evidenceBefore(drainIndex), undefined)
  }
  const summary = skipWhys.slice(0, 3).join(",")
  return {
    kind: "park",
    reason: gateSkipped === skipWhys.length ? "no-compatible-resource" : "all-blocked",
    detail: summary,
  }
}

/**
 * Decide the model for a fresh work unit. Total and deterministic: the same
 * input always yields the same decision, and the function has no effects.
 */
export function admit(input: SchedulerInput): AdmissionDecision {
  const routing: RoutingDecision = input.routing
  if (routing.kind === "defer") {
    return { kind: "defer", reason: "routing-defer", detail: routing.reason }
  }
  if (routing.kind === "pin") {
    return admitPin(input, routing.model)
  }
  if (routing.kind === "tier") {
    return admitRouted(input, { kind: "tier", tier: routing.tier })
  }
  return admitRouted(input, { kind: "set", id: routing.id })
}
