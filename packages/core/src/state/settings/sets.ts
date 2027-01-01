/**
 * Pure model-set helpers shared by settings migration, surfaces and hosts.
 * No UI or host dependencies.
 */
import type { ModelSet } from "./types.js"

/**
 * Starter sets seeded on a fresh install (ADP-069): empty, editable sets with
 * a useful starting description. They have no special runtime identity.
 */
export const STARTER_SETS: readonly ModelSet[] = [
  {
    id: "quick",
    label: "Quick",
    description: "Routine edits, mechanical steps, and quick lookups.",
    models: [],
    agentSelectable: true,
  },
  {
    id: "standard",
    label: "Standard",
    description: "The everyday default for implementation, debugging, and reviews.",
    models: [],
    agentSelectable: true,
  },
  {
    id: "advanced",
    label: "Advanced",
    description: "Multi-step design, broad refactors, and hard debugging.",
    models: [],
    agentSelectable: true,
  },
]

export const DEFAULT_SET_ID = "standard"

/** A set can receive work only when it exists and has at least one model. */
export function isSetUsable(set: ModelSet | undefined): set is ModelSet {
  return set !== undefined && set.models.length > 0
}

/** The default set may be empty (setup pending), but must exist and be selectable. */
export function findDefaultSet(
  sets: readonly ModelSet[],
  defaultSetId: string | null,
): ModelSet | undefined {
  return defaultSetId === null ? undefined : sets.find((set) => set.id === defaultSetId)
}

/**
 * Choose the next default after deleting a set (ADP-069): first usable
 * selectable set in list order, else first selectable set (even empty), else
 * no default. Never selects a Pin-only set.
 */
export function defaultAfterDelete(remaining: readonly ModelSet[]): string | null {
  const selectable = remaining.filter((set) => set.agentSelectable)
  const usable = selectable.find((set) => set.models.length > 0)
  return usable?.id ?? selectable[0]?.id ?? null
}

/**
 * Find the replacement default when a set is switched to Pin only. The
 * caller may also explicitly choose no default. Keeps the current default
 * when it is not the demoted set.
 */
export function replacementDefault(
  sets: readonly ModelSet[],
  demotedId: string,
  currentDefault: string | null,
): string | null {
  if (currentDefault !== demotedId) return currentDefault
  return defaultAfterDelete(sets.filter((set) => set.id !== demotedId))
}
