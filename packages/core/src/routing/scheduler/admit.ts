/**
 * Admission routing (ADP-013/016/022, ADP-069): pick a model for a fresh
 * work unit, defer to the host, or park until the required set recovers.
 * First compatible ready/probe candidate in user order wins; draining only
 * when none is. Exact model pins apply regardless of health/capacity and
 * never park or fall back — the host handles errors on the pinned model.
 */
import { checkCompatibility } from "../compatibility/gate.js"
import type { CandidateModel } from "../compatibility/types.js"
import type { RouteRef, RoutingDecision } from "../set-policy/types.js"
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
  if (signals?.exhausted === true) return { kind: "skip", why: "capacity-exhausted" }
  if (assessment === undefined) {
    return signals?.draining === true ? { kind: "draining" } : { kind: "ready" }
  }
  if (assessment.kind === "probe") return { kind: "probe", probeId: assessment.ticket.id }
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
  if (entry === undefined) return { kind: "defer", reason: "pin-unverifiable" }
  const verdict = checkCompatibility(entry, input.demand)
  if (!verdict.compatible) {
    return { kind: "defer", reason: "pin-incompatible", detail: verdict.reasons.join(",") }
  }
  return apply(pin, undefined, "pin", [], undefined)
}

function admitRouted(input: SchedulerInput, route: RouteRef): AdmissionDecision {
  if (input.candidates.length === 0) return { kind: "park", reason: "no-candidates" }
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
      // Gate reports incompatibility only with at least one reason.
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
      chosen = { ref, bucket }
      break
    }
    seen.push({ ref, bucket })
    if (bucket.kind === "skip") skipWhys.push(bucket.why)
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

export function admit(input: SchedulerInput): AdmissionDecision {
  const routing: RoutingDecision = input.routing
  if (routing.kind === "defer") {
    return { kind: "defer", reason: "routing-defer", detail: routing.reason }
  }
  if (routing.kind === "broken-pin") {
    return {
      kind: "park",
      reason: "broken-pin",
      detail: `${routing.scope} pin set "${routing.setId}" is ${routing.reason}`,
    }
  }
  if (routing.kind === "pin") return admitPin(input, routing.model)
  return admitRouted(input, { kind: "set", id: routing.id })
}
