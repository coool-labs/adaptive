/**
 * Unified model-set routing policy (ADP-069): precedence, tri-state pins,
 * broken-pin reporting, and model-list normalization.
 */
// covers: ["ADP-005", "ADP-013", "ADP-029", "ADP-069", "ADP-073"]
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import {
  MAX_MODEL_SET_ID,
  PIN_OFF,
  isModelSetId,
  isPin,
  isRouteRef,
  resolveRouting,
} from "../../../src/routing/set-policy/index.js"
import type { Pin, RoutingDecision } from "../../../src/routing/set-policy/index.js"
import { normalizeModelList } from "../../../src/routing/set-policy/model-list.js"
import type { ModelSet } from "../../../src/state/settings/types.js"
import type { ModelRef } from "../../../src/routing/work-unit/types.js"

function ref(providerID: string, id: string, variant?: string): ModelRef {
  return variant === undefined ? { providerID, id } : { providerID, id, variant }
}

function set(id: string, overrides: Partial<ModelSet> = {}): ModelSet {
  return {
    id,
    label: id,
    description: "",
    models: [ref("p", "m")],
    agentSelectable: true,
    ...overrides,
  }
}

const SETS: readonly ModelSet[] = [
  set("coding"),
  set("empty", { models: [], label: "Empty" }),
  set("pin-only", { agentSelectable: false }),
]

describe("set-policy vocabulary guards", () => {
  it("accepts slug set ids up to the bound and rejects auto, uppercase and junk", () => {
    expect(isModelSetId("coding")).toBe(true)
    expect(isModelSetId("set-2")).toBe(true)
    expect(isModelSetId("a")).toBe(true)
    expect(isModelSetId("x".repeat(MAX_MODEL_SET_ID))).toBe(true)
    expect(isModelSetId("x".repeat(MAX_MODEL_SET_ID + 1))).toBe(false)
    expect(isModelSetId("")).toBe(false)
    expect(isModelSetId("auto")).toBe(false)
    expect(isModelSetId("Bad Id")).toBe(false)
    expect(isModelSetId("-leading")).toBe(false)
    expect(isModelSetId("UPPER")).toBe(false)
  })

  it("guards route references by shape", () => {
    expect(isRouteRef({ kind: "set", id: "coding" })).toBe(true)
    expect(isRouteRef({ kind: "set", id: "missing-but-valid" })).toBe(true)
    expect(isRouteRef({ kind: "set", id: "auto" })).toBe(false)
    expect(isRouteRef({ kind: "tier", tier: "standard" })).toBe(false)
    expect(isRouteRef({ kind: "set", id: 7 })).toBe(false)
    expect(isRouteRef(null)).toBe(false)
    expect(isRouteRef([])).toBe(false)
    expect(isRouteRef("set")).toBe(false)
  })

  it("guards pins by shape", () => {
    expect(PIN_OFF).toEqual({ kind: "off" })
    expect(isPin({ kind: "off" })).toBe(true)
    expect(isPin({ kind: "set", setId: "coding" })).toBe(true)
    expect(isPin({ kind: "set", setId: "auto" })).toBe(false)
    expect(isPin({ kind: "set", setId: 7 })).toBe(false)
    expect(isPin({ kind: "model", model: ref("p", "m") })).toBe(true)
    expect(isPin({ kind: "model", model: ref("p", "m", "high") })).toBe(true)
    expect(isPin({ kind: "model", model: { providerID: "p", id: "m", variant: "" } })).toBe(true)
    expect(isPin({ kind: "model", model: { providerID: "p", id: "m", variant: 7 } })).toBe(false)
    expect(isPin({ kind: "model", model: { providerID: "", id: "m" } })).toBe(false)
    expect(isPin({ kind: "model", model: { providerID: "p", id: "" } })).toBe(false)
    expect(isPin({ kind: "model", model: { providerID: "p" } })).toBe(false)
    expect(isPin({ kind: "model", model: null })).toBe(false)
    expect(isPin({ kind: "model", model: [] })).toBe(false)
    expect(isPin({ kind: "model", model: "p/m" })).toBe(false)
    expect(isPin({ kind: "unknown" })).toBe(false)
    expect(isPin(null)).toBe(false)
    expect(isPin([])).toBe(false)
    expect(isPin("off")).toBe(false)
  })
})

describe("normalizeModelList", () => {
  it("drops empty refs and exact duplicates while keeping order", () => {
    const models = normalizeModelList([
      ref("p", "a"),
      ref("", "x"),
      ref("p", ""),
      ref("p", "a"),
      ref("q", "a"),
      ref("p", "a", "high"),
      ref("p", "a", "high"),
      ref("p", "a"),
    ])
    expect(models).toEqual([ref("p", "a"), ref("q", "a"), ref("p", "a", "high")])
  })
})

describe("resolveRouting precedence (ADP-069)", () => {
  const base = { sets: SETS, defaultSetId: "coding" as string | null }

  it("global model pin wins over everything", () => {
    const globalPin: Pin = { kind: "model", model: ref("p", "pinned", "high") }
    expect(
      resolveRouting({
        ...base,
        globalPin,
        sessionPin: { kind: "set", setId: "coding" },
        agentSelection: { setId: "coding" },
      }),
    ).toEqual({ kind: "pin", model: ref("p", "pinned", "high") })
  })

  it("global set pin routes and ignores session/agent/default", () => {
    expect(
      resolveRouting({
        ...base,
        globalPin: { kind: "set", setId: "coding" },
        sessionPin: { kind: "model", model: ref("p", "m") },
        agentSelection: { setId: "pin-only" },
      }),
    ).toEqual({ kind: "set", id: "coding", source: "global-pin" })
  })

  it("global set pin to a missing set is an explicit broken-pin", () => {
    expect(
      resolveRouting({
        ...base,
        globalPin: { kind: "set", setId: "gone" },
        sessionPin: { kind: "set", setId: "coding" },
      }),
    ).toEqual({ kind: "broken-pin", scope: "global", setId: "gone", reason: "missing" })
  })

  it("global set pin to an empty set is an explicit broken-pin", () => {
    expect(resolveRouting({ ...base, globalPin: { kind: "set", setId: "empty" } })).toEqual({
      kind: "broken-pin",
      scope: "global",
      setId: "empty",
      reason: "empty",
    })
  })

  it("global off falls through to a session model pin", () => {
    expect(
      resolveRouting({
        ...base,
        globalPin: PIN_OFF,
        sessionPin: { kind: "model", model: ref("p", "sm") },
      }),
    ).toEqual({ kind: "pin", model: ref("p", "sm") })
  })

  it("session set pin routes when global is off", () => {
    expect(
      resolveRouting({
        ...base,
        globalPin: PIN_OFF,
        sessionPin: { kind: "set", setId: "pin-only" },
      }),
    ).toEqual({ kind: "set", id: "pin-only", source: "session-pin" })
  })

  it("session set pin missing or empty is an explicit broken-pin with session scope", () => {
    expect(
      resolveRouting({
        ...base,
        globalPin: PIN_OFF,
        sessionPin: { kind: "set", setId: "gone" },
      }),
    ).toEqual({ kind: "broken-pin", scope: "session", setId: "gone", reason: "missing" })
    expect(
      resolveRouting({
        ...base,
        globalPin: PIN_OFF,
        sessionPin: { kind: "set", setId: "empty" },
      }),
    ).toEqual({ kind: "broken-pin", scope: "session", setId: "empty", reason: "empty" })
  })

  it("session off (undefined) falls through to the agent selection", () => {
    expect(
      resolveRouting({
        ...base,
        globalPin: PIN_OFF,
        sessionPin: { kind: "off" },
        agentSelection: { setId: "coding" },
      }),
    ).toEqual({ kind: "set", id: "coding", source: "agent-selection" })
  })

  it("agent selection must exist, be selectable, and be nonempty; otherwise ignored", () => {
    for (const setId of ["gone", "empty", "pin-only"]) {
      expect(
        resolveRouting({
          ...base,
          globalPin: PIN_OFF,
          agentSelection: { setId },
        }),
      ).toEqual({ kind: "set", id: "coding", source: "default" })
    }
  })

  it("no default defers with no-default", () => {
    expect(resolveRouting({ ...base, defaultSetId: null, globalPin: PIN_OFF })).toEqual({
      kind: "defer",
      reason: "no-default",
    })
  })

  it("deleted default defers with default-missing", () => {
    expect(resolveRouting({ ...base, defaultSetId: "gone", globalPin: PIN_OFF })).toEqual({
      kind: "defer",
      reason: "default-missing",
    })
  })

  it("empty default defers with default-empty", () => {
    expect(resolveRouting({ ...base, defaultSetId: "empty", globalPin: PIN_OFF })).toEqual({
      kind: "defer",
      reason: "default-empty",
    })
  })

  it("default set routes with source default", () => {
    expect(resolveRouting({ ...base, globalPin: PIN_OFF })).toEqual({
      kind: "set",
      id: "coding",
      source: "default",
    })
  })

  it("property: explicit model pins always resolve to that exact model", () => {
    const modelArb = fc.record({
      providerID: fc.string({ minLength: 1 }),
      id: fc.string({ minLength: 1 }),
      variant: fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
    })
    const scopeArb = fc.constantFrom<"global" | "session">("global", "session")
    fc.assert(
      fc.property(modelArb, scopeArb, (model, scope) => {
        const pin: Pin = { kind: "model", model }
        const decision = resolveRouting({
          sets: SETS,
          defaultSetId: "coding",
          globalPin: scope === "global" ? pin : PIN_OFF,
          ...(scope === "session" ? { sessionPin: pin } : {}),
        })
        expect(decision).toEqual({ kind: "pin", model })
      }),
      { numRuns: 100 },
    )
  })

  it("property: a broken set pin never falls through to lower precedence levels", () => {
    const brokenIdArb = fc.constantFrom("gone", "empty")
    fc.assert(
      fc.property(
        brokenIdArb,
        fc.constantFrom<"global" | "session">("global", "session"),
        (setId, scope) => {
          const pin: Pin = { kind: "set", setId }
          const decision: RoutingDecision = resolveRouting({
            sets: SETS,
            defaultSetId: "coding",
            globalPin: scope === "global" ? pin : PIN_OFF,
            ...(scope === "session"
              ? { sessionPin: pin, agentSelection: { setId: "coding" } }
              : { agentSelection: { setId: "coding" } }),
          })
          expect(decision.kind).toBe("broken-pin")
          if (decision.kind === "broken-pin") {
            expect(decision.scope).toBe(scope)
            expect(decision.setId).toBe(setId)
          }
        },
      ),
      { numRuns: 100 },
    )
  })
})
