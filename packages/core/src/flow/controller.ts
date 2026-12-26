/**
 * The `/adaptive` keyboard-flow controller (ADP-033, ADP-066): a pure-ish
 * state machine over two seams — the typed RPC API and the host dialogs.
 * It holds no local settings state: every mutation goes through
 * `settings.set` and the returned snapshot becomes the new local view (the
 * server is the single source of truth, ADP-036).
 *
 * Two routing concepts are edited here: the automatic capability tiers and
 * the user's manual model sets. A set is a named ordered list the user
 * chooses for a session; it is never auto-selected.
 *
 * Flow contract: `undefined` selections always mean "cancel this step" — the
 * menu loop continues or exits; API failures toast and keep the loop alive.
 */
import type { OperatingMode } from "../routing/scheduler/types.js"
import type { RouteRef, TierName } from "../routing/tier-policy/types.js"
import { MAX_MODEL_SET_ID, TIERS, isTierName } from "../routing/tier-policy/types.js"
import type { ModelRef } from "../routing/work-unit/types.js"
import { MAX_SETS } from "../state/settings/index.js"
import type { ModelSet, Settings, SettingsPatch } from "../state/settings/index.js"
import type { PatchResult } from "../state/settings/types.js"
import type { SessionModeSetResult } from "../state/session-modes/index.js"
import type { RouteRequestSetResult } from "../state/route-requests/types.js"
import type { Receipt } from "../state/receipts/types.js"
import type { StatusSnapshot } from "../status.js"
import { STATUS_EMPTY_MESSAGE, statusTable, compactStatus } from "./status.js"
import {
  mainMenuOptions,
  modeOptions,
  modeTargetOptions,
  sessionModeOptions,
  sessionRouteOptions,
  type MainMenuChoice,
} from "./menu.js"
import {
  modelsMenuOptions,
  modelPickerOptions,
  moveResource,
  moveResourceToTop,
  removeResource,
  resourceLabel,
  setEditorOptions,
  tierEditorOptions,
  variantOptions,
  type ModelsMenuChoice,
  type ResourceEditorChoice,
  type ModelSummary,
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
  /** A single-line text prompt (set names). `undefined` = cancelled. */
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
  /** The session's pinned route (`null` = automatic routing ladder). */
  routeRequest: (sessionID: string) => Promise<RouteRef | null>
  setRouteRequest: (sessionID: string, route: RouteRef | null) => Promise<RouteRequestSetResult>
}

export type ModelLister = () => readonly ModelSummary[]

export interface AdaptiveEnv {
  copy: HostCopy
  api: AdaptiveApi
  view: AdaptiveView
  models: ModelLister
  /**
   * The session the command was opened from (ADP-054). Present only when the
   * palette command ran inside a session screen — the mode and route menus
   * then steer that session instead of the global defaults.
   */
  sessionID?: string | undefined
  /** Local operations; each menu row appears only when its operation is wired. */
  actions?: AdaptiveActions
  /**
   * Whether the host can route a session onto a manual model set (ADP-066).
   * Pi is tier-only this release, so it must not offer set rows or the
   * "New model set" editor its API would reject.
   */
  modelSets: boolean
  /** Wall clock for relative times; injected so views are deterministic in tests. */
  clock?: () => number
}

export const INVITE_MESSAGE =
  "Adaptive starts in Observe mode: routing decisions are recorded as receipts, " +
  "but no model is switched. Open /adaptive to configure models or switch to Active."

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
 * first successful save of a dialog session — later saves stay silent
 * (the updated menu already reflects them).
 */
async function applySettings(
  env: AdaptiveEnv,
  patch: SettingsPatch,
  feedback: SaveFeedback,
): Promise<Settings | undefined> {
  const result = await tryApi(env, () => env.api.setSettings(patch))
  if (result === undefined) return undefined
  if (!result.ok) {
    await env.view.alert({ title: "Invalid settings", message: result.errors.join("; ") })
    return undefined
  }
  if (!feedback.once) {
    env.view.toast("Settings saved", "success")
    feedback.once = true
  }
  return result.settings
}

/**
 * Persist one session-mode override; alert on errors, toast on success. Same
 * once-toast semantics as `applySettings`.
 */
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

/**
 * Persist one session route request; alert on errors, toast on success.
 */
async function applyRouteRequest(
  env: AdaptiveEnv,
  sessionID: string,
  route: RouteRef | null,
  feedback: SaveFeedback,
): Promise<RouteRequestSetResult | undefined> {
  const result = await tryApi(env, () => env.api.setRouteRequest(sessionID, route))
  if (result === undefined) return undefined
  if (!result.ok) {
    await env.view.alert({ title: "Invalid session route", message: result.errors.join("; ") })
    return undefined
  }
  if (!feedback.once) {
    env.view.toast("Settings saved", "success")
    feedback.once = true
  }
  return result
}

/** A wired local operation; true when the menu should close (a resumed run continues). */
type ActionRun = () => Promise<boolean>

function actionOptions(env: AdaptiveEnv): SelectOption<ActionRun>[] {
  const actions = env.actions ?? {}
  const { resetHealth, resume, cancel, tools, doctor, preferences, defaults } = actions
  const done =
    (run: () => Promise<void>): ActionRun =>
    async () => {
      await run()
      return false
    }
  const rows: (SelectOption<ActionRun> | false)[] = [
    resetHealth !== undefined && {
      title: "Health",
      value: done(() => runHealthReset(env, resetHealth)),
      description: "reset a model marked limited",
    },
    (resume !== undefined || cancel !== undefined) && {
      title: "Parked work",
      value: () => runParkedWork(env, actions),
      description: "resume or cancel waiting work",
    },
    tools !== undefined && {
      title: "Tool support",
      value: done(tools),
      description: "declare which models can call tools",
    },
    doctor !== undefined && {
      title: "Doctor",
      value: done(() => runDoctor(env, doctor)),
      description: "check setup and compatibility",
    },
    preferences !== undefined && {
      title: "Preferences",
      value: done(preferences),
      description: "transcript notes and pinned-route escalation",
    },
    defaults !== undefined && {
      title: "Use Adaptive for new sessions",
      value: done(defaults),
      description: "Pi settings to copy",
    },
  ]
  return rows.filter((row) => row !== false)
}

export async function runAdaptive(env: AdaptiveEnv, initial?: MainMenuChoice): Promise<void> {
  const loaded = await tryApi(env, () => env.api.settings())
  if (loaded === undefined) return
  let settings = loaded
  const feedback: SaveFeedback = { once: false }
  const sessionID = env.sessionID
  // The session's current override: fetched once when the flow starts inside
  // a session; a failure degrades to "follow global" (the menu still works).
  let override: OperatingMode | null =
    sessionID === undefined
      ? null
      : ((await tryApi(env, () => env.api.sessionMode(sessionID))) ?? null)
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
    // Fresh status and settings on every pass: the menu rows pair the two,
    // and the server is the single source of truth (ADP-036). A failed read
    // degrades silently to the last known values — the menu descriptions
    // must not spam a toast on every loop iteration.
    const [freshSettings, status] = await Promise.all([
      env.api.settings().catch(() => undefined),
      env.api.status().catch(() => undefined),
    ])
    if (freshSettings !== undefined) settings = freshSettings
    // The session's pinned route: fetched per loop so the entry description
    // tracks the latest request; a failure degrades to the generic text.
    const routePinned =
      sessionID === undefined
        ? undefined
        : await env.api.routeRequest(sessionID).catch(() => undefined)
    const choice =
      next ??
      (await env.view.select<MainMenuChoice | ActionRun>({
        title: `Adaptive (${override ?? settings.mode})`,
        options: [
          ...mainMenuOptions(settings, status, routePinned, override ?? settings.mode),
          ...actionOptions(env),
        ],
      }))
    next = undefined
    if (choice === undefined) return
    if (typeof choice === "function") {
      // A resumed run continues in the session: the menu steps aside for it.
      if ((await tryApi(env, choice)) === true) return
      continue
    }
    if (choice === "status") {
      await runStatusView(env)
      continue
    }
    if (choice === "models") {
      settings = (await runModelsEditor(env, feedback)) ?? settings
      continue
    }
    if (choice === "mode") {
      const next = await runModeMenu(env, settings, feedback, sessionID, override)
      if (next !== undefined) {
        settings = next.settings
        override = next.override
      }
      continue
    }
    if (choice === "session") {
      if (sessionID === undefined) {
        // The route request only exists inside a session; on home the pick is
        // explained (not silently dropped) and the menu re-opens.
        await env.view.alert({
          title: "This session",
          message:
            "This session's models can only be changed inside a session. Open a session and run /adaptive from there.",
        })
        continue
      }
      await runSessionRouteMenu(env, sessionID, settings, feedback)
      continue
    }
    if (choice === "pin") {
      settings = (await runPinMenu(env, settings, feedback)) ?? settings
      continue
    }
    await runReceiptsView(env)
  }
}

/** What one mode-menu pass changed (settings and/or the session override). */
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
  // Every screen gets the same first question — which mode to steer — so a
  // user who opens the menu on home learns the two-level structure before
  // they ever run the command inside a session.
  for (;;) {
    const target = await env.view.select({
      title: "Operating mode",
      options: modeTargetOptions(settings.mode, override ?? settings.mode),
    })
    if (target === undefined) return undefined
    if (target === "global") {
      const pick = await env.view.select({
        title: "Global mode",
        options: modeOptions(settings.mode),
      })
      if (pick === undefined || pick === settings.mode) return undefined
      const applied = await applySettings(env, { mode: pick }, feedback)
      // The session override is deliberately untouched: changing the global
      // default must not rewrite what a session was pinned to.
      return applied === undefined ? undefined : { settings: applied, override }
    }
    if (sessionID === undefined) {
      // The session override only exists inside a session; on home the pick
      // is explained (not silently dropped) and the target question repeats.
      await env.view.alert({
        title: "This session",
        message:
          "This session's mode can only be changed inside a session. Open a session and run /adaptive from there.",
      })
      continue
    }
    const pick = await env.view.select({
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
}

/** The per-session route menu (ADP-055/067): automatic, a tier, or a model set. */
async function runSessionRouteMenu(
  env: AdaptiveEnv,
  sessionID: string,
  settings: Settings,
  feedback: SaveFeedback,
): Promise<void> {
  const pinned = await tryApi(env, () => env.api.routeRequest(sessionID))
  if (pinned === undefined) return
  const pick = await env.view.select({
    title: "This session's models",
    options: sessionRouteOptions({ pinned, settings, modelSets: env.modelSets }),
  })
  if (pick === undefined) return
  const next: RouteRef | null = pick.kind === "ladder" ? null : pick.route
  const unchanged = pinned === null ? next === null : next !== null && sameRoute(pinned, next)
  if (unchanged) return
  await applyRouteRequest(env, sessionID, next, feedback)
}

function sameRoute(left: RouteRef, right: RouteRef): boolean {
  if (left.kind === "tier") return right.kind === "tier" && left.tier === right.tier
  return right.kind === "set" && left.id === right.id
}

/**
 * The Models screen: the three automatic tiers, every manual model set, and
 * "New model set". The page owns its loop until Escape.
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
    const choice = await env.view.select<ModelsMenuChoice>({
      title: "Models",
      options: modelsMenuOptions(status, env.modelSets),
    })
    if (choice === undefined) return saved
    if (choice.kind === "tier") {
      saved = (await runTierPage(env, choice.tier, settings, status, feedback)) ?? saved
    } else if (choice.kind === "set") {
      saved = (await runSetEditor(env, choice.id, feedback)) ?? saved
    } else {
      saved = (await runCreateSet(env, settings, feedback)) ?? saved
    }
  }
}

async function runTierPage(
  env: AdaptiveEnv,
  tier: TierName,
  settings: Settings,
  status: StatusSnapshot,
  feedback: SaveFeedback,
): Promise<Settings | undefined> {
  let saved: Settings | undefined
  let pageStatus = status
  let pageSettings = settings
  // The tier page owns the loop until Escape: an add, move, or remove
  // re-opens this page instead of bouncing back to the model list.
  for (;;) {
    const choice = await env.view.select<ResourceEditorChoice>({
      title: `Tier: ${tier}`,
      options: tierEditorOptions(pageSettings, tier, pageStatus, env.copy.modelSearchPlaceholder),
    })
    if (choice === undefined) return saved
    const applyList = (list: readonly ModelRef[]) =>
      applySettings(env, { tiers: { ...pageSettings.tiers, [tier]: list } }, feedback)
    const next =
      choice.kind === "add"
        ? await runAddModel(env, pageSettings.tiers[tier], applyList)
        : await runResourceMenu(env, pageSettings.tiers[tier], tier, choice, applyList)
    saved = next ?? saved
    pageSettings = next ?? pageSettings
    // The rows re-pair with the server after every action; a failed read
    // keeps the last known values so the page still renders.
    const [freshSettings, freshStatus] = await Promise.all([
      env.api.settings().catch(() => undefined),
      env.api.status().catch(() => undefined),
    ])
    if (freshSettings !== undefined) {
      saved = freshSettings
      pageSettings = freshSettings
    }
    if (freshStatus !== undefined) pageStatus = freshStatus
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

async function runAddModel(
  env: AdaptiveEnv,
  list: readonly ModelRef[],
  applyList: (list: readonly ModelRef[]) => Promise<Settings | undefined>,
): Promise<Settings | undefined> {
  const ref = await pickModelRef(env)
  if (ref === undefined) return undefined
  return applyList([...list, ref])
}

type ResourceMenuChoice = "top" | "up" | "down" | "remove"

function resourceMenuOptions(): SelectOption<ResourceMenuChoice>[] {
  return [
    { title: "Move to top", value: "top", description: "Make this the primary resource" },
    { title: "Move up", value: "up", description: "Higher priority within the route" },
    { title: "Move down", value: "down", description: "Lower priority within the route" },
    { title: "Remove", value: "remove" },
  ]
}

async function runResourceMenu(
  env: AdaptiveEnv,
  list: readonly ModelRef[],
  routeLabelText: string,
  { index, ref }: { index: number; ref: ModelRef },
  applyList: (list: readonly ModelRef[]) => Promise<Settings | undefined>,
): Promise<Settings | undefined> {
  const pick = await env.view.select({
    title: `Resource: ${resourceLabel(ref)}`,
    options: resourceMenuOptions(),
  })
  if (pick === undefined) return undefined
  if (pick === "remove") {
    const confirmed = await env.view.confirm({
      title: "Remove resource",
      message: `Remove ${resourceLabel(ref)} from ${routeLabelText}?`,
      confirmLabel: "Remove",
    })
    if (confirmed !== true) return undefined
    return applyList(removeResource(list, index))
  }
  const next =
    pick === "top"
      ? moveResourceToTop(list, index)
      : moveResource(list, index, pick === "up" ? -1 : 1)
  return applyList(next)
}

/**
 * One manual model set: its resources, rename and delete. Renaming keeps the
 * id stable because parked work and receipts reference it.
 */
async function runSetEditor(
  env: AdaptiveEnv,
  setId: string,
  feedback: SaveFeedback,
): Promise<Settings | undefined> {
  let saved: Settings | undefined
  for (;;) {
    const settings = await tryApi(env, () => env.api.settings())
    if (settings === undefined) return saved
    const set = settings.sets.find((entry) => entry.id === setId)
    if (set === undefined) return saved
    const status = await tryApi(env, () => env.api.status())
    if (status === undefined) return saved
    const setStatus = status.sets.find((entry) => entry.id === setId)
    const choice = await env.view.select({
      title: `Set: ${set.label}`,
      options: setEditorOptions(set, setStatus, env.copy.modelSearchPlaceholder),
    })
    if (choice === undefined) return saved
    const applySet = async (next: ModelSet, patchFeedback = feedback) =>
      applySettings(
        env,
        { sets: settings.sets.map((entry) => (entry.id === setId ? next : entry)) },
        patchFeedback,
      )
    if (choice.kind === "add") {
      saved =
        (await runAddModel(env, set.resources, (list) => applySet({ ...set, resources: list }))) ??
        saved
    } else if (choice.kind === "resource") {
      saved =
        (await runResourceMenu(env, set.resources, set.label, choice, (list) =>
          applySet({ ...set, resources: list }),
        )) ?? saved
    } else if (choice.kind === "rename") {
      const label = await env.view.input({
        title: "Rename set",
        placeholder: "Set name",
        value: set.label,
      })
      if (label !== undefined) {
        const trimmed = label.trim()
        if (trimmed !== "" && trimmed !== set.label) {
          if (settings.sets.some((entry) => entry.id !== setId && entry.label === trimmed)) {
            await env.view.alert({
              title: "Rename set",
              message: `Another set is already named "${trimmed}".`,
            })
          } else {
            saved = (await applySet({ ...set, label: trimmed })) ?? saved
          }
        }
      }
    } else {
      const parked = [...status.waiting, ...status.held].some(
        (entry) => entry.route.kind === "set" && entry.route.id === setId,
      )
      const confirmed = await env.view.confirm({
        title: "Delete set",
        message: parked
          ? `"${set.label}" has parked work waiting on it. That work stays parked and is never rerouted; delete the set?`
          : `Delete "${set.label}"? Models stay configured in their providers; only this set is removed.`,
        confirmLabel: "Delete",
      })
      if (confirmed !== true) return saved
      return (
        (await applySettings(
          env,
          { sets: settings.sets.filter((entry) => entry.id !== setId) },
          feedback,
        )) ?? saved
      )
    }
  }
}

function slugify(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_MODEL_SET_ID)
  return slug === "" ? "set" : slug
}

/** A slug id that is not a tier name, `auto`, or an existing set id. */
function uniqueSetId(label: string, existing: readonly ModelSet[]): string {
  const base = slugify(label)
  const taken = (id: string): boolean =>
    isTierName(id) || id === "auto" || existing.some((set) => set.id === id)
  if (!taken(base)) return base
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base.slice(0, MAX_MODEL_SET_ID - String(suffix).length - 1)}-${String(suffix)}`
    if (!taken(candidate)) return candidate
  }
}

async function runCreateSet(
  env: AdaptiveEnv,
  settings: Settings,
  feedback: SaveFeedback,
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
  const id = uniqueSetId(trimmed, settings.sets)
  return applySettings(
    env,
    { sets: [...settings.sets, { id, label: trimmed, resources: [] }] },
    feedback,
  )
}

/**
 * The status view: every configured model with its state as a column-aligned
 * table (header row, route order, priority order within routes). No
 * per-resource selection step — the table IS the view; Escape returns to the
 * menu.
 */
async function runStatusView(env: AdaptiveEnv): Promise<void> {
  const snapshot = await tryApi(env, () => env.api.status())
  if (snapshot === undefined) return
  const configured =
    TIERS.some((tier) => snapshot.tiers[tier].length > 0) ||
    snapshot.sets.some((set) => set.resources.length > 0)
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

type PinChoice = { kind: "clear" } | { kind: "pin"; ref: ModelRef }

function pinOptions(settings: Settings): SelectOption<PinChoice>[] {
  const options: SelectOption<PinChoice>[] = [
    { title: "No pin", value: { kind: "clear" }, description: "clear the pin" },
  ]
  for (const tier of TIERS) {
    for (const ref of settings.tiers[tier]) {
      options.push({
        title: `${resourceLabel(ref)} (${tier})`,
        description: "route every turn to this resource, even in active mode",
        value: { kind: "pin", ref },
      })
    }
  }
  for (const set of settings.sets) {
    for (const ref of set.resources) {
      options.push({
        title: `${resourceLabel(ref)} (${set.label})`,
        description: "route every turn to this resource, even in active mode",
        value: { kind: "pin", ref },
      })
    }
  }
  return options
}

async function runPinMenu(
  env: AdaptiveEnv,
  settings: Settings,
  feedback: SaveFeedback,
): Promise<Settings | undefined> {
  const configured =
    TIERS.some((tier) => settings.tiers[tier].length > 0) ||
    settings.sets.some((set) => set.resources.length > 0)
  if (!configured) {
    await env.view.alert({ title: "Pin", message: "(no configured resources to pin)" })
    return undefined
  }
  const pick = await env.view.select({ title: "Pin", options: pinOptions(settings) })
  if (pick === undefined) return undefined
  return applySettings(env, { pin: pick.kind === "clear" ? null : pick.ref }, feedback)
}

async function runReceiptsView(env: AdaptiveEnv): Promise<void> {
  const all = await tryApi(env, () => env.api.receipts())
  if (all === undefined) return
  if (all.length === 0) {
    await env.view.alert({
      title: "Receipts",
      message: "No decisions recorded yet.",
    })
    return
  }
  // Paginated browse: every page is a bounded view, and the page flips are
  // footer actions (not list items) — they close the dialog and the loop
  // reopens it at the new offset.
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
  TierName,
  ModelsMenuChoice,
  ResourceEditorChoice,
  ModelSummary,
  SelectOption,
}
