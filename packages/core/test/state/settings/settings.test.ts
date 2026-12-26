/**
 * Settings module tests (ADP-029/032/036/005/066): bounded shape validation,
 * migration-on-read, patch application, manual model sets, and the store over
 * a narrow storage seam. The read path is total — arbitrary garbage must
 * degrade to defaults, never throw (ADP-031 discipline for state).
 */
// covers: ["ADP-005", "ADP-028", "ADP-029", "ADP-032", "ADP-036", "ADP-066"]
import fc from "fast-check"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  MAX_AGENT_TIERS,
  MAX_SET_LABEL,
  MAX_SET_RESOURCES,
  MAX_SETS,
  MAX_TIER_RESOURCES,
  SETTINGS_KEY,
  SETTINGS_VERSION,
  SettingsStore,
  applyPatch,
  defaultSettings,
  migrateSettings,
  parseAgentTiers,
  parseMode,
  parsePin,
  parseSets,
  parseTierLists,
} from "../../../src/state/settings/index.js"
import type {
  ModelSet,
  Settings,
  SettingsPatch,
  SettingsStorage,
} from "../../../src/state/settings/index.js"
import { OPERATING_MODES } from "../../../src/routing/scheduler/types.js"
import { MAX_MODEL_SET_ID, TIERS, isModelSetId } from "../../../src/routing/tier-policy/types.js"

function ref(providerID: string, id: string, variant?: string) {
  return variant === undefined ? { providerID, id } : { providerID, id, variant }
}

function set(overrides: Partial<ModelSet> = {}): ModelSet {
  return { id: "coding", label: "Coding", resources: [ref("p", "m")], ...overrides }
}

const STORED: Settings = {
  version: 2,
  mode: "active",
  tiers: { quick: [ref("p", "m")], standard: [], advanced: [] },
  sets: [set()],
  pin: ref("p", "m", "high"),
  agentTiers: { build: "advanced" },
  inviteDismissed: true,
}

/** The same record as written by v1: no manual sets, schema version 1. */
const STORED_V1 = {
  version: 1,
  mode: "active",
  tiers: { quick: [ref("p", "m")], standard: [], advanced: [] },
  pin: ref("p", "m", "high"),
  agentTiers: { build: "advanced" },
  inviteDismissed: true,
}

class FakeStorage implements SettingsStorage {
  #raw: unknown = undefined
  #failRead = false
  #failWrite = false
  writes = 0

  read(): Promise<unknown> {
    if (this.#failRead) return Promise.reject(new Error("storage read failed"))
    return Promise.resolve(this.#raw)
  }

  write(settings: Settings): Promise<void> {
    this.writes += 1
    if (this.#failWrite) return Promise.reject(new Error("storage write failed"))
    this.#raw = settings
    return Promise.resolve()
  }

  seed(raw: unknown): void {
    this.#raw = raw
  }

  failRead(): void {
    this.#failRead = true
  }

  failWrite(): void {
    this.#failWrite = true
  }
}

/**
 * Storage whose FIRST write stays pending until released by the test — the
 * knob for proving two concurrent updates cannot interleave their reads and
 * writes (lost-update regression).
 */
class GatedStorage implements SettingsStorage {
  #raw: unknown = undefined
  #gated: Promise<void> | undefined
  #release: (() => void) | undefined
  writes = 0

  read(): Promise<unknown> {
    return Promise.resolve(this.#raw)
  }

  write(settings: Settings): Promise<void> {
    this.writes += 1
    if (this.#gated === undefined) {
      this.#gated = new Promise<void>((resolve) => {
        this.#release = resolve
      })
      return this.#gated.then(() => {
        this.#raw = settings
      })
    }
    this.#raw = settings
    return Promise.resolve()
  }

  releaseFirstWrite(): void {
    this.#release?.()
  }
}

describe("runtime constants", () => {
  test("settings key is namespaced under the plugin", () => {
    expect(SETTINGS_KEY).toBe("coool.adaptive/settings")
  })

  test("current schema version is 2", () => {
    expect(SETTINGS_VERSION).toBe(2)
  })

  test("product bounds are pinned", () => {
    expect(MAX_TIER_RESOURCES).toBe(32)
    expect(MAX_AGENT_TIERS).toBe(64)
    expect(MAX_SETS).toBe(16)
    expect(MAX_SET_RESOURCES).toBe(32)
    expect(MAX_SET_LABEL).toBe(48)
    expect(MAX_MODEL_SET_ID).toBe(64)
  })
})

describe("defaultSettings", () => {
  test("first install: observe mode, empty configuration (ADP-029/032)", () => {
    expect(defaultSettings()).toEqual({
      version: 2,
      mode: "observe",
      tiers: { quick: [], standard: [], advanced: [] },
      sets: [],
      pin: null,
      agentTiers: {},
      inviteDismissed: false,
    })
  })
})

describe("parseMode", () => {
  test("accepts each operating mode", () => {
    for (const mode of OPERATING_MODES) expect(parseMode(mode)).toBe(mode)
  })

  test("rejects unknown strings and non-strings", () => {
    expect(parseMode("auto")).toBeUndefined()
    expect(parseMode(1)).toBeUndefined()
    expect(parseMode(null)).toBeUndefined()
  })
})

describe("parseTierLists", () => {
  test("normalizes each tier: drops invalid, dedupes, keeps order", () => {
    const parsed = parseTierLists({
      quick: [ref("p", "a"), ref("p", "a"), ref("", "x"), null, ref("p", "b")],
      standard: [ref("p", "c", "high")],
      advanced: [],
    })
    expect(parsed).toEqual({
      quick: [ref("p", "a"), ref("p", "b")],
      standard: [ref("p", "c", "high")],
      advanced: [],
    })
  })

  test("missing and non-array tiers become empty lists; unknown keys are dropped", () => {
    const parsed = parseTierLists({ standard: "nope", bogus: [ref("p", "x")] })
    expect(parsed).toEqual({ quick: [], standard: [], advanced: [] })
  })

  test("caps each list at MAX_TIER_RESOURCES", () => {
    const many = Array.from({ length: 40 }, (_, i) => ref("p", String(i)))
    const parsed = parseTierLists({ quick: many })
    expect(parsed?.quick).toHaveLength(MAX_TIER_RESOURCES)
    expect(parsed?.quick[0]).toEqual(ref("p", "0"))
  })

  test("non-object input is rejected", () => {
    expect(parseTierLists(undefined)).toBeUndefined()
    expect(parseTierLists([])).toBeUndefined()
  })

  test("garbage elements never throw (null element regression)", () => {
    const parsed = parseTierLists({ quick: [null, 3, "x", {}, { providerID: "p" }] })
    expect(parsed?.quick).toEqual([])
  })
})

describe("parsePin", () => {
  test("null explicitly clears the pin", () => {
    expect(parsePin(null)).toBeNull()
  })

  test("valid ref with and without variant", () => {
    expect(parsePin(ref("p", "m", "high"))).toEqual(ref("p", "m", "high"))
    expect(parsePin({ providerID: "p", id: "m", extra: true })).toEqual(ref("p", "m"))
  })

  test("rejects missing/empty fields and non-objects", () => {
    expect(parsePin({ providerID: "p" })).toBeUndefined()
    expect(parsePin({ id: "m" })).toBeUndefined()
    expect(parsePin({ providerID: "", id: "m" })).toBeUndefined()
    expect(parsePin({ providerID: "p", id: "" })).toBeUndefined()
    expect(parsePin(42)).toBeUndefined()
    expect(parsePin(undefined)).toBeUndefined()
  })

  test("empty variant string is dropped, not kept", () => {
    expect(parsePin({ providerID: "p", id: "m", variant: "" })).toEqual(ref("p", "m"))
  })
})

describe("parseAgentTiers", () => {
  test("keeps valid entries and drops invalid ones", () => {
    const parsed = parseAgentTiers({
      build: "advanced",
      plan: "quick",
      x: "nope",
      "": "quick",
      y: 3,
    })
    expect(parsed).toEqual({ build: "advanced", plan: "quick" })
  })

  test("non-object input is rejected", () => {
    expect(parseAgentTiers("nope")).toBeUndefined()
    expect(parseAgentTiers(null)).toBeUndefined()
  })

  test("caps entries at MAX_AGENT_TIERS", () => {
    const raw: Record<string, unknown> = {}
    for (let i = 0; i < 70; i += 1) raw[String(i)] = "quick"
    const parsed = parseAgentTiers(raw)
    expect(Object.keys(parsed ?? {})).toHaveLength(MAX_AGENT_TIERS)
  })

  test("a __proto__ key from parsed JSON stays an own property", () => {
    const raw = JSON.parse('{"__proto__":"quick","build":"advanced"}') as Record<string, unknown>
    const parsed = parseAgentTiers(raw)
    expect(Object.hasOwn(parsed ?? {}, "__proto__")).toBe(true)
    expect(Object.getPrototypeOf(parsed ?? {})).toBe(Object.prototype)
    expect(parsed?.["build"]).toBe("advanced")
  })
})

describe("parseSets (read-path repair)", () => {
  test("keeps valid sets with a trimmed label and normalized resources", () => {
    const parsed = parseSets([
      {
        id: "coding",
        label: "  Coding  ",
        resources: [ref("p", "a"), ref("p", "a"), ref("", "x"), null, ref("p", "b")],
      },
    ])
    expect(parsed).toEqual([
      { id: "coding", label: "Coding", resources: [ref("p", "a"), ref("p", "b")] },
    ])
  })

  test("non-array input yields no sets", () => {
    expect(parseSets(undefined)).toEqual([])
    expect(parseSets({ id: "coding" })).toEqual([])
    expect(parseSets("coding")).toEqual([])
  })

  test("drops non-record entries", () => {
    expect(parseSets([null, 7, "x", []])).toEqual([])
  })

  test("drops sets whose id is malformed, reserved, or too long", () => {
    const parsed = parseSets([
      { id: "Bad Id", label: "Bad", resources: [] },
      { id: "", label: "Empty", resources: [] },
      { id: "x".repeat(MAX_MODEL_SET_ID + 1), label: "Long", resources: [] },
      { id: 7, label: "Number", resources: [] },
      { id: "quick", label: "Tier", resources: [] },
      { id: "advanced", label: "Tier", resources: [] },
      { id: "auto", label: "Auto", resources: [] },
      { id: "good", label: "Good", resources: [] },
    ])
    expect(parsed.map((entry) => entry.id)).toEqual(["good"])
  })

  test("keeps the first entry for a duplicated id (read-path dedupe)", () => {
    const parsed = parseSets([
      { id: "coding", label: "First", resources: [] },
      { id: "coding", label: "Second", resources: [ref("p", "m")] },
    ])
    expect(parsed).toEqual([{ id: "coding", label: "First", resources: [] }])
  })

  test("drops sets with a missing, empty, non-string, or oversized label", () => {
    const parsed = parseSets([
      { id: "a", label: "", resources: [] },
      { id: "b", label: "   ", resources: [] },
      { id: "c", label: 7, resources: [] },
      { id: "d", label: "x".repeat(MAX_SET_LABEL + 1), resources: [] },
      { id: "e", resources: [] },
      { id: "f", label: "x".repeat(MAX_SET_LABEL), resources: [] },
    ])
    expect(parsed.map((entry) => entry.id)).toEqual(["f"])
  })

  test("keeps only MAX_SETS entries", () => {
    const many = Array.from({ length: MAX_SETS + 5 }, (_, index) => ({
      id: `set-${String(index)}`,
      label: `Set ${String(index)}`,
      resources: [],
    }))
    const parsed = parseSets(many)
    expect(parsed).toHaveLength(MAX_SETS)
    expect(parsed[0]?.id).toBe("set-0")
    expect(parsed[MAX_SETS - 1]?.id).toBe(`set-${String(MAX_SETS - 1)}`)
  })

  test("junk before valid sets does not consume the read cap", () => {
    const many = Array.from({ length: MAX_SETS }, (_, index) => ({
      id: `set-${String(index)}`,
      label: `Set ${String(index)}`,
      resources: [],
    }))
    const parsed = parseSets([null, {}, ...many])
    expect(parsed).toHaveLength(MAX_SETS)
    expect(parsed[0]?.id).toBe("set-0")
    expect(parsed[MAX_SETS - 1]?.id).toBe(`set-${String(MAX_SETS - 1)}`)
  })

  test("non-array resources become an empty list; an empty set is still valid", () => {
    expect(parseSets([{ id: "empty", label: "Empty", resources: "nope" }])).toEqual([
      { id: "empty", label: "Empty", resources: [] },
    ])
    expect(parseSets([{ id: "empty", label: "Empty", resources: [] }])).toEqual([
      { id: "empty", label: "Empty", resources: [] },
    ])
  })

  test("normalizes and caps set resources like a tier list", () => {
    const many = Array.from({ length: MAX_SET_RESOURCES + 10 }, (_, index) =>
      ref("p", String(index)),
    )
    const parsed = parseSets([{ id: "capped", label: "Capped", resources: [...many, many[0]] }])
    const [capped] = parsed
    expect(capped?.resources).toHaveLength(MAX_SET_RESOURCES)
    expect(capped?.resources[0]).toEqual(ref("p", "0"))
    const ids = (capped?.resources ?? []).map((entry) => `${entry.providerID}|${entry.id}`)
    expect(new Set(ids).size).toBe(ids.length)
  })

  test("a ModelSet round-trips through the read path unchanged", () => {
    const original = set({ resources: [ref("p", "a"), ref("p", "b", "high")] })
    expect(parseSets([original])).toEqual([original])
    expect(parseSets(parseSets([original]))).toEqual([original])
  })
})

describe("migrateSettings", () => {
  test("empty/absent record → first-install defaults", () => {
    expect(migrateSettings(undefined)).toEqual(defaultSettings())
    expect(migrateSettings(null)).toEqual(defaultSettings())
    expect(migrateSettings(42)).toEqual(defaultSettings())
    expect(migrateSettings("junk")).toEqual(defaultSettings())
  })

  test("v0 (versionless draft with recognized fields) migrates and stamps v2", () => {
    const migrated = migrateSettings({
      mode: "active",
      tiers: { standard: [ref("p", "m")] },
      pin: { providerID: "p", id: "m" },
      agentTiers: { build: "quick" },
      inviteDismissed: true,
    })
    expect(migrated).toEqual({
      version: 2,
      mode: "active",
      tiers: { quick: [], standard: [ref("p", "m")], advanced: [] },
      sets: [],
      pin: ref("p", "m"),
      agentTiers: { build: "quick" },
      inviteDismissed: true,
    })
  })

  test("version 0 migrates like a versionless draft", () => {
    expect(migrateSettings({ version: 0, mode: "off" }).mode).toBe("off")
  })

  test("v1 record migrates to v2 with no manual sets", () => {
    expect(migrateSettings(STORED_V1)).toEqual({
      ...STORED_V1,
      version: 2,
      sets: [],
    })
  })

  test("v2 record validates field-wise", () => {
    expect(migrateSettings(STORED)).toEqual(STORED)
  })

  test("v1 manual sets (if present) are still parsed on migration", () => {
    const migrated = migrateSettings({ ...STORED_V1, sets: [set()] })
    expect(migrated.sets).toEqual([set()])
  })

  test("the legacy mode name `control` migrates to `active` on read (rename regression)", () => {
    expect(migrateSettings({ version: 1, mode: "control" }).mode).toBe("active")
    expect(migrateSettings({ mode: "control" }).mode).toBe("active")
  })

  test("v1 record with unusable fields falls back per field", () => {
    const migrated = migrateSettings({
      version: 1,
      mode: "auto",
      tiers: "nope",
      pin: 7,
      agentTiers: [],
      inviteDismissed: "yes",
    })
    expect(migrated).toEqual(defaultSettings())
  })

  test("a record from a newer version is not guessed at: defaults", () => {
    expect(migrateSettings({ version: 3, mode: "active" })).toEqual(defaultSettings())
    expect(migrateSettings({ version: "1", mode: "active" })).toEqual(defaultSettings())
  })

  test("invalid persisted sets are repaired, not fatal", () => {
    const migrated = migrateSettings({
      version: 2,
      sets: [{ id: "Bad", label: "x", resources: [] }, set()],
    })
    expect(migrated.sets).toEqual([set()])
  })
})

describe("applyPatch", () => {
  test("a non-object patch is rejected, not trusted by its type", () => {
    expect(applyPatch(defaultSettings(), null)).toEqual({
      ok: false,
      errors: ["invalid patch"],
    })
    expect(applyPatch(defaultSettings(), 3)).toEqual({
      ok: false,
      errors: ["invalid patch"],
    })
  })

  test("empty patch returns equal settings", () => {
    const result = applyPatch(STORED, {})
    expect(result).toEqual({ ok: true, settings: STORED })
  })

  test.each(["off", "observe", "active"] as const)("updates mode to %s", (mode) => {
    const result = applyPatch(defaultSettings(), { mode })
    expect(result).toEqual({ ok: true, settings: { ...defaultSettings(), mode } })
  })

  test("patches reject the legacy mode name; only persisted records migrate", () => {
    const result = applyPatch(defaultSettings(), { mode: "control" })
    expect(result).toEqual({ ok: false, errors: ["invalid mode"] })
  })

  test("updates tier lists, normalized and capped", () => {
    const result = applyPatch(defaultSettings(), {
      tiers: { quick: [ref("p", "a"), ref("p", "a")], standard: [], advanced: [] },
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.settings.tiers.quick).toEqual([ref("p", "a")])
  })

  test("sets the pin; pin null clears it; pin undefined leaves it", () => {
    const pinned = applyPatch(defaultSettings(), { pin: ref("p", "m", "high") })
    expect(pinned.ok && pinned.settings.pin).toEqual(ref("p", "m", "high"))
    const cleared = applyPatch({ ...STORED }, { pin: null })
    expect(cleared.ok && cleared.settings.pin).toBeNull()
    const untouched = applyPatch(STORED, {})
    expect(untouched.ok && untouched.settings.pin).toEqual(STORED.pin)
  })

  test("updates agentTiers and inviteDismissed", () => {
    const result = applyPatch(defaultSettings(), {
      agentTiers: { build: "advanced" },
      inviteDismissed: true,
    })
    expect(result.ok && result.settings.agentTiers).toEqual({ build: "advanced" })
    expect(result.ok && result.settings.inviteDismissed).toBe(true)
  })

  test("accepts all six patch fields in one call", () => {
    const result = applyPatch(defaultSettings(), {
      mode: "active",
      tiers: { quick: [ref("p", "q")], standard: [], advanced: [] },
      sets: [set()],
      pin: ref("p", "m", "high"),
      agentTiers: { build: "advanced" },
      inviteDismissed: true,
    })
    expect(result).toEqual({
      ok: true,
      settings: {
        version: 2,
        mode: "active",
        tiers: { quick: [ref("p", "q")], standard: [], advanced: [] },
        sets: [set()],
        pin: ref("p", "m", "high"),
        agentTiers: { build: "advanced" },
        inviteDismissed: true,
      },
    })
  })

  test("a sets patch replaces the whole list, and [] clears every set", () => {
    const replaced = applyPatch(STORED, {
      sets: [set({ id: "solo", label: "Solo", resources: [ref("q", "n")] })],
    })
    expect(replaced.ok && replaced.settings.sets).toEqual([
      set({ id: "solo", label: "Solo", resources: [ref("q", "n")] }),
    ])
    const cleared = applyPatch(STORED, { sets: [] })
    expect(cleared.ok && cleared.settings.sets).toEqual([])
  })

  test("a patch set's resources are normalized but identity is not dropped", () => {
    const result = applyPatch(defaultSettings(), {
      sets: [{ id: "coding", label: "Coding", resources: [ref("p", "a"), ref("p", "a")] }],
    })
    expect(result.ok && result.settings.sets).toEqual([
      { id: "coding", label: "Coding", resources: [ref("p", "a")] },
    ])
  })

  test("a non-array sets patch is rejected", () => {
    expect(applyPatch(defaultSettings(), { sets: "nope" })).toEqual({
      ok: false,
      errors: ["invalid sets"],
    })
  })

  test("a sets patch beyond MAX_SETS is rejected, not truncated", () => {
    const tooMany = Array.from({ length: MAX_SETS + 1 }, (_, index) =>
      set({ id: `set-${String(index)}`, label: `Set ${String(index)}`, resources: [] }),
    )
    expect(applyPatch(defaultSettings(), { sets: tooMany })).toEqual({
      ok: false,
      errors: [`invalid sets: more than ${String(MAX_SETS)} entries`],
    })
  })

  test("duplicate set labels are rejected, naming the duplicate", () => {
    expect(
      applyPatch(defaultSettings(), {
        sets: [
          set({ id: "one", label: "Same", resources: [] }),
          set({ id: "two", label: "Same", resources: [] }),
        ],
      }),
    ).toEqual({
      ok: false,
      errors: ['invalid sets[1].label: duplicate "Same"'],
    })
  })

  test("a set patch beyond MAX_SET_RESOURCES is rejected, not truncated", () => {
    const tooMany = Array.from({ length: MAX_SET_RESOURCES + 1 }, (_, index) =>
      ref("p", String(index)),
    )
    expect(applyPatch(defaultSettings(), { sets: [set({ resources: tooMany })] })).toEqual({
      ok: false,
      errors: [`invalid sets[0].resources: more than ${String(MAX_SET_RESOURCES)} entries`],
    })
  })

  test("a non-record set entry is rejected naming its index", () => {
    expect(applyPatch(defaultSettings(), { sets: [null] })).toEqual({
      ok: false,
      errors: ["invalid sets[0]"],
    })
  })

  test("a malformed set id is rejected with a bounded rendering of the value", () => {
    const longBad = `Bad ${"x".repeat(80)}`
    const cases: readonly (readonly [unknown, string])[] = [
      [null, "invalid sets[0].id: null"],
      [7, "invalid sets[0].id: 7"],
      [{}, "invalid sets[0].id: object"],
      [undefined, "invalid sets[0].id: undefined"],
      ["Bad Id", 'invalid sets[0].id: "Bad Id"'],
      [longBad, `invalid sets[0].id: ${JSON.stringify(longBad).slice(0, 64)}…`],
    ]
    for (const [id, error] of cases) {
      expect(applyPatch(defaultSettings(), { sets: [{ id, label: "x", resources: [] }] })).toEqual({
        ok: false,
        errors: [error],
      })
    }
  })

  test("a reserved set id is rejected, naming the id", () => {
    for (const id of ["quick", "standard", "advanced", "auto"]) {
      expect(applyPatch(defaultSettings(), { sets: [{ id, label: "x", resources: [] }] })).toEqual({
        ok: false,
        errors: [`invalid sets[0].id: ${JSON.stringify(id)} is reserved`],
      })
    }
  })

  test("a duplicate set id is rejected, naming the duplicate", () => {
    expect(
      applyPatch(defaultSettings(), {
        sets: [
          set({ id: "coding", label: "One", resources: [] }),
          set({ id: "coding", label: "Two", resources: [] }),
        ],
      }),
    ).toEqual({ ok: false, errors: ['invalid sets[1].id: duplicate "coding"'] })
  })

  test("a missing, empty, non-string, or oversized label is rejected", () => {
    const cases: unknown[] = [undefined, "", "   ", 7, "x".repeat(MAX_SET_LABEL + 1)]
    for (const label of cases) {
      expect(
        applyPatch(defaultSettings(), {
          sets: [{ id: "coding", label, resources: [] }],
        }),
      ).toEqual({
        ok: false,
        errors: [`invalid sets[0].label: must be 1-${String(MAX_SET_LABEL)} characters`],
      })
    }
  })

  test("a non-array resources field is rejected, not repaired", () => {
    expect(
      applyPatch(defaultSettings(), {
        sets: [{ id: "coding", label: "Coding", resources: "nope" }],
      }),
    ).toEqual({ ok: false, errors: ["invalid sets[0].resources: must be an array"] })
  })

  test("a patch agentTiers error names the offending value whatever its type (S1)", () => {
    const longAgent = `x-${"y".repeat(80)}` // past the 64-char value-render cap
    for (const bad of [
      null,
      3,
      { plan: null },
      { plan: 7 },
      { plan: undefined },
      { plan: {} },
      { [longAgent]: "nope" },
      { "": "quick" },
    ]) {
      const result = applyPatch(defaultSettings(), {
        agentTiers: bad as unknown as Record<string, "quick">,
      })
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.errors.length).toBe(1)
      expect(result.errors[0]).toMatch(/^invalid agentTiers/)
    }
  })

  test("a patch with more agentTiers entries than the cap is rejected (S1)", () => {
    const tooMany: Record<string, "quick"> = {}
    for (let index = 0; index < MAX_AGENT_TIERS + 1; index += 1) {
      tooMany[`agent-${String(index)}`] = "quick"
    }
    const result = applyPatch(defaultSettings(), { agentTiers: tooMany })
    expect(result).toMatchObject({
      ok: false,
      errors: [`invalid agentTiers: more than ${String(MAX_AGENT_TIERS)} entries`],
    })
  })

  test("invalid fields collect bounded errors in field order", () => {
    const bad = {
      mode: "auto",
      tiers: "nope",
      sets: "nope",
      pin: "nope",
      agentTiers: [],
      inviteDismissed: "yes",
    } as unknown as SettingsPatch
    const result = applyPatch(defaultSettings(), bad)
    expect(result).toEqual({
      ok: false,
      errors: [
        "invalid mode",
        "invalid tiers",
        "invalid sets",
        "invalid pin",
        "invalid agentTiers",
        "invalid inviteDismissed",
      ],
    })
  })

  test("valid fields alongside invalid ones yield per-field errors, bounded by field count", () => {
    const patch = {
      mode: "active",
      tiers: 3,
      sets: 3,
      pin: "nope",
      agentTiers: [],
      inviteDismissed: "yes",
    } as unknown as SettingsPatch
    const result = applyPatch(defaultSettings(), patch)
    expect(result).toEqual({
      ok: false,
      errors: [
        "invalid tiers",
        "invalid sets",
        "invalid pin",
        "invalid agentTiers",
        "invalid inviteDismissed",
      ],
    })
  })

  test("never mutates the current settings", () => {
    const snapshot = structuredClone(STORED)
    applyPatch(STORED, { mode: "off", pin: ref("q", "n") })
    expect(STORED).toEqual(snapshot)
  })

  test("an all-invalid agentTiers patch is rejected, not silently wiped", () => {
    const result = applyPatch(STORED, { agentTiers: { plan: "adanced" } })
    expect(result).toEqual({
      ok: false,
      errors: ['invalid agentTiers entry "plan": "adanced"'],
    })
  })

  test("a partially invalid agentTiers patch is rejected naming the first bad entry", () => {
    const result = applyPatch(STORED, { agentTiers: { build: "advanced", plan: "nope" } })
    expect(result).toEqual({
      ok: false,
      errors: ['invalid agentTiers entry "plan": "nope"'],
    })
  })

  test("an agentTiers patch beyond the cap is rejected, not silently truncated", () => {
    const raw: Record<string, string> = {}
    for (let i = 0; i <= MAX_AGENT_TIERS; i += 1) raw[String(i)] = "quick"
    const result = applyPatch(STORED, { agentTiers: raw })
    expect(result).toEqual({
      ok: false,
      errors: ["invalid agentTiers: more than 64 entries"],
    })
  })

  test("a partial tiers patch is rejected naming the missing tiers", () => {
    const current: Settings = {
      version: 2,
      mode: "observe",
      tiers: { quick: [], standard: [ref("p", "a")], advanced: [ref("p", "c")] },
      sets: [],
      pin: null,
      agentTiers: {},
      inviteDismissed: false,
    }
    const result = applyPatch(current, { tiers: { quick: [ref("p", "x")] } })
    expect(result).toEqual({
      ok: false,
      errors: ['invalid tiers: missing "standard", "advanced"'],
    })
  })

  test("a non-array tier value in a patch is rejected instead of clearing the tier", () => {
    const result = applyPatch(STORED, { tiers: { quick: [], standard: "nope", advanced: [] } })
    expect(result).toEqual({
      ok: false,
      errors: ['invalid tiers: "standard" must be an array'],
    })
  })
})

describe("SettingsStore", () => {
  test("loads and migrates the persisted record", async () => {
    const storage = new FakeStorage()
    // The legacy name proves the on-read rename; the tier list proves the
    // field-wise validation.
    storage.seed({ version: 1, mode: "control", tiers: { standard: [ref("p", "m")] } })
    const store = new SettingsStore(storage)
    const loaded = await store.load()
    expect(loaded.mode).toBe("active")
    expect(loaded.tiers.standard).toEqual([ref("p", "m")])
    expect(loaded.sets).toEqual([])
    expect(store.get()).toBe(loaded)
  })

  test("first install: absent record loads defaults", async () => {
    const store = new SettingsStore(new FakeStorage())
    expect(await store.load()).toEqual(defaultSettings())
  })

  test("read failure fails open to defaults (ADP-031)", async () => {
    const storage = new FakeStorage()
    storage.seed(STORED)
    storage.failRead()
    const store = new SettingsStore(storage)
    expect(await store.load()).toEqual(defaultSettings())
  })

  test("snapshot defaults before load", () => {
    expect(new SettingsStore(new FakeStorage()).get()).toEqual(defaultSettings())
  })

  test("update validates, persists, then adopts", async () => {
    const storage = new FakeStorage()
    const store = new SettingsStore(storage)
    await store.load()
    const result = await store.update({ mode: "active" })
    expect(result.ok).toBe(true)
    expect(store.get().mode).toBe("active")
    expect(storage.writes).toBe(1)
    const stored = await storage.read()
    expect(stored).toEqual(store.get())
  })

  test("update persists manual sets", async () => {
    const storage = new FakeStorage()
    const store = new SettingsStore(storage)
    await store.load()
    const result = await store.update({ sets: [set()] })
    expect(result.ok).toBe(true)
    expect(store.get().sets).toEqual([set()])
    expect(await storage.read()).toEqual(store.get())
  })

  test("invalid patch changes nothing and writes nothing", async () => {
    const storage = new FakeStorage()
    const store = new SettingsStore(storage)
    await store.load()
    const result = await store.update({ mode: "auto" as unknown as "off" })
    expect(result.ok).toBe(false)
    expect(store.get().mode).toBe("observe")
    expect(storage.writes).toBe(0)
  })

  test("an invalid sets patch changes nothing and writes nothing", async () => {
    const storage = new FakeStorage()
    storage.seed(STORED)
    const store = new SettingsStore(storage)
    await store.load()
    const result = await store.update({
      sets: [{ id: "auto", label: "Auto", resources: [] }],
    })
    expect(result.ok).toBe(false)
    expect(store.get().sets).toEqual([set()])
    expect(storage.writes).toBe(0)
  })

  test("write failure propagates and the snapshot stays unchanged", async () => {
    const storage = new FakeStorage()
    const store = new SettingsStore(storage)
    await store.load()
    storage.failWrite()
    await expect(store.update({ mode: "active" })).rejects.toThrow("storage write failed")
    expect(store.get().mode).toBe("observe")
  })

  test("an all-invalid agentTiers patch changes nothing and persists nothing", async () => {
    const storage = new FakeStorage()
    storage.seed(STORED)
    const store = new SettingsStore(storage)
    await store.load()
    const result = await store.update({
      agentTiers: { plan: "adanced" },
    } as unknown as SettingsPatch)
    expect(result.ok).toBe(false)
    expect(store.get().agentTiers).toEqual({ build: "advanced" })
    expect(storage.writes).toBe(0)
  })

  test("concurrent updates serialize so both changes survive (no lost update)", async () => {
    const storage = new GatedStorage()
    const store = new SettingsStore(storage)
    await store.load()
    const first = store.update({ mode: "active" })
    const second = store.update({ inviteDismissed: true })
    let secondSettled = false
    const trackedSecond = second.then((result) => {
      secondSettled = true
      return result
    })
    // The second update must wait behind the first's unresolved write.
    await new Promise((resolve) => setImmediate(resolve))
    expect(secondSettled).toBe(false)
    storage.releaseFirstWrite()
    const [firstResult, secondResult] = await Promise.all([first, trackedSecond])
    expect(firstResult.ok).toBe(true)
    expect(secondResult.ok).toBe(true)
    const stored = (await storage.read()) as Settings
    expect(stored.mode).toBe("active")
    expect(stored.inviteDismissed).toBe(true)
    expect(store.get()).toEqual(stored)
  })
})

describe("settings properties", () => {
  const jsonArb = fc.jsonValue()

  test("migrateSettings is total and deterministic over arbitrary input", () => {
    fc.assert(
      fc.property(jsonArb, (raw) => {
        const first = migrateSettings(raw)
        const second = migrateSettings(raw)
        expect(first).toEqual(second)
        expect(first.version).toBe(2)
        expect(OPERATING_MODES).toContain(first.mode)
        expect(first.pin === null || typeof first.pin === "object").toBe(true)
      }),
      { numRuns: 300 },
    )
  })

  test("parseTierLists yields duplicate-free lists that are subsequences of input order", () => {
    const refArb = fc.record({
      providerID: fc.string({ minLength: 1 }),
      id: fc.string({ minLength: 1 }),
      variant: fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
    })
    const listArb = fc.array(fc.oneof(refArb, fc.constant(null), fc.integer()))
    const identity = (r: { providerID: string; id: string; variant?: string | undefined }) =>
      `${r.providerID}|${r.id}|${r.variant ?? ""}`
    const rawVariant = (raw: object) => {
      const v = (raw as Record<string, unknown>)["variant"]
      return typeof v === "string" && v !== "" ? v : undefined
    }
    const rawMatches = (
      raw: unknown,
      item: { providerID: string; id: string; variant?: string | undefined },
    ) =>
      typeof raw === "object" &&
      raw !== null &&
      (raw as Record<string, unknown>)["providerID"] === item.providerID &&
      (raw as Record<string, unknown>)["id"] === item.id &&
      rawVariant(raw) === item.variant
    fc.assert(
      fc.property(listArb, (list) => {
        const parsed = parseTierLists({ quick: list })
        const quick = parsed?.quick ?? []
        const seen: string[] = []
        let cursor = 0
        for (const item of quick) {
          const id = identity(item)
          expect(seen).not.toContain(id)
          seen.push(id)
          while (cursor < list.length && !rawMatches(list[cursor], item)) cursor += 1
          // Kept refs appear in the same relative order as the raw list.
          expect(cursor < list.length).toBe(true)
          cursor += 1
        }
        expect(quick.length).toBeLessThanOrEqual(MAX_TIER_RESOURCES)
      }),
      { numRuns: 200 },
    )
  })

  test("parseSets yields valid, unique, bounded sets that are a fixed point", () => {
    const setArb = fc.record({
      id: fc.oneof(
        fc.string({ minLength: 0, maxLength: 80 }),
        fc.constantFrom("coding", "review", "quick", "auto", "Bad Id"),
      ),
      label: fc.oneof(fc.string({ maxLength: 80 }), fc.integer(), fc.constant(null)),
      resources: fc.oneof(
        fc.array(
          fc.record({
            providerID: fc.string({ maxLength: 5 }),
            id: fc.string({ maxLength: 5 }),
          }),
          { maxLength: 40 },
        ),
        fc.constant("nope"),
        fc.constant(null),
      ),
    })
    fc.assert(
      fc.property(fc.array(setArb, { maxLength: 20 }), (raw) => {
        const parsed = parseSets(raw)
        expect(parsed.length).toBeLessThanOrEqual(MAX_SETS)
        const ids = parsed.map((entry) => entry.id)
        expect(new Set(ids).size).toBe(ids.length)
        for (const entry of parsed) {
          expect(isModelSetId(entry.id)).toBe(true)
          expect([...TIERS, "auto"]).not.toContain(entry.id)
          expect(entry.label.length).toBeGreaterThan(0)
          expect(entry.label.length).toBeLessThanOrEqual(MAX_SET_LABEL)
          expect(entry.resources.length).toBeLessThanOrEqual(MAX_SET_RESOURCES)
        }
        expect(parseSets(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed)
      }),
      { numRuns: 200 },
    )
  })

  test("applyPatch is total over arbitrary patches and invariants hold", () => {
    fc.assert(
      fc.property(jsonArb, (raw) => {
        const result = applyPatch(defaultSettings(), raw)
        if (result.ok) {
          expect(OPERATING_MODES).toContain(result.settings.mode)
          expect(Object.keys(result.settings.tiers).sort()).toEqual([...TIERS].sort())
          expect(typeof result.settings.inviteDismissed).toBe("boolean")
          expect(result.settings.sets.length).toBeLessThanOrEqual(MAX_SETS)
          const ids = result.settings.sets.map((entry) => entry.id)
          expect(new Set(ids).size).toBe(ids.length)
          for (const entry of result.settings.sets) {
            expect(isModelSetId(entry.id)).toBe(true)
            expect([...TIERS, "auto"]).not.toContain(entry.id)
          }
        } else {
          expect(result.errors.length).toBeGreaterThan(0)
          expect(result.errors.length).toBeLessThanOrEqual(6)
        }
      }),
      { numRuns: 300 },
    )
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})
