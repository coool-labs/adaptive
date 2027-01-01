/**
 * Settings module tests (ADP-029/032/036/005/069): v3 model-set shape
 * validation, migration-on-read from v0-v2 tiers/sets/pins, strict patch
 * validation, set helper invariants, and the store over a narrow storage seam.
 */
// covers: ["ADP-005", "ADP-028", "ADP-029", "ADP-032", "ADP-036", "ADP-069", "ADP-071", "ADP-072"]
import fc from "fast-check"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  DEFAULT_SET_ID,
  MAX_SET_DESCRIPTION,
  MAX_SET_LABEL,
  MAX_SET_MODELS,
  MAX_SETS,
  SETTINGS_KEY,
  SETTINGS_VERSION,
  STARTER_SETS,
  SettingsStore,
  applyPatch,
  defaultAfterDelete,
  defaultSettings,
  findDefaultSet,
  isSetUsable,
  migrateSettings,
  parseMode,
  parsePin,
  parseSets,
  replacementDefault,
} from "../../../src/state/settings/index.js"
import type {
  ModelSet,
  Settings,
  SettingsPatch,
  SettingsStorage,
} from "../../../src/state/settings/index.js"
import { OPERATING_MODES } from "../../../src/routing/scheduler/types.js"
import { MAX_MODEL_SET_ID, isModelSetId } from "../../../src/routing/set-policy/types.js"

function ref(providerID: string, id: string, variant?: string) {
  return variant === undefined ? { providerID, id } : { providerID, id, variant }
}

function set(overrides: Partial<ModelSet> = {}): ModelSet {
  return {
    id: "coding",
    label: "Coding",
    description: "",
    models: [ref("p", "m")],
    agentSelectable: true,
    ...overrides,
  }
}

const STORED: Settings = {
  version: 3,
  mode: "active",
  sets: [set(), set({ id: "review", label: "Review", models: [], agentSelectable: false })],
  retiredSetIds: [],
  defaultSetId: "coding",
  pin: { kind: "model", model: ref("p", "m", "high") },
  inviteDismissed: true,
}

const LEGACY_V2 = {
  version: 2,
  mode: "active",
  tiers: { quick: [ref("p", "m")], standard: [], advanced: [ref("q", "n", "max")] },
  sets: [set({ id: "coding", label: "Coding" })],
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

describe("runtime constants and starter sets", () => {
  test("settings key and schema version are pinned", () => {
    expect(SETTINGS_KEY).toBe("coool.adaptive/settings")
    expect(SETTINGS_VERSION).toBe(3)
    expect(DEFAULT_SET_ID).toBe("standard")
  })

  test("product bounds are pinned", () => {
    expect(MAX_SETS).toBe(16)
    expect(MAX_SET_MODELS).toBe(32)
    expect(MAX_SET_LABEL).toBe(48)
    expect(MAX_SET_DESCRIPTION).toBe(160)
    expect(MAX_MODEL_SET_ID).toBe(64)
  })

  test("starter sets are quick/standard/advanced, empty, selectable and described", () => {
    expect(STARTER_SETS.map((entry) => entry.id)).toEqual(["quick", "standard", "advanced"])
    for (const entry of STARTER_SETS) {
      expect(entry.models).toEqual([])
      expect(entry.agentSelectable).toBe(true)
      expect(entry.description.length).toBeGreaterThan(0)
      expect(isModelSetId(entry.id)).toBe(true)
    }
  })
})

describe("defaultSettings", () => {
  test("first install: observe mode, starter sets, standard default, off pin", () => {
    expect(defaultSettings()).toEqual({
      version: 3,
      mode: "observe",
      sets: STARTER_SETS,
      retiredSetIds: [],
      defaultSetId: "standard",
      pin: { kind: "off" },
      inviteDismissed: false,
    })
  })
})

describe("parseMode", () => {
  test("accepts each operating mode and rejects everything else", () => {
    for (const mode of OPERATING_MODES) expect(parseMode(mode)).toBe(mode)
    expect(parseMode("auto")).toBeUndefined()
    expect(parseMode("control")).toBeUndefined()
    expect(parseMode(1)).toBeUndefined()
    expect(parseMode(null)).toBeUndefined()
  })
})

describe("parsePin", () => {
  test("accepts the tri-state pins", () => {
    expect(parsePin({ kind: "off" })).toEqual({ kind: "off" })
    expect(parsePin({ kind: "set", setId: "coding" })).toEqual({ kind: "set", setId: "coding" })
    expect(parsePin({ kind: "model", model: ref("p", "m", "high") })).toEqual({
      kind: "model",
      model: ref("p", "m", "high"),
    })
  })

  test("drops an empty variant string and ignores extra fields", () => {
    expect(parsePin({ kind: "model", model: { providerID: "p", id: "m", variant: "" } })).toEqual({
      kind: "model",
      model: ref("p", "m"),
    })
    expect(parsePin({ kind: "model", model: { providerID: "p", id: "m", extra: true } })).toEqual({
      kind: "model",
      model: ref("p", "m"),
    })
  })

  test("rejects malformed pins, model refs and non-objects", () => {
    const invalid: unknown[] = [
      null,
      undefined,
      42,
      "off",
      [],
      {},
      { kind: "bogus" },
      { kind: "set" },
      { kind: "set", setId: "" },
      { kind: "set", setId: "Bad Id" },
      { kind: "set", setId: "auto" },
      { kind: "set", setId: 7 },
      { kind: "model" },
      { kind: "model", model: null },
      { kind: "model", model: 7 },
      { kind: "model", model: [] },
      { kind: "model", model: { providerID: "p" } },
      { kind: "model", model: { id: "m" } },
      { kind: "model", model: { providerID: "", id: "m" } },
      { kind: "model", model: { providerID: "p", id: "" } },
      { kind: "model", model: { providerID: "p", id: "m", variant: 7 } },
    ]
    for (const raw of invalid) expect(parsePin(raw)).toBeUndefined()
  })
})

describe("parseSets (read-path repair)", () => {
  test("keeps valid sets with trimmed label, description and normalized models", () => {
    const parsed = parseSets([
      {
        id: "coding",
        label: "  Coding  ",
        description: "  Day to day  ",
        models: [ref("p", "a"), ref("p", "a"), ref("", "x"), null, ref("p", "b")],
        agentSelectable: false,
      },
    ])
    expect(parsed).toEqual([
      {
        id: "coding",
        label: "Coding",
        description: "Day to day",
        models: [ref("p", "a"), ref("p", "b")],
        agentSelectable: false,
      },
    ])
  })

  test("defaults description to empty and agentSelectable to true; reads legacy resources", () => {
    const parsed = parseSets([
      { id: "coding", label: "Coding", resources: [ref("p", "a")] },
      { id: "raw", label: "Raw", description: 7, models: [], agentSelectable: "yes" },
    ])
    expect(parsed).toEqual([
      {
        id: "coding",
        label: "Coding",
        description: "",
        models: [ref("p", "a")],
        agentSelectable: true,
      },
      {
        id: "raw",
        label: "Raw",
        description: "",
        models: [],
        agentSelectable: true,
      },
    ])
  })

  test("truncates an oversized description instead of dropping the set", () => {
    const parsed = parseSets([
      {
        id: "coding",
        label: "Coding",
        description: "x".repeat(MAX_SET_DESCRIPTION + 10),
        models: [],
      },
    ])
    expect(parsed[0]?.description).toBe("x".repeat(MAX_SET_DESCRIPTION))
  })

  test("non-array input yields no sets and junk entries are dropped", () => {
    expect(parseSets(undefined)).toEqual([])
    expect(parseSets({ id: "coding" })).toEqual([])
    expect(parseSets("coding")).toEqual([])
    expect(parseSets([null, 7, "x", [], { id: "a" }])).toEqual([])
  })

  test("drops sets whose id is malformed or duplicated", () => {
    const parsed = parseSets([
      { id: "Bad Id", label: "Bad", models: [] },
      { id: "", label: "Empty", models: [] },
      { id: "x".repeat(MAX_MODEL_SET_ID + 1), label: "Long", models: [] },
      { id: 7, label: "Number", models: [] },
      { id: "auto", label: "Auto", models: [] },
      { id: "coding", label: "First", models: [] },
      { id: "coding", label: "Second", models: [ref("p", "m")] },
      { id: "standard", label: "Standard", models: [] },
    ])
    expect(parsed.map((entry) => entry.id)).toEqual(["coding", "standard"])
  })

  test("drops sets with missing/overlong labels or duplicate labels", () => {
    const parsed = parseSets([
      { id: "a", label: "", models: [] },
      { id: "b", label: "   ", models: [] },
      { id: "c", label: 7, models: [] },
      { id: "d", label: "x".repeat(MAX_SET_LABEL + 1), models: [] },
      { id: "e", models: [] },
      { id: "f", label: "Same", models: [] },
      { id: "g", label: "Same", models: [] },
      { id: "h", label: "x".repeat(MAX_SET_LABEL), models: [] },
    ])
    expect(parsed.map((entry) => entry.id)).toEqual(["f", "h"])
  })

  test("caps sets and models, with junk not consuming the cap", () => {
    const manySets = Array.from({ length: MAX_SETS + 5 }, (_, index) => ({
      id: `set-${String(index)}`,
      label: `Set ${String(index)}`,
      models: [],
    }))
    const parsed = parseSets([null, {}, ...manySets])
    expect(parsed).toHaveLength(MAX_SETS)
    expect(parsed[0]?.id).toBe("set-0")
    expect(parsed[MAX_SETS - 1]?.id).toBe(`set-${String(MAX_SETS - 1)}`)

    const manyModels = Array.from({ length: MAX_SET_MODELS + 10 }, (_, index) =>
      ref("p", String(index)),
    )
    const capped = parseSets([{ id: "capped", label: "Capped", models: [null, ...manyModels] }])[0]
    expect(capped?.models).toHaveLength(MAX_SET_MODELS)
    expect(capped?.models[0]).toEqual(ref("p", "0"))
  })

  test("non-array models become an empty list; a ModelSet round-trips unchanged", () => {
    expect(parseSets([{ id: "empty", label: "Empty", models: "nope" }])[0]?.models).toEqual([])
    const original = set({
      description: "desc",
      models: [ref("p", "a"), ref("p", "b", "high")],
      agentSelectable: false,
    })
    expect(parseSets([original])).toEqual([original])
    expect(parseSets(parseSets([original]))).toEqual([original])
  })
})

describe("set helpers", () => {
  test("isSetUsable requires existence and at least one model", () => {
    expect(isSetUsable(undefined)).toBe(false)
    expect(isSetUsable(set({ models: [] }))).toBe(false)
    expect(isSetUsable(set())).toBe(true)
  })

  test("findDefaultSet resolves null, missing, and existing defaults", () => {
    const sets = [set()]
    expect(findDefaultSet(sets, null)).toBeUndefined()
    expect(findDefaultSet(sets, "gone")).toBeUndefined()
    expect(findDefaultSet(sets, "coding")).toBe(sets[0])
  })

  test("defaultAfterDelete prefers first usable selectable, else first selectable, else null", () => {
    expect(
      defaultAfterDelete([
        set({ id: "pin", agentSelectable: false }),
        set({ id: "empty", models: [] }),
        set({ id: "usable" }),
      ]),
    ).toBe("usable")
    expect(
      defaultAfterDelete([
        set({ id: "pin", agentSelectable: false }),
        set({ id: "empty-a", models: [] }),
        set({ id: "empty-b", models: [] }),
      ]),
    ).toBe("empty-a")
    expect(defaultAfterDelete([set({ id: "pin", agentSelectable: false })])).toBeNull()
    expect(defaultAfterDelete([])).toBeNull()
  })

  test("replacementDefault keeps a different default and promotes when demoting the default", () => {
    const sets = [
      set({ id: "coding" }),
      set({ id: "pin", agentSelectable: false }),
      set({ id: "empty", models: [] }),
    ]
    expect(replacementDefault(sets, "coding", "other")).toBe("other")
    expect(replacementDefault(sets, "coding", null)).toBeNull()
    expect(replacementDefault(sets, "coding", "coding")).toBe("empty")
    expect(replacementDefault([set({ id: "coding" })], "coding", "coding")).toBeNull()
  })
})

describe("migrateSettings", () => {
  test("empty/absent and wrong-version records fall back to defaults", () => {
    expect(migrateSettings(undefined)).toEqual(defaultSettings())
    expect(migrateSettings(null)).toEqual(defaultSettings())
    expect(migrateSettings(42)).toEqual(defaultSettings())
    expect(migrateSettings("junk")).toEqual(defaultSettings())
    expect(migrateSettings({ version: 4, mode: "active" })).toEqual(defaultSettings())
    expect(migrateSettings({ version: "3", mode: "active" })).toEqual(defaultSettings())
  })

  test("v0 versionless draft migrates tiers to starter sets, default standard", () => {
    const migrated = migrateSettings({
      mode: "active",
      tiers: { standard: [ref("p", "m")] },
      pin: { providerID: "p", id: "m" },
      inviteDismissed: true,
    })
    expect(migrated).toEqual({
      version: 3,
      mode: "active",
      sets: STARTER_SETS.map((starter, index) => ({
        ...starter,
        models: index === 1 ? [ref("p", "m")] : [],
      })),
      retiredSetIds: [],
      defaultSetId: "standard",
      pin: { kind: "model", model: ref("p", "m") },
      inviteDismissed: true,
    })
  })

  test("version 0 migrates like versionless; legacy control mode becomes active", () => {
    expect(migrateSettings({ version: 0, mode: "control" }).mode).toBe("active")
    expect(migrateSettings({ version: 1, mode: "off" }).mode).toBe("off")
  })

  test("v1/v2 tiers become agent-selectable sets; old manual sets stay Pin-only", () => {
    const migrated = migrateSettings(LEGACY_V2)
    expect(migrated.version).toBe(3)
    expect(migrated.mode).toBe("active")
    expect(migrated.sets.map((entry) => [entry.id, entry.agentSelectable])).toEqual([
      ["quick", true],
      ["standard", true],
      ["advanced", true],
      ["coding", false],
    ])
    expect(migrated.sets[0]?.models).toEqual([ref("p", "m")])
    expect(migrated.sets[2]?.models).toEqual([ref("q", "n", "max")])
    expect(migrated.defaultSetId).toBe("standard")
    expect(migrated.pin).toEqual({ kind: "model", model: ref("p", "m", "high") })
    expect(migrated.inviteDismissed).toBe(true)
  })

  test("legacy manual sets never collide with migrated tier ids or labels", () => {
    const migrated = migrateSettings({
      version: 2,
      mode: "observe",
      tiers: {},
      sets: [
        { id: "standard", label: "My Standard", resources: [ref("p", "m")] },
        { id: "custom", label: "Standard", resources: [ref("p", "m")] },
        { id: "other", label: "Other", resources: [] },
      ],
    })
    expect(migrated.sets.map((entry) => entry.id)).toEqual([
      "quick",
      "standard",
      "advanced",
      "other",
    ])
    expect(migrated.sets.find((entry) => entry.id === "other")?.agentSelectable).toBe(false)
  })

  test("legacy record with unusable fields falls back per field", () => {
    const migrated = migrateSettings({
      version: 1,
      mode: "auto",
      tiers: "nope",
      pin: 7,
      inviteDismissed: "yes",
    })
    expect(migrated.mode).toBe("observe")
    expect(migrated.sets).toEqual(STARTER_SETS.map((entry) => ({ ...entry, models: [] })))
    expect(migrated.pin).toEqual({ kind: "off" })
    expect(migrated.inviteDismissed).toBe(false)
  })

  test("legacy settings cap the combined tier and manual sets at MAX_SETS", () => {
    const manual = Array.from({ length: MAX_SETS + 5 }, (_, index) => ({
      id: `set-${String(index)}`,
      label: `Set ${String(index)}`,
      resources: [],
    }))
    const migrated = migrateSettings({ version: 2, tiers: {}, sets: manual })
    expect(migrated.sets).toHaveLength(MAX_SETS)
    expect(migrated.sets.slice(0, 3).map((entry) => entry.id)).toEqual([
      "quick",
      "standard",
      "advanced",
    ])
  })

  test("v3 record validates field-wise, drops a missing/invalid/default-pin-only default", () => {
    expect(migrateSettings(STORED)).toEqual(STORED)
    const migrated = migrateSettings({
      version: 3,
      mode: "control",
      sets: [
        { ...set(), description: "desc" },
        set({ id: "pin", label: "Pin", agentSelectable: false }),
      ],
      retiredSetIds: ["coding", "old"],
      defaultSetId: "pin",
      pin: { kind: "bogus" },
      inviteDismissed: true,
    })
    expect(migrated.mode).toBe("active")
    expect(migrated.defaultSetId).toBeNull()
    expect(migrated.pin).toEqual({ kind: "off" })
    expect(migrated.sets).toHaveLength(2)
  })

  test("v3 default accepts a selectable empty set, rejects non-strings and unknown ids", () => {
    const emptySet = set({ id: "empty", label: "Empty", models: [] })
    expect(
      migrateSettings({ version: 3, sets: [emptySet], defaultSetId: "empty" }).defaultSetId,
    ).toBe("empty")
    expect(
      migrateSettings({ version: 3, sets: [emptySet], defaultSetId: "gone" }).defaultSetId,
    ).toBeNull()
    expect(
      migrateSettings({ version: 3, sets: [emptySet], defaultSetId: 7 }).defaultSetId,
    ).toBeNull()
    expect(migrateSettings({ version: 3, sets: [emptySet] }).defaultSetId).toBeNull()
  })

  test("v3 retiredSetIds keeps valid unique absent ids, bounded to the newest 256", () => {
    const many = Array.from({ length: 300 }, (_, index) => `old-${String(index)}`)
    const migrated = migrateSettings({
      version: 3,
      sets: [set()],
      retiredSetIds: ["dup", "dup", 7, "coding", "Bad Id", ...many, "gone"],
    })
    expect(migrated.retiredSetIds).not.toContain("coding")
    expect(migrated.retiredSetIds).toContain("gone")
    expect(migrated.retiredSetIds).toHaveLength(256)
    expect(migrated.retiredSetIds.at(-1)).toBe("gone")
    expect(migrateSettings({ version: 3, sets: [], retiredSetIds: "nope" }).retiredSetIds).toEqual(
      [],
    )
  })

  test("v3 keeps valid pins (off, model, set) and repairs invalid sets", () => {
    expect(
      migrateSettings({ version: 3, sets: [], pin: { kind: "set", setId: "gone" } }).pin,
    ).toEqual({
      kind: "set",
      setId: "gone",
    })
    expect(migrateSettings({ version: 3, sets: [set()], pin: { kind: "off" } }).pin).toEqual({
      kind: "off",
    })
    expect(
      migrateSettings({ version: 3, sets: [{ id: "Bad", label: "x", models: [] }, set()] }).sets,
    ).toEqual([set()])
  })
})

describe("applyPatch", () => {
  test("non-object patch rejected; empty patch returns equal settings", () => {
    expect(applyPatch(defaultSettings(), null)).toEqual({ ok: false, errors: ["invalid patch"] })
    expect(applyPatch(defaultSettings(), 3)).toEqual({ ok: false, errors: ["invalid patch"] })
    expect(applyPatch(STORED, {})).toEqual({ ok: true, settings: STORED })
  })

  test.each(["off", "observe", "active"] as const)("updates mode to %s", (mode) => {
    expect(applyPatch(defaultSettings(), { mode })).toEqual({
      ok: true,
      settings: { ...defaultSettings(), mode },
    })
  })

  test("rejects the legacy mode name and updates inviteDismissed", () => {
    expect(applyPatch(defaultSettings(), { mode: "control" })).toEqual({
      ok: false,
      errors: ["invalid mode"],
    })
    const result = applyPatch(defaultSettings(), { inviteDismissed: true })
    expect(result.ok && result.settings.inviteDismissed).toBe(true)
    expect(applyPatch(defaultSettings(), { inviteDismissed: "yes" })).toEqual({
      ok: false,
      errors: ["invalid inviteDismissed"],
    })
  })

  test("updates the pin tri-state; absent leaves it", () => {
    const pinned = applyPatch(defaultSettings(), { pin: { kind: "model", model: ref("p", "m") } })
    expect(pinned.ok && pinned.settings.pin).toEqual({ kind: "model", model: ref("p", "m") })
    const setPin = applyPatch(STORED, { pin: { kind: "set", setId: "coding" } })
    expect(setPin.ok && setPin.settings.pin).toEqual({ kind: "set", setId: "coding" })
    const cleared = applyPatch(STORED, { pin: { kind: "off" } })
    expect(cleared.ok && cleared.settings.pin).toEqual({ kind: "off" })
    expect(applyPatch(STORED, { pin: "nope" })).toEqual({
      ok: false,
      errors: ["invalid pin"],
    })
  })

  test("replaces sets and accepts [] to clear every set with defaultSetId null", () => {
    const replaced = applyPatch(STORED, {
      sets: [set({ id: "solo", label: "Solo", models: [ref("q", "n")] })],
      defaultSetId: "solo",
    })
    expect(replaced.ok && replaced.settings.sets).toEqual([
      set({ id: "solo", label: "Solo", models: [ref("q", "n")] }),
    ])
    const cleared = applyPatch(STORED, { sets: [], defaultSetId: null })
    expect(cleared.ok && cleared.settings.sets).toEqual([])
    expect(cleared.ok && cleared.settings.defaultSetId).toBeNull()
  })

  test("clearing sets while leaving a default pointing at a removed set is rejected", () => {
    expect(applyPatch(STORED, { sets: [] })).toEqual({
      ok: false,
      errors: ['invalid defaultSetId: no set named "coding"'],
    })
  })

  test("defaultSetId patch accepts a selectable empty set, rejects missing/non-selectable/non-string", () => {
    const emptySet = set({ id: "empty", label: "Empty", models: [] })
    const base = {
      ...defaultSettings(),
      sets: [emptySet, set({ id: "pin", label: "Pin", agentSelectable: false })],
      defaultSetId: "empty",
    }
    expect(applyPatch(base, { defaultSetId: "empty" })).toMatchObject({
      ok: true,
      settings: { defaultSetId: "empty" },
    })
    expect(applyPatch(base, { defaultSetId: "gone" })).toEqual({
      ok: false,
      errors: ['invalid defaultSetId: no set named "gone"'],
    })
    expect(applyPatch(base, { defaultSetId: "pin" })).toEqual({
      ok: false,
      errors: [
        'invalid defaultSetId: "pin" is Pin only; the default set must be selectable by the agent',
      ],
    })
    expect(applyPatch(base, { defaultSetId: 7 })).toEqual({
      ok: false,
      errors: ["invalid defaultSetId: must be a set id or null"],
    })
  })

  test("accepts all five patch fields in one call", () => {
    const result = applyPatch(defaultSettings(), {
      mode: "active",
      sets: [set()],
      defaultSetId: "coding",
      pin: { kind: "model", model: ref("p", "m", "high") },
      inviteDismissed: true,
    })
    expect(result).toEqual({
      ok: true,
      settings: {
        version: 3,
        mode: "active",
        sets: [set()],
        retiredSetIds: ["quick", "standard", "advanced"],
        defaultSetId: "coding",
        pin: { kind: "model", model: ref("p", "m", "high") },
        inviteDismissed: true,
      },
    })
  })

  test("rejects an explicit set pin to a missing or empty set", () => {
    expect(applyPatch(STORED, { pin: { kind: "set", setId: "gone" } })).toEqual({
      ok: false,
      errors: ['invalid pin: no model set named "gone"'],
    })
    const empty = {
      ...defaultSettings(),
      sets: [set({ id: "empty", label: "Empty", models: [] })],
      defaultSetId: "empty",
    }
    expect(applyPatch(empty, { pin: { kind: "set", setId: "empty" } })).toEqual({
      ok: false,
      errors: ['invalid pin: model set "empty" has no models'],
    })
  })

  test("retires removed set ids and rejects reusing them", () => {
    const deleted = applyPatch(STORED, {
      sets: [set({ id: "review", label: "Review" })],
      defaultSetId: "review",
    })
    expect(deleted.ok && deleted.settings.retiredSetIds).toEqual(["coding"])
    if (!deleted.ok) throw new Error("expected delete")
    expect(deleted.settings.retiredSetIds).toEqual(["coding"])
    expect(
      applyPatch(deleted.settings, {
        sets: [
          set({ id: "review", label: "Review" }),
          set({ id: "coding", label: "Coding again" }),
        ],
        defaultSetId: "review",
      }),
    ).toEqual({
      ok: false,
      errors: [
        'invalid sets[1].id: "coding" was already used by a deleted set and cannot be reused',
      ],
    })
  })

  test("retired set ids stay bounded and re-adding an existing id does not retire it", () => {
    const base = {
      ...defaultSettings(),
      sets: [],
      retiredSetIds: Array.from({ length: 256 }, (_, index) => `old-${String(index)}`),
      defaultSetId: null,
    }
    const added = applyPatch(base, {
      sets: [set({ id: "fresh", label: "Fresh" })],
      defaultSetId: "fresh",
    })
    expect(added.ok && added.settings.retiredSetIds.at(-1)).toBe("old-255")
    expect(added.ok && added.settings.retiredSetIds.length).toBe(256)
    const oneLeft = applyPatch(base, {
      sets: [set({ id: "fresh", label: "Fresh" })],
      defaultSetId: "fresh",
    })
    expect(oneLeft.ok).toBe(true)
    const both = applyPatch(
      {
        ...defaultSettings(),
        sets: [set({ id: "keep", label: "Keep" }), set({ id: "drop", label: "Drop" })],
        defaultSetId: "keep",
      },
      { sets: [set({ id: "keep", label: "Keep" })], defaultSetId: "keep" },
    )
    expect(both.ok && both.settings.retiredSetIds).toEqual(["drop"])
  })

  test("sets patch validation: non-array, too many, non-record", () => {
    expect(applyPatch(defaultSettings(), { sets: "nope" })).toEqual({
      ok: false,
      errors: ["invalid sets"],
    })
    const tooMany = Array.from({ length: MAX_SETS + 1 }, (_, index) =>
      set({ id: `set-${String(index)}`, label: `Set ${String(index)}`, models: [] }),
    )
    expect(applyPatch(defaultSettings(), { sets: tooMany })).toEqual({
      ok: false,
      errors: [`invalid sets: more than ${String(MAX_SETS)} entries`],
    })
    expect(applyPatch(defaultSettings(), { sets: [null] })).toEqual({
      ok: false,
      errors: ["invalid sets[0]"],
    })
  })

  test("sets patch rejects malformed ids with bounded value descriptions", () => {
    const longBad = `Bad ${"x".repeat(80)}`
    const cases: readonly (readonly [unknown, string])[] = [
      [null, "invalid sets[0].id: null"],
      [7, "invalid sets[0].id: 7"],
      [true, "invalid sets[0].id: true"],
      [{}, "invalid sets[0].id: object"],
      [undefined, "invalid sets[0].id: undefined"],
      ["Bad Id", 'invalid sets[0].id: "Bad Id"'],
      ["auto", 'invalid sets[0].id: "auto"'],
      [longBad, `invalid sets[0].id: ${JSON.stringify(longBad).slice(0, 64)}…`],
    ]
    for (const [id, error] of cases) {
      expect(
        applyPatch(defaultSettings(), {
          sets: [{ id, label: "x", description: "", models: [], agentSelectable: true }],
        }),
      ).toEqual({ ok: false, errors: [error] })
    }
  })

  test("sets patch rejects duplicate ids and duplicate labels", () => {
    expect(
      applyPatch(defaultSettings(), {
        sets: [
          set({ id: "one", label: "One", models: [] }),
          set({ id: "one", label: "Two", models: [] }),
        ],
      }),
    ).toEqual({ ok: false, errors: ['invalid sets[1].id: duplicate "one"'] })
    expect(
      applyPatch(defaultSettings(), {
        sets: [
          set({ id: "one", label: "Same", models: [] }),
          set({ id: "two", label: "Same", models: [] }),
        ],
      }),
    ).toEqual({ ok: false, errors: ['invalid sets[1].label: duplicate "Same"'] })
  })

  test("sets patch rejects invalid labels", () => {
    for (const label of [undefined, "", "   ", 7, "x".repeat(MAX_SET_LABEL + 1)]) {
      expect(
        applyPatch(defaultSettings(), {
          sets: [{ id: "coding", label, description: "", models: [], agentSelectable: true }],
        }),
      ).toEqual({
        ok: false,
        errors: [`invalid sets[0].label: must be 1-${String(MAX_SET_LABEL)} characters`],
      })
    }
  })

  test("sets patch trims label and description, rejects non-string or overlong description", () => {
    const ok = applyPatch(defaultSettings(), {
      sets: [
        {
          id: "coding",
          label: "  Coding ",
          description: "  Hello  ",
          models: [],
          agentSelectable: true,
        },
      ],
      defaultSetId: "coding",
    })
    expect(ok.ok && ok.settings.sets[0]).toEqual({
      id: "coding",
      label: "Coding",
      description: "Hello",
      models: [],
      agentSelectable: true,
    })
    expect(
      applyPatch(defaultSettings(), {
        sets: [
          { id: "coding", label: "Coding", description: 7, models: [], agentSelectable: true },
        ],
      }),
    ).toEqual({
      ok: false,
      errors: ["invalid sets[0].description: must be a string"],
    })
    expect(
      applyPatch(defaultSettings(), {
        sets: [
          {
            id: "coding",
            label: "Coding",
            description: "x".repeat(MAX_SET_DESCRIPTION + 1),
            models: [],
            agentSelectable: true,
          },
        ],
      }),
    ).toEqual({
      ok: false,
      errors: [`invalid sets[0].description: more than ${String(MAX_SET_DESCRIPTION)} characters`],
    })
  })

  test("sets patch rejects non-array/oversized models, invalid refs, duplicate models, invalid selectable", () => {
    const base = { id: "coding", label: "Coding", description: "", agentSelectable: true }
    expect(applyPatch(defaultSettings(), { sets: [{ ...base, models: "nope" }] })).toEqual({
      ok: false,
      errors: ["invalid sets[0].models: must be an array"],
    })
    const tooMany = Array.from({ length: MAX_SET_MODELS + 1 }, (_, index) =>
      ref("p", String(index)),
    )
    expect(applyPatch(defaultSettings(), { sets: [{ ...base, models: tooMany }] })).toEqual({
      ok: false,
      errors: [`invalid sets[0].models: more than ${String(MAX_SET_MODELS)} entries`],
    })
    expect(applyPatch(defaultSettings(), { sets: [{ ...base, models: [null] }] })).toEqual({
      ok: false,
      errors: ["invalid sets[0].models[0]"],
    })
    expect(
      applyPatch(defaultSettings(), {
        sets: [{ ...base, models: [ref("p", "a"), ref("p", "a")] }],
      }),
    ).toEqual({ ok: false, errors: ["invalid sets[0].models[1]: duplicate model"] })
    expect(
      applyPatch(defaultSettings(), {
        sets: [{ ...base, models: [ref("p", "a"), ref("p", "a", "high")] }],
        defaultSetId: "coding",
      }).ok,
    ).toBe(true)
    expect(
      applyPatch(defaultSettings(), {
        sets: [{ ...base, models: [], agentSelectable: "yes" }],
      }),
    ).toEqual({
      ok: false,
      errors: ["invalid sets[0].agentSelectable: must be a boolean"],
    })
  })

  test("invalid fields collect errors in field order; valid fields still reported", () => {
    const bad = {
      mode: "auto",
      sets: "nope",
      defaultSetId: 7,
      pin: "nope",
      inviteDismissed: "yes",
    } as unknown as SettingsPatch
    expect(applyPatch(defaultSettings(), bad)).toEqual({
      ok: false,
      errors: [
        "invalid mode",
        "invalid sets",
        "invalid defaultSetId: must be a set id or null",
        "invalid pin",
        "invalid inviteDismissed",
      ],
    })
    const partial = {
      mode: "active",
      sets: 3,
      pin: 3,
      inviteDismissed: true,
    } as unknown as SettingsPatch
    expect(applyPatch(defaultSettings(), partial)).toEqual({
      ok: false,
      errors: ["invalid sets", "invalid pin"],
    })
  })

  test("never mutates the current settings", () => {
    const snapshot = structuredClone(STORED)
    applyPatch(STORED, { mode: "off", pin: { kind: "model", model: ref("q", "n") } })
    expect(STORED).toEqual(snapshot)
  })
})

describe("SettingsStore", () => {
  test("loads and migrates a legacy persisted record", async () => {
    const storage = new FakeStorage()
    storage.seed({
      version: 1,
      mode: "control",
      tiers: { standard: [ref("p", "m")] },
    })
    const store = new SettingsStore(storage)
    const loaded = await store.load()
    expect(loaded.mode).toBe("active")
    expect(loaded.sets.find((entry) => entry.id === "standard")?.models).toEqual([ref("p", "m")])
    expect(loaded.defaultSetId).toBe("standard")
    expect(store.get()).toBe(loaded)
  })

  test("first install: absent record loads defaults; snapshot defaults before load", async () => {
    const store = new SettingsStore(new FakeStorage())
    expect(store.get()).toEqual(defaultSettings())
    expect(await store.load()).toEqual(defaultSettings())
  })

  test("read failure fails open to defaults (ADP-031)", async () => {
    const storage = new FakeStorage()
    storage.seed(STORED)
    storage.failRead()
    const store = new SettingsStore(storage)
    expect(await store.load()).toEqual(defaultSettings())
  })

  test("update validates, persists, then adopts", async () => {
    const storage = new FakeStorage()
    const store = new SettingsStore(storage)
    await store.load()
    const result = await store.update({ mode: "active" })
    expect(result.ok).toBe(true)
    expect(store.get().mode).toBe("active")
    expect(storage.writes).toBe(1)
    expect(await storage.read()).toEqual(store.get())
  })

  test("update persists model sets and default changes", async () => {
    const storage = new FakeStorage()
    const store = new SettingsStore(storage)
    await store.load()
    const result = await store.update({ sets: [set()], defaultSetId: "coding" })
    expect(result.ok).toBe(true)
    expect(store.get().sets).toEqual([set()])
    expect(store.get().defaultSetId).toBe("coding")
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
      sets: [set({ id: "auto", label: "Auto", models: [] })],
    })
    expect(result.ok).toBe(false)
    expect(store.get().sets).toEqual(STORED.sets)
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
  const refArb = fc.record({
    providerID: fc.string({ minLength: 1 }),
    id: fc.string({ minLength: 1 }),
    variant: fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
  })

  test("migrateSettings is total, deterministic, and reaches a v3 fixed point", () => {
    fc.assert(
      fc.property(jsonArb, (raw) => {
        const first = migrateSettings(raw)
        const second = migrateSettings(raw)
        expect(first).toEqual(second)
        expect(first.version).toBe(3)
        expect(OPERATING_MODES).toContain(first.mode)
        expect(isPinLike(first.pin)).toBe(true)
        expect(JSON.stringify(migrateSettings(JSON.parse(JSON.stringify(first))))).toBe(
          JSON.stringify(first),
        )
      }),
      { numRuns: 300 },
    )
  })

  test("parseSets yields valid, unique, bounded sets that are a fixed point", () => {
    const setArb = fc.record({
      id: fc.oneof(
        fc.string({ minLength: 0, maxLength: 80 }),
        fc.constantFrom("coding", "review", "quick", "auto", "Bad Id"),
      ),
      label: fc.oneof(fc.string({ maxLength: 80 }), fc.integer(), fc.constant(null)),
      description: fc.oneof(fc.string({ maxLength: 200 }), fc.integer(), fc.constant(null)),
      models: fc.oneof(fc.array(refArb, { maxLength: 40 }), fc.constant("nope"), fc.constant(null)),
      agentSelectable: fc.oneof(fc.boolean(), fc.constant("yes")),
    })
    fc.assert(
      fc.property(fc.array(setArb, { maxLength: 20 }), (raw) => {
        const parsed = parseSets(raw)
        expect(parsed.length).toBeLessThanOrEqual(MAX_SETS)
        const ids = parsed.map((entry) => entry.id)
        expect(new Set(ids).size).toBe(ids.length)
        const labels = parsed.map((entry) => entry.label)
        expect(new Set(labels).size).toBe(labels.length)
        for (const entry of parsed) {
          expect(isModelSetId(entry.id)).toBe(true)
          expect(entry.label.length).toBeGreaterThan(0)
          expect(entry.label.length).toBeLessThanOrEqual(MAX_SET_LABEL)
          expect(entry.description.length).toBeLessThanOrEqual(MAX_SET_DESCRIPTION)
          expect(entry.models.length).toBeLessThanOrEqual(MAX_SET_MODELS)
          const modelIds = entry.models.map((r) => `${r.providerID}|${r.id}|${r.variant ?? ""}`)
          expect(new Set(modelIds).size).toBe(modelIds.length)
          expect(typeof entry.agentSelectable).toBe("boolean")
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
          expect(typeof result.settings.inviteDismissed).toBe("boolean")
          expect(result.settings.sets.length).toBeLessThanOrEqual(MAX_SETS)
          const ids = result.settings.sets.map((entry) => entry.id)
          expect(new Set(ids).size).toBe(ids.length)
          for (const entry of result.settings.sets) {
            expect(isModelSetId(entry.id)).toBe(true)
          }
          if (result.settings.defaultSetId !== null) {
            const defaultSet = result.settings.sets.find(
              (entry) => entry.id === result.settings.defaultSetId,
            )
            expect(defaultSet?.agentSelectable).toBe(true)
          }
        } else {
          expect(result.errors.length).toBeGreaterThan(0)
          expect(result.errors.length).toBeLessThanOrEqual(6)
        }
      }),
      { numRuns: 300 },
    )
  })

  test("applyPatch never mutates the input settings under arbitrary patches", () => {
    fc.assert(
      fc.property(jsonArb, (raw) => {
        const before = structuredClone(STORED)
        applyPatch(STORED, raw)
        expect(STORED).toEqual(before)
      }),
      { numRuns: 100 },
    )
  })
})

function isPinLike(pin: unknown): boolean {
  if (typeof pin !== "object" || pin === null) return false
  const kind = (pin as Record<string, unknown>)["kind"]
  return kind === "off" || kind === "model" || kind === "set"
}

afterEach(() => {
  vi.restoreAllMocks()
})
