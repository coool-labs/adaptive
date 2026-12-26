// covers: ["ADP-002", "ADP-003", "ADP-004", "ADP-005", "ADP-006", "ADP-027", "ADP-066", "ADP-067"]
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import {
  AUXILIARY_KINDS,
  AUXILIARY_TIER,
  DEFAULT_TIER,
  isAuxiliary,
  nextTier,
  type RouteRef,
  type RouteRequest,
  type RoutingInput,
  type RoutingDecision,
  type RoutingSource,
  type TierName,
  resolveRouting,
  TIERS,
  normalizeTierList,
} from "../../../src/routing/tier-policy/index.js"
import { sameModelRef, type ModelRef } from "../../../src/routing/work-unit/types.js"
import { oracleTierLadder } from "../scheduler/helpers.js"

const PIN: ModelRef = { providerID: "anthropic", id: "claude-x", variant: "high" }
const ALL_TIERS: readonly TierName[] = [...TIERS]
const SETS = ["fast-draft", "review-depth"] as const

function input(overrides: Partial<RoutingInput> = {}): RoutingInput {
  return { configuredTiers: ALL_TIERS, configuredSets: [], ...overrides }
}

function tierRequest(tier: TierName, via: RouteRequest["via"]): RouteRequest {
  return { route: { kind: "tier", tier }, via }
}

function setRequest(id: string, via: RouteRequest["via"] = "manual-command"): RouteRequest {
  return { route: { kind: "set", id }, via }
}

describe("resolveRouting — pin level (ADP-002)", () => {
  it("wins over every lower level, including an explicit tier request", () => {
    const decision = resolveRouting(
      input({
        pin: PIN,
        routeRequest: tierRequest("advanced", "manual-command"),
        agent: "build",
        requestKind: "title",
      }),
    )
    expect(decision).toEqual({ kind: "pin", model: PIN })
  })

  it("wins over an explicit manual set request too", () => {
    const decision = resolveRouting(
      input({
        pin: PIN,
        routeRequest: setRequest("review-depth"),
        configuredSets: ["review-depth"],
      }),
    )
    expect(decision).toEqual({ kind: "pin", model: PIN })
  })

  it("holds even when nothing is configured", () => {
    const decision = resolveRouting(input({ pin: PIN, configuredTiers: [] }))
    expect(decision).toEqual({ kind: "pin", model: PIN })
  })

  it("preserves a variantless pin as a distinct reference", () => {
    const bare: ModelRef = { providerID: "openai", id: "gpt-y" }
    expect(resolveRouting(input({ pin: bare }))).toEqual({ kind: "pin", model: bare })
  })
})

describe("resolveRouting — explicit tier request level", () => {
  it("resolves to the requested tier when configured", () => {
    for (const via of ["manual-command", "session-setting"] as const) {
      expect(resolveRouting(input({ routeRequest: tierRequest("advanced", via) }))).toEqual({
        kind: "tier",
        tier: "advanced",
        source: "tier-request",
      })
    }
  })

  it("defers instead of borrowing when the requested tier has no resources", () => {
    const decision = resolveRouting(
      input({
        routeRequest: tierRequest("standard", "manual-command"),
        configuredTiers: ["quick"],
      }),
    )
    expect(decision).toEqual({
      kind: "defer",
      route: { kind: "tier", tier: "standard" },
      reason: "tier-not-configured",
    })
  })

  it("an unhonorable request defers rather than falling through to lower levels", () => {
    const decision = resolveRouting(
      input({
        routeRequest: tierRequest("advanced", "session-setting"),
        agent: "build",
        agentTiers: { build: "quick" },
        requestKind: "title",
        configuredTiers: ["quick", "standard"],
      }),
    )
    expect(decision).toEqual({
      kind: "defer",
      route: { kind: "tier", tier: "advanced" },
      reason: "tier-not-configured",
    })
  })

  it("keeps its precedence above the agent hint after the route-request migration", () => {
    const decision = resolveRouting(
      input({
        routeRequest: tierRequest("advanced", "recovery"),
        agent: "build",
        agentTiers: { build: "quick" },
      }),
    )
    expect(decision).toEqual({ kind: "tier", tier: "advanced", source: "tier-request" })
  })
})

describe("resolveRouting — explicit manual set request level (ADP-066/067)", () => {
  it("routes to the configured set", () => {
    const decision = resolveRouting(
      input({ routeRequest: setRequest("review-depth"), configuredSets: ["review-depth"] }),
    )
    expect(decision).toEqual({ kind: "set", id: "review-depth", source: "set-request" })
  })

  it("wins over an agent role hint and auxiliary evidence", () => {
    const decision = resolveRouting(
      input({
        routeRequest: setRequest("review-depth"),
        agent: "build",
        agentTiers: { build: "advanced" },
        requestKind: "title",
        configuredSets: ["review-depth"],
      }),
    )
    expect(decision).toEqual({ kind: "set", id: "review-depth", source: "set-request" })
  })

  it("defers with the set route when the set has no configured resources", () => {
    const decision = resolveRouting(
      input({
        routeRequest: setRequest("review-depth", "session-setting"),
        agent: "build",
        agentTiers: { build: "advanced" },
        requestKind: "title",
      }),
    )
    expect(decision).toEqual({
      kind: "defer",
      route: { kind: "set", id: "review-depth" },
      reason: "set-not-configured",
    })
  })

  it("never silently downgrades an unconfigured set to a configured tier", () => {
    const decision = resolveRouting(input({ routeRequest: setRequest("review-depth") }))
    expect(decision.kind).toBe("defer")
    expect(decision).toEqual({
      kind: "defer",
      route: { kind: "set", id: "review-depth" },
      reason: "set-not-configured",
    })
  })
})

describe("resolveRouting — agent role hint level", () => {
  it("resolves a configured agent mapping to its tier", () => {
    expect(resolveRouting(input({ agent: "review", agentTiers: { review: "advanced" } }))).toEqual({
      kind: "tier",
      tier: "advanced",
      source: "agent-role",
    })
  })

  it("an unmapped agent is not a hint and falls to the default", () => {
    expect(resolveRouting(input({ agent: "build", agentTiers: { review: "advanced" } }))).toEqual({
      kind: "tier",
      tier: DEFAULT_TIER,
      source: "default",
    })
  })

  it("an empty agent name carries no hint", () => {
    expect(resolveRouting(input({ agent: "", agentTiers: { "": "advanced" } }))).toEqual({
      kind: "tier",
      tier: DEFAULT_TIER,
      source: "default",
    })
  })

  it("an agent named like an Object.prototype member carries no hint (regression)", () => {
    // Untrusted strings must never be looked up through a prototype chain.
    expect(resolveRouting(input({ agent: "toString", agentTiers: { build: "quick" } }))).toEqual({
      kind: "tier",
      tier: DEFAULT_TIER,
      source: "default",
    })
    expect(resolveRouting(input({ agent: "hasOwnProperty", agentTiers: {} }))).toEqual({
      kind: "tier",
      tier: DEFAULT_TIER,
      source: "default",
    })
  })

  it("defers when the hinted tier has no resources", () => {
    const decision = resolveRouting(
      input({ agent: "build", agentTiers: { build: "quick" }, configuredTiers: ["standard"] }),
    )
    expect(decision).toEqual({
      kind: "defer",
      route: { kind: "tier", tier: "quick" },
      reason: "tier-not-configured",
    })
  })

  it("never resolves to a set: only an explicit set request can select one", () => {
    expect(
      resolveRouting(
        input({ agent: "build", agentTiers: { build: "quick" }, configuredSets: ["fast-draft"] }),
      ),
    ).toEqual({ kind: "tier", tier: "quick", source: "agent-role" })
  })
})

describe("resolveRouting — deterministic auxiliary evidence level", () => {
  it("routes every auxiliary request kind to quick", () => {
    for (const kind of AUXILIARY_KINDS) {
      expect(resolveRouting(input({ requestKind: kind }))).toEqual({
        kind: "tier",
        tier: AUXILIARY_TIER,
        source: "auxiliary-request",
      })
    }
  })

  it("a primary request is not auxiliary evidence", () => {
    expect(resolveRouting(input({ requestKind: "primary" }))).toEqual({
      kind: "tier",
      tier: DEFAULT_TIER,
      source: "default",
    })
  })

  it("defers when quick has no resources instead of borrowing standard", () => {
    expect(resolveRouting(input({ requestKind: "title", configuredTiers: ["standard"] }))).toEqual({
      kind: "defer",
      route: { kind: "tier", tier: "quick" },
      reason: "tier-not-configured",
    })
  })
})

describe("resolveRouting — ambiguity within a level (ADP-002)", () => {
  it("conflicting agent hint and auxiliary evidence resolves to standard", () => {
    const decision = resolveRouting(
      input({ agent: "build", agentTiers: { build: "advanced" }, requestKind: "title" }),
    )
    expect(decision).toEqual({ kind: "tier", tier: DEFAULT_TIER, source: "ambiguity" })
  })

  it("ambiguity still defers when standard is unconfigured", () => {
    const decision = resolveRouting(
      input({
        agent: "build",
        agentTiers: { build: "advanced" },
        requestKind: "title",
        configuredTiers: ["quick"],
      }),
    )
    expect(decision).toEqual({
      kind: "defer",
      route: { kind: "tier", tier: DEFAULT_TIER },
      reason: "tier-not-configured",
    })
  })

  it("agreeing signals keep the tier with the more specific agent-role source", () => {
    const decision = resolveRouting(
      input({ agent: "build", agentTiers: { build: "quick" }, requestKind: "title" }),
    )
    expect(decision).toEqual({ kind: "tier", tier: "quick", source: "agent-role" })
  })
})

describe("resolveRouting — default level", () => {
  it("no signals resolves to standard", () => {
    expect(resolveRouting(input())).toEqual({
      kind: "tier",
      tier: DEFAULT_TIER,
      source: "default",
    })
  })

  it("defers on a fresh configuration with no resources anywhere", () => {
    expect(resolveRouting(input({ configuredTiers: [] }))).toEqual({
      kind: "defer",
      route: { kind: "tier", tier: DEFAULT_TIER },
      reason: "tier-not-configured",
    })
  })
})

describe("tier semantics", () => {
  it("escalation ladder is quick → standard → advanced with no next after advanced", () => {
    expect(nextTier("quick")).toBe("standard")
    expect(nextTier("standard")).toBe("advanced")
    expect(nextTier("advanced")).toBeUndefined()
  })

  it("auxiliary classification is exact", () => {
    expect(isAuxiliary("primary")).toBe(false)
    for (const kind of AUXILIARY_KINDS) {
      expect(isAuxiliary(kind)).toBe(true)
    }
  })
})

describe("resolveRouting — properties (fast-check)", () => {
  const tierArb = fc.constantFrom(...TIERS)
  const modelRefArb = fc.record({
    providerID: fc.constantFrom("anthropic", "openai"),
    id: fc.constantFrom("claude-x", "gpt-y"),
    variant: fc.option(fc.constantFrom("low", "high"), { nil: undefined }),
  })
  const setArb = fc.constantFrom(...SETS)
  const routeRefArb: fc.Arbitrary<RouteRef> = fc.oneof(
    tierArb.map((tier): RouteRef => ({ kind: "tier", tier })),
    setArb.map((id): RouteRef => ({ kind: "set", id })),
  )
  const routeRequestArb: fc.Arbitrary<RouteRequest> = fc.record({
    route: routeRefArb,
    via: fc.constantFrom("manual-command", "session-setting", "agent-tool", "recovery"),
  })
  const ladderInputArb: fc.Arbitrary<RoutingInput> = fc.record({
    pin: fc.option(modelRefArb, { nil: undefined }),
    routeRequest: fc.option(
      fc.record({
        route: tierArb.map((tier): RouteRef => ({ kind: "tier", tier })),
        via: fc.constantFrom("manual-command", "session-setting", "agent-tool", "recovery"),
      }),
      { nil: undefined },
    ),
    agent: fc.option(fc.constantFrom("build", "review"), { nil: undefined }),
    requestKind: fc.option(fc.constantFrom("primary", ...AUXILIARY_KINDS), { nil: undefined }),
    agentTiers: fc.option(fc.dictionary(fc.constantFrom("build", "review"), tierArb), {
      nil: undefined,
    }),
    configuredTiers: fc.array(tierArb),
    configuredSets: fc.array(setArb),
  })
  const inputArb: fc.Arbitrary<RoutingInput> = fc.record({
    pin: fc.option(modelRefArb, { nil: undefined }),
    routeRequest: fc.option(routeRequestArb, { nil: undefined }),
    agent: fc.option(fc.constantFrom("build", "review"), { nil: undefined }),
    requestKind: fc.option(fc.constantFrom("primary", ...AUXILIARY_KINDS), { nil: undefined }),
    agentTiers: fc.option(fc.dictionary(fc.constantFrom("build", "review"), tierArb), {
      nil: undefined,
    }),
    configuredTiers: fc.array(tierArb),
    configuredSets: fc.array(setArb),
  })

  // Oracle written from ADP-002/003 requirements, independent of resolve.ts.
  function expectedRouting(r: RoutingInput): RoutingDecision {
    if (r.pin !== undefined) {
      return { kind: "pin", model: r.pin }
    }
    const configured = (tier: TierName): boolean => r.configuredTiers.includes(tier)
    const asTier = (tier: TierName, source: RoutingSource): RoutingDecision =>
      configured(tier)
        ? { kind: "tier", tier, source }
        : { kind: "defer", route: { kind: "tier", tier }, reason: "tier-not-configured" }
    if (r.routeRequest !== undefined) {
      const route = r.routeRequest.route
      if (route.kind === "set") {
        return r.configuredSets.includes(route.id)
          ? { kind: "set", id: route.id, source: "set-request" }
          : { kind: "defer", route, reason: "set-not-configured" }
      }
      return asTier(route.tier, "tier-request")
    }
    const agentTier =
      r.agent !== undefined &&
      r.agent.length > 0 &&
      r.agentTiers !== undefined &&
      Object.hasOwn(r.agentTiers, r.agent)
        ? r.agentTiers[r.agent]
        : undefined
    const auxTier =
      r.requestKind !== undefined && r.requestKind !== "primary" ? AUXILIARY_TIER : undefined
    if (agentTier !== undefined && auxTier !== undefined && agentTier !== auxTier) {
      return asTier(DEFAULT_TIER, "ambiguity")
    }
    if (agentTier !== undefined) {
      return asTier(agentTier, "agent-role")
    }
    if (auxTier !== undefined) {
      return asTier(auxTier, "auxiliary-request")
    }
    return asTier(DEFAULT_TIER, "default")
  }

  it("matches the priority-ladder oracle for every input", () => {
    fc.assert(
      fc.property(inputArb, (r) => {
        expect(resolveRouting(r)).toEqual(expectedRouting(r))
      }),
    )
  })

  it("is total and deterministic", () => {
    fc.assert(
      fc.property(inputArb, fc.integer({ min: 0, max: 5 }), (r, seed) => {
        const first = resolveRouting(r)
        const again = seed >= 0 ? resolveRouting(r) : first
        expect(again).toEqual(first)
        expect(["pin", "tier", "set", "defer"]).toContain(first.kind)
      }),
    )
  })

  it("tier decisions are always backed by configuration; defer never is", () => {
    fc.assert(
      fc.property(inputArb, (r) => {
        const decision = resolveRouting(r)
        if (decision.kind === "tier") {
          expect(r.configuredTiers).toContain(decision.tier)
        }
        if (decision.kind === "set") {
          expect(r.configuredSets).toContain(decision.id)
        }
        if (decision.kind === "defer") {
          if (decision.route.kind === "tier") {
            expect(r.configuredTiers).not.toContain(decision.route.tier)
          } else {
            expect(r.configuredSets).not.toContain(decision.route.id)
          }
        }
      }),
    )
  })

  it("a set decision is never produced without an explicit set routeRequest", () => {
    fc.assert(
      fc.property(inputArb, (r) => {
        const decision = resolveRouting(r)
        if (decision.kind !== "set") {
          return
        }
        const requested = r.routeRequest
        expect(requested?.route.kind).toBe("set")
        if (requested?.route.kind === "set") {
          expect(decision.id).toBe(requested.route.id)
        }
        expect(decision.source).toBe("set-request")
      }),
    )
  })

  it("is byte-identical to the independent tier ladder when no set is requested", () => {
    fc.assert(
      fc.property(ladderInputArb, (r) => {
        expect(JSON.stringify(resolveRouting(r))).toBe(JSON.stringify(oracleTierLadder(r)))
      }),
    )
  })
})

describe("normalizeTierList (ADP-005/006)", () => {
  it("preserves user order exactly", () => {
    const list: ModelRef[] = [
      { providerID: "openai", id: "gpt-y" },
      { providerID: "anthropic", id: "claude-x" },
    ]
    expect(normalizeTierList(list)).toEqual(list)
  })

  it("drops exact duplicates, keeping the first occurrence", () => {
    const first: ModelRef = { providerID: "openai", id: "gpt-y" }
    expect(normalizeTierList([first, { ...first }, first])).toEqual([first])
  })

  it("keeps provider-scoped look-alikes distinct (ADP-006)", () => {
    const a: ModelRef = { providerID: "openai", id: "gpt-y" }
    const b: ModelRef = { providerID: "other", id: "gpt-y" }
    const variant: ModelRef = { providerID: "openai", id: "gpt-y", variant: "high" }
    expect(normalizeTierList([a, b, variant])).toEqual([a, b, variant])
  })

  it("drops unusable entries without reordering the rest", () => {
    const keep: ModelRef = { providerID: "openai", id: "gpt-y" }
    expect(
      normalizeTierList([
        { providerID: "", id: "x" },
        keep,
        { providerID: "openai", id: "" },
        keep,
      ]),
    ).toEqual([keep])
  })

  it("normalizes an empty list to empty", () => {
    expect(normalizeTierList([])).toEqual([])
  })

  it("never mutates the input", () => {
    const list = [
      { providerID: "openai", id: "gpt-y" },
      { providerID: "openai", id: "gpt-y" },
    ]
    const snapshot = structuredClone(list)
    normalizeTierList(list)
    expect(list).toEqual(snapshot)
  })
})

describe("normalizeTierList — properties (fast-check)", () => {
  const refArb = fc.record({
    providerID: fc.oneof(fc.constant(""), fc.constantFrom("anthropic", "openai")),
    id: fc.oneof(fc.constant(""), fc.constantFrom("claude-x", "gpt-y")),
    variant: fc.option(fc.constantFrom("low", "high"), { nil: undefined }),
  })

  it("output is an order-preserving subsequence with no duplicates or unusable entries", () => {
    fc.assert(
      fc.property(fc.array(refArb), (list) => {
        const result = normalizeTierList(list)
        expect(result.length).toBeLessThanOrEqual(list.length)
        let cursor = 0
        for (const entry of result) {
          expect(entry.providerID.length).toBeGreaterThan(0)
          expect(entry.id.length).toBeGreaterThan(0)
          let found = -1
          for (let i = cursor; i < list.length; i += 1) {
            if (sameModelRef(list[i] as ModelRef, entry)) {
              found = i
              break
            }
          }
          expect(found).toBeGreaterThanOrEqual(0)
          cursor = found + 1
          expect(result.filter((other) => sameModelRef(other, entry))).toHaveLength(1)
        }
      }),
    )
  })

  it("is idempotent", () => {
    fc.assert(
      fc.property(fc.array(refArb), (list) => {
        expect(normalizeTierList(normalizeTierList(list))).toEqual(normalizeTierList(list))
      }),
    )
  })
})
