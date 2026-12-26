/**
 * Main-menu and mode-menu view models for `/adaptive` (ADP-033, ADP-066):
 * pure data that the controller feeds into `ui.dialog.select`. Descriptions
 * are dynamic where state makes them more informative (health counters,
 * configured resources).
 *
 * Two routing concepts are surfaced side by side: the automatic capability
 * tiers (quick/standard/advanced) and the user's manual model sets. The
 * per-session menu presents "Automatic" first, then every named route.
 */
import { OPERATING_MODES } from "../routing/scheduler/types.js"
import type { OperatingMode } from "../routing/scheduler/types.js"
import type { RouteRef, TierName } from "../routing/tier-policy/types.js"
import { TIERS } from "../routing/tier-policy/types.js"
import type { StatusSnapshot } from "../status.js"
import type { Settings } from "../state/settings/index.js"
import type { SelectOption } from "./options.js"
import { resourceLabel, routeDisplayLabel } from "./tiers.js"

export const MAIN_MENU_ITEMS = ["status", "models", "mode", "session", "pin", "receipts"] as const
export type MainMenuChoice = (typeof MAIN_MENU_ITEMS)[number]

/** "3 resources · 1 windowed" — the status line under the menu entry. */
export function statusSummary(status: StatusSnapshot | undefined): string {
  if (status === undefined) return "how every configured model is doing"
  const all = [
    ...TIERS.flatMap((tier) => status.tiers[tier]),
    ...status.sets.flatMap((set) => set.resources),
  ]
  if (all.length === 0) return "no models configured yet"
  const windowed = all.filter((entry) => entry.windowed).length
  const windowedNote = windowed === 0 ? "" : ` · ${String(windowed)} windowed`
  return `${String(all.length)} resource${all.length === 1 ? "" : "s"}${windowedNote}`
}

/** "quick: 1 · standard: 0 · advanced: 2 · 2 model sets" — what is configured where. */
export function modelsSummary(settings: Settings): string {
  const parts = TIERS.map((tier: TierName) => `${tier}: ${String(settings.tiers[tier].length)}`)
  if (settings.sets.length > 0) {
    parts.push(`${String(settings.sets.length)} model set${settings.sets.length === 1 ? "" : "s"}`)
  }
  return parts.join(" · ")
}

function sessionRouteDescription(
  routeRequest: RouteRef | null | undefined,
  settings: Settings,
): string {
  if (routeRequest === undefined) return "automatic routing or a model set for this session"
  if (routeRequest === null) return "automatic — the routing ladder decides"
  return `always ${routeDisplayLabel(routeRequest, settings.sets)} — steers this session`
}

function modeMarker(
  mode: OperatingMode,
  input: { override: OperatingMode | null; effective: OperatingMode },
): "override" | "current" | undefined {
  if (mode === input.override) return "override"
  if (mode === input.effective) return "current"
  return undefined
}

export function mainMenuOptions(
  settings: Settings,
  status: StatusSnapshot | undefined,
  routeRequest?: RouteRef | null,
  effectiveMode: OperatingMode = settings.mode,
): SelectOption<MainMenuChoice>[] {
  const optionFor = (item: MainMenuChoice): SelectOption<MainMenuChoice> => {
    switch (item) {
      case "status":
        return {
          title: "Status",
          value: item,
          description: statusSummary(status),
        }
      case "models":
        return {
          title: "Models",
          value: item,
          description: modelsSummary(settings),
        }
      case "mode":
        return {
          title: "Mode",
          value: item,
          description: `currently ${effectiveMode}`,
        }
      case "session":
        return {
          title: "This session",
          value: item,
          description: sessionRouteDescription(routeRequest, settings),
        }
      case "pin":
        return {
          title: "Pin",
          value: item,
          description:
            settings.pin === null
              ? "force one resource"
              : `pinned to ${resourceLabel(settings.pin)}`,
        }
      case "receipts":
        return { title: "Receipts", value: item, description: "why each turn ran the model it ran" }
    }
  }
  return MAIN_MENU_ITEMS.map(optionFor)
}

export function modeOptions(current: OperatingMode): SelectOption<OperatingMode>[] {
  return OPERATING_MODES.map((mode) => ({
    title: mode === current ? `${mode} (current)` : mode,
    value: mode,
    description: modeDescription(mode),
  }))
}

/** What one mode does — shared by the global and the per-session menus. */
export function modeDescription(mode: OperatingMode): string {
  switch (mode) {
    case "off":
      return "Adaptive does nothing"
    case "observe":
      return "Record decisions without applying them"
    case "active":
      return "Apply routing and recovery decisions"
  }
}

/** One per-session mode-menu pick: follow the global mode, or set an override. */
export type SessionModeChoice = { kind: "global" } | { kind: "mode"; mode: OperatingMode }

/** Which mode the user steers inside a session: the global default or the session override. */
export type ModeTarget = "global" | "session"

/**
 * The first select of the in-session mode flow (ADP-054): ask which mode to
 * steer before showing any mode list — the global default or this session's
 * override. Each row names the current value so the user can tell at a
 * glance which side needs changing.
 */
export function modeTargetOptions(
  global: OperatingMode,
  effective: OperatingMode,
): SelectOption<ModeTarget>[] {
  return [
    {
      title: "Global mode…",
      description: `applies to every session without an override (now ${global})`,
      value: "global",
    },
    {
      title: "This session…",
      description: `override for this session only (now ${effective})`,
      value: "session",
    },
  ]
}

/**
 * The per-session mode menu (ADP-054): first "Follow global" (clearing the
 * override), then every mode. An existing override is marked "(override)" —
 * distinct from the effective mode's "(current)" — so the user can tell a
 * set override apart from a session merely inheriting the global mode.
 */
export function sessionModeOptions(input: {
  global: OperatingMode
  override: OperatingMode | null
  effective: OperatingMode
}): SelectOption<SessionModeChoice>[] {
  const options: SelectOption<SessionModeChoice>[] = [
    {
      title: `Follow global (${input.global})`,
      description: "clear this session's override",
      value: { kind: "global" },
    },
  ]
  for (const mode of OPERATING_MODES) {
    const marker = modeMarker(mode, input)
    options.push({
      title: marker === undefined ? mode : `${mode} (${marker})`,
      value: { kind: "mode", mode },
      description: modeDescription(mode),
    })
  }
  return options
}

/** What one capability tier is for — used by the tier editor. */
export function tierDescription(tier: TierName): string {
  switch (tier) {
    case "quick":
      return "routine edits, mechanical steps"
    case "standard":
      return "the default"
    case "advanced":
      return "multi-step design, broad refactors"
  }
}

/** One per-session route pick: follow the routing ladder, or always use a route. */
export type SessionRouteChoice = { kind: "ladder" } | { kind: "route"; route: RouteRef }

/**
 * The per-session route menu (ADP-055, ADP-067): first "Automatic" (clearing
 * the request), then every capability tier, then every manual model set. A
 * request is marked "(pinned)" so the user can tell the sticky request apart
 * from ordinary automatic routing.
 *
 * Naming is deliberate: a tier row says "Always quick" because pinning a tier
 * is still automatic capability semantics held for one session; a set row is
 * the user's own named list.
 */
export function sessionRouteOptions(input: {
  pinned: RouteRef | null
  settings: Settings
  /** False on a tier-only host (Pi): set rows are omitted, not merely disabled. */
  modelSets: boolean
}): SelectOption<SessionRouteChoice>[] {
  const same = (route: RouteRef): boolean => {
    const pinned = input.pinned
    if (pinned === null) return false
    return (
      pinned.kind === route.kind &&
      (route.kind === "tier"
        ? pinned.kind === "tier" && pinned.tier === route.tier
        : pinned.kind === "set" && pinned.id === route.id)
    )
  }
  const options: SelectOption<SessionRouteChoice>[] = [
    {
      title: "Automatic (recommended)",
      description: "Adaptive picks the capability tier per task",
      value: { kind: "ladder" },
    },
  ]
  for (const tier of TIERS) {
    const route: RouteRef = { kind: "tier", tier }
    options.push({
      title: same(route) ? `Always ${tier} (pinned)` : `Always ${tier}`,
      value: { kind: "route", route },
      description: tierDescription(tier),
    })
  }
  if (input.modelSets) {
    for (const set of input.settings.sets) {
      const route: RouteRef = { kind: "set", id: set.id }
      const count = set.resources.length
      options.push({
        title: same(route) ? `${set.label} (pinned)` : set.label,
        value: { kind: "route", route },
        description:
          count === 0
            ? "your model set · no models yet"
            : `your model set · ${set.resources.map(resourceLabel).join(" · ")}`,
      })
    }
    const pinned = input.pinned
    if (pinned?.kind === "set" && !input.settings.sets.some((set) => set.id === pinned.id)) {
      options.push({
        title: `${pinned.id} (pinned) (missing)`,
        value: { kind: "route", route: pinned },
        description: "this set was deleted — choose another route or Automatic",
      })
    }
  }
  return options
}
