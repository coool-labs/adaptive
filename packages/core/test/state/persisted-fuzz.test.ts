/**
 * Persisted-state hardening (ADP-031, ADP-051): every read-side parser survives
 * arbitrarily corrupted copies of a valid payload, stays within its product
 * bound, and reaches a fixed point — what it accepts re-serializes to exactly
 * what it accepts, so a load/save cycle can never grow, drift, or reorder data.
 */
// covers: ["ADP-029", "ADP-030", "ADP-031", "ADP-036", "ADP-051", "ADP-066", "ADP-067", "ADP-068", "ADP-072"]
import fc from "fast-check"
import { describe, expect, it } from "vitest"

import { migrateSettings } from "../../src/state/settings/parse.js"
import {
  MAX_SET_DESCRIPTION,
  MAX_SET_LABEL,
  MAX_SET_MODELS,
  MAX_SETS,
} from "../../src/state/settings/types.js"
import { parseCapacityPayload } from "../../src/state/capacity/parse.js"
import { CAPACITY_VERSION, MAX_CAPACITY_READINGS } from "../../src/state/capacity/types.js"
import { parseHealthPayload } from "../../src/state/health/parse.js"
import { HEALTH_VERSION } from "../../src/state/health/types.js"
import { parseParkedPayload } from "../../src/state/parked-work/parse.js"
import { MAX_PARKED, PARKED_VERSION } from "../../src/state/parked-work/types.js"
import { parseReceiptsPayload } from "../../src/state/receipts/parse.js"
import { MAX_RECEIPTS, RECEIPTS_VERSION } from "../../src/state/receipts/types.js"
import { parseSessionPinsPayload } from "../../src/state/session-pins/parse.js"
import {
  MAX_SESSION_PIN_RECORDS,
  SESSION_PINS_VERSION,
} from "../../src/state/session-pins/types.js"
import { parseSessionModesPayload } from "../../src/state/session-modes/parse.js"
import {
  MAX_SESSION_MODE_RECORDS,
  SESSION_MODES_VERSION,
} from "../../src/state/session-modes/types.js"
import { isModelSetId } from "../../src/routing/set-policy/types.js"

const JUNK: readonly unknown[] = [
  null,
  undefined,
  true,
  false,
  0,
  -0,
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.MAX_SAFE_INTEGER,
  1e308,
  "",
  " ",
  "x".repeat(129),
  "x".repeat(5_000),
  "__proto__",
  "constructor",
  [],
  [null],
  {},
  { __proto__: null },
  JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}'),
]

/** Overwrites one value, at a random depth, of a deep copy of `root` with junk. */
function corrupt(root: unknown, picks: readonly number[], junk: readonly number[]): unknown {
  const clone: unknown = structuredClone(root)
  let cursor: unknown = clone
  for (const [index, pick] of picks.entries()) {
    if (typeof cursor !== "object" || cursor === null) break
    const container = cursor as Record<string, unknown>
    const keys = Object.keys(container)
    if (keys.length === 0) break
    const key = keys[pick % keys.length] ?? ""
    const child = container[key]
    const isLast = index === picks.length - 1 || typeof child !== "object" || child === null
    if (isLast) {
      const replacement = JUNK[(junk[index % junk.length] ?? 0) % JUNK.length]
      if (replacement === undefined) Reflect.deleteProperty(container, key)
      else container[key] = replacement
      break
    }
    cursor = child
  }
  return clone
}

const picksArb = fc.array(fc.nat(50), { minLength: 1, maxLength: 7 })
const junkArb = fc.array(fc.nat(100), { minLength: 1, maxLength: 7 })
const corruptionsArb = fc.array(fc.tuple(picksArb, junkArb), { minLength: 0, maxLength: 3 })

function corruptAll(
  seed: unknown,
  corruptions: readonly (readonly [readonly number[], readonly number[]])[],
): unknown {
  return corruptions.reduce((value, [picks, junk]) => corrupt(value, picks, junk), seed)
}

function expectNoPollution(): void {
  expect((Object.prototype as Record<string, unknown>)["polluted"]).toBeUndefined()
}

const model = { providerID: "p", id: "m", variant: "high" }
const key = { providerID: "p", accountID: "a", modelID: "m", variantID: "v" }

const HEALTH_SEED = {
  version: HEALTH_VERSION,
  records: [
    {
      key,
      health: "rate_limited",
      breaker: { state: "open", failures: 3, openCount: 2, reopenAt: 99 },
      window: { kind: "rate-limit", until: 500 },
      updatedAt: 100,
    },
    {
      key: { providerID: "q" },
      health: "healthy",
      breaker: { state: "half_open", failures: 5, openCount: 1, probeId: "7", probeAt: 50 },
      updatedAt: 90,
    },
  ],
}

const CAPACITY_SEED = {
  version: CAPACITY_VERSION,
  readings: [
    {
      key,
      reading: {
        usedRatio: 0.9,
        remainingRatio: 0.1,
        retryAfterMs: 1_000,
        resetAt: 5_000,
        confidence: "high",
        observedAt: 1_000,
        evidence: "x-codex headers",
      },
    },
    { key: { providerID: "q" }, reading: { remainingRatio: 0, confidence: "low", observedAt: 2 } },
  ],
}

const SESSION_MODES_SEED = {
  version: SESSION_MODES_VERSION,
  records: [
    { sessionID: "s1", mode: "active", updatedAt: 10 },
    { sessionID: "s2", mode: "off", updatedAt: 20 },
  ],
}

const SESSION_PINS_SEED = {
  version: SESSION_PINS_VERSION,
  records: [
    { sessionID: "s1", pin: { kind: "set", setId: "advanced" }, updatedAt: 10 },
    {
      sessionID: "s2",
      pin: { kind: "model", model },
      updatedAt: 20,
    },
  ],
}

const PARKED_SEED = {
  version: PARKED_VERSION,
  parked: [
    {
      id: "s1#1",
      sessionID: "s1",
      route: { kind: "set", id: "standard" },
      reason: "all-blocked",
      detail: "rate-limited",
      parkedAt: 5,
      attempts: 2,
    },
    {
      id: "s2#1",
      sessionID: "s2",
      route: { kind: "set", id: "coding" },
      reason: "no-candidates",
      parkedAt: 6,
    },
  ],
}

const RECEIPTS_SEED = {
  version: RECEIPTS_VERSION,
  receipts: [
    {
      id: 1,
      at: 10,
      sessionID: "s1",
      unitID: "s1#1",
      route: { kind: "tier", tier: "standard" },
      decision: {
        kind: "apply",
        model,
        route: { kind: "set", id: "coding" },
        reason: "fallback",
        evidence: { skipped: [{ ref: model, why: "rate-limited" }], probeId: "3" },
      },
      outcome: { status: "failed", category: "outage" },
    },
    {
      id: 2,
      at: 11,
      sessionID: "s1",
      decision: {
        kind: "observe-only",
        would: { kind: "park", reason: "all-blocked", detail: "d" },
      },
    },
    {
      id: 3,
      at: 12,
      sessionID: "s2",
      decision: {
        kind: "escalate",
        target: model,
        step: "tier",
        tier: "advanced",
        evidence: [{ kind: "agent-request", detail: "needs more" }],
        budgetRemaining: 1,
      },
      outcome: { status: "interrupted", reason: "user" },
    },
  ],
}

const SETTINGS_SEED = {
  version: 3,
  mode: "active",
  sets: [
    {
      id: "coding",
      label: "Coding",
      description: "Daily coding",
      models: [model, { providerID: "p", id: "m2" }],
      agentSelectable: true,
    },
    {
      id: "review",
      label: "Review",
      description: "",
      models: [],
      agentSelectable: false,
    },
  ],
  defaultSetId: "coding",
  pin: { kind: "model", model },
  inviteDismissed: true,
}

interface Case<T> {
  readonly name: string
  readonly seed: unknown
  readonly parse: (raw: unknown) => readonly T[]
  readonly wrap: (parsed: readonly T[]) => unknown
  readonly cap: number
}

const CASES: readonly Case<unknown>[] = [
  {
    name: "health records",
    seed: HEALTH_SEED,
    parse: parseHealthPayload,
    wrap: (records) => ({ version: HEALTH_VERSION, records }),
    cap: 512,
  },
  {
    name: "capacity readings",
    seed: CAPACITY_SEED,
    parse: parseCapacityPayload,
    wrap: (readings) => ({ version: CAPACITY_VERSION, readings }),
    cap: MAX_CAPACITY_READINGS,
  },
  {
    name: "session modes",
    seed: SESSION_MODES_SEED,
    parse: parseSessionModesPayload,
    wrap: (records) => ({ version: SESSION_MODES_VERSION, records }),
    cap: MAX_SESSION_MODE_RECORDS,
  },
  {
    name: "session pins",
    seed: SESSION_PINS_SEED,
    parse: parseSessionPinsPayload,
    wrap: (records) => ({ version: SESSION_PINS_VERSION, records }),
    cap: MAX_SESSION_PIN_RECORDS,
  },
  {
    name: "parked work",
    seed: PARKED_SEED,
    parse: parseParkedPayload,
    wrap: (parked) => ({ version: PARKED_VERSION, parked }),
    cap: MAX_PARKED,
  },
  {
    name: "receipts",
    seed: RECEIPTS_SEED,
    parse: parseReceiptsPayload,
    wrap: (receipts) => ({ version: RECEIPTS_VERSION, receipts }),
    cap: MAX_RECEIPTS,
  },
]

describe("persisted payload parsers survive corruption", () => {
  it.each(CASES)("$name: the valid seed parses to a non-empty fixed point", (testCase) => {
    const parsed = testCase.parse(testCase.seed)
    expect(parsed.length).toBeGreaterThan(0)
    expect(JSON.stringify(testCase.parse(testCase.wrap(parsed)))).toBe(JSON.stringify(parsed))
  })

  it.each(CASES)("$name: corrupted copies stay bounded and reach a fixed point", (testCase) => {
    const prop = fc.property(corruptionsArb, (corruptions) => {
      const raw = corruptAll(testCase.seed, corruptions)
      const parsed = testCase.parse(raw)
      expect(parsed.length).toBeLessThanOrEqual(testCase.cap)
      const again = testCase.parse(JSON.parse(JSON.stringify(testCase.wrap(parsed))))
      expect(JSON.stringify(again)).toBe(JSON.stringify(parsed))
      expectNoPollution()
    })
    fc.assert(prop, { numRuns: 600 })
  })

  it.each(CASES)("$name: a payload inflated past the cap is cut back to it", (testCase) => {
    const inflated = testCase.wrap(
      Array.from({ length: testCase.cap + 20 }, () => testCase.parse(testCase.seed)[0]),
    )
    expect(testCase.parse(inflated).length).toBeLessThanOrEqual(testCase.cap)
  })

  it.each(CASES)("$name: arbitrary JSON never throws and always yields an array", (testCase) => {
    fc.assert(
      fc.property(fc.jsonValue(), (raw) => {
        expect(Array.isArray(testCase.parse(raw))).toBe(true)
        expectNoPollution()
      }),
      { numRuns: 300 },
    )
  })
})

describe("settings migration survives corruption", () => {
  function checkSettings(seed: unknown): void {
    const prop = fc.property(corruptionsArb, (corruptions) => {
      const migrated = migrateSettings(corruptAll(seed, corruptions))
      expect(migrated.sets.length).toBeLessThanOrEqual(MAX_SETS)
      const setIds = migrated.sets.map((set) => set.id)
      expect(new Set(setIds).size).toBe(setIds.length)
      const labels = migrated.sets.map((set) => set.label)
      expect(new Set(labels).size).toBe(labels.length)
      for (const set of migrated.sets) {
        expect(isModelSetId(set.id)).toBe(true)
        expect(set.label.length).toBeGreaterThan(0)
        expect(set.label.length).toBeLessThanOrEqual(MAX_SET_LABEL)
        expect(set.description.length).toBeLessThanOrEqual(MAX_SET_DESCRIPTION)
        const ids = set.models.map((ref) =>
          JSON.stringify([ref.providerID, ref.id, ref.variant ?? null]),
        )
        expect(ids.length).toBeLessThanOrEqual(MAX_SET_MODELS)
        expect(new Set(ids).size).toBe(ids.length)
      }
      if (migrated.defaultSetId !== null) {
        const defaultSet = migrated.sets.find((set) => set.id === migrated.defaultSetId)
        expect(defaultSet?.agentSelectable).toBe(true)
      }
      expect(["off", "observe", "active"]).toContain(migrated.mode)
      expect(JSON.stringify(migrateSettings(JSON.parse(JSON.stringify(migrated))))).toBe(
        JSON.stringify(migrated),
      )
      expectNoPollution()
    })
    fc.assert(prop, { numRuns: 600 })
  }

  it("corrupted v3 copies reach bounded duplicate-free settings that are a fixed point", () => {
    checkSettings(SETTINGS_SEED)
  })

  it("arbitrary JSON migrates to typed settings without throwing", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (raw) => {
        const migrated = migrateSettings(raw)
        expect(migrated.version).toBe(3)
        expect(Array.isArray(migrated.sets)).toBe(true)
        for (const set of migrated.sets) expect(isModelSetId(set.id)).toBe(true)
        expectNoPollution()
      }),
      { numRuns: 300 },
    )
  })
})
