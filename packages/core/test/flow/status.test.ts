// covers: ["ADP-033", "ADP-066"]
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import {
  clockTime,
  compactStatus,
  healthEntries,
  statusTable,
  STATUS_EMPTY_MESSAGE,
} from "../../src/flow/status.js"
import type { ResourceStatus, StatusSnapshot } from "../../src/status.js"

function entry(overrides: Partial<ResourceStatus> = {}): ResourceStatus {
  return {
    ref: { providerID: "prov", id: "m1" },
    health: "healthy",
    breaker: "closed",
    windowed: false,
    windowUntil: null,
    usedPercent: null,
    resetAt: null,
    ...overrides,
  }
}

function snapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    mode: "observe",
    pin: null,
    tiers: { quick: [], standard: [], advanced: [] },
    sets: [],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
    ...overrides,
  }
}

describe("status table", () => {
  it("distinguishes weekly reset dates even when their clock times match", () => {
    const stateOf = (resetAt: number): string | undefined =>
      statusTable(
        snapshot({
          tiers: { quick: [entry({ usedPercent: 100, resetAt })], standard: [], advanced: [] },
        }),
      )[1]
    const first = stateOf(new Date(2026, 10, 3, 18, 42).getTime())
    const next = stateOf(new Date(2026, 10, 10, 18, 42).getTime())
    expect(first).toContain("2026-11-03 18:42")
    expect(next).toContain("2026-11-10 18:42")
    expect(first).not.toBe(next)
  })

  it("flattens configured resources in tier order", () => {
    const s = snapshot({
      tiers: {
        quick: [entry({ ref: { providerID: "p", id: "q" } })],
        standard: [
          entry({ ref: { providerID: "p", id: "s" } }),
          entry({ ref: { providerID: "p", id: "s2" } }),
        ],
        advanced: [],
      },
    })
    expect(healthEntries(s).map((e) => [e.route, e.label, e.status.ref.id])).toEqual([
      [{ kind: "tier", tier: "quick" }, "quick", "q"],
      [{ kind: "tier", tier: "standard" }, "standard", "s"],
      [{ kind: "tier", tier: "standard" }, "standard", "s2"],
    ])
  })

  it("lists manual-set resources after the tiers, labelled by the set", () => {
    const s = snapshot({
      tiers: { quick: [entry({ ref: { providerID: "p", id: "q" } })], standard: [], advanced: [] },
      sets: [
        {
          id: "opus",
          label: "Opus only",
          resources: [entry({ ref: { providerID: "p", id: "o1" } })],
          exists: true,
        },
        {
          id: "gone",
          label: "gone",
          resources: [],
          exists: false,
        },
      ],
    })
    expect(healthEntries(s).map((e) => [e.route, e.label])).toEqual([
      [{ kind: "tier", tier: "quick" }, "quick"],
      [{ kind: "set", id: "opus" }, "Opus only"],
    ])
  })

  it("renders the window deadline as a local wall-clock time", () => {
    // Built from local components so the assertion holds in any timezone.
    const at = new Date(2026, 0, 1, 18, 42).getTime()
    expect(clockTime(at)).toBe("2026-01-01 18:42")
  })

  it("aligns every row into columns with a header row, tier then priority order", () => {
    const at = new Date(2026, 0, 1, 18, 42).getTime()
    const lines = statusTable(
      snapshot({
        pin: { providerID: "prov", id: "m2" },
        tiers: {
          quick: [entry({ ref: { providerID: "prov", id: "m2" } })],
          standard: [
            entry({
              ref: { providerID: "prov", id: "m1" },
              health: "rate_limited",
              windowed: true,
              windowUntil: at,
            }),
            entry({ ref: { providerID: "prov", id: "m0" } }),
          ],
          advanced: [
            entry({
              ref: { providerID: "prov", id: "m3" },
              breaker: "open",
            }),
          ],
        },
      }),
    )
    expect(lines[0]).toBe("MODEL    ROUTE     HEALTH        STATE")
    expect(lines[1]).toBe("prov/m2  quick     healthy       (pinned)")
    expect(lines[2]).toBe("prov/m1  standard  rate_limited  windowed until 2026-01-01 18:42")
    expect(lines[3]).toBe("prov/m0  standard  healthy       -")
    expect(lines[4]).toBe("prov/m3  advanced  healthy       breaker open")
  })

  it("renders set routes in the ROUTE column under the set label", () => {
    const lines = statusTable(
      snapshot({
        tiers: { quick: [], standard: [], advanced: [] },
        sets: [
          {
            id: "opus",
            label: "Opus only",
            resources: [entry({ ref: { providerID: "prov", id: "o1" } })],
            exists: true,
          },
          {
            id: "gone",
            label: "gone",
            resources: [entry({ ref: { providerID: "prov", id: "g1" } })],
            exists: false,
          },
        ],
      }),
    )
    expect(lines[0]).toBe("MODEL    ROUTE      HEALTH   STATE")
    expect(lines[1]).toBe("prov/o1  Opus only  healthy  -")
    // A deleted set keeps its id as the route label: the reference is visible.
    expect(lines[2]).toBe("prov/g1  gone       healthy  -")
  })

  it("pads columns to the widest cell and right-trims the last column", () => {
    const lines = statusTable(snapshot({ tiers: { quick: [entry()], standard: [], advanced: [] } }))
    expect(lines[0]).toBe("MODEL    ROUTE  HEALTH   STATE")
    expect(lines[1]).toBe("prov/m1  quick  healthy  -")
  })

  it("renders capacity usage and its reset time in STATE", () => {
    const at = new Date(2026, 0, 1, 18, 42).getTime()
    const lines = statusTable(
      snapshot({
        tiers: {
          quick: [
            entry({ usedPercent: 72, resetAt: at }),
            entry({ usedPercent: 100 }),
            entry({ usedPercent: 0, resetAt: at }),
          ],
          standard: [],
          advanced: [],
        },
      }),
    )
    expect(lines[1]).toContain("used 72%, resets 2026-01-01 18:42")
    expect(lines[2]).toContain("used 100%")
    expect(lines[3]).toContain("used 0%, resets 2026-01-01 18:42")
    // No reading → no capacity text at all.
    expect(lines[0]).not.toContain("used")
  })

  it("marks an unknown window deadline and a probing breaker in STATE", () => {
    const lines = statusTable(
      snapshot({
        tiers: {
          quick: [
            entry({ health: "rate_limited", windowed: true, windowUntil: null }),
            entry({ breaker: "half_open" }),
          ],
          standard: [],
          advanced: [],
        },
      }),
    )
    expect(lines[1]).toContain("windowed (deadline unknown)")
    expect(lines[2]).toContain("probing")
  })

  it("never throws over arbitrary snapshots (property)", () => {
    const healthArb = fc.constantFrom(
      "healthy",
      "draining",
      "degraded",
      "rate_limited",
      "quota_exhausted",
      "unavailable",
    )
    const breakerArb = fc.constantFrom("closed", "open", "half_open")
    const refArb = fc.record({
      providerID: fc.stringMatching(/^[a-z0-9]{1,4}$/),
      id: fc.stringMatching(/^[a-z0-9]{1,4}$/),
      variant: fc.option(fc.stringMatching(/^[a-z0-9]{1,4}$/), { nil: null }),
    }) as fc.Arbitrary<{ providerID: string; id: string; variant?: string }>
    const tierArb = fc.array(
      fc.record({
        ref: refArb,
        health: healthArb,
        breaker: breakerArb,
        windowed: fc.boolean(),
        windowUntil: fc.option(fc.nat(1_000_000), { nil: null }),
        usedPercent: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
        resetAt: fc.option(fc.nat(1_000_000), { nil: null }),
      }),
      { maxLength: 4 },
    )
    fc.assert(
      fc.property(
        fc.constantFrom<"off" | "observe" | "active">("off", "observe", "active"),
        fc.option(refArb, { nil: null }),
        tierArb,
        tierArb,
        tierArb,
        (mode, pin, quick, standard, advanced) => {
          const s = snapshot({ mode, pin, tiers: { quick, standard, advanced } })
          const lines = statusTable(s)
          const count = quick.length + standard.length + advanced.length
          // One table row per configured resource plus the header row; every
          // row has exactly four columns.
          expect(lines).toHaveLength(count + 1)
          for (const line of lines) {
            expect(line.split(/ {2,}/)).toHaveLength(4)
          }
          expect(STATUS_EMPTY_MESSAGE.length).toBeGreaterThan(0)
        },
      ),
      { numRuns: 100 },
    )
  })
})

describe("compactStatus", () => {
  it("keeps health and every state line visible for narrow hosts", () => {
    expect(
      compactStatus(
        snapshot({
          tiers: {
            quick: [
              entry({ health: "rate_limited", windowed: true, windowUntil: null, usedPercent: 72 }),
              entry({ ref: { providerID: "prov", id: "m2" } }),
            ],
            standard: [],
            advanced: [],
          },
        }),
      ),
    ).toEqual([
      "prov/m1",
      "quick · rate_limited",
      "  windowed (deadline unknown)",
      "  used 72%",
      "",
      "prov/m2",
      "quick · healthy",
      "  -",
      "",
    ])
  })

  it("includes manual-set rows under their label", () => {
    const lines = compactStatus(
      snapshot({
        sets: [
          {
            id: "opus",
            label: "Opus only",
            resources: [entry({ ref: { providerID: "prov", id: "o1" }, breaker: "open" })],
            exists: true,
          },
        ],
      }),
    )
    expect(lines).toEqual(["prov/o1", "Opus only · healthy", "  breaker open", ""])
  })
})
