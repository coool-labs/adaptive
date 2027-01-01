// covers: ["ADP-033", "ADP-069", "ADP-071"]
import { describe, expect, it } from "vitest"
import fc from "fast-check"
import {
  configuredModels,
  healthTag,
  modelPickerOptions,
  modelsMenuOptions,
  moveResource,
  moveResourceToTop,
  pinLabel,
  removeResource,
  resourceEditorOptions,
  resourceLabel,
  routeDisplayLabel,
  routeLabel,
  setBadges,
  setEditorOptions,
  variantOptions,
  type ModelSummary,
} from "../../src/flow/tiers.js"
import type { ModelSet, Settings } from "../../src/state/settings/index.js"
import { SETTINGS_VERSION, STARTER_SETS } from "../../src/state/settings/index.js"
import type { ModelRef } from "../../src/routing/work-unit/types.js"
import type { ResourceStatus, SetStatus, StatusSnapshot } from "../../src/status.js"

function ref(providerID: string, id: string, variant?: string): ModelRef {
  return variant === undefined ? { providerID, id } : { providerID, id, variant }
}

function resourceStatus(
  providerID: string,
  id: string,
  overrides: Partial<ResourceStatus> = {},
): ResourceStatus {
  return {
    ref: ref(providerID, id),
    health: "healthy",
    breaker: "closed",
    windowed: false,
    windowUntil: null,
    usedPercent: null,
    resetAt: null,
    ...overrides,
  }
}

function modelSet(overrides: Partial<ModelSet> = {}): ModelSet {
  return {
    id: "coding",
    label: "Coding",
    description: "",
    models: [],
    agentSelectable: true,
    ...overrides,
  }
}

function setStatus(overrides: Partial<SetStatus> = {}): SetStatus {
  return {
    id: "coding",
    label: "Coding",
    description: "",
    exists: true,
    isDefault: false,
    agentSelectable: true,
    resources: [],
    ...overrides,
  }
}

function settings(overrides: Partial<Settings> = {}): Settings {
  return {
    version: SETTINGS_VERSION,
    mode: "observe",
    sets: STARTER_SETS,
    retiredSetIds: [],
    defaultSetId: "standard",
    pin: { kind: "off" },
    inviteDismissed: true,
    ...overrides,
  }
}

function status(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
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

describe("labels and health tags", () => {
  it("formats provider/model with an @variant suffix", () => {
    expect(resourceLabel(ref("prov", "m"))).toBe("prov/m")
    expect(resourceLabel(ref("prov", "m", "high"))).toBe("prov/m@high")
  })

  it("healthTag is empty for healthy resources and combines tags", () => {
    expect(healthTag(undefined)).toBe("")
    expect(healthTag(resourceStatus("p", "m"))).toBe("")
    expect(healthTag(resourceStatus("p", "m", { health: "unavailable" }))).toBe(" [unavailable]")
    expect(healthTag(resourceStatus("p", "m", { breaker: "open" }))).toBe(" [breaker-open]")
    expect(healthTag(resourceStatus("p", "m", { breaker: "half_open" }))).toBe(" [half-open]")
    expect(healthTag(resourceStatus("p", "m", { windowed: true }))).toBe(" [windowed]")
    expect(
      healthTag(resourceStatus("p", "m", { health: "degraded", breaker: "open", windowed: true })),
    ).toBe(" [degraded, breaker-open, windowed]")
  })

  it("route and pin labels render sets and missing references", () => {
    expect(routeLabel({ kind: "set", id: "opus" })).toBe("set:opus")
    const sets = [modelSet({ id: "opus", label: "Opus only" })]
    expect(routeDisplayLabel({ kind: "set", id: "opus" }, sets)).toBe("Opus only")
    expect(routeDisplayLabel({ kind: "set", id: "gone" }, sets)).toBe("gone (missing)")
    expect(pinLabel({ kind: "off" }, sets)).toBe("Off")
    expect(pinLabel({ kind: "model", model: ref("p", "m") }, sets)).toBe("Model: p/m")
    expect(pinLabel({ kind: "set", setId: "opus" }, sets)).toBe("Model set: Opus only")
    expect(pinLabel({ kind: "set", setId: "gone" }, sets)).toBe("Model set: gone (missing)")
  })
})

describe("resource editor options", () => {
  it("lists add, tagged resources in priority order, and optional Done row", () => {
    const resources = [ref("prov", "a"), ref("prov", "b", "v")]
    const statuses = [
      resourceStatus("prov", "a", { health: "unavailable" }),
      resourceStatus("prov", "b"),
    ]
    const options = resourceEditorOptions(resources, statuses, "Search providers")
    expect(options.map((option) => option.title)).toEqual([
      "Add model…",
      "prov/a [unavailable]",
      "prov/b@v",
    ])
    expect(options[0]?.description).toBe("Search providers")
    expect(options[1]?.value).toEqual({ kind: "resource", index: 0, ref: ref("prov", "a") })
    expect(resourceEditorOptions(resources, undefined, "Search", true).at(-1)).toEqual({
      title: "Done",
      value: { kind: "back" },
      description: "return to the set",
    })
  })
})

describe("setBadges", () => {
  it("combines default, selectable, pin scopes and emptiness badges", () => {
    expect(
      setBadges({
        set: modelSet({ agentSelectable: true, models: [ref("p", "m")] }),
        isDefault: true,
        pinnedGlobally: true,
        pinnedForSession: true,
      }),
    ).toEqual(["Default", "Agent can choose", "Pinned globally", "Pinned for session"])
    expect(
      setBadges({
        set: modelSet({ agentSelectable: false, models: [] }),
        isDefault: false,
        pinnedGlobally: false,
        pinnedForSession: false,
      }),
    ).toEqual(["Pin only", "No models"])
  })
})

describe("modelsMenuOptions", () => {
  it("lists New model set first, then existing sets with badges, health and description", () => {
    const s = status({
      sets: [
        setStatus({
          id: "standard",
          label: "Standard",
          description: "Default work",
          isDefault: true,
          resources: [resourceStatus("p", "a")],
        }),
        setStatus({
          id: "solo",
          label: "Solo",
          description: "",
          agentSelectable: false,
          resources: [
            resourceStatus("p", "b", { health: "unavailable" }),
            resourceStatus("p", "c", { health: "rate_limited" }),
          ],
        }),
        setStatus({ id: "empty", label: "Empty", description: "Later", resources: [] }),
      ],
    })
    const options = modelsMenuOptions({
      status: s,
      globalPin: { kind: "set", setId: "standard" },
      sessionPin: { kind: "set", setId: "solo" },
    })
    expect(options.map((option) => option.value)).toEqual([
      { kind: "new-set" },
      { kind: "set", id: "standard" },
      { kind: "set", id: "solo" },
      { kind: "set", id: "empty" },
    ])
    expect(options[0]).toEqual({
      title: "New model set…",
      value: { kind: "new-set" },
      description: "Create a named set of models",
    })
    expect(options[1]).toEqual({
      title: "Standard · Default · Agent can choose · Pinned globally",
      value: { kind: "set", id: "standard" },
      description: "1 model · Default work",
    })
    expect(options[2]).toEqual({
      title: "Solo · Pin only · Pinned for session",
      value: { kind: "set", id: "solo" },
      description: "2 models · 2 unavailable",
    })
    expect(options[3]).toEqual({
      title: "Empty · Agent can choose · No models",
      value: { kind: "set", id: "empty" },
      description: "0 models · Later",
    })
  })

  it("skips missing sets and pins only match set pins of the same id", () => {
    const s = status({
      sets: [
        setStatus({ id: "coding", label: "Coding", resources: [] }),
        setStatus({ id: "gone", label: "gone", exists: false, resources: [] }),
      ],
    })
    const options = modelsMenuOptions({
      status: s,
      globalPin: { kind: "model", model: ref("p", "m") },
      sessionPin: { kind: "off" },
    })
    expect(options.map((option) => option.value)).toEqual([
      { kind: "new-set" },
      { kind: "set", id: "coding" },
    ])
    expect(options[1]?.title).not.toContain("Pinned")
  })
})

describe("setEditorOptions", () => {
  const context = (overrides: Partial<Parameters<typeof setEditorOptions>[0]> = {}) => ({
    set: modelSet({ description: "", models: [] }),
    setStatus: undefined,
    isDefault: false,
    scope: "global" as const,
    pinnedHere: false,
    ...overrides,
  })

  it("renders every attribute with contextual copy", () => {
    const set = modelSet({
      description: "Good for coding",
      models: [ref("prov", "a"), ref("prov", "b", "v")],
      agentSelectable: true,
    })
    const statuses = setStatus({
      id: "coding",
      label: "Coding",
      resources: [
        resourceStatus("prov", "a", { health: "unavailable" }),
        { ...resourceStatus("prov", "b"), ref: ref("prov", "b", "v") },
      ],
    })
    const options = setEditorOptions(
      context({ set, setStatus: statuses, isDefault: true, pinnedHere: true }),
    )
    expect(options.map((option) => option.title)).toEqual([
      "Description",
      "Models (2)",
      "Agent can choose: Yes",
      "Default set: Yes",
      "Unpin globally",
      "Rename set…",
      "Delete set…",
    ])
    expect(options[0]?.description).toBe("Good for coding")
    expect(options[1]?.description).toBe("prov/a [unavailable] · prov/b@v")
    expect(options[2]?.description).toBe("The agent may pick this set for a task")
    expect(options[3]?.description).toBe("Used when unpinned and the agent has not chosen")
    expect(options[4]?.description).toBe("Let the agent or default decide again")
  })

  it("describes empty/fallback models, default setup, pinning and session scope", () => {
    const empty = setEditorOptions(context())
    expect(empty[0]?.description).toBe("Say what this set is good at and when to choose it")
    expect(empty[1]?.description).toBe("No models yet — add at least one")
    expect(empty[3]?.description).toBe("Use when unpinned and the agent has not chosen")
    expect(empty[4]?.title).toBe("Pin globally")
    expect(empty[4]?.description).toBe("Add a model before pinning this set")

    const nonEmpty = setEditorOptions(
      context({
        set: modelSet({ models: [ref("prov", "a"), ref("prov", "b", "v")] }),
        isDefault: true,
      }),
    )
    expect(nonEmpty[1]?.description).toBe("prov/a · prov/b@v")
    expect(nonEmpty[3]?.title).toBe("Default set: Yes")
    expect(nonEmpty[4]?.description).toBe("Keep every unpinned turn in this set")
    expect(nonEmpty[4]?.title).toBe("Pin globally")

    const session = setEditorOptions(
      context({
        set: modelSet({ models: [ref("prov", "a")] }),
        scope: "session",
        pinnedHere: false,
      }),
    )
    expect(session[4]?.title).toBe("Pin for this session")
    const pinnedSession = setEditorOptions(
      context({
        set: modelSet({ models: [ref("prov", "a")] }),
        scope: "session",
        pinnedHere: true,
      }),
    )
    expect(pinnedSession[4]?.title).toBe("Unpin for this session")
  })

  it("hides the default row and shows Pin-only copy for non-selectable sets", () => {
    const options = setEditorOptions(
      context({ set: modelSet({ agentSelectable: false, models: [ref("p", "m")] }) }),
    )
    expect(options.map((option) => option.title)).toEqual([
      "Description",
      "Models (1)",
      "Agent can choose: No — Pin only",
      "Pin globally",
      "Rename set…",
      "Delete set…",
    ])
    expect(options[2]?.description).toBe("Hidden from the agent; usable only when you pin it")
  })
})

describe("model search and variants", () => {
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

  it("modelPickerOptions maps every model to a pick with its name", () => {
    expect(modelPickerOptions([gpt, claude])).toEqual([
      { title: "openai/gpt-5", description: "GPT-5", value: gpt },
      { title: "anthropic/claude-x", description: "Claude X", value: claude },
    ])
  })

  it("variantOptions offers the model default first, then every variant", () => {
    const options = variantOptions(["high", "low"])
    expect(options).toEqual([
      { title: "(model default)", value: { variant: undefined } },
      { title: "@high", value: { variant: "high" } },
      { title: "@low", value: { variant: "low" } },
    ])
  })
})

describe("reorder, remove and configuredModels", () => {
  const list = [ref("p", "a"), ref("p", "b"), ref("p", "c")]

  it("moves and removes resources without mutation", () => {
    expect(moveResource(list, 0, -1)).toEqual(list)
    expect(moveResource(list, 2, 1)).toEqual(list)
    expect(moveResource(list, 0, 1)).toEqual([ref("p", "b"), ref("p", "a"), ref("p", "c")])
    expect(moveResource(list, 1, -1)).toEqual([ref("p", "b"), ref("p", "a"), ref("p", "c")])
    expect(moveResource(list, -1, 1)).toEqual(list)
    expect(moveResource(list, 99, 1)).toEqual(list)
    expect(removeResource(list, 1)).toEqual([ref("p", "a"), ref("p", "c")])
    expect(removeResource(list, -1)).toEqual(list)
    expect(removeResource(list, 3)).toEqual(list)
    expect(moveResourceToTop(list, 2)).toEqual([ref("p", "c"), ref("p", "a"), ref("p", "b")])
    expect(moveResourceToTop(list, 5)).toEqual(list)
    expect(moveResourceToTop(list, -1)).toEqual(list)
  })

  it("deduplicates configured models across sets by full label in settings order", () => {
    const s = settings({
      sets: [
        modelSet({ id: "one", models: [ref("p", "a"), ref("p", "b")] }),
        modelSet({ id: "two", models: [ref("p", "a"), ref("p", "a", "high")] }),
      ],
    })
    expect(configuredModels(s)).toEqual([ref("p", "a"), ref("p", "b"), ref("p", "a", "high")])
  })

  it("property: never mutates input and preserves order otherwise", () => {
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
