import {
  applyPatch,
  defaultSettings,
  migrateSettings,
  parsePin,
} from "@coool/adaptive-core/state/settings/parse"
import {
  MAX_RETIRED_SET_IDS,
  MAX_SET_LABEL,
  MAX_SET_MODELS,
  MAX_SETS,
  SETTINGS_VERSION,
  type PatchResult,
  type Settings,
} from "@coool/adaptive-core/state/settings/types"
import { isModelSetId } from "@coool/adaptive-core/routing/set-policy/types"
import type { JsonFile } from "./store.js"

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function invalid(field: string): never {
  throw new Error(`Adaptive settings: invalid ${field}`)
}

const TIER_IDS = ["quick", "standard", "advanced"]
const SETTING_KEYS = [
  "version",
  "mode",
  "sets",
  "retiredSetIds",
  "pin",
  "defaultSetId",
  "inviteDismissed",
]
const LEGACY_KEYS = [...SETTING_KEYS, "tiers", "agentTiers"]
const PATCH_KEYS = ["mode", "sets", "defaultSetId", "pin", "inviteDismissed"]

function reference(value: unknown, field: string): void {
  if (
    !object(value) ||
    Object.keys(value).some((key) => !["providerID", "id", "variant"].includes(key))
  )
    invalid(field)
  for (const key of ["providerID", "id"]) {
    const id = value[key]
    if (typeof id !== "string" || id.trim() === "" || id.length > 128) invalid(field)
  }
  const variant = value["variant"]
  if (
    variant !== undefined &&
    (typeof variant !== "string" || variant.trim() === "" || variant.length > 128)
  )
    invalid(field)
}

function references(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length > MAX_SET_MODELS) invalid(field)
  const seen = new Set<string>()
  for (const entry of value) {
    reference(entry, field)
    const key = JSON.stringify(entry, ["providerID", "id", "variant"])
    if (seen.has(key)) invalid(field)
    seen.add(key)
  }
  return value
}

function legacySet(value: unknown, field: string): void {
  if (
    !object(value) ||
    Object.keys(value).some((key) => !["id", "label", "resources"].includes(key))
  )
    invalid(field)
  const id = value["id"]
  if (typeof id !== "string" || !isModelSetId(id) || TIER_IDS.includes(id) || id === "auto")
    invalid(`${field}.id`)
  const label = value["label"]
  if (typeof label !== "string" || label.trim() === "" || label.trim().length > MAX_SET_LABEL)
    invalid(`${field}.label`)
  references(value["resources"], `${field}.resources`)
}

function validateV3(raw: Record<string, unknown>): void {
  if (Object.keys(raw).some((key) => !SETTING_KEYS.includes(key))) invalid("field")
  const mode = raw["mode"]
  if (mode !== undefined && mode !== "off" && mode !== "observe" && mode !== "active")
    invalid("mode")
  if (raw["pin"] !== undefined && parsePin(raw["pin"]) === undefined) invalid("pin")
  if (raw["inviteDismissed"] !== undefined && typeof raw["inviteDismissed"] !== "boolean")
    invalid("inviteDismissed")
  const sets = raw["sets"]
  if (!Array.isArray(sets)) invalid("sets")
  // Reuse the shared strict patch validator without letting a missing default fail the read.
  const parsedSets = applyPatch({ ...defaultSettings(), defaultSetId: null }, { sets })
  if (!parsedSets.ok) invalid("sets")
  const retired = raw["retiredSetIds"]
  if (retired !== undefined) {
    if (!Array.isArray(retired) || retired.length > MAX_RETIRED_SET_IDS) invalid("retiredSetIds")
    const seen = new Set<string>()
    for (const id of retired) {
      if (typeof id !== "string" || !isModelSetId(id) || seen.has(id)) invalid("retiredSetIds")
      seen.add(id)
    }
  }
  const defaultSetId = raw["defaultSetId"]
  if (
    defaultSetId !== undefined &&
    defaultSetId !== null &&
    (typeof defaultSetId !== "string" || !isModelSetId(defaultSetId))
  )
    invalid("defaultSetId")
  if (typeof defaultSetId === "string") {
    const set = parsedSets.settings.sets.find((entry) => entry.id === defaultSetId)
    if (!set?.agentSelectable) invalid("defaultSetId")
  }
}

function validate(raw: Record<string, unknown>, reading: boolean): void {
  const version = raw["version"]
  const legacy = version !== SETTINGS_VERSION
  if (
    version !== undefined &&
    version !== SETTINGS_VERSION &&
    !(reading && (version === 0 || version === 1 || version === 2))
  )
    invalid("version")
  if (legacy) {
    if (Object.keys(raw).some((key) => !LEGACY_KEYS.includes(key))) invalid("field")
    const mode = raw["mode"]
    if (
      mode !== undefined &&
      !(typeof mode === "string" && ["off", "observe", "active"].includes(mode)) &&
      !(reading && mode === "control")
    )
      invalid("mode")
    if (raw["inviteDismissed"] !== undefined && typeof raw["inviteDismissed"] !== "boolean")
      invalid("inviteDismissed")
    if (raw["pin"] !== undefined && raw["pin"] !== null) reference(raw["pin"], "pin")
    const tiers = raw["tiers"]
    if (tiers !== undefined) {
      if (!object(tiers) || Object.keys(tiers).some((key) => !TIER_IDS.includes(key)))
        invalid("tiers")
      for (const tier of TIER_IDS) {
        const list: unknown = tiers[tier]
        if (list === undefined) invalid(`tiers.${tier}`)
        references(list, `tiers.${tier}`)
      }
    }
    const sets = raw["sets"]
    if (sets !== undefined) {
      if (!Array.isArray(sets) || sets.length > MAX_SETS) invalid("sets")
      const seen = new Set<string>()
      for (const [index, entry] of sets.entries()) {
        const field = `sets[${String(index)}]`
        legacySet(entry, field)
        const id = (entry as { id: string }).id
        if (seen.has(id)) invalid(`${field}.id`)
        seen.add(id)
      }
    }
    return
  }
  validateV3(raw)
}

export function parseSettings(raw: unknown): Settings {
  if (raw === undefined) return defaultSettings()
  if (!object(raw)) invalid("record")
  validate(raw, true)
  return migrateSettings(raw)
}

export async function readSettings(file: Pick<JsonFile, "read">): Promise<Settings> {
  return parseSettings(await file.read())
}

export function updateSettings(file: JsonFile, patch: unknown): Promise<PatchResult> {
  return file.update<PatchResult>(
    (raw): { readonly next: unknown; readonly result: PatchResult } => {
      const current = parseSettings(raw)
      if (!object(patch))
        return { next: undefined, result: { ok: false, errors: ["invalid patch"] } }
      const unknown = Object.keys(patch).find((key) => !PATCH_KEYS.includes(key))
      if (unknown !== undefined)
        return { next: undefined, result: { ok: false, errors: [`invalid ${unknown}`] } }
      const result = applyPatch(current, patch)
      if (!result.ok) return { next: undefined, result }
      return { next: result.settings, result }
    },
  )
}
