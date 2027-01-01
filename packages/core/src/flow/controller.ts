/**
 * The `/adaptive` keyboard-flow controller (ADP-033, ADP-069): a pure-ish
 * state machine over two seams — the typed RPC API and the host dialogs.
 * It holds no local settings state: every mutation goes through the API and
 * the server is the single source of truth (ADP-036).
 *
 * One user-facing object is edited here: the model set. A set is a named,
 * ordered list of models with a description, an agent-selectable switch, and
 * an optional default/pin role. No capability ladder exists.
 *
 * Flow contract: `undefined` selections always mean "cancel this step" — the
 * menu loop continues or exits; API failures toast and keep the loop alive.
 */
import type { OperatingMode } from "../routing/scheduler/types.js"
import type { Pin, RouteRef } from "../routing/set-policy/types.js"
import type { ModelRef } from "../routing/work-unit/types.js"
import { MAX_MODEL_SET_ID, PIN_OFF } from "../routing/set-policy/types.js"
import {
  MAX_SETS,
  defaultAfterDelete,
  type ModelSet,
  type Settings,
  type SettingsPatch,
} from "../state/settings/index.js"
import type { PatchResult } from "../state/settings/types.js"
import type { SessionModeSetResult } from "../state/session-modes/index.js"
import type { SessionPinSetResult } from "../state/session-pins/types.js"
import type { Receipt } from "../state/receipts/types.js"
import type { StatusSnapshot } from "../status.js"
import { STATUS_EMPTY_MESSAGE, statusTable, compactStatus } from "./status.js"
import {
  findSet,
  modeOptions,
  modeTargetOptions,
  pinPickerOptions,
  pinScreenOptions,
  rootMenuOptions,
  sessionModeOptions,
  setPickerOptions,
  type DiagnosticsChoice,
  type MainMenuChoice,
  type ModeTarget,
  type PinActionChoice,
  type PinScope,
  type RootMenuChoice,
  type SetPickChoice,
  type SessionModeChoice,
} from "./menu.js"
import {
  configuredModels,
  modelsMenuOptions as modelSetListOptions,
  modelPickerOptions,
  moveResource,
  moveResourceToTop,
  removeResource,
  resourceEditorOptions,
  resourceLabel,
  setEditorOptions,
  variantOptions,
  type ModelSummary,
  type ModelsMenuChoice,
  type ResourceEditorChoice,
  type SetEditorChoice,
} from "./tiers.js"
import { errorText, type SelectOption } from "./options.js"
import type { HostCopy } from "./host-copy.js"
import { receiptDetail, receiptLine, receiptPage, RECEIPTS_PAGE_SIZE } from "./receipts.js"
import { runDoctor, runHealthReset, runParkedWork, type AdaptiveActions } from "./actions.js"

export interface AdaptiveView {
  select<Value>(options: {
    title: string
    placeholder?: string
    options: readonly SelectOption<Value>[]
  }): Promise<Value | undefined>
  /** A select with footer actions (page flips): the action closes the
   * dialog and is reported separately from an option pick. */
  selectPaged<Value>(spec: {
    title: string
    options: readonly { title: string; value: Value }[]
    actions: readonly { title: string; value: string; bind: string }[]
  }): Promise<{ picked: Value | undefined; action: string | undefined }>
  confirm(options: {
    title: string
    message: string
    confirmLabel?: string
  }): Promise<boolean | undefined>
  /** A single-line text prompt (set names, descriptions). `undefined` = cancelled. */
  input(options: {
    title: string
    placeholder: string
    value?: string
  }): Promise<string | undefined>
  alert(options: { title: string; message: string }): Promise<void>
  /** A column-aligned text table (header row first); Escape closes it. */
  table(spec: { title: string; lines: string[]; compactLines?: string[] }): Promise<void>
  toast(message: string, variant: "success" | "error"): void
}

export interface AdaptiveApi {
  settings: () => Promise<Settings>
  setSettings: (patch: SettingsPatch) => Promise<PatchResult>
  status: () => Promise<StatusSnapshot>
  receipts: () => Promise<Receipt[]>
  /** The session's mode override (`null` = follows the global mode). */
  sessionMode: (sessionID: string) => Promise<OperatingMode | null>
  setSessionMode: (sessionID: string, mode: OperatingMode | null) => Promise<SessionModeSetResult>
  /** The session's own pin (`off` = no session pin; ancestors/global apply). */
  sessionPin: (sessionID: string) => Promise<Pin>
  setSessionPin: (sessionID: string, pin: Pin) => Promise<SessionPinSetResult>
}

export type ModelLister = () => readonly ModelSummary[]

export interface AdaptiveEnv {
  copy: HostCopy
  api: AdaptiveApi
  view: AdaptiveView
  models: ModelLister
  /**
   * The session the command was opened from (ADP-054). Present only when the
   * palette command ran inside a session screen — session-only rows and pins
   * then steer that session instead of the global defaults.
   */
  sessionID?: string | undefined
  /** Local operations; each diagnostics row appears only when wired. */
  actions?: AdaptiveActions
  /** Wall clock for relative times; injected so views are deterministic in tests. */
  clock?: () => number
}

export const INVITE_MESSAGE =
  "Adaptive starts in Observe mode: routing decisions are recorded as receipts, " +
  "but no model is switched. Open /adaptive to add models to a set, pin one, or switch to Active."

/** Tracks whether this dialog session already showed the save toast. */
export interface SaveFeedback {
  once: boolean
}

/** Run one API call; on failure toast and return undefined. */
async function tryApi<T>(env: AdaptiveEnv, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run()
  } catch (error) {
    env.view.toast(errorText(error), "error")
    return undefined
  }
}

/**
 * Apply one patch; alert on validation errors, toast on success. The host
 * never auto-dismisses toasts, so the success toast is shown only on the
 * first successful save of a dialog session.
 */
async function applySettings(
  env: AdaptiveEnv,
  patch: SettingsPatch,
  feedback: SaveFeedback,
  title = "Invalid settings",
): Promise<Settings | undefined> {
  const result = await tryApi(env, () => env.api.setSettings(patch))
  if (result === undefined) return undefined
  if (!result.ok) {
    await env.view.alert({ title, message: result.errors.join("; ") })
    return undefined
  }
  if (!feedback.once) {
    env.view.toast("Settings saved", "success")
    feedback.once = true
  }
  return result.settings
}

/** Persist one session-mode override; alert on errors, toast on success. */
async function applySessionMode(
  env: AdaptiveEnv,
  sessionID: string,
  mode: OperatingMode | null,
  feedback: SaveFeedback,
): Promise<SessionModeSetResult | undefined> {
  const result = await tryApi(env, () => env.api.setSessionMode(sessionID, mode))
  if (result === undefined) return undefined
  if (!result.ok) {
    await env.view.alert({ title: "Invalid settings", message: result.errors.join("; ") })
    return undefined
  }
  if (!feedback.once) {
    env.view.toast("Settings saved", "success")
    feedback.once = true
  }
  return result
}

/** Persist one pin in its scope; alert on errors, toast on success. */
async function applyPin(
  env: AdaptiveEnv,
  settings: Settings,
  scope: PinScope,
  pin: Pin,
  feedback: SaveFeedback,
): Promise<Settings | undefined> {
  if (scope === "global") {
    return applySettings(env, { pin }, feedback, "Invalid pin")
  }
  const sessionID = env.sessionID
  if (sessionID === undefined) return undefined
  const result = await tryApi(env, () => env.api.setSessionPin(sessionID, pin))
  if (result === undefined) return undefined
  if (!result.ok) {
    await env.view.alert({ title: "Invalid pin", message: result.errors.join("; ") })
    return undefined
  }
  if (!feedback.once) {
    env.view.toast("Settings saved", "success")
    feedback.once = true
  }
  return settings
}

export async function runAdaptive(env: AdaptiveEnv, initial?: MainMenuChoice): Promise<void> {
  const loaded = await tryApi(env, () => env.api.settings())
  if (loaded === undefined) return
  let settings = loaded
  const feedback: SaveFeedback = { once: false }
  const sessionID = env.sessionID
  let override: OperatingMode | null = null
  if (sessionID !== undefined) {
    const fetched = await tryApi(env, () => env.api.sessionMode(sessionID))
    if (fetched !== undefined) override = fetched
  }
  if (!settings.inviteDismissed) {
    await env.view.confirm({
      title: env.copy.inviteTitle,
      message: INVITE_MESSAGE,
      confirmLabel: "Continue",
    })
    const pick = await env.view.select({
      title: env.copy.inviteTitle,
      options: [
        { title: "Open the menu now", value: true },
        { title: "Later", value: false },
      ],
    })
    const dismissed = await applySettings(env, { inviteDismissed: true }, feedback)
    if (dismissed !== undefined) settings = dismissed
    if (pick !== true) return
  }
  let next = initial
  for (;;) {
    const freshSettings = await env.api.settings().catch(() => undefined)
    if (freshSettings !== undefined) settings = freshSettings
    const status = await env.api.status().catch(() => undefined)
    let sessionPin: Pin = PIN_OFF
    if (sessionID !== undefined) {
      const freshOverride = await env.api.sessionMode(sessionID).catch(() => undefined)
      if (freshOverride !== undefined) override = freshOverride
      sessionPin = (await env.api.sessionPin(sessionID).catch(() => undefined)) ?? PIN_OFF
    }
    const effective = override ?? settings.mode
    const choice =
      next ??
      (await env.view.select<RootMenuChoice>({
        title: `Adaptive (${effective})`,
        options: rootMenuOptions({
          settings,
          status,
          globalPin: settings.pin,
          sessionPin,
          override,
          hasSession: sessionID !== undefined,
        }),
      }))
    next = undefined
    if (choice === undefined) return
    if (choice === "status") {
      await runStatusView(env)
      continue
    }
    if (choice === "models" || choice === "attention:setup") {
      await runModelsEditor(env, feedback)
      continue
    }
    if (choice === "mode") {
      await runModeMenu(env, settings, feedback, sessionID, override)
      continue
    }
    if (choice === "global-pin") {
      await runPinPicker(env, settings, "global", settings.pin, feedback)
      continue
    }
    if (choice === "pin") {
      if (sessionID === undefined) {
        await runPinPicker(env, settings, "global", settings.pin, feedback)
        continue
      }
      await runPinScreen(env, settings, sessionPin, feedback)
      continue
    }
    if (choice === "attention:pin") {
      if (sessionID !== undefined) {
        await runPinScreen(env, settings, sessionPin, feedback)
      } else {
        await runPinPicker(env, settings, "global", settings.pin, feedback)
      }
      continue
    }
    if (choice === "attention:parked") {
      if (await runParkedWork(env, env.actions ?? {})) return
      continue
    }
    if (choice === "diagnostics") {
      if (await runDiagnostics(env)) return
      continue
    }
    await runReceiptsView(env)
  }
}

async function runPinScreen(
  env: AdaptiveEnv,
  settings: Settings,
  sessionPin: Pin,
  feedback: SaveFeedback,
): Promise<void> {
  const pick = await env.view.select({
    title: "Pin",
    options: pinScreenOptions({
      settings,
      globalPin: settings.pin,
      sessionPin,
      hasSession: env.sessionID !== undefined,
    }),
  })
  if (pick === undefined) return
  if (pick === "global") {
    await runPinPicker(env, settings, "global", settings.pin, feedback)
    return
  }
  await runPinPicker(env, settings, "session", sessionPin, feedback)
}

async function runPinPicker(
  env: AdaptiveEnv,
  settings: Settings,
  scope: PinScope,
  current: Pin,
  feedback: SaveFeedback,
): Promise<Settings | undefined> {
  for (;;) {
    const action = await env.view.select<PinActionChoice>({
      title: scope === "global" ? "Global pin" : "This session's pin",
      options: pinPickerOptions({ settings, current, scope }),
    })
    if (action === undefined) return undefined
    if (action === "repair") {
      await env.view.alert({
        title: scope === "global" ? "Global pin" : "This session's pin",
        message:
          "The pinned model set is missing or empty. Choose another pin or turn the pin off.",
      })
      continue
    }
    if (action === "off") {
      if (current.kind === "off") return undefined
      return applyPin(env, settings, scope, PIN_OFF, feedback)
    }
    if (action === "model") {
      const models = configuredModels(settings)
      if (models.length === 0) {
        await env.view.alert({
          title: "Pin a model",
          message: "No configured models yet. Add a model to a model set first.",
        })
        return undefined
      }
      const picked = await env.view.select<ModelRef>({
        title: "Pin a model",
        placeholder: "Search configured models",
        options: models.map((ref) => ({
          title: resourceLabel(ref),
          value: ref,
          description: "Exact model and variant — no failover",
        })),
      })
      if (picked === undefined) return undefined
      if (current.kind === "model" && resourceLabel(current.model) === resourceLabel(picked)) {
        return undefined
      }
      return applyPin(env, settings, scope, { kind: "model", model: picked }, feedback)
    }
    const picked = await env.view.select<SetPickChoice>({
      title: "Pin a model set",
      options: setPickerOptions(settings),
    })
    if (picked === undefined) return undefined
    if (picked.kind === "new-set") {
      return runCreateSet(env, settings, feedback, scope)
    }
    if (current.kind === "set" && current.setId === picked.id) return undefined
    return applyPin(env, settings, scope, { kind: "set", setId: picked.id }, feedback)
  }
}

/** What one mode-menu pass changed (the loop re-reads state afterwards). */
interface ModeMenuOutcome {
  settings: Settings
  override: OperatingMode | null
}

async function runModeMenu(
  env: AdaptiveEnv,
  settings: Settings,
  feedback: SaveFeedback,
  sessionID: string | undefined,
  override: OperatingMode | null,
): Promise<ModeMenuOutcome | undefined> {
  if (sessionID === undefined) {
    return runGlobalModeMenu(env, settings, feedback)
  }
  const target = await env.view.select({
    title: "Mode",
    options: modeTargetOptions({ global: settings.mode, override }),
  })
  if (target === undefined) return undefined
  if (target === "global") {
    return runGlobalModeMenu(env, settings, feedback)
  }
  const pick = await env.view.select<SessionModeChoice>({
    title: "This session's mode",
    options: sessionModeOptions({
      global: settings.mode,
      override,
      effective: override ?? settings.mode,
    }),
  })
  if (pick === undefined) return undefined
  if (pick.kind === "global") {
    if (override === null) return undefined
    const saved = await applySessionMode(env, sessionID, null, feedback)
    return saved === undefined ? undefined : { settings, override: null }
  }
  if (pick.mode === (override ?? settings.mode)) return undefined
  const saved = await applySessionMode(env, sessionID, pick.mode, feedback)
  return saved === undefined ? undefined : { settings, override: pick.mode }
}

async function runGlobalModeMenu(
  env: AdaptiveEnv,
  settings: Settings,
  feedback: SaveFeedback,
): Promise<ModeMenuOutcome | undefined> {
  const pick = await env.view.select({
    title: "Global mode",
    options: modeOptions(settings.mode, "global"),
  })
  if (pick === undefined || pick === settings.mode) return undefined
  const applied = await applySettings(env, { mode: pick }, feedback)
  return applied === undefined ? undefined : { settings: applied, override: null }
}

/**
 * The Model sets screen: every existing set in settings order plus
 * "New model set…". The page owns its loop until Escape.
 */
async function runModelsEditor(
  env: AdaptiveEnv,
  feedback: SaveFeedback,
): Promise<Settings | undefined> {
  let saved: Settings | undefined
  for (;;) {
    const settings = await tryApi(env, () => env.api.settings())
    if (settings === undefined) return saved
    const status = await tryApi(env, () => env.api.status())
    if (status === undefined) return saved
    const sessionPin =
      env.sessionID === undefined
        ? PIN_OFF
        : ((await env.api.sessionPin(env.sessionID).catch(() => undefined)) ?? PIN_OFF)
    const choice = await env.view.select<ModelsMenuChoice>({
      title: "Model sets",
      options: modelSetListOptions({ status, globalPin: settings.pin, sessionPin }),
    })
    if (choice === undefined) return saved
    if (choice.kind === "new-set") {
      saved = (await runCreateSet(env, settings, feedback)) ?? saved
    } else {
      saved = (await runSetEditor(env, choice.id, feedback)) ?? saved
    }
  }
}

/**
 * One model set: description, models, agent-selectability, default role,
 * contextual pin, rename and delete. The set id never changes because pins,
 * parked work and receipts reference it.
 */
async function runSetEditor(
  env: AdaptiveEnv,
  setId: string,
  feedback: SaveFeedback,
  pinAfterFirst?: PinScope,
): Promise<Settings | undefined> {
  let saved: Settings | undefined
  for (;;) {
    const settings = await tryApi(env, () => env.api.settings())
    if (settings === undefined) return saved
    const set = findSet(settings, setId)
    if (set === undefined) return saved
    const status = await tryApi(env, () => env.api.status())
    if (status === undefined) return saved
    const sessionID = env.sessionID
    const sessionPin: Pin =
      sessionID === undefined
        ? PIN_OFF
        : ((await env.api.sessionPin(sessionID).catch(() => undefined)) ?? PIN_OFF)
    const scope: PinScope = sessionID === undefined ? "global" : "session"
    const pinnedHere =
      scope === "global"
        ? settings.pin.kind === "set" && settings.pin.setId === setId
        : sessionPin.kind === "set" && sessionPin.setId === setId
    const setStatus = status.sets.find((entry) => entry.id === setId)
    const choice = await env.view.select<SetEditorChoice>({
      title: `Set: ${set.label}`,
      options: setEditorOptions({
        set,
        setStatus,
        isDefault: settings.defaultSetId === setId,
        scope,
        pinnedHere,
      }),
    })
    if (choice === undefined) return saved
    const applySet = async (
      next: ModelSet,
      extra: SettingsPatch = {},
    ): Promise<Settings | undefined> =>
      applySettings(env, { sets: replaceSet(settings.sets, next), ...extra }, feedback)
    if (choice.kind === "description") {
      const description = await env.view.input({
        title: "Set description",
        placeholder: "What is this set good at? When should it be chosen?",
        value: set.description,
      })
      if (description !== undefined) {
        saved = (await applySet({ ...set, description: description.trim() })) ?? saved
      }
    } else if (choice.kind === "models") {
      saved = (await runResourceEditor(env, setId, feedback, pinAfterFirst)) ?? saved
    } else if (choice.kind === "selectable") {
      saved = (await runToggleSelectable(env, settings, set, feedback)) ?? saved
    } else if (choice.kind === "default") {
      if (settings.defaultSetId !== setId) {
        saved = (await applySettings(env, { defaultSetId: setId }, feedback)) ?? saved
      }
    } else if (choice.kind === "pin") {
      if (set.models.length === 0) {
        await env.view.alert({
          title: "Pin model set",
          message: "Add a model to this set before pinning it.",
        })
      } else {
        const result = await applyPin(
          env,
          settings,
          scope,
          pinnedHere ? PIN_OFF : { kind: "set", setId },
          feedback,
        )
        saved = result ?? saved
      }
    } else if (choice.kind === "rename") {
      const label = await env.view.input({
        title: "Rename set",
        placeholder: "Set name",
        value: set.label,
      })
      if (label !== undefined) {
        const trimmed = label.trim()
        if (trimmed === "") {
          await env.view.alert({ title: "Rename set", message: "A set needs a name." })
        } else if (settings.sets.some((entry) => entry.id !== setId && entry.label === trimmed)) {
          await env.view.alert({
            title: "Rename set",
            message: `Another set is already named "${trimmed}".`,
          })
        } else if (trimmed !== set.label) {
          saved = (await applySet({ ...set, label: trimmed })) ?? saved
        }
      }
    } else {
      const result = await runDeleteSet(env, settings, set, status, feedback)
      if (result !== undefined) return result
    }
  }
}

function replaceSet(sets: readonly ModelSet[], next: ModelSet): ModelSet[] {
  return sets.map((entry) => (entry.id === next.id ? next : entry))
}

async function runToggleSelectable(
  env: AdaptiveEnv,
  settings: Settings,
  set: ModelSet,
  feedback: SaveFeedback,
): Promise<Settings | undefined> {
  if (!set.agentSelectable) {
    return applySettings(
      env,
      { sets: replaceSet(settings.sets, { ...set, agentSelectable: true }) },
      feedback,
    )
  }
  const nextSet: ModelSet = { ...set, agentSelectable: false }
  const sets = replaceSet(settings.sets, nextSet)
  if (settings.defaultSetId !== set.id) {
    return applySettings(env, { sets }, feedback)
  }
  const replacement = await pickReplacementDefault(env, settings, set.id)
  if (replacement === undefined) return undefined
  return applySettings(env, { sets, defaultSetId: replacement }, feedback)
}

async function pickReplacementDefault(
  env: AdaptiveEnv,
  settings: Settings,
  demotedId: string,
): Promise<string | null | undefined> {
  const candidates = settings.sets.filter((set) => set.id !== demotedId && set.agentSelectable)
  const options: SelectOption<string>[] = candidates.map((set) => ({
    title: set.label,
    value: set.id,
    description:
      set.models.length === 0
        ? "No models yet — setup needed if chosen"
        : `${String(set.models.length)} model${set.models.length === 1 ? "" : "s"}`,
  }))
  options.push({
    title: "No default",
    value: "__none__",
    description: "Defer to OpenCode when unpinned and the agent has not chosen",
  })
  const picked = await env.view.select({
    title: "Choose a replacement default",
    options,
  })
  if (picked === undefined) return undefined
  return picked === "__none__" ? null : picked
}

async function runDeleteSet(
  env: AdaptiveEnv,
  settings: Settings,
  set: ModelSet,
  status: StatusSnapshot,
  feedback: SaveFeedback,
): Promise<Settings | undefined> {
  const remaining = settings.sets.filter((entry) => entry.id !== set.id)
  const wasDefault = settings.defaultSetId === set.id
  const nextDefault = wasDefault ? defaultAfterDelete(remaining) : settings.defaultSetId
  const parked = [...status.waiting, ...status.held].some((entry) => entry.route.id === set.id)
  const sessionPin =
    env.sessionID === undefined
      ? PIN_OFF
      : ((await env.api.sessionPin(env.sessionID).catch(() => undefined)) ?? PIN_OFF)
  const pinned =
    (settings.pin.kind === "set" && settings.pin.setId === set.id) ||
    (sessionPin.kind === "set" && sessionPin.setId === set.id)
  const details: string[] = []
  if (wasDefault) {
    const replacement = remaining.find((entry) => entry.id === nextDefault)
    details.push(
      replacement === undefined
        ? "No agent-selectable set remains, so no default will be set."
        : `The default moves to "${replacement.label}".`,
    )
  }
  if (pinned) details.push("A pin references it and becomes broken until you change the pin.")
  if (parked) details.push("Parked work stays held and is never rerouted.")
  if (!remaining.some((entry) => entry.agentSelectable && entry.models.length > 0)) {
    details.push("Adaptive will defer to OpenCode until a usable set exists.")
  }
  const confirmed = await env.view.confirm({
    title: "Delete set",
    message: `Delete "${set.label}"? ${details.join(" ")}`.trim(),
    confirmLabel: "Delete",
  })
  if (confirmed !== true) return undefined
  const patch: SettingsPatch = wasDefault
    ? { sets: remaining, defaultSetId: nextDefault }
    : { sets: remaining }
  return applySettings(env, patch, feedback)
}

async function runResourceEditor(
  env: AdaptiveEnv,
  setId: string,
  feedback: SaveFeedback,
  pinAfterFirst?: PinScope,
): Promise<Settings | undefined> {
  let saved: Settings | undefined
  for (;;) {
    const settings = await tryApi(env, () => env.api.settings())
    if (settings === undefined) return saved
    const set = findSet(settings, setId)
    if (set === undefined) return saved
    const status = await tryApi(env, () => env.api.status())
    if (status === undefined) return saved
    const setStatus = status.sets.find((entry) => entry.id === setId)
    const choice = await env.view.select<ResourceEditorChoice>({
      title: `Models: ${set.label}`,
      options: resourceEditorOptions(
        set.models,
        setStatus?.resources,
        env.copy.modelSearchPlaceholder,
        true,
      ),
    })
    if (choice === undefined || choice.kind === "back") return saved
    const applyList = async (models: readonly ModelRef[]) =>
      applySettings(env, { sets: replaceSet(settings.sets, { ...set, models }) }, feedback)
    if (choice.kind === "add") {
      const ref = await pickModelRef(env)
      if (ref !== undefined) {
        const wasEmpty = set.models.length === 0
        const applied = await applyList([...set.models, ref])
        if (applied !== undefined) {
          saved = applied
          if (wasEmpty && pinAfterFirst !== undefined) {
            const pinned = await applyPin(
              env,
              applied,
              pinAfterFirst,
              { kind: "set", setId },
              feedback,
            )
            if (pinned !== undefined) saved = pinned
          }
        }
      }
    } else {
      saved = (await runResourceMenu(env, set.models, setId, choice, applyList)) ?? saved
    }
  }
}

/** Ask for one model (and variant) from the host catalog. */
async function pickModelRef(env: AdaptiveEnv): Promise<ModelRef | undefined> {
  const pick = await env.view.select({
    title: "Add model",
    placeholder: "Search provider / model / name",
    options: modelPickerOptions(env.models()),
  })
  if (pick === undefined) return undefined
  const variants = pick.variants
  if (variants.length === 0) return { providerID: pick.providerID, id: pick.modelID }
  const choice = await env.view.select({
    title: `Variant: ${pick.providerID}/${pick.modelID}`,
    options: variantOptions(variants),
  })
  if (choice === undefined) return undefined
  return choice.variant === undefined
    ? { providerID: pick.providerID, id: pick.modelID }
    : { providerID: pick.providerID, id: pick.modelID, variant: choice.variant }
}

type ResourceMenuChoice = "top" | "up" | "down" | "remove"

function resourceMenuOptions(): SelectOption<ResourceMenuChoice>[] {
  return [
    { title: "Move to top", value: "top", description: "Make this the primary model" },
    { title: "Move up", value: "up", description: "Higher priority in the set" },
    { title: "Move down", value: "down", description: "Lower priority in the set" },
    { title: "Remove", value: "remove" },
  ]
}

async function runResourceMenu(
  env: AdaptiveEnv,
  models: readonly ModelRef[],
  setId: string,
  { index, ref }: { index: number; ref: ModelRef },
  applyList: (models: readonly ModelRef[]) => Promise<Settings | undefined>,
): Promise<Settings | undefined> {
  const pick = await env.view.select({
    title: `Model: ${resourceLabel(ref)}`,
    options: resourceMenuOptions(),
  })
  if (pick === undefined) return undefined
  if (pick === "remove") {
    const set = (await env.api.settings().catch(() => undefined))?.sets.find(
      (entry) => entry.id === setId,
    )
    const confirmed = await env.view.confirm({
      title: "Remove model",
      message: `Remove ${resourceLabel(ref)} from ${set?.label ?? setId}?`,
      confirmLabel: "Remove",
    })
    if (confirmed !== true) return undefined
    return applyList(removeResource(models, index))
  }
  const next =
    pick === "top"
      ? moveResourceToTop(models, index)
      : moveResource(models, index, pick === "up" ? -1 : 1)
  return applyList(next)
}

function slugify(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_MODEL_SET_ID)
  return slug === "" ? "set" : slug
}

/** A slug id that is not `auto`, an existing set id, or a retired set id. */
function uniqueSetId(label: string, settings: Settings): string {
  const base = slugify(label)
  const taken = (id: string): boolean =>
    id === "auto" ||
    settings.sets.some((set) => set.id === id) ||
    settings.retiredSetIds.includes(id)
  if (!taken(base)) return base
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base.slice(0, MAX_MODEL_SET_ID - String(suffix).length - 1)}-${String(suffix)}`
    if (!taken(candidate)) return candidate
  }
}

/**
 * Create an empty agent-selectable set (never the default) and open its
 * editor. Launched from a pin picker, the set is pinned to that scope after
 * its first model is added.
 */
async function runCreateSet(
  env: AdaptiveEnv,
  settings: Settings,
  feedback: SaveFeedback,
  pinAfterFirst?: PinScope,
): Promise<Settings | undefined> {
  if (settings.sets.length >= MAX_SETS) {
    await env.view.alert({
      title: "New model set",
      message: `You can keep up to ${String(MAX_SETS)} model sets. Delete one before adding another.`,
    })
    return undefined
  }
  const label = await env.view.input({
    title: "New model set",
    placeholder: "Set name (for example: Opus only)",
  })
  if (label === undefined) return undefined
  const trimmed = label.trim()
  if (trimmed === "") {
    await env.view.alert({ title: "New model set", message: "A set needs a name." })
    return undefined
  }
  if (settings.sets.some((set) => set.label === trimmed)) {
    await env.view.alert({
      title: "New model set",
      message: `A set named "${trimmed}" already exists.`,
    })
    return undefined
  }
  const description = await env.view.input({
    title: "Set description",
    placeholder: "Optional: what is this set good at?",
  })
  const id = uniqueSetId(trimmed, settings)
  const created = await applySettings(
    env,
    {
      sets: [
        ...settings.sets,
        {
          id,
          label: trimmed,
          description: (description ?? "").trim(),
          models: [],
          agentSelectable: true,
        },
      ],
    },
    feedback,
  )
  if (created === undefined) return undefined
  return (await runSetEditor(env, id, feedback, pinAfterFirst)) ?? created
}

/**
 * The diagnostics submenu (Health, Parked work, Tool support, Doctor,
 * Preferences). Returns true when a resumed parked run should close the menu.
 */
async function runDiagnostics(env: AdaptiveEnv): Promise<boolean> {
  const actions = env.actions ?? {}
  const options = diagnosticsRows(actions)
  if (options.length === 0) {
    await env.view.alert({
      title: "Diagnostics",
      message: "No diagnostics available on this surface.",
    })
    return false
  }
  const pick = await env.view.select<DiagnosticsChoice>({
    title: "Diagnostics",
    options,
  })
  if (pick === undefined) return false
  if (pick === "health") {
    if (actions.resetHealth !== undefined) await runHealthReset(env, actions.resetHealth)
    return false
  }
  if (pick === "parked") return runParkedWork(env, actions)
  if (pick === "tools") {
    if (actions.tools !== undefined) await actions.tools()
    return false
  }
  if (pick === "doctor") {
    if (actions.doctor !== undefined) await runDoctor(env, actions.doctor)
    return false
  }
  await runPreferences(env, actions)
  return false
}

function diagnosticsRows(actions: AdaptiveActions): SelectOption<DiagnosticsChoice>[] {
  const rows: SelectOption<DiagnosticsChoice>[] = []
  if (actions.resetHealth !== undefined) {
    rows.push({ title: "Health", value: "health", description: "Reset a model marked limited" })
  }
  if (actions.resume !== undefined || actions.cancel !== undefined) {
    rows.push({
      title: "Parked work",
      value: "parked",
      description: "Resume or cancel waiting work",
    })
  }
  if (actions.tools !== undefined) {
    rows.push({
      title: "Tool support",
      value: "tools",
      description: "Declare which models can call tools",
    })
  }
  if (actions.doctor !== undefined) {
    rows.push({ title: "Doctor", value: "doctor", description: "Check setup and compatibility" })
  }
  if (actions.preferences !== undefined || actions.defaults !== undefined) {
    rows.push({
      title: "Preferences",
      value: "preferences",
      description: "Host preferences and new-session defaults",
    })
  }
  return rows
}

async function runPreferences(env: AdaptiveEnv, actions: AdaptiveActions): Promise<void> {
  const { preferences, defaults } = actions
  if (preferences !== undefined && defaults === undefined) {
    await preferences()
    return
  }
  if (defaults !== undefined && preferences === undefined) {
    await defaults()
    return
  }
  if (preferences === undefined || defaults === undefined) return
  const pick = await env.view.select<"preferences" | "defaults">({
    title: "Preferences",
    options: [
      {
        title: "Preferences",
        value: "preferences" as const,
        description: "Host preferences",
      },
      {
        title: "New-session defaults",
        value: "defaults" as const,
        description: "Use Adaptive for new sessions",
      },
    ],
  })
  if (pick === "preferences") await preferences()
  if (pick === "defaults") await defaults()
}

async function runStatusView(env: AdaptiveEnv): Promise<void> {
  const snapshot = await tryApi(env, () => env.api.status())
  if (snapshot === undefined) return
  const configured = snapshot.sets.some((set) => set.resources.length > 0)
  if (!configured) {
    await env.view.alert({ title: "Status", message: STATUS_EMPTY_MESSAGE })
    return
  }
  await env.view.table({
    title: "Status",
    lines: statusTable(snapshot),
    compactLines: compactStatus(snapshot),
  })
}

async function runReceiptsView(env: AdaptiveEnv): Promise<void> {
  const all = await tryApi(env, () => env.api.receipts())
  if (all === undefined) return
  if (all.length === 0) {
    await env.view.alert({ title: "Receipts", message: "No decisions recorded yet." })
    return
  }
  for (let offset = 0; ;) {
    const page = receiptPage(all.slice(offset))
    const hasNext = offset + RECEIPTS_PAGE_SIZE < all.length
    const result = await env.view.selectPaged({
      title: `Receipts (${String(all.length)}, newest first)`,
      options: page.map((receipt) => ({ title: receiptLine(receipt), value: receipt })),
      actions: [
        ...(offset > 0 ? [{ title: "Previous page", value: "prev", bind: "ctrl+b" }] : []),
        ...(hasNext ? [{ title: "Next page", value: "next", bind: "ctrl+f" }] : []),
      ],
    })
    if (result.action === "next") {
      offset += RECEIPTS_PAGE_SIZE
      continue
    }
    if (result.action === "prev") {
      offset = Math.max(0, offset - RECEIPTS_PAGE_SIZE)
      continue
    }
    const pick = result.picked
    if (pick === undefined) return
    await env.view.alert({
      title: `Receipt #${String(pick.id)}`,
      message: receiptDetail(pick, env.copy),
    })
  }
}

/** Exported for tests: the receipts page size used by the receipts browser. */
export { RECEIPTS_PAGE_SIZE }

export type {
  MainMenuChoice,
  OperatingMode,
  StatusSnapshot,
  Settings,
  SettingsPatch,
  PatchResult,
  Receipt,
  ModelRef,
  ModelSet,
  RouteRef,
  Pin,
  PinScope,
  ModelsMenuChoice,
  ResourceEditorChoice,
  SetEditorChoice,
  ModelSummary,
  SelectOption,
  ModeMenuOutcome,
  ModeTarget,
  RootMenuChoice,
  SetPickChoice,
  SessionModeChoice,
  PinActionChoice,
}
