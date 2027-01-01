/**
 * Bounded shape validation and migration-on-read (ADP-036, ADP-069). Every
 * parser is total: it accepts `unknown` and returns a typed value or
 * `undefined`, so a corrupted record can never take the plugin down.
 */
import { OPERATING_MODES } from "../../routing/scheduler/types.js"
import type { OperatingMode } from "../../routing/scheduler/types.js"
import { normalizeModelList } from "../../routing/set-policy/model-list.js"
import { isModelSetId, isPin } from "../../routing/set-policy/types.js"
import type { Pin } from "../../routing/set-policy/types.js"
import type { ModelRef } from "../../routing/work-unit/types.js"
import { DEFAULT_SET_ID, STARTER_SETS } from "./sets.js"
import {
  MAX_RETIRED_SET_IDS,
  MAX_SET_DESCRIPTION,
  MAX_SET_LABEL,
  MAX_SET_MODELS,
  MAX_SETS,
  SETTINGS_VERSION,
} from "./types.js"
import type { ModelSet, Settings } from "./types.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

type FieldParse<T> = { ok: true; value: T } | { ok: false; error: string }

function describePatchValue(value: unknown): string {
  if (typeof value === "string") {
    const quoted = JSON.stringify(value)
    return quoted.length > 64 ? `${quoted.slice(0, 64)}…` : quoted
  }
  if (value === null) return "null"
  if (typeof value === "object") return "object"
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return typeof value
}

export function parseMode(raw: unknown): OperatingMode | undefined {
  if (typeof raw !== "string") return undefined
  return OPERATING_MODES.find((mode) => mode === raw)
}

function parseLegacyMode(raw: unknown): OperatingMode | undefined {
  return raw === "control" ? "active" : parseMode(raw)
}

export function parseModelRef(raw: unknown): ModelRef | undefined {
  if (!isRecord(raw)) return undefined
  const providerID = raw["providerID"]
  const id = raw["id"]
  const variant = raw["variant"]
  if (typeof providerID !== "string" || providerID === "") return undefined
  if (typeof id !== "string" || id === "") return undefined
  return {
    providerID,
    id,
    ...(typeof variant === "string" && variant !== "" ? { variant } : {}),
  }
}

/** Parse the tri-state pin. `off` is the canonical no-pin value. */
export function parsePin(raw: unknown): Pin | undefined {
  if (!isPin(raw)) return undefined
  if (raw.kind === "off") return { kind: "off" }
  if (raw.kind === "set") return { kind: "set", setId: raw.setId }
  const { providerID, id, variant } = raw.model
  return {
    kind: "model",
    model: {
      providerID,
      id,
      ...(variant !== undefined && variant !== "" ? { variant } : {}),
    },
  }
}

function parseLegacyPin(raw: unknown): Pin {
  const model = parseModelRef(raw)
  return model === undefined ? { kind: "off" } : { kind: "model", model }
}

function parseSetLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const label = raw.trim()
  return label.length === 0 || label.length > MAX_SET_LABEL ? undefined : label
}

function parseSetDescription(raw: unknown): string {
  if (typeof raw !== "string") return ""
  const description = raw.trim()
  return description.length > MAX_SET_DESCRIPTION
    ? description.slice(0, MAX_SET_DESCRIPTION)
    : description
}

function normalizedModels(raw: unknown): readonly ModelRef[] {
  return Array.isArray(raw)
    ? normalizeModelList(
        raw.map(parseModelRef).filter((ref): ref is ModelRef => ref !== undefined),
      ).slice(0, MAX_SET_MODELS)
    : []
}

/** Read-path set parsing: drops invalid entries and keeps a valid editing state. */
export function parseSets(raw: unknown): readonly ModelSet[] {
  if (!Array.isArray(raw)) return []
  const seenIds = new Set<string>()
  const seenLabels = new Set<string>()
  const sets: ModelSet[] = []
  for (const entry of raw) {
    if (sets.length === MAX_SETS) break
    if (!isRecord(entry)) continue
    const id = entry["id"]
    const label = parseSetLabel(entry["label"])
    if (typeof id !== "string" || !isModelSetId(id) || seenIds.has(id)) continue
    if (label === undefined || seenLabels.has(label)) continue
    seenIds.add(id)
    seenLabels.add(label)
    sets.push({
      id,
      label,
      description: parseSetDescription(entry["description"]),
      models: normalizedModels(entry["models"] ?? entry["resources"]),
      agentSelectable: entry["agentSelectable"] !== false,
    })
  }
  return sets
}

function parseSetsPatch(raw: unknown): FieldParse<readonly ModelSet[]> {
  if (!Array.isArray(raw)) return { ok: false, error: "invalid sets" }
  if (raw.length > MAX_SETS) {
    return { ok: false, error: `invalid sets: more than ${String(MAX_SETS)} entries` }
  }
  const seenId = new Set<string>()
  const seenLabel = new Set<string>()
  const sets: ModelSet[] = []
  for (const [index, entry] of raw.entries()) {
    if (!isRecord(entry)) {
      return { ok: false, error: `invalid sets[${String(index)}]` }
    }
    const id = entry["id"]
    if (typeof id !== "string" || !isModelSetId(id)) {
      return {
        ok: false,
        error: `invalid sets[${String(index)}].id: ${describePatchValue(id)}`,
      }
    }
    if (seenId.has(id)) {
      return {
        ok: false,
        error: `invalid sets[${String(index)}].id: duplicate ${JSON.stringify(id)}`,
      }
    }
    const label = parseSetLabel(entry["label"])
    if (label === undefined) {
      return {
        ok: false,
        error: `invalid sets[${String(index)}].label: must be 1-${String(MAX_SET_LABEL)} characters`,
      }
    }
    if (seenLabel.has(label)) {
      return {
        ok: false,
        error: `invalid sets[${String(index)}].label: duplicate ${JSON.stringify(label)}`,
      }
    }
    const descriptionRaw = entry["description"]
    if (typeof descriptionRaw !== "string") {
      return {
        ok: false,
        error: `invalid sets[${String(index)}].description: must be a string`,
      }
    }
    const description = descriptionRaw.trim()
    if (description.length > MAX_SET_DESCRIPTION) {
      return {
        ok: false,
        error: `invalid sets[${String(index)}].description: more than ${String(MAX_SET_DESCRIPTION)} characters`,
      }
    }
    const modelsRaw = entry["models"]
    if (!Array.isArray(modelsRaw)) {
      return {
        ok: false,
        error: `invalid sets[${String(index)}].models: must be an array`,
      }
    }
    if (modelsRaw.length > MAX_SET_MODELS) {
      return {
        ok: false,
        error: `invalid sets[${String(index)}].models: more than ${String(MAX_SET_MODELS)} entries`,
      }
    }
    const models: ModelRef[] = []
    for (const [modelIndex, rawModel] of modelsRaw.entries()) {
      const model = parseModelRef(rawModel)
      if (model === undefined) {
        return {
          ok: false,
          error: `invalid sets[${String(index)}].models[${String(modelIndex)}]`,
        }
      }
      if (models.some((existing) => sameRef(existing, model))) {
        return {
          ok: false,
          error: `invalid sets[${String(index)}].models[${String(modelIndex)}]: duplicate model`,
        }
      }
      models.push(model)
    }
    const agentSelectable = entry["agentSelectable"]
    if (typeof agentSelectable !== "boolean") {
      return {
        ok: false,
        error: `invalid sets[${String(index)}].agentSelectable: must be a boolean`,
      }
    }
    seenId.add(id)
    seenLabel.add(label)
    sets.push({ id, label, description, models, agentSelectable })
  }
  return { ok: true, value: sets }
}

function sameRef(left: ModelRef, right: ModelRef): boolean {
  return (
    left.providerID === right.providerID && left.id === right.id && left.variant === right.variant
  )
}

function parseRetiredSetIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const ids: string[] = []
  for (const entry of raw) {
    if (typeof entry === "string" && isModelSetId(entry) && !ids.includes(entry)) ids.push(entry)
  }
  return ids.slice(-MAX_RETIRED_SET_IDS)
}

function defaultSettingsFor(sets: readonly ModelSet[]): Settings {
  return {
    version: SETTINGS_VERSION,
    mode: "observe",
    sets,
    retiredSetIds: [],
    defaultSetId: DEFAULT_SET_ID,
    pin: { kind: "off" },
    inviteDismissed: false,
  }
}

/** Fresh install: starter sets, Standard default, Observe mode, no pins. */
export function defaultSettings(): Settings {
  return defaultSettingsFor(STARTER_SETS)
}

/**
 * Migration-on-read. v3 reads strict fields defensively; v0-v2 tiers and
 * manual sets migrate to unified sets (tiers become agent-selectable starter
 * ids, old manual sets stay Pin-only), old tier routes/default/pin map
 * without silently rerouting parked work.
 */
export function migrateSettings(raw: unknown): Settings {
  if (!isRecord(raw)) return defaultSettings()
  const version = raw["version"]
  if (version === SETTINGS_VERSION) return parseV3(raw)
  if (version !== 0 && version !== 1 && version !== 2 && version !== undefined) {
    return defaultSettings()
  }
  return parseLegacy(raw)
}

function parseV3(raw: Record<string, unknown>): Settings {
  const mode = parseLegacyMode(raw["mode"]) ?? "observe"
  const sets = parseSets(raw["sets"])
  const retiredSetIds = parseRetiredSetIds(raw["retiredSetIds"]).filter(
    (id) => !sets.some((set) => set.id === id),
  )
  const rawDefault = raw["defaultSetId"]
  let defaultSetId: string | null = null
  if (typeof rawDefault === "string") {
    const candidate = sets.find((set) => set.id === rawDefault)
    if (candidate?.agentSelectable) defaultSetId = candidate.id
  }
  const pin = parsePin(raw["pin"]) ?? { kind: "off" }
  return {
    version: SETTINGS_VERSION,
    mode,
    sets,
    retiredSetIds,
    defaultSetId,
    pin,
    inviteDismissed: raw["inviteDismissed"] === true,
  }
}

function parseLegacy(raw: Record<string, unknown>): Settings {
  const mode = parseLegacyMode(raw["mode"]) ?? "observe"
  const tierSets: ModelSet[] = STARTER_SETS.map((starter) => ({
    ...starter,
    models: normalizedModels(isRecord(raw["tiers"]) ? raw["tiers"][starter.id] : undefined),
    agentSelectable: true,
  }))
  const tierIds = new Set(tierSets.map((set) => set.id))
  const tierLabels = new Set(tierSets.map((set) => set.label))
  const manual = parseSets(raw["sets"])
    .filter((set) => !(tierIds.has(set.id) || tierLabels.has(set.label)))
    .map((set) => ({
      ...set,
      agentSelectable: false,
    }))
  const sets = [...tierSets, ...manual].slice(0, MAX_SETS)
  return {
    version: SETTINGS_VERSION,
    mode,
    sets,
    retiredSetIds: [],
    defaultSetId: DEFAULT_SET_ID,
    pin: parseLegacyPin(raw["pin"]),
    inviteDismissed: raw["inviteDismissed"] === true,
  }
}

export function applyPatch(
  current: Settings,
  patch: unknown,
): { ok: true; settings: Settings } | { ok: false; errors: string[] } {
  if (!isRecord(patch)) return { ok: false, errors: ["invalid patch"] }
  const errors: string[] = []
  let mode = current.mode
  let sets = current.sets
  let retiredSetIds = current.retiredSetIds
  let defaultSetId = current.defaultSetId
  let pin = current.pin
  let inviteDismissed = current.inviteDismissed

  if (patch["mode"] !== undefined) {
    const parsed = parseMode(patch["mode"])
    if (parsed === undefined) errors.push("invalid mode")
    else mode = parsed
  }
  if (patch["sets"] !== undefined) {
    const parsed = parseSetsPatch(patch["sets"])
    if (parsed.ok) {
      sets = parsed.value
      const nextIds = new Set(sets.map((set) => set.id))
      const existingIds = new Set(current.sets.map((set) => set.id))
      const reused = sets.find(
        (set) => !existingIds.has(set.id) && current.retiredSetIds.includes(set.id),
      )
      if (reused !== undefined) {
        errors.push(
          `invalid sets[${String(sets.indexOf(reused))}].id: ${JSON.stringify(reused.id)} was already used by a deleted set and cannot be reused`,
        )
      }
      const removed = current.sets.filter((set) => !nextIds.has(set.id)).map((set) => set.id)
      const retired = [
        ...current.retiredSetIds.filter((id) => !(nextIds.has(id) || removed.includes(id))),
        ...removed,
      ]
      retiredSetIds = retired.slice(-MAX_RETIRED_SET_IDS)
    } else errors.push(parsed.error)
  }
  if (patch["defaultSetId"] !== undefined) {
    if (patch["defaultSetId"] === null) defaultSetId = null
    else if (typeof patch["defaultSetId"] === "string") defaultSetId = patch["defaultSetId"]
    else errors.push("invalid defaultSetId: must be a set id or null")
  }
  if (patch["pin"] !== undefined) {
    const parsed = parsePin(patch["pin"])
    if (parsed === undefined) {
      errors.push("invalid pin")
    } else if (parsed.kind === "set") {
      const set = sets.find((entry) => entry.id === parsed.setId)
      if (set === undefined) {
        errors.push(`invalid pin: no model set named ${JSON.stringify(parsed.setId)}`)
      } else if (set.models.length === 0) {
        errors.push(`invalid pin: model set ${JSON.stringify(parsed.setId)} has no models`)
      } else {
        pin = parsed
      }
    } else pin = parsed
  }
  if (patch["inviteDismissed"] !== undefined) {
    if (typeof patch["inviteDismissed"] !== "boolean") errors.push("invalid inviteDismissed")
    else inviteDismissed = patch["inviteDismissed"]
  }

  if (defaultSetId !== null) {
    const set = sets.find((entry) => entry.id === defaultSetId)
    if (set === undefined) {
      errors.push(`invalid defaultSetId: no set named ${JSON.stringify(defaultSetId)}`)
    } else if (!set.agentSelectable) {
      errors.push(
        `invalid defaultSetId: ${JSON.stringify(defaultSetId)} is Pin only; the default set must be selectable by the agent`,
      )
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    settings: {
      version: SETTINGS_VERSION,
      mode,
      sets,
      retiredSetIds,
      defaultSetId,
      pin,
      inviteDismissed,
    },
  }
}
