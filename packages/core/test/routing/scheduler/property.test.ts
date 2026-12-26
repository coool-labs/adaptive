/**
 * Scheduler property suite (ADP-038): the scheduling invariants hold over
 * arbitrary inputs. Oracles come from ./helpers.js, written independently
 * from the implementation. Manual sets ride the same candidate scan as tiers
 * without inheriting any capability-ladder behavior (ADP-066).
 */
// covers: ["ADP-002", "ADP-011", "ADP-013", "ADP-015", "ADP-017", "ADP-019", "ADP-021", "ADP-022", "ADP-028", "ADP-029", "ADP-038", "ADP-066"]
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { checkCompatibility } from "../../../src/routing/compatibility/gate.js"
import type { CandidateModel } from "../../../src/routing/compatibility/types.js"
import { nextTier, TIERS } from "../../../src/routing/tier-policy/types.js"
import type { RouteRef, TierName } from "../../../src/routing/tier-policy/types.js"
import {
  admit,
  ESCALATION_EVIDENCE_KINDS,
  forMode,
  planEscalation,
  schedulerHealthKey,
} from "../../../src/routing/scheduler/index.js"
import type {
  AdmissionDecision,
  Decision,
  EscalationInput,
  SchedulerInput,
} from "../../../src/routing/scheduler/index.js"
import { sameModelRef, type ModelRef } from "../../../src/routing/work-unit/types.js"
import type { Assessment } from "../../../src/health/resource-health/types.js"
import type { CapacitySignals } from "../../../src/health/capacity/types.js"
import {
  generatedCandidateArb,
  demandArb,
  inputOf,
  modelRefArb,
  oracleBucket,
  oracleEscalationRung,
  oracleRoutedAdmission,
  refIdentity,
  setIdArb,
  type GeneratedCandidate,
} from "./helpers.js"

function entryFor(
  inventory: readonly CandidateModel[],
  model: ModelRef,
): CandidateModel | undefined {
  return inventory.find((candidate) =>
    sameModelRef(model, {
      providerID: candidate.providerID,
      id: candidate.modelID,
      variant: candidate.variant,
    }),
  )
}

function inputFrom(
  pool: readonly GeneratedCandidate[],
  overrides: Partial<SchedulerInput>,
): SchedulerInput {
  const health: Record<string, Assessment> = {}
  const capacity: Record<string, CapacitySignals> = {}
  for (const g of pool) {
    if (g.assessment !== undefined) {
      health[schedulerHealthKey(g.ref)] = g.assessment
    }
    if (g.signals !== undefined) {
      capacity[schedulerHealthKey(g.ref)] = g.signals
    }
  }
  return inputOf({
    inventory: pool.map((g) => g.candidate),
    candidates: pool.map((g) => g.ref),
    health,
    capacity,
    ...overrides,
  })
}

/** The route the scheduler was required to follow, or undefined for a pin. */
function requiredRoute(routing: SchedulerInput["routing"]): RouteRef | undefined {
  if (routing.kind === "tier") return { kind: "tier", tier: routing.tier }
  if (routing.kind === "set") return { kind: "set", id: routing.id }
  return undefined
}

/** Shared invariant checks over any admission decision. */
function checkInvariants(
  input: SchedulerInput,
  decision: Decision,
  routing: "routed" | "pin",
): void {
  // Availability failures never escalate capability: admission never escalates.
  expect(decision.kind).not.toBe("escalate")
  if (decision.kind === "apply") {
    const entry = entryFor(input.inventory, decision.model)
    expect(entry).toBeDefined()
    if (entry !== undefined) {
      expect(checkCompatibility(entry, input.demand).compatible).toBe(true)
    }
    const key = schedulerHealthKey(decision.model)
    const bucket = oracleBucket(input.health[key], input.capacity[key])
    expect(["ready", "probe", "draining"]).toContain(bucket.kind)
    if (routing === "routed") {
      // No silent downward capability shift: the applied model belongs to the
      // required route's configured list, and the decision names that route.
      expect(input.candidates.some((r) => sameModelRef(r, decision.model))).toBe(true)
      expect(decision.route).toEqual(requiredRoute(input.routing))
      // Draining is never chosen while an equivalent healthy resource exists.
      // "Equivalent" means present in inventory AND gate-compatible — the
      // oracle must apply the same gate admit does, or an incompatible
      // candidate without health data would count as a ready alternative.
      if (decision.reason === "draining") {
        const anyReady = input.candidates.some((r) => {
          const entry = entryFor(input.inventory, r)
          if (entry === undefined) {
            return false
          }
          if (!checkCompatibility(entry, input.demand).compatible) {
            return false
          }
          return (
            oracleBucket(input.health[schedulerHealthKey(r)], input.capacity[schedulerHealthKey(r)])
              .kind === "ready"
          )
        })
        expect(anyReady).toBe(false)
      }
    } else {
      // User pin wins: an applied pin decision is exactly the pin.
      expect(input.routing.kind).toBe("pin")
      if (input.routing.kind === "pin") {
        expect(sameModelRef(decision.model, input.routing.model)).toBe(true)
      }
    }
  }
  if (decision.kind === "park" && routing === "routed" && input.candidates.length > 0) {
    // Parking means nothing usable — every candidate is unverifiable,
    // incompatible, or hard-skipped.
    for (const r of input.candidates) {
      const entry = entryFor(input.inventory, r)
      if (entry === undefined) {
        continue
      }
      if (!checkCompatibility(entry, input.demand).compatible) {
        continue
      }
      const bucket = oracleBucket(
        input.health[schedulerHealthKey(r)],
        input.capacity[schedulerHealthKey(r)],
      )
      expect(bucket.kind).toBe("skip")
    }
  }
  // Determinism.
  expect(admit(input)).toEqual(decision)
  // Observe and Control produce identical decisions (ADP-038).
  expect(forMode(decision, "active")).toBe(decision)
  const observed = forMode(decision, "observe")
  expect(observed.kind).toBe("observe-only")
  if (observed.kind === "observe-only") {
    expect(observed.would).toBe(decision)
  }
}

const poolArb = fc.uniqueArray(generatedCandidateArb, {
  minLength: 0,
  maxLength: 4,
  selector: (g) => refIdentity(g.ref),
})

describe("admit properties — tier routing", () => {
  it("holds every scheduling invariant over arbitrary tier inputs", () => {
    const prop = fc.property(
      poolArb,
      demandArb,
      fc.constantFrom(...TIERS),
      fc.boolean(),
      (pool, demand, tier, withDefer) => {
        const routing = withDefer
          ? ({
              kind: "defer",
              route: { kind: "tier", tier },
              reason: "tier-not-configured",
            } as const)
          : ({ kind: "tier", tier, source: "default" } as const)
        const input = inputFrom(pool, { routing, demand })
        checkInvariants(input, admit(input), "routed")
      },
    )
    expect(fc.check(prop, { numRuns: 300 }).failed).toBe(false)
  })

  it("matches the independent candidate-scan oracle for arbitrary tier inputs", () => {
    const prop = fc.property(
      poolArb,
      demandArb,
      fc.constantFrom(...TIERS),
      (pool, demand, tier) => {
        const input = inputFrom(pool, {
          routing: { kind: "tier", tier, source: "default" },
          demand,
        })
        expect(admit(input)).toEqual(oracleRoutedAdmission(input))
      },
    )
    expect(fc.check(prop, { numRuns: 300 }).failed).toBe(false)
  })
})

describe("admit properties — manual set routing (ADP-066)", () => {
  it("holds every scheduling invariant over arbitrary set inputs", () => {
    const prop = fc.property(poolArb, demandArb, setIdArb, (pool, demand, id) => {
      const input = inputFrom(pool, {
        routing: { kind: "set", id, source: "set-request" },
        demand,
      })
      const decision = admit(input)
      checkInvariants(input, decision, "routed")
      if (decision.kind === "apply") {
        // The decision carries the manual set it ran on, never a tier.
        expect(decision.route).toEqual({ kind: "set", id })
      }
    })
    expect(fc.check(prop, { numRuns: 300 }).failed).toBe(false)
  })

  it("selects through the same candidate scan as a tier (route differs, nothing else)", () => {
    const prop = fc.property(
      poolArb,
      demandArb,
      setIdArb,
      fc.constantFrom<TierName>("quick", "standard", "advanced"),
      (pool, demand, id, tier) => {
        const tierInput = inputFrom(pool, {
          routing: { kind: "tier", tier, source: "default" },
          demand,
        })
        const setInput = inputFrom(pool, {
          routing: { kind: "set", id, source: "set-request" },
          demand,
        })
        const tierDecision: AdmissionDecision = admit(tierInput)
        const setDecision: AdmissionDecision = admit(setInput)
        expect(setDecision.kind).toBe(tierDecision.kind)
        if (tierDecision.kind === "apply" && setDecision.kind === "apply") {
          expect(setDecision.model).toEqual(tierDecision.model)
          expect(setDecision.reason).toBe(tierDecision.reason)
          expect(setDecision.evidence).toEqual(tierDecision.evidence)
          expect(tierDecision.route).toEqual({ kind: "tier", tier })
          expect(setDecision.route).toEqual({ kind: "set", id })
        } else {
          // Park reasons and details are route-independent: the same scan
          // finds the same blockers for a tier and a set.
          expect(setDecision).toEqual(tierDecision)
        }
      },
    )
    expect(fc.check(prop, { numRuns: 300 }).failed).toBe(false)
  })
})

describe("admit properties — pin routing", () => {
  it("holds every scheduling invariant over arbitrary pin inputs", () => {
    const prop = fc.property(
      poolArb,
      modelRefArb,
      demandArb,
      fc.boolean(),
      (pool, arbitraryPin, demand, usePool) => {
        const first = pool[0]
        const pin = usePool && first !== undefined ? first.ref : arbitraryPin
        const input = inputFrom(pool, { routing: { kind: "pin", model: pin }, demand })
        const decision = admit(input)
        if (decision.kind === "apply") {
          // Pin wins: an applied pin decision is exactly the pin.
          expect(sameModelRef(decision.model, pin)).toBe(true)
        } else {
          const entry = entryFor(input.inventory, pin)
          if (entry === undefined) {
            expect(decision).toEqual({ kind: "defer", reason: "pin-unverifiable" })
          } else if (!checkCompatibility(entry, input.demand).compatible) {
            expect(decision.kind).toBe("defer")
            expect(decision.reason).toBe("pin-incompatible")
          } else {
            expect(decision.kind).toBe("park")
            expect(decision.reason).toBe("pin-blocked")
          }
        }
        checkInvariants(input, decision, "pin")
      },
    )
    expect(fc.check(prop, { numRuns: 300 }).failed).toBe(false)
  })
})

describe("escalation properties — a manual set has no rung (ADP-066)", () => {
  it("a set route is never an escalation source or target", () => {
    const prop = fc.property(
      setIdArb,
      fc.constantFrom(...TIERS),
      fc.nat(3),
      (setId, tier, extra) => {
        // A manual set is flat: the ladder has no rung behind it.
        expect(oracleEscalationRung({ kind: "set", id: setId })).toBeUndefined()
        const target = { providerID: "p", id: `next-${tier}` }
        const plan = planEscalation({
          currentModel: { providerID: "p", id: "current" },
          currentTier: tier,
          nextTierResources: [target],
          evidence: [{ kind: "repeated-failure", detail: "structured" }],
          budget: { used: 0, max: extra + 1 },
        })
        if (plan.kind !== "escalate") {
          // Only the ladder's ceiling refuses with valid budget and evidence.
          expect(plan).toEqual({ kind: "defer", reason: "escalation-ceiling" })
          return
        }
        // Escalation names the next tier rung and its first configured
        // resource; the decision carries no route, so it can never select a
        // manual set.
        expect(plan.tier).toBe(nextTier(tier))
        expect(plan.target).toEqual(target)
        expect(TIERS).toContain(plan.tier)
        expect(Object.hasOwn(plan, "route")).toBe(false)
      },
    )
    expect(fc.check(prop, { numRuns: 300 }).failed).toBe(false)
  })
})

describe("planEscalation properties", () => {
  function escalationArb(): fc.Arbitrary<EscalationInput> {
    return fc
      .record({
        tier: fc.constantFrom(...TIERS),
        budgetMax: fc.nat(6),
        kind: fc.constantFrom(...ESCALATION_EVIDENCE_KINDS),
        nextResources: fc.array(modelRefArb, { maxLength: 3 }),
      })
      .map(({ tier, budgetMax, kind, nextResources }): EscalationInput => ({
        currentModel: { providerID: "p", id: "m" },
        currentTier: tier,
        nextTierResources: nextResources,
        evidence: [{ kind, detail: "structured evidence" }],
        budget: { used: 0, max: budgetMax },
      }))
  }

  it("only escalates strictly upward with bounded evidence and budget", () => {
    const prop = fc.property(escalationArb(), (input) => {
      const decision = planEscalation(input)
      if (decision.kind !== "escalate") {
        expect(decision.kind).toBe("defer")
        return
      }
      expect(decision.evidence.length).toBeLessThanOrEqual(4)
      expect(decision.budgetRemaining).toBe(input.budget.max - input.budget.used - 1)
      expect(decision.budgetRemaining).toBeGreaterThanOrEqual(0)
      // Next tier, first configured resource in user order.
      expect(decision.tier).toBe(nextTier(input.currentTier))
      expect(input.currentTier).not.toBe("advanced")
      const first = input.nextTierResources[0]
      expect(first).toBeDefined()
      expect(decision.target).toEqual(first)
    })
    expect(fc.check(prop, { numRuns: 300 }).failed).toBe(false)
  })

  it("terminates within the budget across chained steps", () => {
    const prop = fc.property(escalationArb(), (start) => {
      let used = 0
      let tier = start.currentTier
      let steps = 0
      for (;;) {
        const decision = planEscalation({
          currentModel: { providerID: "p", id: "m" },
          currentTier: tier,
          nextTierResources: [{ providerID: "next", id: "resource" }],
          evidence: [{ kind: "repeated-failure", detail: "structured" }],
          budget: { used, max: start.budget.max },
        })
        if (decision.kind !== "escalate") {
          break
        }
        steps += 1
        used += 1
        tier = decision.tier
        expect(used).toBeLessThanOrEqual(start.budget.max)
      }
      expect(steps).toBeLessThanOrEqual(start.budget.max)
    })
    expect(fc.check(prop, { numRuns: 300 }).failed).toBe(false)
  })
})
