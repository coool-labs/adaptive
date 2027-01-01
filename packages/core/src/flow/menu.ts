/**
 * Menu and picker view models for `/adaptive` (ADP-033, ADP-069): pure data
 * fed into the host dialogs. Root rows are context-aware (home hides
 * session-only controls instead of explaining their absence), attention rows
 * come first, and every row shows its current state.
 */
import { OPERATING_MODES } from "../routing/scheduler/types.js"
import type { OperatingMode } from "../routing/scheduler/types.js"
import type { Pin } from "../routing/set-policy/types.js"
import type { SetStatus, StatusSnapshot } from "../status.js"
import type { ModelSet, Settings } from "../state/settings/index.js"
import type { SelectOption } from "./options.js"
import { pinLabel, resourceLabel } from "./tiers.js"

export const MAIN_MENU_ITEMS = [
  "pin",
  "models",
  "mode",
  "status",
  "receipts",
  "diagnostics",
] as const
export type MainMenuChoice = (typeof MAIN_MENU_ITEMS)[number]
export type AttentionChoice = "attention:pin" | "attention:parked" | "attention:setup"
export type RootMenuChoice = MainMenuChoice | AttentionChoice | "global-pin"

export type PinScope = "global" | "session"

/** Find a set by id in settings. */
export function findSet(settings: Settings, id: string): ModelSet | undefined {
  return settings.sets.find((set) => set.id === id)
}

/** A pin's broken state when it names a missing or empty set. */
export interface BrokenPin {
  readonly scope: PinScope
  readonly setId: string
  readonly reason: "missing" | "empty"
}

/** Report why a set pin cannot route, or undefined when it is usable. */
export function brokenPin(scope: PinScope, pin: Pin, settings: Settings): BrokenPin | undefined {
  if (pin.kind !== "set") return undefined
  const set = findSet(settings, pin.setId)
  if (set === undefined) return { scope, setId: pin.setId, reason: "missing" }
  if (set.models.length === 0) return { scope, setId: pin.setId, reason: "empty" }
  return undefined
}

/** The pin that actually wins: global overrides the session pin. */
export function effectivePin(globalPin: Pin, sessionPin: Pin): Pin {
  return globalPin.kind === "off" ? sessionPin : globalPin
}

function setLabel(settings: Settings, id: string | null): string | undefined {
  if (id === null) return undefined
  return findSet(settings, id)?.label ?? `${id} (missing)`
}

/** "Standard" / "none" — the configured default's current label. */
export function defaultLabel(settings: Settings): string {
  return setLabel(settings, settings.defaultSetId) ?? "none"
}

/** One-line global pin state for root and picker rows. */
export function describePin(pin: Pin, settings: Settings): string {
  switch (pin.kind) {
    case "off":
      return `Off — agent chooses · default: ${defaultLabel(settings)}`
    case "model":
      return pinLabel(pin, settings.sets)
    case "set": {
      const set = findSet(settings, pin.setId)
      if (set === undefined) return `Model set: ${pin.setId} (missing)`
      if (set.models.length === 0) return `Model set: ${set.label} (no models)`
      return `Model set: ${set.label}`
    }
  }
}

/** The session pin summary, including the global override notice. */
export function describeSessionPin(globalPin: Pin, sessionPin: Pin, settings: Settings): string {
  if (globalPin.kind !== "off") {
    return `Overridden by global pin (${describePin(globalPin, settings)})`
  }
  return describePin(sessionPin, settings)
}

export interface SetupAttention {
  readonly description: string
}

/**
 * The one setup message the current settings call for, or undefined when a
 * usable agent-selectable default is ready. Hidden entirely in Off mode by
 * the caller.
 */
export function setupAttention(settings: Settings): SetupAttention | undefined {
  if (settings.sets.length === 0) {
    return { description: "No model sets — Adaptive is using OpenCode's model." }
  }
  if (settings.defaultSetId !== null) {
    const set = findSet(settings, settings.defaultSetId)
    if (set !== undefined) {
      if (set.models.length === 0) {
        return { description: `Setup needed — add a model to ${set.label}.` }
      }
      return undefined
    }
  }
  const selectable = settings.sets.filter((set) => set.agentSelectable)
  if (selectable.some((set) => set.models.length > 0)) {
    return { description: "No default set — agent may choose one, or set a default." }
  }
  const pinOnlyUsable = settings.sets.some((set) => !set.agentSelectable && set.models.length > 0)
  if (pinOnlyUsable) {
    return { description: "No set the agent can choose — pin a set to use Adaptive." }
  }
  return { description: "Setup needed — add a model to a set the agent can choose." }
}

/** Mode-aware one-line status; never says ready unless a route is usable. */
export function statusSummary(
  status: StatusSnapshot | undefined,
  settings: Settings,
  pin: Pin,
): string {
  if (settings.mode === "off") return "Adaptive is off — OpenCode handles routing"
  const prefix = settings.mode === "observe" ? "Observing" : "Active"
  if (pin.kind === "model") {
    return `${prefix} · pinned to ${resourceLabel(pin.model)}`
  }
  if (pin.kind === "set") {
    const set = findSet(settings, pin.setId)
    if (set === undefined) return `${prefix} · pinned set "${pin.setId}" is missing — waiting`
    if (set.models.length === 0)
      return `${prefix} · pinned set "${set.label}" has no models — waiting`
    return `${prefix} · pinned set ${set.label}`
  }
  if (settings.defaultSetId === null) return `${prefix} · no default set — defers to OpenCode`
  const set = findSet(settings, settings.defaultSetId)
  if (set === undefined) return `${prefix} · default set missing — defers to OpenCode`
  if (set.models.length === 0) return `${prefix} · setup needed — ${set.label} has no models`
  if (status === undefined) return `${prefix} · default set ${set.label}`
  return `${prefix} · default set ${set.label}`
}

/** "2 sets · default: Standard" for the Model sets root row. */
export function setsSummary(settings: Settings): string {
  const count = settings.sets.length
  return `${String(count)} set${count === 1 ? "" : "s"} · default: ${defaultLabel(settings)}`
}

/** Rows that need the user's attention; hidden in Off mode by the caller. */
export function attentionOptions(input: {
  settings: Settings
  status: StatusSnapshot | undefined
  globalPin: Pin
  sessionPin: Pin
  hasSession: boolean
}): SelectOption<AttentionChoice>[] {
  const { settings, status, globalPin, sessionPin, hasSession } = input
  const options: SelectOption<AttentionChoice>[] = []
  const broken =
    brokenPin("global", globalPin, settings) ??
    (hasSession ? brokenPin("session", sessionPin, settings) : undefined)
  if (broken !== undefined) {
    const scope = broken.scope === "global" ? "global" : "session"
    options.push({
      title: `Fix ${scope} pin`,
      value: "attention:pin",
      description:
        broken.reason === "missing"
          ? `Pinned model set "${broken.setId}" no longer exists`
          : `Pinned model set "${broken.setId}" has no models`,
    })
  }
  if (status !== undefined && status.parked > 0) {
    options.push({
      title: `Parked work (${String(status.parked)})`,
      value: "attention:parked",
      description: "Waiting for a model set to recover — review or cancel",
    })
  }
  const setup = setupAttention(settings)
  if (setup !== undefined) {
    options.push({
      title: "Setup needed",
      value: "attention:setup",
      description: setup.description,
    })
  }
  return options
}

/** Rows shared by home and session roots, with context-specific values. */
export function rootMenuOptions(input: {
  settings: Settings
  status: StatusSnapshot | undefined
  globalPin: Pin
  sessionPin: Pin
  override: OperatingMode | null
  hasSession: boolean
}): SelectOption<RootMenuChoice>[] {
  const { settings, status, globalPin, sessionPin, override, hasSession } = input
  const winningPin = hasSession ? effectivePin(globalPin, sessionPin) : globalPin
  const rows: SelectOption<RootMenuChoice>[] =
    settings.mode === "off"
      ? []
      : attentionOptions({ settings, status, globalPin, sessionPin, hasSession })
  if (hasSession) {
    rows.push({
      title: "Pin",
      value: "pin",
      description: describeSessionPin(globalPin, sessionPin, settings),
    })
  } else {
    rows.push({
      title: "Global pin",
      value: "global-pin",
      description: describePin(globalPin, settings),
    })
  }
  let modeSummary = `Global default for sessions without an override (${settings.mode})`
  if (hasSession) {
    modeSummary =
      override === null ? `Follows global (${settings.mode})` : `${override} · this session`
  }
  rows.push(
    { title: "Model sets", value: "models", description: setsSummary(settings) },
    { title: "Mode", value: "mode", description: modeSummary },
    { title: "Status", value: "status", description: statusSummary(status, settings, winningPin) },
    { title: "Receipts", value: "receipts", description: "Recent decisions" },
    {
      title: "Diagnostics",
      value: "diagnostics",
      description: "Health · Parked work · Tool support · Doctor · Preferences",
    },
  )
  return rows
}

/** Pin-screen rows: global pin always, this session's pin only in a session. */
export function pinScreenOptions(input: {
  settings: Settings
  globalPin: Pin
  sessionPin: Pin
  hasSession: boolean
}): SelectOption<PinScope>[] {
  const { settings, globalPin, sessionPin, hasSession } = input
  const rows: SelectOption<PinScope>[] = [
    { title: "Global pin", value: "global", description: describePin(globalPin, settings) },
  ]
  if (hasSession) {
    rows.push({
      title: "This session's pin",
      value: "session",
      description: describeSessionPin(globalPin, sessionPin, settings),
    })
  }
  return rows
}

export type PinActionChoice = "off" | "model" | "set" | "repair"

/** First tri-state picker screen: off, exact model, or model set. */
export function pinPickerOptions(input: {
  settings: Settings
  current: Pin
  scope: PinScope
}): SelectOption<PinActionChoice>[] {
  const { settings, current, scope } = input
  const set = current.kind === "set" ? findSet(settings, current.setId) : undefined
  let broken: string | undefined
  if (current.kind === "set") {
    if (set === undefined) broken = `Pinned set "${current.setId}" no longer exists`
    else if (set.models.length === 0) broken = `Pinned set "${set.label}" has no models`
  }
  const defaultSet =
    settings.defaultSetId === null ? undefined : findSet(settings, settings.defaultSetId)
  let defaultNote = "no default set"
  if (defaultSet !== undefined) {
    defaultNote =
      defaultSet.models.length === 0
        ? `default: ${defaultSet.label} · no models`
        : `default: ${defaultSet.label}`
  }
  const choosing = current.kind === "off"
  return [
    ...(broken === undefined
      ? []
      : [
          {
            title: broken,
            value: "repair" as const,
            description: "Choose another pin or turn the pin off",
          },
        ]),
    {
      title: choosing ? "Off — let the agent choose (current)" : "Off — let the agent choose",
      value: "off",
      description: defaultNote,
    },
    {
      title: "Pin a model…",
      value: "model",
      description: "One exact model and variant — no failover",
    },
    {
      title: "Pin a model set…",
      value: "set",
      description: `Stay within one set for ${scope === "global" ? "every session" : "this session"} with failover`,
    },
  ]
}

export type SetPickChoice = { kind: "set"; id: string } | { kind: "new-set" }

/** Set picker for a pin: usable sets only, including Pin-only sets. */
export function setPickerOptions(settings: Settings): SelectOption<SetPickChoice>[] {
  const options: SelectOption<SetPickChoice>[] = []
  for (const set of settings.sets) {
    if (set.models.length === 0) continue
    const badges: string[] = []
    if (settings.defaultSetId === set.id) badges.push("Default")
    badges.push(set.agentSelectable ? "Agent can choose" : "Pin only")
    const count = `${String(set.models.length)} model${set.models.length === 1 ? "" : "s"}`
    const description = set.description === "" ? count : `${count} · ${set.description}`
    options.push({
      title: `${set.label} · ${badges.join(" · ")}`,
      value: { kind: "set", id: set.id },
      description,
    })
  }
  options.push({
    title: "New model set…",
    value: { kind: "new-set" },
    description: "Create a set and pin it after adding its first model",
  })
  return options
}

/** Mode rows with current markers. */
export function modeOptions(
  current: OperatingMode,
  scope: PinScope = "global",
): SelectOption<OperatingMode>[] {
  return OPERATING_MODES.map((mode) => ({
    title: mode === current ? `${mode} (current)` : mode,
    value: mode,
    description: modeDescription(mode, scope),
  }))
}

/** What one mode does — shared by global and per-session menus. */
export function modeDescription(mode: OperatingMode, scope: PinScope = "global"): string {
  const suffix = scope === "global" ? " (default for sessions without an override)" : ""
  switch (mode) {
    case "off":
      return `Adaptive does nothing; saved pins and defaults resume when turned back on${suffix}`
    case "observe":
      return `Record decisions without applying them${suffix}`
    case "active":
      return `Apply routing and recovery decisions at the next safe boundary${suffix}`
  }
}

/** Which mode the user steers inside a session. */
export type ModeTarget = "global" | "session"

/** First mode screen in a session: this session first, then the global default. */
export function modeTargetOptions(input: {
  global: OperatingMode
  override: OperatingMode | null
}): SelectOption<ModeTarget>[] {
  return [
    {
      title: "This session",
      description:
        input.override === null
          ? `Follows global (${input.global})`
          : `${input.override} · this session`,
      value: "session",
    },
    {
      title: "Global",
      description: `Default for sessions without an override (${input.global})`,
      value: "global",
    },
  ]
}

/** One per-session mode-menu pick: follow the global mode, or set an override. */
export type SessionModeChoice = { kind: "global" } | { kind: "mode"; mode: OperatingMode }

export function sessionModeOptions(input: {
  global: OperatingMode
  override: OperatingMode | null
  effective: OperatingMode
}): SelectOption<SessionModeChoice>[] {
  const options: SelectOption<SessionModeChoice>[] = [
    {
      title:
        input.override === null
          ? `Use global (${input.global}) (current)`
          : `Use global (${input.global})`,
      description: "Clear this session's override",
      value: { kind: "global" },
    },
  ]
  for (const mode of OPERATING_MODES) {
    let marker: string | undefined
    if (input.override === mode) marker = "override"
    else if (input.override === null && input.effective === mode) marker = "current"
    options.push({
      title: marker === undefined ? mode : `${mode} (${marker})`,
      value: { kind: "mode", mode },
      description: modeDescription(mode, "session"),
    })
  }
  return options
}

/** Diagnostics submenu rows; only wired operations appear. */
export type DiagnosticsChoice = "health" | "parked" | "tools" | "doctor" | "preferences"

export type { SetStatus, StatusSnapshot }
