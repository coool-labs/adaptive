/**
 * Unit scenarios for admission routing, one per decision kind and reason
 * (TASKS T-09). Fixtures in ./helpers.js.
 */
// covers: ["ADP-002", "ADP-003", "ADP-005", "ADP-016", "ADP-019", "ADP-021", "ADP-022", "ADP-028", "ADP-066", "ADP-073"]
import { describe, expect, it } from "vitest"
import { admit, schedulerHealthKey } from "../../../src/routing/scheduler/index.js"
import type { SchedulerInput } from "../../../src/routing/scheduler/index.js"
import type { ModelRef } from "../../../src/routing/work-unit/types.js"
import type { Assessment } from "../../../src/health/resource-health/types.js"
import { candidateOf, inputOf, keyOf, ref } from "./helpers.js"

describe("admit — routing defer passes through", () => {
  it("defers with the routing reason as detail", () => {
    const decision = admit(inputOf({ routing: { kind: "defer", reason: "no-default" } }))
    expect(decision).toEqual({
      kind: "defer",
      reason: "routing-defer",
      detail: "no-default",
    })
  })
})

describe("admit — broken pin routing", () => {
  it("parks a missing global set pin with scope and set id in detail", () => {
    const decision = admit(
      inputOf({
        routing: { kind: "broken-pin", scope: "global", setId: "gone", reason: "missing" },
      }),
    )
    expect(decision).toEqual({
      kind: "park",
      reason: "broken-pin",
      detail: 'global pin set "gone" is missing',
    })
  })

  it("parks an empty session set pin with scope and set id in detail", () => {
    const decision = admit(
      inputOf({
        routing: { kind: "broken-pin", scope: "session", setId: "empty", reason: "empty" },
      }),
    )
    expect(decision).toEqual({
      kind: "park",
      reason: "broken-pin",
      detail: 'session pin set "empty" is empty',
    })
  })
})

describe("admit — pin routing", () => {
  it("applies the pinned model even when set candidates would rank others first", () => {
    const pin = ref("p", "pinned")
    const setCandidate = ref("p", "other")
    const decision = admit(
      inputOf({
        routing: { kind: "pin", model: pin },
        inventory: [candidateOf(pin), candidateOf(setCandidate)],
        candidates: [setCandidate],
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: pin,
      reason: "pin",
      evidence: { skipped: [] },
    })
  })

  it("defers when the pin is not in the inventory (unverifiable)", () => {
    const decision = admit(inputOf({ routing: { kind: "pin", model: ref("p", "ghost") } }))
    expect(decision).toEqual({ kind: "defer", reason: "pin-unverifiable" })
  })

  it("defers when the pin cannot execute the work, with gate reasons as detail", () => {
    const pin = ref("p", "pinned")
    const decision = admit(
      inputOf({
        routing: { kind: "pin", model: pin },
        inventory: [candidateOf(pin, { capabilities: { tools: false } })],
        demand: { tools: true },
      }),
    )
    expect(decision).toEqual({
      kind: "defer",
      reason: "pin-incompatible",
      detail: "tool-use-unsupported",
    })
  })

  it("applies the pinned model even when it is health-blocked (pins never park)", () => {
    const pin = ref("p", "pinned")
    const decision = admit(
      inputOf({
        routing: { kind: "pin", model: pin },
        inventory: [candidateOf(pin)],
        health: {
          [schedulerHealthKey(pin)]: {
            kind: "blocked",
            reason: "rate-limited",
            key: keyOf(pin),
            retryAtMs: 1_000,
          },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: pin,
      reason: "pin",
      evidence: { skipped: [] },
    })
  })

  it("applies the pinned model even when its capacity is exhausted", () => {
    const pin = ref("p", "pinned")
    const decision = admit(
      inputOf({
        routing: { kind: "pin", model: pin },
        inventory: [candidateOf(pin)],
        capacity: { [schedulerHealthKey(pin)]: { exhausted: true, draining: false } },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: pin,
      reason: "pin",
      evidence: { skipped: [] },
    })
  })

  it("applies a pinned model whose breaker is half-open without a probe id", () => {
    const pin = ref("p", "pinned")
    const decision = admit(
      inputOf({
        routing: { kind: "pin", model: pin },
        inventory: [candidateOf(pin)],
        health: {
          [schedulerHealthKey(pin)]: {
            kind: "probe",
            ticket: { id: "probe-1", key: keyOf(pin) },
          },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: pin,
      reason: "pin",
      evidence: { skipped: [] },
    })
  })

  it("applies a pinned draining model — manual intent wins", () => {
    const pin = ref("p", "pinned")
    const decision = admit(
      inputOf({
        routing: { kind: "pin", model: pin },
        inventory: [candidateOf(pin)],
        health: {
          [schedulerHealthKey(pin)]: {
            kind: "blocked",
            reason: "draining",
            key: keyOf(pin),
          },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: pin,
      reason: "pin",
      evidence: { skipped: [] },
    })
  })
})

describe("admit — model-set routing", () => {
  it("applies the first candidate in user order when all are ready", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: a,
      route: { kind: "set", id: "standard" },
      reason: "preferred",
      evidence: { skipped: [] },
    })
  })

  it("falls back past a health-blocked candidate and records it as skipped", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        health: {
          [schedulerHealthKey(a)]: { kind: "blocked", reason: "rate-limited", key: keyOf(a) },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: b,
      route: { kind: "set", id: "standard" },
      reason: "fallback",
      evidence: { skipped: [{ ref: a, why: "rate-limited" }] },
    })
  })

  it("skips candidates missing from the inventory (inventory gate)", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(inputOf({ inventory: [candidateOf(b)], candidates: [a, b] }))
    expect(decision).toEqual({
      kind: "apply",
      model: b,
      route: { kind: "set", id: "standard" },
      reason: "fallback",
      evidence: { skipped: [{ ref: a, why: "not-in-inventory" }] },
    })
  })

  it("skips gate-incompatible candidates with the first gate reason", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        demand: { tools: true },
        inventory: [candidateOf(a, { capabilities: { tools: false } }), candidateOf(b)],
        candidates: [a, b],
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: b,
      route: { kind: "set", id: "standard" },
      reason: "fallback",
      evidence: { skipped: [{ ref: a, why: "tool-use-unsupported" }] },
    })
  })

  it("skips capacity-exhausted candidates before health is even consulted", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        capacity: { [schedulerHealthKey(a)]: { exhausted: true, draining: false } },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: b,
      route: { kind: "set", id: "standard" },
      reason: "fallback",
      evidence: { skipped: [{ ref: a, why: "capacity-exhausted" }] },
    })
  })

  it("prefers a ready candidate over an earlier draining one (ADP-021)", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        health: {
          [schedulerHealthKey(a)]: { kind: "blocked", reason: "draining", key: keyOf(a) },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: b,
      route: { kind: "set", id: "standard" },
      reason: "fallback",
      evidence: { skipped: [{ ref: a, why: "draining" }] },
    })
  })

  it("prefers a ready candidate over an earlier capacity-draining signal", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        capacity: { [schedulerHealthKey(a)]: { exhausted: false, draining: true } },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: b,
      route: { kind: "set", id: "standard" },
      reason: "fallback",
      evidence: { skipped: [{ ref: a, why: "draining" }] },
    })
  })

  it("treats an available assessment with no capacity signal as ready", () => {
    const a = ref("p", "a")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a)],
        candidates: [a],
        health: { [schedulerHealthKey(a)]: { kind: "available" } },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: a,
      route: { kind: "set", id: "standard" },
      reason: "preferred",
      evidence: { skipped: [] },
    })
  })

  it("marks an available candidate with a draining capacity signal as draining", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        health: { [schedulerHealthKey(a)]: { kind: "available" } },
        capacity: { [schedulerHealthKey(a)]: { exhausted: false, draining: true } },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: b,
      route: { kind: "set", id: "standard" },
      reason: "fallback",
      evidence: { skipped: [{ ref: a, why: "draining" }] },
    })
  })

  it("applies a draining candidate only when nothing better exists", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        health: {
          [schedulerHealthKey(a)]: { kind: "blocked", reason: "rate-limited", key: keyOf(a) },
          [schedulerHealthKey(b)]: { kind: "blocked", reason: "draining", key: keyOf(b) },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: b,
      route: { kind: "set", id: "standard" },
      reason: "draining",
      evidence: { skipped: [{ ref: a, why: "rate-limited" }] },
    })
  })

  it("applies a probe candidate before draining ones", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        health: {
          [schedulerHealthKey(a)]: { kind: "probe", ticket: { id: "probe-7", key: keyOf(a) } },
          [schedulerHealthKey(b)]: { kind: "blocked", reason: "draining", key: keyOf(b) },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: a,
      route: { kind: "set", id: "standard" },
      reason: "probe",
      evidence: { skipped: [], probeId: "probe-7" },
    })
  })

  // Regression: a due probe at the preferred position used to lose to a later
  // ready sibling, so the preferred resource never got its probe and never
  // returned while the sibling stayed healthy (ADP-018/019).
  it("probes an earlier due candidate instead of falling back to a later ready one", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        health: {
          [schedulerHealthKey(a)]: { kind: "probe", ticket: { id: "probe-7", key: keyOf(a) } },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: a,
      route: { kind: "set", id: "standard" },
      reason: "probe",
      evidence: { skipped: [], probeId: "probe-7" },
    })
  })

  it("keeps an earlier ready candidate over a later due probe", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        health: {
          [schedulerHealthKey(b)]: { kind: "probe", ticket: { id: "probe-7", key: keyOf(b) } },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: a,
      route: { kind: "set", id: "standard" },
      reason: "preferred",
      evidence: { skipped: [] },
    })
  })

  it("probes past an earlier draining candidate, recorded as evidence", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        health: {
          [schedulerHealthKey(a)]: { kind: "blocked", reason: "draining", key: keyOf(a) },
          [schedulerHealthKey(b)]: { kind: "probe", ticket: { id: "probe-7", key: keyOf(b) } },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: b,
      route: { kind: "set", id: "standard" },
      reason: "probe",
      evidence: { skipped: [{ ref: a, why: "draining" }], probeId: "probe-7" },
    })
  })

  it("parks when the breaker probe candidate is capacity-exhausted", () => {
    const a = ref("p", "a")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a)],
        candidates: [a],
        health: {
          [schedulerHealthKey(a)]: { kind: "probe", ticket: { id: "probe-7", key: keyOf(a) } },
        },
        capacity: { [schedulerHealthKey(a)]: { exhausted: true, draining: false } },
      }),
    )
    expect(decision).toEqual({
      kind: "park",
      reason: "all-blocked",
      detail: "capacity-exhausted",
    })
  })

  it("parks with all-blocked when every candidate is health-blocked", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        health: {
          [schedulerHealthKey(a)]: { kind: "blocked", reason: "rate-limited", key: keyOf(a) },
          [schedulerHealthKey(b)]: { kind: "blocked", reason: "breaker-open", key: keyOf(b) },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "park",
      reason: "all-blocked",
      detail: "rate-limited,breaker-open",
    })
  })

  it("parks with no-compatible-resource when every candidate fails gate or inventory", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        demand: { tools: true },
        inventory: [candidateOf(a, { capabilities: { tools: false } })],
        candidates: [a, b],
      }),
    )
    expect(decision).toEqual({
      kind: "park",
      reason: "no-compatible-resource",
      detail: "tool-use-unsupported,not-in-inventory",
    })
  })

  it("parks with no-candidates when the configured set has an empty list", () => {
    const decision = admit(inputOf({ candidates: [] }))
    expect(decision).toEqual({ kind: "park", reason: "no-candidates" })
  })

  it("treats an absent health entry as ready (registry default)", () => {
    const a = ref("p", "a")
    const decision = admit(inputOf({ inventory: [candidateOf(a)], candidates: [a] }))
    expect(decision).toEqual({
      kind: "apply",
      model: a,
      route: { kind: "set", id: "standard" },
      reason: "preferred",
      evidence: { skipped: [] },
    })
  })

  it("bounds the skipped evidence list", () => {
    const many: ModelRef[] = []
    const inventory: ReturnType<typeof candidateOf>[] = []
    const health: Record<string, Assessment> = {}
    for (let index = 0; index < 10; index += 1) {
      const r = ref("p", `m${String(index)}`)
      many.push(r)
      inventory.push(candidateOf(r))
      health[schedulerHealthKey(r)] = { kind: "blocked", reason: "rate-limited", key: keyOf(r) }
    }
    const last = ref("p", "ready")
    inventory.push(candidateOf(last))
    const decision = admit(inputOf({ inventory, candidates: [...many, last], health }))
    expect(decision.kind).toBe("apply")
    if (decision.kind !== "apply") {
      throw new Error("unreachable")
    }
    expect(decision.model).toEqual(last)
    expect(decision.evidence.skipped).toHaveLength(8)
    expect(decision.evidence.skipped[0]?.ref).toEqual(many[0])
    expect(decision.evidence.skipped[7]?.ref).toEqual(many[7])
  })

  it("bounds the park detail summary to three reasons", () => {
    const refs: ModelRef[] = []
    const inventory: ReturnType<typeof candidateOf>[] = []
    const health: Record<string, Assessment> = {}
    const reasons = ["rate-limited", "breaker-open", "unavailable", "quota-exhausted"] as const
    for (const [index, reason] of reasons.entries()) {
      const r = ref("p", `m${String(index)}`)
      refs.push(r)
      inventory.push(candidateOf(r))
      health[schedulerHealthKey(r)] = { kind: "blocked", reason, key: keyOf(r) }
    }
    const decision = admit(inputOf({ inventory, candidates: refs, health }))
    expect(decision).toEqual({
      kind: "park",
      reason: "all-blocked",
      detail: "rate-limited,breaker-open,unavailable",
    })
  })
})

describe("admit — model-set routing (ADP-069)", () => {
  const SET = "review-depth"

  it("scans the set's configured candidates and applies the first ready one", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        routing: { kind: "set", id: SET, source: "agent-selection" },
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: a,
      route: { kind: "set", id: SET },
      reason: "preferred",
      evidence: { skipped: [] },
    })
  })

  it("falls back inside the set using the same candidate scan as a tier", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        routing: { kind: "set", id: SET, source: "agent-selection" },
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        health: {
          [schedulerHealthKey(a)]: { kind: "blocked", reason: "rate-limited", key: keyOf(a) },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: b,
      route: { kind: "set", id: SET },
      reason: "fallback",
      evidence: { skipped: [{ ref: a, why: "rate-limited" }] },
    })
  })

  it("treats a draining set candidate as the last resort, like a tier", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const decision = admit(
      inputOf({
        routing: { kind: "set", id: SET, source: "agent-selection" },
        inventory: [candidateOf(a), candidateOf(b)],
        candidates: [a, b],
        health: {
          [schedulerHealthKey(a)]: { kind: "blocked", reason: "rate-limited", key: keyOf(a) },
          [schedulerHealthKey(b)]: { kind: "blocked", reason: "draining", key: keyOf(b) },
        },
      }),
    )
    expect(decision).toEqual({
      kind: "apply",
      model: b,
      route: { kind: "set", id: SET },
      reason: "draining",
      evidence: { skipped: [{ ref: a, why: "rate-limited" }] },
    })
  })

  it("parks with no-candidates when the configured set has an empty list", () => {
    const decision = admit(
      inputOf({
        routing: { kind: "set", id: SET, source: "agent-selection" },
        candidates: [],
      }),
    )
    expect(decision).toEqual({ kind: "park", reason: "no-candidates" })
  })

  it("parks with all-blocked and no-compatible-resource like any routed set", () => {
    const a = ref("p", "a")
    const b = ref("p", "b")
    const scenarios: { input: Partial<SchedulerInput>; reason: string; detail: string }[] = [
      {
        input: {
          demand: { tools: true },
          inventory: [candidateOf(a, { capabilities: { tools: false } })],
          candidates: [a, b],
        },
        reason: "no-compatible-resource",
        detail: "tool-use-unsupported,not-in-inventory",
      },
      {
        input: {
          inventory: [candidateOf(a), candidateOf(b)],
          candidates: [a, b],
          health: {
            [schedulerHealthKey(a)]: { kind: "blocked", reason: "rate-limited", key: keyOf(a) },
            [schedulerHealthKey(b)]: { kind: "blocked", reason: "breaker-open", key: keyOf(b) },
          },
        },
        reason: "all-blocked",
        detail: "rate-limited,breaker-open",
      },
      {
        input: {
          inventory: [candidateOf(a), candidateOf(b)],
          candidates: [a, b],
          health: {
            [schedulerHealthKey(a)]: { kind: "available" },
            [schedulerHealthKey(b)]: { kind: "blocked", reason: "rate-limited", key: keyOf(b) },
          },
          capacity: { [schedulerHealthKey(a)]: { exhausted: true, draining: false } },
        },
        reason: "all-blocked",
        detail: "capacity-exhausted,rate-limited",
      },
    ]
    for (const scenario of scenarios) {
      const decision = admit(
        inputOf({
          ...scenario.input,
          routing: { kind: "set", id: SET, source: "session-pin" },
        }),
      )
      expect(decision).toEqual({
        kind: "park",
        reason: scenario.reason,
        detail: scenario.detail,
      })
    }
  })
})

describe("schedulerHealthKey", () => {
  it("matches the resource-health key of the derived resource key", () => {
    expect(schedulerHealthKey(ref("p", "m"))).toBe(JSON.stringify(["p", null, "m", null]))
    expect(schedulerHealthKey(ref("p", "m", "high"))).toBe(JSON.stringify(["p", null, "m", "high"]))
  })
})
