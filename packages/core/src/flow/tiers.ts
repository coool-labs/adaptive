/**
 * Model-editor view models (ADP-033, ADP-066): resource labels with clear
 * health tags, model search over the host's available models, variant
 * picking, and pure reorder/remove helpers. The same resource editor serves
 * the three automatic tiers and every manual model set. All functions are
 * total and deterministic.
 */
import type { ModelRef } from "../routing/work-unit/types.js"
import { TIERS, type RouteRef, type TierName } from "../routing/tier-policy/types.js"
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
  return route.kind === "tier" ? route.tier : `set:${route.id}`
}

/** Human label for a route, resolving a set id to its current user label. */
export function routeDisplayLabel(
  route: RouteRef,
  sets: readonly { readonly id: string; readonly label: string }[],
): string {
  if (route.kind === "tier") return route.tier
  return sets.find((set) => set.id === route.id)?.label ?? `${route.id} (missing)`
}

export type ResourceEditorChoice =
  { kind: "add" } | { kind: "resource"; index: number; ref: ModelRef }

/** The shared resource list: Add model, then one row per resource in priority order. */
export function resourceEditorOptions(
  resources: readonly ModelRef[],
  statuses: readonly ResourceStatus[] | undefined,
  modelSearchPlaceholder: string,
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
  // No "Back" row: Escape steps back out of the dialog.
  return options
}

export function tierEditorOptions(
  settings: Settings,
  tier: TierName,
  status: StatusSnapshot | undefined,
  modelSearchPlaceholder: string,
): SelectOption<ResourceEditorChoice>[] {
  return resourceEditorOptions(settings.tiers[tier], status?.tiers[tier], modelSearchPlaceholder)
}

export function tierMenuOptions(status: StatusSnapshot): SelectOption<TierName>[] {
  return TIERS.map((tier) => {
    const resources = status.tiers[tier]
    // The lists are short: showing them inline answers "what is configured
    // where" without opening the editor.
    const description =
      resources.length === 0
        ? "(empty — add models to enable routing)"
        : resources.map((entry) => resourceLabel(entry.ref)).join(" · ")
    return { title: `${tier} (${String(resources.length)})`, value: tier, description }
  })
}

/**
 * One row of the Models screen: an automatic tier, a manual set, or "new".
 * `modelSets` is false on a tier-only host (Pi): it hides set rows and the
 * "New model set" entry, which such a host's API would reject.
 */
export type ModelsMenuChoice =
  { kind: "tier"; tier: TierName } | { kind: "set"; id: string } | { kind: "new-set" }

export function modelsMenuOptions(
  status: StatusSnapshot,
  modelSets: boolean,
): SelectOption<ModelsMenuChoice>[] {
  const options: SelectOption<ModelsMenuChoice>[] = TIERS.map((tier) => {
    const resources = status.tiers[tier]
    return {
      title: `${tier} (${String(resources.length)})`,
      value: { kind: "tier" as const, tier },
      description:
        resources.length === 0
          ? "automatic tier · empty — add models"
          : `automatic tier · ${resources.map((entry) => resourceLabel(entry.ref)).join(" · ")}`,
    }
  })
  if (!modelSets) return options
  for (const set of status.sets) {
    // A set deleted while its parked work still waits is visible in the status
    // table (exists:false) so the wait can be explained, but it has no editor
    // and no settings entry to open.
    if (!set.exists) continue
    options.push({
      title: `${set.label} (${String(set.resources.length)})`,
      value: { kind: "set", id: set.id },
      description:
        set.resources.length === 0
          ? "your model set · empty — add models"
          : `your model set · ${set.resources.map((entry) => resourceLabel(entry.ref)).join(" · ")}`,
    })
  }
  options.push({
    title: "New model set…",
    value: { kind: "new-set" },
    description: "a named list you choose for a session",
  })
  return options
}

export type SetEditorChoice = ResourceEditorChoice | { kind: "rename" } | { kind: "delete" }

/** The manual-set page: resources plus rename/delete. */
export function setEditorOptions(
  set: ModelSet,
  status: SetStatus | undefined,
  modelSearchPlaceholder: string,
): SelectOption<SetEditorChoice>[] {
  return [
    ...resourceEditorOptions(set.resources, status?.resources, modelSearchPlaceholder),
    { title: "Rename set…", value: { kind: "rename" }, description: "the id stays stable" },
    {
      title: "Delete set…",
      value: { kind: "delete" },
      description: "parked work that references it is held, never rerouted",
    },
  ]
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
