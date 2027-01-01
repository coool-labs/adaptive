import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import { PIN_OFF, type Pin } from "@coool/adaptive-core/routing/set-policy/types"
import { parsePin } from "@coool/adaptive-core/state/settings/parse"
import { object } from "./settings.js"
import { LEGACY_VIRTUAL_IDS, VIRTUAL_IDS } from "./router.js"
import type { BranchEntry } from "./task.js"

export const SESSION_ENTRY = "adaptive.session"
export const SESSION_VERSION = 2

export interface SessionPatch {
  readonly version: 2
  readonly mode?: OperatingMode | null
  readonly pin?: Pin
}

const LEGACY_TIER_PIN: Readonly<Record<string, Pin>> = {
  quick: { kind: "set", setId: "quick" },
  standard: { kind: "set", setId: "standard" },
  advanced: { kind: "set", setId: "advanced" },
}

function parseMode(raw: unknown): OperatingMode | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (raw === "off" || raw === "observe" || raw === "active") return raw
  throw new Error("Adaptive session.mode: expected off, observe, active, or null")
}

function parseV2Pin(raw: unknown): Pin | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return PIN_OFF
  const pin = parsePin(raw)
  if (pin === undefined) throw new Error("Adaptive session.pin: expected a valid pin or null")
  return pin
}

function parseLegacyTierPin(raw: unknown): Pin | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return PIN_OFF
  if (typeof raw !== "string")
    throw new Error("Adaptive session.tier: expected a valid tier or null")
  const pin = LEGACY_TIER_PIN[raw]
  if (pin === undefined)
    throw new Error("Adaptive session.tier: expected quick, standard, advanced, or null")
  return pin
}

/** Parse one branch entry into its v2 patch, migrating v1 tier patches to set pins. */
export function parseSessionPatch(raw: unknown): SessionPatch {
  if (!object(raw)) throw new Error("Adaptive session.version: expected 2")
  const version = raw["version"]
  const mode = parseMode(raw["mode"])
  if (version === 2) {
    if (Object.keys(raw).some((key) => !["version", "mode", "pin"].includes(key)))
      throw new Error("Adaptive session.pin: unknown field")
    const pin = parseV2Pin(raw["pin"])
    return {
      version: 2,
      ...(mode === undefined ? {} : { mode }),
      ...(pin === undefined ? {} : { pin }),
    }
  }
  if (version === 1) {
    if (Object.keys(raw).some((key) => !["version", "mode", "tier"].includes(key)))
      throw new Error("Adaptive session.tier: unknown field")
    const pin = parseLegacyTierPin(raw["tier"])
    return {
      version: 2,
      ...(mode === undefined ? {} : { mode }),
      ...(pin === undefined ? {} : { pin }),
    }
  }
  throw new Error("Adaptive session.version: expected 2")
}

export function sessionModeOverride(branch: readonly BranchEntry[]): OperatingMode | null {
  let mode: OperatingMode | null = null
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== SESSION_ENTRY) continue
    const patch = parseSessionPatch(entry.data)
    if (patch.mode !== undefined) mode = patch.mode
  }
  return mode
}

export interface SessionPinState {
  readonly pin: Pin
  /** True when the branch itself sets a pin (including an explicit off). */
  readonly explicit: boolean
}

export function sessionPinState(branch: readonly BranchEntry[]): SessionPinState {
  let pin: Pin = PIN_OFF
  let explicit = false
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== SESSION_ENTRY) continue
    const patch = parseSessionPatch(entry.data)
    if (patch.pin !== undefined) {
      pin = patch.pin
      explicit = true
    }
  }
  return { pin, explicit }
}

/** Explicit branch pin, or off when no branch entry sets one. */
export function sessionPin(branch: readonly BranchEntry[]): Pin {
  return sessionPinState(branch).pin
}

export function legacyVirtualPin(
  model: { readonly provider: string; readonly id: string } | undefined,
): Pin | undefined {
  if (model?.provider !== "adaptive" || !LEGACY_VIRTUAL_IDS.some((id) => id === model.id))
    return undefined
  return { kind: "set", setId: model.id }
}

/**
 * The session's effective pin: explicit branch pin, else the migrated set pin
 * of a restored legacy tier virtual selection.
 */
export function effectiveSessionPin(
  branch: readonly BranchEntry[],
  model: { readonly provider: string; readonly id: string } | undefined,
): Pin {
  const state = sessionPinState(branch)
  if (state.explicit) return state.pin
  return legacyVirtualPin(model) ?? PIN_OFF
}

/**
 * The virtual model a selection names. `auto` is the only registered model;
 * restored legacy tier virtual selections map compatibly onto it.
 */
export function selectedVirtualId(
  model: { readonly provider: string; readonly id: string } | undefined,
): "auto" | undefined {
  if (model?.provider !== "adaptive") return undefined
  if (VIRTUAL_IDS.some((id) => id === model.id)) return "auto"
  return LEGACY_VIRTUAL_IDS.some((id) => id === model.id) ? "auto" : undefined
}

/** A physical selection is always manual, even if the global mode says active. */
export function effectiveMode(
  model: { readonly provider: string; readonly id: string } | undefined,
  global: OperatingMode,
  branch: readonly BranchEntry[],
): OperatingMode {
  if (selectedVirtualId(model) !== undefined) return "active"
  const override = sessionModeOverride(branch)
  return (override ?? global) === "off" ? "off" : "observe"
}
