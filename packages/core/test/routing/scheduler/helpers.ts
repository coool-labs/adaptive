/**
 * Shared fixtures and fast-check arbitraries for scheduler tests. The oracle
 * helpers are written independently from the implementation so the property
 * suite can pin scheduler semantics (ADP-038). The routing ladder and the
 * candidate scan are oracles too: they restate the ADP-002/003 and
 * ADP-013/016/022 text instead of calling into the implementation, so a
 * regression cannot move both sides at once.
 */
import fc from "fast-check"
import type { CandidateModel, Demand } from "../../../src/routing/compatibility/types.js"
import { checkCompatibility } from "../../../src/routing/compatibility/gate.js"
import { BLOCKED_REASONS } from "../../../src/health/resource-health/types.js"
import type { Assessment, ResourceKey } from "../../../src/health/resource-health/types.js"
import type { CapacitySignals } from "../../../src/health/capacity/types.js"
import type { ModelRef } from "../../../src/routing/work-unit/types.js"
import { sameModelRef } from "../../../src/routing/work-unit/types.js"
import type {
  AdmissionDecision,
  ApplyReason,
  SchedulerInput,
  SkippedCandidate,
  SkipReason,
} from "../../../src/routing/scheduler/types.js"
import { MAX_EVIDENCE_SKIPPED, schedulerHealthKey } from "../../../src/routing/scheduler/types.js"
import type {
  RouteRef,
  RoutingDecision,
  RoutingInput,
  RoutingSource,
  TierName,
} from "../../../src/routing/tier-policy/types.js"

export function ref(providerID: string, id: string, variant?: string): ModelRef {
  return variant === undefined ? { providerID, id } : { providerID, id, variant }
}

/** Fully available, tool-capable, text-modality, large-context candidate. */
export function candidateOf(r: ModelRef, overrides: Partial<CandidateModel> = {}): CandidateModel {
  return {
    providerID: r.providerID,
    modelID: r.id,
    variant: r.variant,
    enabled: true,
    providerEnabled: true,
    variantAvailable: true,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 200_000 },
    ...overrides,
  }
}

export function inputOf(overrides: Partial<SchedulerInput> = {}): SchedulerInput {
  return {
    routing: { kind: "tier", tier: "standard", source: "default" },
    demand: {},
    inventory: [],
    candidates: [],
    health: {},
    capacity: {},
    ...overrides,
  }
}

/** A tier route, the vocabulary every routed consumer shares. */
export function tierRoute(tier: TierName): RouteRef {
  return { kind: "tier", tier }
}

/** A manual-set route (ADP-066). */
export function setRoute(id: string): RouteRef {
  return { kind: "set", id }
}

export function keyOf(r: ModelRef): ResourceKey {
  return r.variant === undefined
    ? { providerID: r.providerID, modelID: r.id }
    : { providerID: r.providerID, modelID: r.id, variantID: r.variant }
}

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

export const modelRefArb: fc.Arbitrary<ModelRef> = fc.record({
  providerID: fc.string({ minLength: 1 }),
  id: fc.string({ minLength: 1 }),
  variant: fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
})

const stringArb = fc.string({ minLength: 1 })

export const candidateArb: fc.Arbitrary<CandidateModel> = fc.record(
  {
    providerID: stringArb,
    modelID: stringArb,
    variant: fc.option(stringArb, { nil: undefined }),
    enabled: fc.option(fc.boolean(), { nil: undefined }),
    providerEnabled: fc.option(fc.boolean(), { nil: undefined }),
    variantAvailable: fc.option(fc.boolean(), { nil: undefined }),
    capabilities: fc.option(
      fc.record({
        tools: fc.option(fc.boolean(), { nil: undefined }),
        input: fc.option(fc.array(stringArb), { nil: undefined }),
        output: fc.option(fc.array(stringArb), { nil: undefined }),
      }),
      { nil: undefined },
    ),
    limit: fc.option(
      fc.record({ context: fc.option(fc.integer({ min: 0 }), { nil: undefined }) }),
      { nil: undefined },
    ),
  },
  { requiredKeys: ["providerID", "modelID"] },
)

export const demandArb: fc.Arbitrary<Demand> = fc.record({
  tools: fc.option(fc.boolean(), { nil: undefined }),
  input: fc.option(fc.array(fc.constantFrom("text", "image", "audio", "file")), { nil: undefined }),
  output: fc.option(fc.array(fc.constantFrom("text", "image")), { nil: undefined }),
  contextTokens: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: undefined }),
})

export const assessmentArb: fc.Arbitrary<Assessment> = fc.oneof(
  fc.constant({ kind: "available" } as const),
  fc.record({ id: stringArb, provider: stringArb }).map(({ id, provider }): Assessment => ({
    kind: "probe",
    ticket: { id, key: { providerID: provider } },
  })),
  fc
    .record({
      reason: fc.constantFrom(...BLOCKED_REASONS),
      provider: stringArb,
      retry: fc.option(fc.integer({ min: 0, max: 86_400_000 }), { nil: undefined }),
    })
    .map(({ reason, provider, retry }): Assessment => {
      const key: ResourceKey = { providerID: provider }
      return retry === undefined
        ? { kind: "blocked", reason, key }
        : { kind: "blocked", reason, key, retryAtMs: retry }
    }),
)

export const signalsArb: fc.Arbitrary<CapacitySignals> = fc.record({
  exhausted: fc.boolean(),
  draining: fc.boolean(),
})

// ---------------------------------------------------------------------------
// Independent oracle
// ---------------------------------------------------------------------------

/**
 * Test-side classification of one candidate's health/capacity view, written
 * from the ADP-038 invariant text rather than from the implementation:
 * - `ready` — may take new work.
 * - `probe` — offering the single half-open probe admission.
 * - `draining` — a policy request to wind down; usable as last resort.
 * - `skip` — cannot take the work, with the bounded reason.
 */
export type OracleBucket =
  | { readonly kind: "ready" }
  | { readonly kind: "probe" }
  | { readonly kind: "draining" }
  | { readonly kind: "skip"; readonly why: SkipReason }

export function oracleBucket(
  assessment: Assessment | undefined,
  signals: CapacitySignals | undefined,
): OracleBucket {
  if (signals?.exhausted === true) {
    return { kind: "skip", why: "capacity-exhausted" }
  }
  if (assessment === undefined) {
    return signals?.draining === true ? { kind: "draining" } : { kind: "ready" }
  }
  if (assessment.kind === "probe") {
    return { kind: "probe" }
  }
  if (assessment.kind === "blocked") {
    return assessment.reason === "draining"
      ? { kind: "draining" }
      : { kind: "skip", why: assessment.reason }
  }
  return signals?.draining === true ? { kind: "draining" } : { kind: "ready" }
}

/** One generated candidate with its health and capacity views, for properties. */
export interface GeneratedCandidate {
  readonly ref: ModelRef
  readonly candidate: CandidateModel
  readonly assessment: Assessment | undefined
  readonly signals: CapacitySignals | undefined
}

/** Candidates with random availability metadata and random health/capacity views. */
export const generatedCandidateArb: fc.Arbitrary<GeneratedCandidate> = fc
  .record({
    r: modelRefArb,
    enabled: fc.option(fc.boolean(), { nil: undefined }),
    providerEnabled: fc.option(fc.boolean(), { nil: undefined }),
    variantAvailable: fc.option(fc.boolean(), { nil: undefined }),
    tools: fc.option(fc.boolean(), { nil: undefined }),
    context: fc.option(fc.integer({ min: 0, max: 300_000 }), { nil: undefined }),
    assessment: fc.option(assessmentArb, { nil: undefined }),
    signals: fc.option(signalsArb, { nil: undefined }),
  })
  .map(
    ({ r, enabled, providerEnabled, variantAvailable, tools, context, assessment, signals }) => ({
      ref: r,
      candidate: candidateOf(r, {
        enabled,
        providerEnabled,
        variantAvailable,
        ...(tools === undefined
          ? {}
          : { capabilities: { tools, input: ["text"], output: ["text"] } }),
        ...(context === undefined ? {} : { limit: { context } }),
      }),
      assessment,
      signals,
    }),
  )

/** Ref identity string used to dedupe generated candidate pools. */
export function refIdentity(r: ModelRef): string {
  return `${r.providerID}|${r.id}|${r.variant ?? ""}`
}

// ---------------------------------------------------------------------------
// Independent routing oracle (ADP-002/003, ADP-066/067)
// ---------------------------------------------------------------------------

/** The three tiers as the oracle spells them, not imported from the implementation. */
const ORACLE_TIERS: readonly TierName[] = ["quick", "standard", "advanced"]

/**
 * Routing-ladder oracle for inputs WITHOUT a set request: the pre-ADP-066
 * three-tier ladder (pin → explicit tier request → agent role hint /
 * auxiliary evidence → default), restated from the ADP-002/003 requirements.
 * The property suite asserts `resolveRouting` is byte-identical to this for
 * every input where no manual set was requested, which is how the
 * generalization proves it did not disturb tier routing.
 */
export function oracleTierLadder(input: RoutingInput): RoutingDecision {
  if (input.pin !== undefined) {
    return { kind: "pin", model: input.pin }
  }
  const request = input.routeRequest
  if (request !== undefined) {
    if (request.route.kind === "set") {
      throw new Error("oracleTierLadder models the tier ladder only")
    }
    return oracleTierOutcome(request.route.tier, "tier-request", input.configuredTiers)
  }
  const roleTier =
    input.agent !== undefined &&
    input.agent.length > 0 &&
    input.agentTiers !== undefined &&
    Object.hasOwn(input.agentTiers, input.agent)
      ? input.agentTiers[input.agent]
      : undefined
  const auxiliaryTier =
    input.requestKind !== undefined && input.requestKind !== "primary" ? "quick" : undefined
  if (roleTier !== undefined && auxiliaryTier !== undefined && roleTier !== auxiliaryTier) {
    return oracleTierOutcome("standard", "ambiguity", input.configuredTiers)
  }
  if (roleTier !== undefined) {
    return oracleTierOutcome(roleTier, "agent-role", input.configuredTiers)
  }
  if (auxiliaryTier !== undefined) {
    return oracleTierOutcome(auxiliaryTier, "auxiliary-request", input.configuredTiers)
  }
  return oracleTierOutcome("standard", "default", input.configuredTiers)
}

function oracleTierOutcome(
  tier: TierName,
  source: RoutingSource,
  configuredTiers: readonly TierName[],
): RoutingDecision {
  const route: RouteRef = { kind: "tier", tier }
  return configuredTiers.includes(tier)
    ? { kind: "tier", tier, source }
    : { kind: "defer", route, reason: "tier-not-configured" }
}

/**
 * Escalation-rung oracle: a unit's route has a next rung only when it is a
 * tier. A manual set is a flat, explicitly selected list — it is never an
 * escalation source and never an escalation target (ADP-066).
 */
export function oracleEscalationRung(route: RouteRef): TierName | undefined {
  if (route.kind === "set") {
    return undefined
  }
  const index = ORACLE_TIERS.indexOf(route.tier)
  return index < 0 ? undefined : ORACLE_TIERS[index + 1]
}

// ---------------------------------------------------------------------------
// Independent routed-admission oracle (ADP-013/016/022)
// ---------------------------------------------------------------------------

function oracleCandidateRef(candidate: CandidateModel): ModelRef {
  return { providerID: candidate.providerID, id: candidate.modelID, variant: candidate.variant }
}

function oracleProbeId(assessment: Assessment | undefined): string | undefined {
  return assessment?.kind === "probe" ? assessment.ticket.id : undefined
}

/**
 * Selection oracle restated from the admission requirements: first candidate
 * in user order that is present, gate-compatible and ready (or due for its
 * half-open probe) wins; the first draining candidate is the last resort;
 * otherwise the unit parks, and the park reason separates "nothing was
 * compatible" from "everything compatible was health-blocked".
 *
 * No route kind is privileged here: tier and set routing scan the same
 * ordered `candidates` list, which is what the property suite pins.
 */
export function oracleRoutedAdmission(input: SchedulerInput): AdmissionDecision {
  const routing = input.routing
  let route: RouteRef
  if (routing.kind === "tier") route = { kind: "tier", tier: routing.tier }
  else if (routing.kind === "set") route = { kind: "set", id: routing.id }
  else throw new Error("the routed oracle models tier and set routing only")
  const candidates = input.candidates
  if (candidates.length === 0) {
    return { kind: "park", reason: "no-candidates" }
  }
  const skipped: SkippedCandidate[] = []
  const skipWhys: string[] = []
  let gateSkips = 0
  let draining: { ref: ModelRef; before: readonly SkippedCandidate[] } | undefined
  for (const [index, candidate] of candidates.entries()) {
    const entry = input.inventory.find((item) => sameModelRef(oracleCandidateRef(item), candidate))
    if (entry === undefined) {
      skipped.push({ ref: candidate, why: "not-in-inventory" })
      skipWhys.push("not-in-inventory")
      gateSkips += 1
      continue
    }
    const verdict = checkCompatibility(entry, input.demand)
    if (!verdict.compatible) {
      const why = verdict.reasons[0]
      if (why === undefined) {
        throw new Error("gate reported an incompatible candidate without a reason")
      }
      skipped.push({ ref: candidate, why })
      skipWhys.push(why)
      gateSkips += 1
      continue
    }
    const key = schedulerHealthKey(candidate)
    const assessment = input.health[key]
    const bucket = oracleBucket(assessment, input.capacity[key])
    if (bucket.kind === "ready" || bucket.kind === "probe") {
      let reason: ApplyReason
      if (bucket.kind === "probe") reason = "probe"
      else if (index === 0) reason = "preferred"
      else reason = "fallback"
      const probeId = bucket.kind === "probe" ? oracleProbeId(assessment) : undefined
      return {
        kind: "apply",
        model: candidate,
        route,
        reason,
        evidence: {
          skipped: skipped.slice(0, MAX_EVIDENCE_SKIPPED),
          ...(probeId === undefined ? {} : { probeId }),
        },
      }
    }
    if (bucket.kind === "draining") {
      draining ??= { ref: candidate, before: [...skipped] }
      skipped.push({ ref: candidate, why: "draining" })
      continue
    }
    skipped.push({ ref: candidate, why: bucket.why })
    skipWhys.push(bucket.why)
  }
  if (draining !== undefined) {
    return {
      kind: "apply",
      model: draining.ref,
      route,
      reason: "draining",
      evidence: { skipped: draining.before.slice(0, MAX_EVIDENCE_SKIPPED) },
    }
  }
  return {
    kind: "park",
    reason: gateSkips === skipWhys.length ? "no-compatible-resource" : "all-blocked",
    detail: skipWhys.slice(0, 3).join(","),
  }
}

// ---------------------------------------------------------------------------
// Routing arbitraries (ADP-002/003, ADP-066/067)
// ---------------------------------------------------------------------------

/** Slug-shaped manual-set ids (`isModelSetId` shape, generated locally). */
export const setIdArb: fc.Arbitrary<string> = fc.constantFrom(
  "fast-draft",
  "review-depth",
  "team-default",
  "local-only",
)
