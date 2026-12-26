// covers: ["ADP-033", "ADP-066"]
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import {
  healthTag,
  modelPickerOptions,
  modelsMenuOptions,
  moveResource,
  moveResourceToTop,
  removeResource,
  resourceEditorOptions,
  resourceLabel,
  routeDisplayLabel,
  routeLabel,
  setEditorOptions,
  tierEditorOptions,
  tierMenuOptions,
  variantOptions,
  type ModelSummary,
} from "../../src/flow/tiers.js"
import type { ModelSet, Settings } from "../../src/state/settings/index.js"
import { SETTINGS_VERSION, defaultSettings } from "../../src/state/settings/index.js"
import type { ModelRef } from "../../src/routing/work-unit/types.js"
import type { ResourceStatus, SetStatus, StatusSnapshot } from "../../src/status.js"

function resourceStatus(providerID: string, id: string): ResourceStatus {
  return {
    ref: ref(providerID, id),
    health: "healthy",
    breaker: "closed",
    windowed: false,
    windowUntil: null,
    usedPercent: null,
    resetAt: null,
  }
}

function ref(providerID: string, id: string, variant?: string): ModelRef {
  return variant === undefined ? { providerID, id } : { providerID, id, variant }
}

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    version: SETTINGS_VERSION,
    mode: "observe",
    tiers: { quick: [], standard: [], advanced: [] },
    sets: [],
    pin: null,
    agentTiers: {},
    inviteDismissed: true,
    ...overrides,
  }
}

function modelSet(id: string, label: string, resources: readonly ModelRef[] = []): ModelSet {
  return { id, label, resources }
}

function setStatus(set: ModelSet, resources: readonly ResourceStatus[]): SetStatus {
  return {
    id: set.id,
    label: set.label,
    resources,
    exists: true,
  }
}

describe("resourceLabel", () => {
  it("formats provider/model with an @variant suffix", () => {
    expect(resourceLabel(ref("prov", "m"))).toBe("prov/m")
    expect(resourceLabel(ref("prov", "m", "high"))).toBe("prov/m@high")
  })
})

describe("healthTag", () => {
  const base: ResourceStatus = {
    ref: ref("p", "m"),
    health: "healthy",
    breaker: "closed",
    windowed: false,
    windowUntil: null,
    usedPercent: null,
    resetAt: null,
  }

  it("is empty for healthy closed unwindowed resources and missing status", () => {
    expect(healthTag(undefined)).toBe("")
    expect(healthTag(base)).toBe("")
  })

  it("renders health, breaker, and window tags", () => {
    expect(healthTag({ ...base, health: "unavailable" })).toBe(" [unavailable]")
    expect(healthTag({ ...base, breaker: "open" })).toBe(" [breaker-open]")
    expect(healthTag({ ...base, breaker: "half_open" })).toBe(" [half-open]")
    expect(healthTag({ ...base, windowed: true })).toBe(" [windowed]")
    expect(healthTag({ ...base, health: "degraded", breaker: "open", windowed: true })).toBe(
      " [degraded, breaker-open, windowed]",
    )
  })
})

describe("route labels", () => {
  it("routeLabel is the short, catalog-free form", () => {
    expect(routeLabel({ kind: "tier", tier: "quick" })).toBe("quick")
    expect(routeLabel({ kind: "set", id: "opus" })).toBe("set:opus")
  })

  it("routeDisplayLabel resolves a set id to its current user label", () => {
    const sets = [modelSet("opus", "Opus only")]
    expect(routeDisplayLabel({ kind: "tier", tier: "standard" }, sets)).toBe("standard")
    expect(routeDisplayLabel({ kind: "set", id: "opus" }, sets)).toBe("Opus only")
  })

  it("routeDisplayLabel names a missing set instead of hiding the reference", () => {
    expect(routeDisplayLabel({ kind: "set", id: "gone" }, [])).toBe("gone (missing)")
    expect(routeDisplayLabel({ kind: "set", id: "gone" }, [modelSet("opus", "Opus")])).toBe(
      "gone (missing)",
    )
  })
})

describe("tier menus", () => {
  it("tierMenuOptions shows per-tier counts", () => {
    const status: StatusSnapshot = {
      mode: "observe",
      pin: null,
      tiers: {
        quick: [resourceStatus("p", "a")],
        standard: [resourceStatus("p", "b"), resourceStatus("p", "c")],
        advanced: [],
      },
      sets: [],
      parked: 0,
      waiting: [],
      held: [],
      receipts: 0,
    }
    expect(tierMenuOptions(status)).toEqual([
      { title: "quick (1)", value: "quick", description: "p/a" },
      { title: "standard (2)", value: "standard", description: "p/b · p/c" },
      {
        title: "advanced (0)",
        value: "advanced",
        description: "(empty — add models to enable routing)",
      },
    ])
  })

  it("tierEditorOptions lists add, tagged resources, and back", () => {
    const config: Settings = settings({
      tiers: { ...defaultSettings().tiers, standard: [ref("prov", "a"), ref("prov", "b", "v")] },
    })
    const status: StatusSnapshot = {
      mode: "observe",
      pin: null,
      tiers: {
        quick: [],
        standard: [
          {
            ref: ref("prov", "a"),
            health: "unavailable",
            breaker: "closed",
            windowed: false,
            windowUntil: null,
            usedPercent: null,
            resetAt: null,
          },
          {
            ref: ref("prov", "b", "v"),
            health: "healthy",
            breaker: "closed",
            windowed: false,
            windowUntil: null,
            usedPercent: null,
            resetAt: null,
          },
        ],
        advanced: [],
      },
      sets: [],
      parked: 0,
      waiting: [],
      held: [],
      receipts: 0,
    }
    const options = tierEditorOptions(config, "standard", status, "Search OpenCode models")
    expect(options).toHaveLength(3)
    expect(options[0]?.title).toBe("Add model…")
    expect(options[1]?.title).toBe("prov/a [unavailable]")
    expect(options[2]?.title).toBe("prov/b@v")
    expect(options[1]?.value).toEqual({ kind: "resource", index: 0, ref: ref("prov", "a") })
  })

  it("tierEditorOptions works without a status snapshot", () => {
    const config: Settings = settings({
      tiers: { ...defaultSettings().tiers, quick: [ref("p", "m")] },
    })
    const options = tierEditorOptions(config, "quick", undefined, "Search OpenCode models")
    expect(options[1]?.title).toBe("p/m")
  })
})

describe("models menu", () => {
  it("lists the tiers, then every set, then the new-set row", () => {
    const status: StatusSnapshot = {
      mode: "observe",
      pin: null,
      tiers: {
        quick: [resourceStatus("p", "a")],
        standard: [],
        advanced: [],
      },
      sets: [
        {
          id: "opus",
          label: "Opus only",
          resources: [resourceStatus("p", "b")],
          exists: true,
        },
        { id: "cheap", label: "Cheap", resources: [], exists: true },
      ],
      parked: 0,
      waiting: [],
      held: [],
      receipts: 0,
    }
    expect(modelsMenuOptions(status, true)).toEqual([
      {
        title: "quick (1)",
        value: { kind: "tier", tier: "quick" },
        description: "automatic tier · p/a",
      },
      {
        title: "standard (0)",
        value: { kind: "tier", tier: "standard" },
        description: "automatic tier · empty — add models",
      },
      {
        title: "advanced (0)",
        value: { kind: "tier", tier: "advanced" },
        description: "automatic tier · empty — add models",
      },
      {
        title: "Opus only (1)",
        value: { kind: "set", id: "opus" },
        description: "your model set · p/b",
      },
      {
        title: "Cheap (0)",
        value: { kind: "set", id: "cheap" },
        description: "your model set · empty — add models",
      },
      {
        title: "New model set…",
        value: { kind: "new-set" },
        description: "a named list you choose for a session",
      },
    ])
  })

  it("skips a held deleted set that only the status table explains", () => {
    const status: StatusSnapshot = {
      mode: "active",
      pin: null,
      tiers: { quick: [], standard: [], advanced: [] },
      sets: [
        { id: "opus", label: "Opus only", resources: [], exists: true },
        { id: "gone", label: "gone", resources: [], exists: false },
      ],
      parked: 1,
      waiting: [],
      held: [],
      receipts: 0,
    }
    const options = modelsMenuOptions(status, true)
    expect(options.map((option) => option.value)).toEqual([
      { kind: "tier", tier: "quick" },
      { kind: "tier", tier: "standard" },
      { kind: "tier", tier: "advanced" },
      { kind: "set", id: "opus" },
      { kind: "new-set" },
    ])
  })

  it("keeps the new-set row last even with no sets", () => {
    const status: StatusSnapshot = {
      mode: "observe",
      pin: null,
      tiers: { quick: [], standard: [], advanced: [] },
      sets: [],
      parked: 0,
      waiting: [],
      held: [],
      receipts: 0,
    }
    const options = modelsMenuOptions(status, true)
    expect(options).toHaveLength(4)
    expect(options.at(-1)?.value).toEqual({ kind: "new-set" })
  })

  it("shows only the automatic tiers on a tier-only host", () => {
    const status: StatusSnapshot = {
      mode: "observe",
      pin: null,
      tiers: { quick: [], standard: [], advanced: [] },
      sets: [{ id: "opus", label: "Opus only", resources: [], exists: true }],
      parked: 0,
      waiting: [],
      held: [],
      receipts: 0,
    }
    const options = modelsMenuOptions(status, false)
    expect(options.map((option) => option.value)).toEqual([
      { kind: "tier", tier: "quick" },
      { kind: "tier", tier: "standard" },
      { kind: "tier", tier: "advanced" },
    ])
    expect(options.map((option) => option.title)).not.toContain("Opus only (0)")
    expect(options.map((option) => option.title)).not.toContain("New model set…")
  })
})

describe("set editor", () => {
  const set = modelSet("opus", "Opus only", [ref("prov", "a"), ref("prov", "b", "v")])

  it("lists the resources, then rename and delete", () => {
    const options = setEditorOptions(
      set,
      setStatus(set, [resourceStatus("prov", "a"), resourceStatus("prov", "b")]),
      "Search OpenCode models",
    )
    expect(options.map((option) => option.title)).toEqual([
      "Add model…",
      "prov/a",
      "prov/b@v",
      "Rename set…",
      "Delete set…",
    ])
    expect(options.map((option) => option.value)).toEqual([
      { kind: "add" },
      { kind: "resource", index: 0, ref: ref("prov", "a") },
      { kind: "resource", index: 1, ref: ref("prov", "b", "v") },
      { kind: "rename" },
      { kind: "delete" },
    ])
    expect(options.at(-2)?.description).toBe("the id stays stable")
    expect(options.at(-1)?.description).toBe(
      "parked work that references it is held, never rerouted",
    )
  })

  it("renders without a status snapshot and tags unhealthy resources", () => {
    expect(setEditorOptions(set, undefined, "Search OpenCode models")[1]?.title).toBe("prov/a")
    const unhealthy = setStatus(set, [
      { ...resourceStatus("prov", "a"), health: "unavailable" },
      resourceStatus("prov", "b"),
    ])
    expect(setEditorOptions(set, unhealthy, "Search OpenCode models")[1]?.title).toBe(
      "prov/a [unavailable]",
    )
  })

  it("shares the resource editor rows with the tier page", () => {
    expect(
      resourceEditorOptions(set.resources, undefined, "Search OpenCode models").map(
        (option) => option.title,
      ),
    ).toEqual(["Add model…", "prov/a", "prov/b@v"])
  })
})

describe("model search", () => {
  const gpt: ModelSummary = {
    providerID: "openai",
    modelID: "gpt-5",
    name: "GPT-5",
    variants: ["high", "low"],
  }
  const claude: ModelSummary = {
    providerID: "anthropic",
    modelID: "claude-x",
    name: "Claude X",
    variants: [],
  }
  const models: ModelSummary[] = [gpt, claude]

  it("modelPickerOptions maps every model to a pick with its name", () => {
    expect(modelPickerOptions(models)).toEqual([
      {
        title: "openai/gpt-5",
        description: "GPT-5",
        value: gpt,
      },
      {
        title: "anthropic/claude-x",
        description: "Claude X",
        value: claude,
      },
    ])
  })
})

describe("variantOptions", () => {
  it("offers the model default first, then every variant", () => {
    const options = variantOptions(["high", "low"])
    expect(options).toHaveLength(3)
    expect(options[0]).toEqual({ title: "(model default)", value: { variant: undefined } })
    expect(options[1]).toEqual({ title: "@high", value: { variant: "high" } })
    expect(options[2]).toEqual({ title: "@low", value: { variant: "low" } })
  })
})

describe("reorder and remove", () => {
  const list = [ref("p", "a"), ref("p", "b"), ref("p", "c")]

  it("moveResource swaps with the neighbour and no-ops at the edges", () => {
    expect(moveResource(list, 0, -1)).toEqual(list)
    expect(moveResource(list, 2, 1)).toEqual(list)
    expect(moveResource(list, 0, 1)).toEqual([ref("p", "b"), ref("p", "a"), ref("p", "c")])
    expect(moveResource(list, 1, -1)).toEqual([ref("p", "b"), ref("p", "a"), ref("p", "c")])
    expect(moveResource(list, -1, 1)).toEqual(list)
    expect(moveResource(list, 99, 1)).toEqual(list)
  })

  it("removeResource drops by index and no-ops out of bounds", () => {
    expect(removeResource(list, 1)).toEqual([ref("p", "a"), ref("p", "c")])
    expect(removeResource(list, -1)).toEqual(list)
    expect(removeResource(list, 3)).toEqual(list)
  })

  it("never mutates the input and preserves order otherwise", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({ providerID: fc.string({ minLength: 1 }), id: fc.string({ minLength: 1 }) }),
          { maxLength: 5 },
        ),
        fc.nat(6),
        (refs, rawIndex) => {
          const index = rawIndex - 1
          const frozen = [...refs]
          const moved = moveResource(frozen, index, 1)
          expect(frozen).toEqual(refs)
          if (index >= 0 && index < refs.length - 1) {
            expect(moved[index + 1]).toEqual(refs[index])
          } else {
            expect(moved).toEqual(refs)
          }
          const removed = removeResource(frozen, index)
          expect(frozen).toEqual(refs)
          expect(removed).toHaveLength(
            index >= 0 && index < refs.length ? refs.length - 1 : refs.length,
          )
        },
      ),
      { numRuns: 200 },
    )
  })
})

describe("moveResourceToTop", () => {
  it("moves the picked resource to the front and keeps the rest in order", () => {
    const refs = [ref("p", "a"), ref("p", "b"), ref("p", "c")]
    expect(moveResourceToTop(refs, 2)).toEqual([ref("p", "c"), ref("p", "a"), ref("p", "b")])
  })

  it("is a no-op copy for an out-of-bounds index", () => {
    const refs = [ref("p", "a"), ref("p", "b")]
    expect(moveResourceToTop(refs, 5)).toEqual(refs)
    expect(moveResourceToTop(refs, -1)).toEqual(refs)
  })
})
