/**
 * Parked-work resume selection (ADP-024, ADP-066): at a safe boundary the
 * parked list is partitioned into fresh routing attempts (oldest parked
 * first), holds (route no longer configured — tier or manual set), and drops
 * (session gone, attempt budget spent). Includes a store integration:
 * select → resume pops the record for clean continuation. A deleted manual
 * set holds its work like an unconfigured tier; it is never dropped.
 */
// covers: ["ADP-022", "ADP-024", "ADP-066"]
import fc from "fast-check"
import { describe, expect, it } from "vitest"

import { MAX_PARKED_ATTEMPTS, selectResumable } from "../../../src/execution/parking/plan.js"
import { DEFAULT_HEALTH_CONFIG } from "../../../src/health/resource-health/types.js"
import type { ResumeContext } from "../../../src/execution/parking/plan.js"
import type { RouteRef } from "../../../src/routing/tier-policy/types.js"
import { ParkedWorkStore } from "../../../src/state/parked-work/store.js"
import type {
  ParkedPayload,
  ParkedRecord,
  ParkedStorage,
} from "../../../src/state/parked-work/types.js"

class FakeParkedStorage implements ParkedStorage {
  #raw: ParkedPayload | undefined = undefined
  constructor(raw?: ParkedPayload) {
    this.#raw = raw
  }
  read(): Promise<unknown> {
    return Promise.resolve(this.#raw)
  }
  write(payload: ParkedPayload): Promise<void> {
    this.#raw = payload
    return Promise.resolve()
  }
}

const TIER_ROUTE: RouteRef = { kind: "tier", tier: "standard" }

function record(id: string, parkedAt: number, overrides: Partial<ParkedRecord> = {}): ParkedRecord {
  return {
    id,
    sessionID: id.split("#")[0] ?? id,
    route: TIER_ROUTE,
    reason: "all-blocked",
    parkedAt,
    ...overrides,
  }
}

function routeKeyOf(route: RouteRef): string {
  return route.kind === "tier" ? `tier:${route.tier}` : `set:${route.id}`
}

function allAlive(): ResumeContext {
  return { routeConfigured: () => true, sessionAlive: () => true }
}

describe("selectResumable", () => {
  it("returns an empty plan for no parked work", () => {
    expect(selectResumable([], allAlive())).toEqual({ attempt: [], hold: [], drop: [] })
  })

  it("attempts records whose route is configured and session is alive", () => {
    const records = [record("s#1", 10)]
    const plan = selectResumable(records, allAlive())
    expect(plan.attempt).toEqual(records)
    expect(plan.hold).toEqual([])
    expect(plan.drop).toEqual([])
  })

  it("orders attempts oldest parked first", () => {
    const records = [record("s#3", 30), record("s#1", 10), record("s#2", 20)]
    const plan = selectResumable(records, allAlive())
    expect(plan.attempt.map((r) => r.id)).toEqual(["s#1", "s#2", "s#3"])
  })

  it("keeps insertion order for equal parkedAt", () => {
    const records = [record("a#1", 10), record("a#2", 10), record("a#3", 10)]
    const plan = selectResumable(records, allAlive())
    expect(plan.attempt.map((r) => r.id)).toEqual(["a#1", "a#2", "a#3"])
  })

  it("holds records whose tier is no longer configured", () => {
    const records = [
      record("s#1", 10, { route: { kind: "tier", tier: "advanced" } }),
      record("s#2", 20),
    ]
    const plan = selectResumable(records, {
      routeConfigured: (route) => route.kind !== "tier" || route.tier !== "advanced",
      sessionAlive: () => true,
    })
    expect(plan.attempt.map((r) => r.id)).toEqual(["s#2"])
    expect(plan.hold.map((r) => r.id)).toEqual(["s#1"])
    expect(plan.drop).toEqual([])
  })

  it("holds records whose manual set was deleted, never drops them", () => {
    const deleted = record("gone-set#1", 10, { route: { kind: "set", id: "retired" } })
    const kept = record("live-set#1", 20, { route: { kind: "set", id: "review-depth" } })
    const plan = selectResumable([deleted, kept], {
      routeConfigured: (route) => route.kind === "tier" || route.id === "review-depth",
      sessionAlive: () => true,
    })
    expect(plan.hold.map((r) => r.id)).toEqual(["gone-set#1"])
    expect(plan.attempt.map((r) => r.id)).toEqual(["live-set#1"])
    expect(plan.drop).toEqual([])
  })

  it("attempts a configured manual set like any other route", () => {
    const records = [record("set#1", 10, { route: { kind: "set", id: "review-depth" } })]
    const plan = selectResumable(records, allAlive())
    expect(plan.attempt).toEqual(records)
    expect(plan.hold).toEqual([])
    expect(plan.drop).toEqual([])
  })

  it("drops records whose resume attempts reached the budget (E4 regression: the resume loop is bounded)", () => {
    // A persistently failing rePark used to refresh parkedAt (eviction-immune)
    // and retry forever at every idle boundary. Records at the attempt budget
    // must now be dropped, not retried.
    const exhausted = record("s#1", 10, { attempts: MAX_PARKED_ATTEMPTS })
    const fresh = record("s#2", 20, { attempts: MAX_PARKED_ATTEMPTS - 1 })
    const plan = selectResumable([exhausted, fresh], allAlive())
    expect(plan.attempt.map((r) => r.id)).toEqual(["s#2"])
    expect(plan.drop.map((r) => r.id)).toEqual(["s#1"])
  })

  it("applies the same attempt budget to a set-routed record", () => {
    const exhausted = record("set#1", 10, {
      route: { kind: "set", id: "review-depth" },
      attempts: MAX_PARKED_ATTEMPTS,
    })
    const fresh = record("set#2", 20, {
      route: { kind: "set", id: "review-depth" },
      attempts: MAX_PARKED_ATTEMPTS - 1,
    })
    const plan = selectResumable([exhausted, fresh], allAlive())
    expect(plan.attempt.map((r) => r.id)).toEqual(["set#2"])
    expect(plan.drop.map((r) => r.id)).toEqual(["set#1"])
  })

  it("holds a deleted set's record even when earlier probes spent the attempt budget", () => {
    const exhausted = record("gone#1", 10, {
      route: { kind: "set", id: "retired" },
      attempts: MAX_PARKED_ATTEMPTS,
    })
    const plan = selectResumable([exhausted], {
      routeConfigured: () => false,
      sessionAlive: () => true,
    })
    expect(plan.hold.map((r) => r.id)).toEqual(["gone#1"])
    expect(plan.drop).toEqual([])
  })

  it("the budget outlasts a full day of probes on the default quota window", () => {
    // Regression (user-reported): five probes at the 15-minute quota window
    // gave up after ~75 minutes, hours before a session limit reset.
    const probeSpanMs = MAX_PARKED_ATTEMPTS * DEFAULT_HEALTH_CONFIG.defaultQuotaWindowMs
    expect(probeSpanMs).toBeGreaterThanOrEqual(24 * 60 * 60_000)
  })

  it("drops records whose session is gone", () => {
    const records = [record("gone#1", 10), record("alive#1", 20)]
    const plan = selectResumable(records, {
      routeConfigured: () => true,
      sessionAlive: (sessionID) => sessionID === "alive",
    })
    expect(plan.attempt.map((r) => r.id)).toEqual(["alive#1"])
    expect(plan.drop.map((r) => r.id)).toEqual(["gone#1"])
    expect(plan.hold).toEqual([])
  })

  it("drop wins over hold for a dead session on an unconfigured route", () => {
    const records = [record("gone#1", 10, { route: { kind: "set", id: "retired" } })]
    const plan = selectResumable(records, {
      routeConfigured: () => false,
      sessionAlive: () => false,
    })
    expect(plan.drop.map((r) => r.id)).toEqual(["gone#1"])
  })

  it("does not mutate the input list", () => {
    const records = [record("s#3", 30), record("s#1", 10)]
    const snapshot = [...records]
    selectResumable(records, allAlive())
    expect(records).toEqual(snapshot)
  })

  it("is deterministic", () => {
    const records = [
      record("s#3", 30),
      record("s#1", 10, { route: { kind: "tier", tier: "quick" } }),
      record("gone#2", 20),
    ]
    const context = {
      routeConfigured: (route: RouteRef) => route.kind !== "tier" || route.tier !== "quick",
      sessionAlive: (s: string) => s !== "gone",
    }
    expect(selectResumable(records, context)).toEqual(selectResumable(records, context))
  })
})

describe("selectResumable + ParkedWorkStore integration", () => {
  it("resumes a record selected at the boundary (store pops it for continuation)", async () => {
    const storage = new FakeParkedStorage()
    const store = new ParkedWorkStore(storage)
    await store.load()
    await store.park(record("s#1", 10))
    await store.park(record("s#2", 20))
    const plan = selectResumable(store.list(), allAlive())
    expect(plan.attempt.map((r) => r.id)).toEqual(["s#1", "s#2"])
    const resumed = await store.resume("s#1")
    expect(resumed?.id).toBe("s#1")
    expect(store.list().map((r) => r.id)).toEqual(["s#2"])
    expect(store.count()).toBe(1)
  })

  it("round-trips a manual-set record through park, select and resume", async () => {
    const storage = new FakeParkedStorage()
    const store = new ParkedWorkStore(storage)
    await store.load()
    const setRecord = record("s#1", 10, { route: { kind: "set", id: "review-depth" } })
    await store.park(setRecord)
    const plan = selectResumable(store.list(), {
      routeConfigured: (route) => route.kind === "set" && route.id === "review-depth",
      sessionAlive: () => true,
    })
    expect(plan.attempt.map((r) => r.id)).toEqual(["s#1"])
    const resumed = await store.resume("s#1")
    expect(resumed?.route).toEqual({ kind: "set", id: "review-depth" })
    expect(store.count()).toBe(0)
  })

  it("leaves the store untouched when routing would re-park the attempt", async () => {
    const storage = new FakeParkedStorage()
    const store = new ParkedWorkStore(storage)
    await store.load()
    await store.park(record("s#1", 10))
    const plan = selectResumable(store.list(), allAlive())
    expect(plan.attempt).toHaveLength(1)
    expect(store.count()).toBe(1)
  })
})

describe("selectResumable properties", () => {
  const routeArb: fc.Arbitrary<RouteRef> = fc.oneof(
    fc
      .constantFrom("quick", "standard", "advanced")
      .map((tier): RouteRef => ({ kind: "tier", tier })),
    fc.constantFrom("fast-draft", "review-depth").map((id): RouteRef => ({ kind: "set", id })),
  )

  const recordArb = fc.record({
    id: fc.string({ minLength: 1, maxLength: 8 }).chain((s) => fc.constant(`${s}#1`)),
    sessionID: fc.string({ minLength: 1, maxLength: 8 }),
    route: routeArb,
    reason: fc.constantFrom(
      "all-blocked",
      "no-candidates",
      "no-compatible-resource",
      "pin-blocked",
    ),
    parkedAt: fc.integer({ min: 0, max: 1_000_000 }),
  }) as fc.Arbitrary<ParkedRecord>

  const contextArb = fc
    .record({
      deadSessions: fc.uniqueArray(fc.string({ minLength: 1, maxLength: 8 }), { maxLength: 5 }),
      unconfiguredRoutes: fc.uniqueArray(routeArb, {
        maxLength: 5,
        selector: (route) => routeKeyOf(route),
      }),
    })
    .map(({ deadSessions, unconfiguredRoutes }) => {
      const unconfigured = new Set(unconfiguredRoutes.map((route) => routeKeyOf(route)))
      return {
        routeConfigured: (route: RouteRef) => !unconfigured.has(routeKeyOf(route)),
        sessionAlive: (sessionID: string) => !deadSessions.includes(sessionID),
      }
    })

  it("partitions every record exactly once, attempts oldest first", () => {
    fc.assert(
      fc.property(fc.array(recordArb, { maxLength: 40 }), contextArb, (records, context) => {
        const plan = selectResumable(records, context)
        const total = plan.attempt.length + plan.hold.length + plan.drop.length
        expect(total).toBe(records.length)
        const all = [...plan.attempt, ...plan.hold, ...plan.drop]
        expect(new Set(all.map((r) => r.id)).size).toBe(new Set(records.map((r) => r.id)).size)
        const sorted = [...plan.attempt].sort((a, b) => a.parkedAt - b.parkedAt)
        expect(plan.attempt).toEqual(sorted)
        for (const r of plan.hold) expect(context.routeConfigured(r.route)).toBe(false)
        for (const r of plan.drop) expect(context.sessionAlive(r.sessionID)).toBe(false)
      }),
      { numRuns: 300 },
    )
  })

  it("is deterministic and does not mutate input", () => {
    fc.assert(
      fc.property(fc.array(recordArb, { maxLength: 40 }), contextArb, (records, context) => {
        const snapshot = [...records]
        const first = selectResumable(records, context)
        expect(selectResumable(records, context)).toEqual(first)
        expect(records).toEqual(snapshot)
      }),
      { numRuns: 200 },
    )
  })
})
