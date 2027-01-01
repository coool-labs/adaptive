import type { AdaptiveApi } from "@coool/adaptive-core/flow/controller"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import { parsePin } from "@coool/adaptive-core/state/settings/parse"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import { readSettings, updateSettings } from "../settings.js"
import { readReceipts } from "../receipts.js"
import {
  effectiveSessionPin,
  selectedVirtualId,
  SESSION_ENTRY,
  sessionModeOverride,
} from "../session.js"
import type { BranchEntry } from "../task.js"
import type { JsonFile, JsonTransactionFile } from "../store.js"

export interface ControlOptions {
  readonly settings: JsonFile
  readonly receipts: JsonTransactionFile
  readonly sessionID: string
  readonly branch: () => readonly BranchEntry[]
  readonly model: () => { readonly provider: string; readonly id: string } | undefined
  readonly manualModel: () => ModelRef | undefined
  readonly selectModel: (model: ModelRef) => Promise<boolean>
  readonly append: (type: string, data: unknown) => void
  readonly idle: () => boolean
  readonly status: () => Promise<StatusSnapshot>
}

/** In-process binding of the shared flow; no second settings or routing state. */
export function controlApi(options: ControlOptions): AdaptiveApi {
  const validSession = (id: string) => id === options.sessionID && id.trim() !== ""
  return {
    settings: () => readSettings(options.settings),
    setSettings: (patch) => updateSettings(options.settings, patch),
    status: options.status,
    receipts: () => readReceipts(options.receipts),
    sessionMode(id) {
      if (!validSession(id))
        return Promise.reject(
          new Error("Adaptive sessionID: this command belongs to another session"),
        )
      return Promise.resolve(sessionModeOverride(options.branch()))
    },
    async setSessionMode(id, mode) {
      if (!validSession(id)) return { ok: false, errors: ["invalid sessionID"] }
      if (!options.idle())
        return { ok: false, errors: ["Wait for the current run before changing its mode."] }
      const settings = await readSettings(options.settings)
      const next: OperatingMode = mode ?? settings.mode
      const selected = options.model()
      const virtual = selectedVirtualId(selected) !== undefined
      let target: ModelRef | undefined
      if (next === "active") target = { providerID: "adaptive", id: "auto" }
      else if (virtual) target = options.manualModel()
      if (next !== "active" && virtual && target === undefined)
        return {
          ok: false,
          errors: ["Pick a normal model in Pi's model picker to pause Adaptive."],
        }
      if (target !== undefined && !(await options.selectModel(target)))
        return {
          ok: false,
          errors: ["Model could not be selected. Check credentials with /adaptive doctor."],
        }
      options.append(SESSION_ENTRY, { version: 2, mode })
      return { ok: true }
    },
    sessionPin(id) {
      if (!validSession(id))
        return Promise.reject(
          new Error("Adaptive sessionID: this command belongs to another session"),
        )
      return Promise.resolve(effectiveSessionPin(options.branch(), options.model()))
    },
    async setSessionPin(id, pin: Pin) {
      if (!validSession(id)) return { ok: false, errors: ["invalid sessionID"] }
      const parsed = parsePin(pin)
      if (parsed === undefined)
        return { ok: false, errors: ["pin must be off, a model pin, or a set pin"] }
      if (parsed.kind === "set") {
        const settings = await readSettings(options.settings)
        const set = settings.sets.find((entry) => entry.id === parsed.setId)
        if (set === undefined)
          return {
            ok: false,
            errors: [`invalid pin: no model set named ${JSON.stringify(parsed.setId)}`],
          }
        if (set.models.length === 0)
          return {
            ok: false,
            errors: [`invalid pin: model set ${JSON.stringify(parsed.setId)} has no models`],
          }
      }
      options.append(SESSION_ENTRY, { version: 2, pin: parsed })
      return { ok: true }
    },
  }
}
