/**
 * Model-set view models (ADP-069): resource labels with clear health tags,
 * set badges, model search over the host's available models, variant picking,
 * and pure reorder/remove helpers. All functions are total and deterministic.
 */
import type { ModelRef } from "../routing/work-unit/types.js"
import type { Pin, RouteRef } from "../routing/set-policy/types.js"
import type { ResourceStatus, SetStatus, StatusSnapshot } from "../status.js"
import type { ModelSet, Settings } from "../state/settings/index.js"
import type { SelectOption } from "./options.js"

/** `provider/model` with an `@variant` suffix when pinned to one. */
export function resourceLabel(ref: ModelRef): string {
  const base = `${ref.providerID}/${ref.id}`
  return ref.variant === undefined ? base : `${base}@${ref.variant}`
}

/**
 * Unavailable-resource display: empty string when healthy, otherwise a
 * bracketed, comma-separated tag list (health, breaker, window).
 */
export function healthTag(status: ResourceStatus | undefined): string {
  if (status === undefined) return ""
  const parts: string[] = []
  if (status.health !== "healthy") parts.push(status.health)
  if (status.breaker === "open") parts.push("breaker-open")
  else if (status.breaker === "half_open") parts.push("half-open")
  if (status.windowed) parts.push("windowed")
  return parts.length === 0 ? "" : ` [${parts.join(", ")}]`
}

/** Short label for a route without catalog context (receipts, logs). */
export function routeLabel(route: RouteRef): string {
  return `set:${route.id}`
}

/** Human label for a route, resolving a set id to its current user label. */
export function routeDisplayLabel(
  route: RouteRef,
  sets: readonly { readonly id: string; readonly label: string }[],
): string {
  const set = sets.find((entry) => entry.id === route.id)
  return set === undefined ? `${route.id} (missing)` : set.label
}

/** Human label for a pin; off has no label of its own. */
export function pinLabel(
  pin: Pin,
  sets: readonly { readonly id: string; readonly label: string }[],
): string {
  switch (pin.kind) {
    case "off":
      return "Off"
    case "model":
      return `Model: ${resourceLabel(pin.model)}`
    case "set":
      return `Model set: ${routeDisplayLabel({ kind: "set", id: pin.setId }, sets)}`
  }
}

export type ResourceEditorChoice =
  { kind: "add" } | { kind: "resource"; index: number; ref: ModelRef } | { kind: "back" }

/** The shared resource list: Add model, then one row per resource in priority order. */
export function resourceEditorOptions(
  resources: readonly ModelRef[],
  statuses: readonly ResourceStatus[] | undefined,
  modelSearchPlaceholder: string,
  includeBack = false,
): SelectOption<ResourceEditorChoice>[] {
  const options: SelectOption<ResourceEditorChoice>[] = [
    { title: "Add model…", value: { kind: "add" }, description: modelSearchPlaceholder },
  ]
  resources.forEach((ref, index) => {
    options.push({
      title: `${resourceLabel(ref)}${healthTag(statuses?.[index])}`,
      value: { kind: "resource", index, ref },
      description: "Move or remove",
    })
  })
  if (includeBack) {
    options.push({ title: "Done", value: { kind: "back" }, description: "return to the set" })
  }
  return options
}

/** Badges describing a set's state and role in lists. */
export function setBadges(input: {
  set: ModelSet
  isDefault: boolean
  pinnedGlobally: boolean
  pinnedForSession: boolean
}): string[] {
  const badges: string[] = []
  if (input.isDefault) badges.push("Default")
  badges.push(input.set.agentSelectable ? "Agent can choose" : "Pin only")
  if (input.pinnedGlobally) badges.push("Pinned globally")
  if (input.pinnedForSession) badges.push("Pinned for session")
  if (input.set.models.length === 0) badges.push("No models")
  return badges
}

/**
 * One row of the Model sets screen: an existing set or "new". Settings order
 * is preserved (new sets append); missing sets referenced by pins or parked
 * work are not editable and stay out of this list.
 */
export type ModelsMenuChoice = { kind: "set"; id: string } | { kind: "new-set" }

export function modelsMenuOptions(input: {
  status: StatusSnapshot
  globalPin: Pin
  sessionPin: Pin
}): SelectOption<ModelsMenuChoice>[] {
  const options: SelectOption<ModelsMenuChoice>[] = [
    {
      title: "New model set…",
      value: { kind: "new-set" },
      description: "Create a named set of models",
    },
  ]
  for (const set of input.status.sets) {
    if (!set.exists) continue
    const modelSet: ModelSet = {
      id: set.id,
      label: set.label,
      description: set.description,
      models: set.resources.map((entry) => entry.ref),
      agentSelectable: set.agentSelectable,
    }
    const unavailable = set.resources.filter((entry) => entry.health !== "healthy").length
    const badges = setBadges({
      set: modelSet,
      isDefault: set.isDefault,
      pinnedGlobally: input.globalPin.kind === "set" && input.globalPin.setId === set.id,
      pinnedForSession: input.sessionPin.kind === "set" && input.sessionPin.setId === set.id,
    })
    const count = `${String(set.resources.length)} model${set.resources.length === 1 ? "" : "s"}`
    const health = unavailable === 0 ? "" : ` · ${String(unavailable)} unavailable`
    const description =
      set.description === "" ? `${count}${health}` : `${count}${health} · ${set.description}`
    options.push({
      title: `${set.label} · ${badges.join(" · ")}`,
      value: { kind: "set", id: set.id },
      description,
    })
  }
  return options
}

export type SetEditorChoice =
  | { kind: "description" }
  | { kind: "models" }
  | { kind: "selectable" }
  | { kind: "default" }
  | { kind: "pin" }
  | { kind: "rename" }
  | { kind: "delete" }

export interface SetEditorContext {
  readonly set: ModelSet
  readonly setStatus: SetStatus | undefined
  readonly isDefault: boolean
  readonly scope: "global" | "session"
  readonly pinnedHere: boolean
}

/** The model-set editor: every attribute of one set plus its contextual pin. */
export function setEditorOptions(context: SetEditorContext): SelectOption<SetEditorChoice>[] {
  const { set, setStatus, isDefault, scope, pinnedHere } = context
  const options: SelectOption<SetEditorChoice>[] = [
    {
      title: "Description",
      value: { kind: "description" },
      description:
        set.description === ""
          ? "Say what this set is good at and when to choose it"
          : set.description,
    },
    {
      title: `Models (${String(set.models.length)})`,
      value: { kind: "models" },
      description:
        set.models.length === 0
          ? "No models yet — add at least one"
          : (setStatus?.resources
              .map((entry) => `${resourceLabel(entry.ref)}${healthTag(entry)}`)
              .join(" · ") ?? set.models.map(resourceLabel).join(" · ")),
    },
    {
      title: `Agent can choose: ${set.agentSelectable ? "Yes" : "No — Pin only"}`,
      value: { kind: "selectable" },
      description: set.agentSelectable
        ? "The agent may pick this set for a task"
        : "Hidden from the agent; usable only when you pin it",
    },
  ]
  if (set.agentSelectable) {
    let defaultDescription = "Use when unpinned and the agent has not chosen"
    if (isDefault) {
      defaultDescription =
        set.models.length === 0
          ? "Setup needed — add a model to this default set"
          : "Used when unpinned and the agent has not chosen"
    }
    options.push({
      title: isDefault ? "Default set: Yes" : "Make default",
      value: { kind: "default" },
      description: defaultDescription,
    })
  }
  const scopeLabel = scope === "global" ? "globally" : "for this session"
  let pinTitle: string
  if (pinnedHere) pinTitle = `Unpin ${scopeLabel}`
  else if (scope === "global") pinTitle = "Pin globally"
  else pinTitle = "Pin for this session"
  let pinDescription: string
  if (set.models.length === 0) pinDescription = "Add a model before pinning this set"
  else if (pinnedHere) pinDescription = "Let the agent or default decide again"
  else pinDescription = "Keep every unpinned turn in this set"
  options.push({
    title: pinTitle,
    value: { kind: "pin" },
    description: pinDescription,
  })
  options.push(
    { title: "Rename set…", value: { kind: "rename" }, description: "The set id stays stable" },
    {
      title: "Delete set…",
      value: { kind: "delete" },
      description: "Pins become broken and parked work stays held, never rerouted",
    },
  )
  return options
}

/** Structural summary of one real OpenCode model (built by the entry). */
export interface ModelSummary {
  readonly providerID: string
  readonly modelID: string
  readonly name: string
  readonly variants: readonly string[]
}

export function modelPickerOptions(models: readonly ModelSummary[]): SelectOption<ModelSummary>[] {
  return models.map((info) => ({
    title: `${info.providerID}/${info.modelID}`,
    description: info.name,
    value: info,
  }))
}

export interface VariantChoice {
  variant: string | undefined
}

export function variantOptions(variants: readonly string[]): SelectOption<VariantChoice>[] {
  const options: SelectOption<VariantChoice>[] = [
    { title: "(model default)", value: { variant: undefined } },
  ]
  for (const variant of variants) {
    options.push({ title: `@${variant}`, value: { variant } })
  }
  return options
}

/** Move the resource at `index` to the front (make it primary); out-of-bounds is a no-op. */
export function moveResourceToTop(resources: readonly ModelRef[], index: number): ModelRef[] {
  return [...resources.filter((_, i) => i === index), ...resources.filter((_, i) => i !== index)]
}

/** Swap the resource at `index` with its `delta` neighbour; bounds are no-ops. */
export function moveResource(
  resources: readonly ModelRef[],
  index: number,
  delta: -1 | 1,
): ModelRef[] {
  const next = [...resources]
  const target = index + delta
  const item = next[index]
  const other = next[target]
  if (item === undefined || other === undefined) return next
  next[index] = other
  next[target] = item
  return next
}

/** Drop the resource at `index`; out-of-bounds keeps the list unchanged. */
export function removeResource(resources: readonly ModelRef[], index: number): ModelRef[] {
  return resources.filter((_, i) => i !== index)
}

/** Deduplicated configured model resources across every set, in settings order. */
export function configuredModels(settings: Settings): ModelRef[] {
  const seen = new Set<string>()
  const models: ModelRef[] = []
  for (const set of settings.sets) {
    for (const ref of set.models) {
      const key = resourceLabel(ref)
      if (seen.has(key)) continue
      seen.add(key)
      models.push(ref)
    }
  }
  return models
}
