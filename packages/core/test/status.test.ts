// covers: ["ADP-030", "ADP-036", "ADP-069", "ADP-070", "ADP-071", "ADP-073"]
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import { buildStatus } from "../src/status.js"
import type { ResourceRecord } from "../src/health/resource-health/types.js"
import { resourceKeyID } from "../src/health/resource-health/index.js"
import type { CapacityReading } from "../src/health/capacity/types.js"
import { schedulerHealthKey } from "../src/routing/scheduler/index.js"
import type { Settings } from "../src/state/settings/index.js"
import { defaultSettings } from "../src/state/settings/index.js"
import type { ModelRef } from "../src/routing/work-unit/types.js"
import type { RouteRef } from "../src/routing/set-policy/types.js"

function ref(providerID: string, id: string, variant?: string): ModelRef {
  return variant === undefined ? { providerID, id } : { providerID, id, variant }
}

function record(
  key: { providerID: string; modelID: string; variantID?: string },
  overrides: Partial<ResourceRecord> = {},
): ResourceRecord {
  return {
    key,
    health: "degraded",
    breaker: { state: "closed", failures: 0, openCount: 0 },
    updatedAt: 10,
    ...overrides,
  }
}

function reading(overrides: Partial<CapacityReading> = {}): CapacityReading {
  return { confidence: "high", observedAt: 5, ...overrides }
}

const SET: RouteRef = { kind: "set", id: "coding" }

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    version: 3,
    mode: "observe",
    sets: [
      {
        id: "coding",
        label: "Coding",
        description: "Day to day",
        models: [ref("prov", "a")],
        agentSelectable: true,
      },
    ],
    retiredSetIds: [],
    defaultSetId: "coding",
    pin: { kind: "off" },
    inviteDismissed: true,
    ...overrides,
  }
}

describe("buildStatus", () => {
  it("defaults missing records to healthy/closed/unwindowed and lists every set", () => {
    const snapshot = buildStatus({
      settings: settings(),
      health: [],
      capacity: {},
      parked: 0,
      waiting: [],
      held: [],
      requestedRoutes: [],
      receipts: 0,
    })
    expect(snapshot).toEqual({
      mode: "observe",
      pin: { kind: "off" },
      defaultSetId: "coding",
      sets: [
        {
          id: "coding",
          label: "Coding",
          description: "Day to day",
          exists: true,
          isDefault: true,
          agentSelectable: true,
          resources: [
            {
              ref: ref("prov", "a"),
              health: "healthy",
              breaker: "closed",
              windowed: false,
              windowUntil: null,
              usedPercent: null,
              resetAt: null,
            },
          ],
        },
      ],
      parked: 0,
      waiting: [],
      held: [],
      receipts: 0,
    })
  })

  it("includes empty and pin-only sets; default marker follows defaultSetId", () => {
    const snapshot = buildStatus({
      settings: settings({
        sets: [
          {
            id: "empty",
            label: "Empty",
            description: "",
            models: [],
            agentSelectable: true,
          },
          {
            id: "pin",
            label: "Pin",
            description: "secret",
            models: [ref("p", "m")],
            agentSelectable: false,
          },
        ],
        defaultSetId: "empty",
      }),
      health: [],
      capacity: {},
      parked: 0,
      waiting: [],
      held: [],
      requestedRoutes: [],
      receipts: 0,
    })
    expect(snapshot.sets.map((set) => [set.id, set.isDefault, set.agentSelectable])).toEqual([
      ["empty", true, true],
      ["pin", false, false],
    ])
    expect(snapshot.sets[0]?.resources).toEqual([])
  })

  it("maps health, breaker, and window state by scheduler key", () => {
    const snapshot = buildStatus({
      settings: settings({
        sets: [
          {
            id: "coding",
            label: "Coding",
            description: "",
            models: [ref("prov", "a"), ref("prov", "b", "high")],
            agentSelectable: true,
          },
        ],
      }),
      health: [
        record(
          { providerID: "prov", modelID: "a" },
          { health: "rate_limited", window: { kind: "rate-limit", until: 99 } },
        ),
        record(
          { providerID: "prov", modelID: "b", variantID: "high" },
          {
            health: "healthy",
            breaker: { state: "open", failures: 5, openCount: 1, reopenAt: 50 },
          },
        ),
      ],
      capacity: {},
      parked: 2,
      waiting: [],
      held: [],
      requestedRoutes: [],
      receipts: 7,
    })
    const [a, b] = snapshot.sets[0]?.resources ?? []
    expect(a).toEqual({
      ref: ref("prov", "a"),
      health: "rate_limited",
      breaker: "closed",
      windowed: true,
      windowUntil: 99,
      usedPercent: null,
      resetAt: null,
    })
    expect(b).toEqual({
      ref: ref("prov", "b", "high"),
      health: "healthy",
      breaker: "open",
      windowed: false,
      windowUntil: null,
      usedPercent: null,
      resetAt: null,
    })
    expect(snapshot.parked).toBe(2)
    expect(snapshot.receipts).toBe(7)
  })

  it("keys records with the same canonical key the scheduler uses", () => {
    const snapshot = buildStatus({
      settings: settings({
        sets: [
          {
            id: "coding",
            label: "Coding",
            description: "",
            models: [ref("p", "m", "v")],
            agentSelectable: true,
          },
        ],
      }),
      health: [record({ providerID: "p", modelID: "m", variantID: "v" })],
      capacity: {},
      parked: 0,
      waiting: [],
      held: [],
      requestedRoutes: [],
      receipts: 0,
    })
    expect(snapshot.sets[0]?.resources[0]?.health).toBe("degraded")
  })

  it("prefers the last record for a duplicated key", () => {
    const snapshot = buildStatus({
      settings: settings(),
      health: [
        record({ providerID: "prov", modelID: "a" }, { health: "degraded" }),
        record({ providerID: "prov", modelID: "a" }, { health: "unavailable" }),
      ],
      capacity: {},
      parked: 0,
      waiting: [],
      held: [],
      requestedRoutes: [],
      receipts: 0,
    })
    expect(snapshot.sets[0]?.resources[0]?.health).toBe("unavailable")
  })

  it("maps capacity readings into usedPercent and resetAt", () => {
    const snapshot = buildStatus({
      settings: settings({
        sets: [
          {
            id: "coding",
            label: "Coding",
            description: "",
            models: [ref("prov", "a"), ref("prov", "b"), ref("prov", "c"), ref("prov", "d")],
            agentSelectable: true,
          },
        ],
      }),
      health: [],
      capacity: {
        [schedulerHealthKey(ref("prov", "a"))]: reading({ usedRatio: 0.724, resetAt: 1234 }),
        [schedulerHealthKey(ref("prov", "b"))]: reading({ remainingRatio: 0.25 }),
        [schedulerHealthKey(ref("prov", "c"))]: reading({}),
        [schedulerHealthKey(ref("prov", "d"))]: null,
      },
      parked: 0,
      waiting: [],
      held: [],
      requestedRoutes: [],
      receipts: 0,
    })
    const [a, b, c, d] = snapshot.sets[0]?.resources ?? []
    expect(a?.usedPercent).toBe(72)
    expect(a?.resetAt).toBe(1234)
    expect(b?.usedPercent).toBe(75)
    expect(b?.resetAt).toBeNull()
    expect(c?.usedPercent).toBeNull()
    expect(c?.resetAt).toBeNull()
    expect(d?.usedPercent).toBeNull()
    expect(d?.resetAt).toBeNull()
  })

  it("injects missing sets from waiting, held, and requested routes once each", () => {
    const waiting = [
      { sessionID: "ses_1", route: { kind: "set" as const, id: "deleted" }, resumeAt: 50 },
    ]
    const held = [{ sessionID: "ses_2", route: { kind: "set" as const, id: "held" } }]
    const snapshot = buildStatus({
      settings: defaultSettings(),
      health: [],
      capacity: {},
      parked: 1,
      waiting,
      held,
      requestedRoutes: [SET, { kind: "set", id: "deleted" }, { kind: "set", id: "held" }],
      receipts: 0,
    })
    expect(snapshot.sets.map((set) => set.id)).toEqual([
      "quick",
      "standard",
      "advanced",
      "deleted",
      "held",
      "coding",
    ])
    const deleted = snapshot.sets.find((set) => set.id === "deleted")
    expect(deleted).toEqual({
      id: "deleted",
      label: "deleted",
      description: "",
      exists: false,
      isDefault: false,
      agentSelectable: false,
      resources: [],
    })
    expect(snapshot.waiting).toEqual(waiting)
    expect(snapshot.held).toEqual(held)
  })

  it("does not duplicate a referenced set that is still configured", () => {
    const snapshot = buildStatus({
      settings: settings(),
      health: [],
      capacity: {},
      parked: 1,
      waiting: [{ sessionID: "ses_1", route: SET, resumeAt: 50 }],
      held: [],
      requestedRoutes: [SET],
      receipts: 0,
    })
    expect(snapshot.sets.map((set) => set.id)).toEqual(["coding"])
  })

  it("property: preserves shape and scheduler keys over arbitrary inputs", () => {
    const healthArb = fc.array(
      fc.record({
        providerID: fc.string({ minLength: 1, maxLength: 5 }),
        modelID: fc.string({ minLength: 1, maxLength: 5 }),
        variantID: fc.option(fc.string({ minLength: 1, maxLength: 5 }), { nil: undefined }),
        health: fc.constantFrom(
          "healthy",
          "degraded",
          "rate_limited",
          "quota_exhausted",
          "unavailable",
          "draining",
        ),
        breaker: fc.constantFrom("closed", "open", "half_open"),
      }) as fc.Arbitrary<{
        providerID: string
        modelID: string
        variantID?: string
        health: ResourceRecord["health"]
        breaker: ResourceRecord["breaker"]["state"]
      }>,
      { maxLength: 5 },
    )
    const refArb = fc.record({
      providerID: fc.string({ minLength: 1, maxLength: 5 }),
      id: fc.string({ minLength: 1, maxLength: 5 }),
      variant: fc.option(fc.string({ minLength: 1, maxLength: 5 }), { nil: undefined }),
    }) as fc.Arbitrary<ModelRef>
    fc.assert(
      fc.property(fc.array(refArb, { maxLength: 5 }), healthArb, (refs, records) => {
        const s = settings({
          sets: [
            {
              id: "standard",
              label: "Standard",
              description: "",
              models: refs,
              agentSelectable: true,
            },
          ],
          defaultSetId: "standard",
        })
        const health = records.map((r) =>
          record(
            {
              providerID: r.providerID,
              modelID: r.modelID,
              ...(r.variantID === undefined ? {} : { variantID: r.variantID }),
            },
            { health: r.health, breaker: { state: r.breaker, failures: 0, openCount: 0 } },
          ),
        )
        const snapshot = buildStatus({
          settings: s,
          health,
          capacity: {},
          parked: 1,
          waiting: [],
          held: [],
          requestedRoutes: [],
          receipts: 2,
        })
        expect(snapshot.sets[0]?.resources).toHaveLength(refs.length)
        for (const entry of snapshot.sets[0]?.resources ?? []) {
          expect(typeof entry.health).toBe("string")
          expect(typeof entry.windowed).toBe("boolean")
          expect(
            resourceKeyID({
              providerID: entry.ref.providerID,
              modelID: entry.ref.id,
              variantID: entry.ref.variant,
            }),
          ).toBe(schedulerHealthKey(entry.ref))
        }
      }),
      { numRuns: 100 },
    )
  })
})
