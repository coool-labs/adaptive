// covers: ["ADP-033", "ADP-069", "ADP-070"]
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import {
  clockTime,
  compactStatus,
  healthEntries,
  stateCell,
  statusTable,
  STATUS_EMPTY_MESSAGE,
} from "../../src/flow/status.js"
import type { ResourceStatus, SetStatus, StatusSnapshot } from "../../src/status.js"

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

function setStatus(overrides: Partial<SetStatus> = {}): SetStatus {
  return {
    id: "standard",
    label: "Standard",
    description: "",
    exists: true,
    isDefault: true,
    agentSelectable: true,
    resources: [],
    ...overrides,
  }
}

function snapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    mode: "observe",
    pin: { kind: "off" },
    defaultSetId: "standard",
    sets: [],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
    ...overrides,
  }
}

describe("healthEntries", () => {
  it("flattens configured resources in set order with set routes and labels", () => {
    const s = snapshot({
      sets: [
        setStatus({
          id: "quick",
          label: "Quick",
          resources: [entry({ ref: { providerID: "p", id: "q" } })],
        }),
        setStatus({
          id: "standard",
          label: "Standard",
          resources: [
            entry({ ref: { providerID: "p", id: "s" } }),
            entry({ ref: { providerID: "p", id: "s2" } }),
          ],
        }),
      ],
    })
    expect(healthEntries(s).map((e) => [e.route, e.label, e.status.ref.id])).toEqual([
      [{ kind: "set", id: "quick" }, "Quick", "q"],
      [{ kind: "set", id: "standard" }, "Standard", "s"],
      [{ kind: "set", id: "standard" }, "Standard", "s2"],
    ])
  })

  it("marks deleted sets as missing while skipping their (empty) resources", () => {
    const s = snapshot({
      sets: [
        setStatus({ id: "gone", label: "gone", exists: false, resources: [] }),
        setStatus({
          id: "live",
          label: "Live",
          resources: [entry({ ref: { providerID: "p", id: "o1" } })],
        }),
      ],
    })
    expect(healthEntries(s).map((e) => [e.route, e.label])).toEqual([
      [{ kind: "set", id: "live" }, "Live"],
    ])
    expect(
      healthEntries(
        snapshot({
          sets: [
            setStatus({
              id: "gone",
              label: "gone",
              exists: false,
              resources: [entry()],
            }),
          ],
        }),
      )[0]?.label,
    ).toBe("gone (missing)")
  })
})

describe("stateCell and clocks", () => {
  it("renders the window deadline as a local wall-clock time", () => {
    const at = new Date(2026, 0, 1, 18, 42).getTime()
    expect(clockTime(at)).toBe("2026-01-01 18:42")
  })

  it("renders window, capacity, breaker and pin markers in STATE", () => {
    const at = new Date(2026, 0, 1, 18, 42).getTime()
    const pin = { kind: "model" as const, model: { providerID: "prov", id: "m1" } }
    expect(stateCell(entry(), { kind: "off" })).toBe("-")
    expect(
      stateCell(entry({ health: "rate_limited", windowed: true, windowUntil: at }), {
        kind: "off",
      }),
    ).toBe("windowed until 2026-01-01 18:42")
    expect(stateCell(entry({ windowed: true, windowUntil: null }), { kind: "off" })).toBe(
      "windowed (deadline unknown)",
    )
    expect(stateCell(entry({ usedPercent: 72, resetAt: at }), { kind: "off" })).toBe(
      "used 72%, resets 2026-01-01 18:42",
    )
    expect(stateCell(entry({ usedPercent: 100 }), { kind: "off" })).toBe("used 100%")
    expect(stateCell(entry({ breaker: "open" }), { kind: "off" })).toBe("breaker open")
    expect(stateCell(entry({ breaker: "half_open" }), { kind: "off" })).toBe("probing")
    expect(stateCell(entry(), pin)).toBe("(pinned)")
    expect(stateCell(entry(), { kind: "set", setId: "standard" })).toBe("-")
    expect(stateCell(entry({ ref: { providerID: "prov", id: "m2" } }), pin)).toBe("-")
  })
})

describe("statusTable", () => {
  it("aligns every row into columns with a header row", () => {
    const at = new Date(2026, 0, 1, 18, 42).getTime()
    const lines = statusTable(
      snapshot({
        pin: { kind: "model", model: { providerID: "prov", id: "m2" } },
        sets: [
          setStatus({
            id: "quick",
            label: "Quick",
            resources: [
              entry({ ref: { providerID: "prov", id: "m2" } }),
              entry({
                ref: { providerID: "prov", id: "m1" },
                health: "rate_limited",
                windowed: true,
                windowUntil: at,
              }),
            ],
          }),
          setStatus({
            id: "standard",
            label: "Standard",
            resources: [entry({ ref: { providerID: "prov", id: "m0" } })],
          }),
          setStatus({
            id: "advanced",
            label: "Advanced",
            resources: [entry({ ref: { providerID: "prov", id: "m3" }, breaker: "open" })],
          }),
        ],
      }),
    )
    expect(lines[0]).toBe("MODEL    SET       HEALTH        STATE")
    expect(lines[1]).toBe("prov/m2  Quick     healthy       (pinned)")
    expect(lines[2]).toBe("prov/m1  Quick     rate_limited  windowed until 2026-01-01 18:42")
    expect(lines[3]).toBe("prov/m0  Standard  healthy       -")
    expect(lines[4]).toBe("prov/m3  Advanced  healthy       breaker open")
  })

  it("renders only the header when there are no resources", () => {
    const lines = statusTable(
      snapshot({
        sets: [
          setStatus({ id: "empty", label: "Empty", resources: [] }),
          setStatus({ id: "gone", label: "gone", exists: false, resources: [] }),
        ],
      }),
    )
    expect(lines).toHaveLength(1)
    expect(lines[0]).toBe("MODEL  SET  HEALTH  STATE")
  })

  it("distinguishes weekly reset dates even when their clock times match", () => {
    const stateOf = (resetAt: number): string | undefined =>
      statusTable(
        snapshot({
          sets: [
            setStatus({
              id: "quick",
              label: "Quick",
              resources: [entry({ usedPercent: 100, resetAt })],
            }),
          ],
        }),
      )[1]
    const first = stateOf(new Date(2026, 10, 3, 18, 42).getTime())
    const next = stateOf(new Date(2026, 10, 10, 18, 42).getTime())
    expect(first).toContain("2026-11-03 18:42")
    expect(next).toContain("2026-11-10 18:42")
    expect(first).not.toBe(next)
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
      variant: fc.option(fc.stringMatching(/^[a-z0-9]{1,4}$/), { nil: undefined }),
    }) as fc.Arbitrary<{ providerID: string; id: string; variant?: string }>
    const resourceArb = fc.record({
      ref: refArb,
      health: healthArb,
      breaker: breakerArb,
      windowed: fc.boolean(),
      windowUntil: fc.option(fc.nat(1_000_000), { nil: null }),
      usedPercent: fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
      resetAt: fc.option(fc.nat(1_000_000), { nil: null }),
    })
    const setArb = fc.record({
      id: fc.stringMatching(/^[a-z0-9]{1,4}$/),
      label: fc.stringMatching(/^[a-z0-9]{1,6}$/),
      resources: fc.array(resourceArb, { maxLength: 4 }),
    })
    fc.assert(
      fc.property(
        fc.constantFrom<"off" | "observe" | "active">("off", "observe", "active"),
        fc.array(setArb, { maxLength: 3 }),
        (mode, sets) => {
          const s = snapshot({
            mode,
            sets: sets.map((set) => setStatus({ ...set, exists: true })),
          })
          const lines = statusTable(s)
          const count = sets.reduce((sum, set) => sum + set.resources.length, 0)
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
          sets: [
            setStatus({
              id: "quick",
              label: "Quick",
              resources: [
                entry({
                  health: "rate_limited",
                  windowed: true,
                  windowUntil: null,
                  usedPercent: 72,
                }),
                entry({ ref: { providerID: "prov", id: "m2" } }),
              ],
            }),
          ],
        }),
      ),
    ).toEqual([
      "prov/m1",
      "Quick · rate_limited",
      "  windowed (deadline unknown)",
      "  used 72%",
      "",
      "prov/m2",
      "Quick · healthy",
      "  -",
      "",
    ])
  })

  it("includes deleted-set rows under their missing label", () => {
    const lines = compactStatus(
      snapshot({
        sets: [
          setStatus({
            id: "opus",
            label: "Opus only",
            exists: false,
            resources: [entry({ ref: { providerID: "prov", id: "o1" }, breaker: "open" })],
          }),
        ],
      }),
    )
    expect(lines).toEqual(["prov/o1", "opus (missing) · healthy", "  breaker open", ""])
  })
})
