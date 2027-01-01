/**
 * Scheduler property suite (ADP-038): scheduling invariants hold over
 * arbitrary inputs. Oracles come from ./helpers.js, written independently
 * from the implementation.
 */
// covers: ["ADP-011", "ADP-013", "ADP-015", "ADP-017", "ADP-019", "ADP-021", "ADP-022", "ADP-028", "ADP-029", "ADP-038", "ADP-069", "ADP-073"]
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { checkCompatibility } from "../../../src/routing/compatibility/gate.js"
import type { CandidateModel } from "../../../src/routing/compatibility/types.js"
import type { RoutingDecision } from "../../../src/routing/set-policy/types.js"
import { admit, forMode, schedulerHealthKey } from "../../../src/routing/scheduler/index.js"
import type { Decision, SchedulerInput } from "../../../src/routing/scheduler/index.js"
import { sameModelRef, type ModelRef } from "../../../src/routing/work-unit/types.js"
import type { Assessment } from "../../../src/health/resource-health/types.js"
import type { CapacitySignals } from "../../../src/health/capacity/types.js"
import {
  generatedCandidateArb,
  demandArb,
  inputOf,
  modelRefArb,
  oracleBucket,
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

/** Shared invariant checks over any admission decision. */
function checkInvariants(
  input: SchedulerInput,
  decision: Decision,
  routing: "routed" | "pin",
): void {
  if (decision.kind === "apply") {
    const entry = entryFor(input.inventory, decision.model)
    expect(entry).toBeDefined()
    if (entry !== undefined) {
      expect(checkCompatibility(entry, input.demand).compatible).toBe(true)
    }
    if (routing === "routed") {
      const key = schedulerHealthKey(decision.model)
      const bucket = oracleBucket(input.health[key], input.capacity[key])
      expect(["ready", "probe", "draining"]).toContain(bucket.kind)
      expect(input.candidates.some((r) => sameModelRef(r, decision.model))).toBe(true)
      if (input.routing.kind === "set") {
        expect(decision.route).toEqual({ kind: "set", id: input.routing.id })
      }
      if (decision.reason === "draining") {
        const anyReady = input.candidates.some((r) => {
          const entry = entryFor(input.inventory, r)
          if (entry === undefined) return false
          if (!checkCompatibility(entry, input.demand).compatible) return false
          return (
            oracleBucket(input.health[schedulerHealthKey(r)], input.capacity[schedulerHealthKey(r)])
              .kind === "ready"
          )
        })
        expect(anyReady).toBe(false)
      }
    } else {
      expect(input.routing.kind).toBe("pin")
      if (input.routing.kind === "pin") {
        expect(sameModelRef(decision.model, input.routing.model)).toBe(true)
        expect(decision.route).toBeUndefined()
      }
    }
  }
  if (
    decision.kind === "park" &&
    routing === "routed" &&
    input.routing.kind === "set" &&
    input.candidates.length > 0
  ) {
    for (const r of input.candidates) {
      const entry = entryFor(input.inventory, r)
      if (entry === undefined) continue
      if (!checkCompatibility(entry, input.demand).compatible) continue
      const bucket = oracleBucket(
        input.health[schedulerHealthKey(r)],
        input.capacity[schedulerHealthKey(r)],
      )
      expect(bucket.kind).toBe("skip")
    }
  }
  expect(admit(input)).toEqual(decision)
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

const routingArb: fc.Arbitrary<RoutingDecision> = fc.oneof(
  setIdArb.map((id): RoutingDecision => ({ kind: "set", id, source: "default" })),
  fc.constantFrom<RoutingDecision>(
    { kind: "defer", reason: "no-default" },
    { kind: "defer", reason: "default-missing" },
    { kind: "defer", reason: "default-empty" },
    { kind: "broken-pin", scope: "global", setId: "gone", reason: "missing" },
    { kind: "broken-pin", scope: "session", setId: "empty", reason: "empty" },
  ),
)

describe("admit properties — set routing", () => {
  it("holds every scheduling invariant over arbitrary set inputs", () => {
    const prop = fc.property(poolArb, demandArb, setIdArb, (pool, demand, id) => {
      const input = inputFrom(pool, {
        routing: { kind: "set", id, source: "agent-selection" },
        demand,
      })
      const decision = admit(input)
      checkInvariants(input, decision, "routed")
      if (decision.kind === "apply") {
        expect(decision.route).toEqual({ kind: "set", id })
      }
    })
    expect(fc.check(prop, { numRuns: 300 }).failed).toBe(false)
  })

  it("matches the independent candidate-scan oracle for arbitrary set inputs", () => {
    const prop = fc.property(poolArb, demandArb, setIdArb, (pool, demand, id) => {
      const input = inputFrom(pool, {
        routing: { kind: "set", id, source: "global-pin" },
        demand,
      })
      expect(admit(input)).toEqual(oracleRoutedAdmission(input))
    })
    expect(fc.check(prop, { numRuns: 300 }).failed).toBe(false)
  })

  it("handles every defer and broken-pin routing reason", () => {
    const prop = fc.property(
      poolArb,
      demandArb,
      routingArb.filter((r) => r.kind !== "set"),
      (pool, demand, routing) => {
        const input = inputFrom(pool, { routing, demand })
        const decision = admit(input)
        if (routing.kind === "defer") {
          expect(decision).toEqual({
            kind: "defer",
            reason: "routing-defer",
            detail: routing.reason,
          })
        } else if (routing.kind === "broken-pin") {
          expect(decision).toEqual({
            kind: "park",
            reason: "broken-pin",
            detail: `${routing.scope} pin set "${routing.setId}" is ${routing.reason}`,
          })
        }
        checkInvariants(input, decision, "routed")
      },
    )
    expect(fc.check(prop, { numRuns: 200 }).failed).toBe(false)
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
          expect(sameModelRef(decision.model, pin)).toBe(true)
          expect(decision.reason).toBe("pin")
          expect(decision.evidence).toEqual({ skipped: [] })
        } else {
          const entry = entryFor(input.inventory, pin)
          if (entry === undefined) {
            expect(decision).toEqual({ kind: "defer", reason: "pin-unverifiable" })
          } else {
            expect(checkCompatibility(entry, input.demand).compatible).toBe(false)
            expect(decision).toMatchObject({ kind: "defer", reason: "pin-incompatible" })
          }
        }
        checkInvariants(input, decision, "pin")
      },
    )
    expect(fc.check(prop, { numRuns: 300 }).failed).toBe(false)
  })
})
