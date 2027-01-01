/**
 * Desktop's synchronous read cache for the `/adaptive` flow. The Psychoscript
 * window can only commit dialog changes from synchronous or microtask work, so
 * reads resolve from this cache and writes patch it optimistically then flush
 * through the real typed RPC in the background.
 */
import type { AdaptiveActions } from "@coool/adaptive-core/flow/actions"
import type { AdaptiveApi } from "@coool/adaptive-core/flow/controller"
import type { DoctorCheck } from "@coool/adaptive-core/flow/doctor"
import type { ModelSummary } from "@coool/adaptive-core/flow/tiers"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import { PIN_OFF } from "@coool/adaptive-core/routing/set-policy/types"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"
import { applyPatch } from "@coool/adaptive-core/state/settings/parse"
import type { Settings, SettingsPatch } from "@coool/adaptive-core/state/settings/types"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import type { RpcClient } from "./rpc.js"

export interface GuiCacheState {
  settings: Settings
  snapshot: StatusSnapshot | undefined
  receipts: readonly Receipt[]
  models: ModelSummary[]
  doctor: readonly DoctorCheck[]
  overrides: Map<string, OperatingMode | null>
  pins: Map<string, Pin>
}

export interface GuiCacheDeps {
  readonly rpc: RpcClient
  readonly directory: () => string | undefined
  readonly state: GuiCacheState
  readonly isDisposed: () => boolean
  readonly onWriteDone: () => void
}

export interface GuiCache {
  readonly state: GuiCacheState
  readonly api: AdaptiveApi
  readonly actions: AdaptiveActions
  refreshDoctor(): void
  refreshSessionPin(sessionID: string): void
}

function reconcile(settings: Settings, snapshot: StatusSnapshot): StatusSnapshot {
  return {
    ...snapshot,
    mode: settings.mode,
    pin: settings.pin,
    defaultSetId: settings.defaultSetId,
    sets: settings.sets.map((set) => {
      const old = snapshot.sets.find((candidate) => candidate.id === set.id)
      return {
        id: set.id,
        label: set.label,
        description: set.description,
        exists: true,
        isDefault: set.id === settings.defaultSetId,
        agentSelectable: set.agentSelectable,
        resources: set.models.map((model) => {
          const prior = old?.resources.find(
            (resource) =>
              resource.ref.providerID === model.providerID &&
              resource.ref.id === model.id &&
              resource.ref.variant === model.variant,
          )
          return (
            prior ?? {
              ref: model,
              health: "healthy" as const,
              breaker: "closed" as const,
              windowed: false,
              windowUntil: null,
              usedPercent: null,
              resetAt: null,
            }
          )
        }),
      }
    }),
  }
}

export function createGuiCache(deps: GuiCacheDeps): GuiCache {
  const { rpc, directory, state, isDisposed, onWriteDone } = deps
  const write = (method: string, input: unknown): void => {
    void rpc
      .call<unknown>(method, input, directory())
      .then(() => {
        onWriteDone()
      })
      .catch(() => {
        onWriteDone()
      })
  }
  const api: AdaptiveApi = {
    settings: () => Promise.resolve(state.settings),
    setSettings: (patch: SettingsPatch) => {
      const result = applyPatch(state.settings, patch)
      if (!result.ok) return Promise.resolve(result)
      state.settings = result.settings
      state.snapshot = reconcile(
        state.settings,
        state.snapshot ?? {
          mode: state.settings.mode,
          pin: state.settings.pin,
          defaultSetId: state.settings.defaultSetId,
          sets: [],
          parked: 0,
          waiting: [],
          held: [],
          receipts: 0,
        },
      )
      write("settings.set", patch)
      return Promise.resolve(result)
    },
    status: () =>
      Promise.resolve(
        state.snapshot ??
          reconcile(state.settings, {
            mode: state.settings.mode,
            pin: state.settings.pin,
            defaultSetId: state.settings.defaultSetId,
            sets: [],
            parked: 0,
            waiting: [],
            held: [],
            receipts: 0,
          }),
      ),
    receipts: () => Promise.resolve([...state.receipts]),
    sessionMode: (sessionID) => Promise.resolve(state.overrides.get(sessionID) ?? null),
    setSessionMode: (sessionID, mode) => {
      if (mode === null) state.overrides.delete(sessionID)
      else state.overrides.set(sessionID, mode)
      write("session-mode.set", { sessionID, mode })
      return Promise.resolve({ ok: true })
    },
    sessionPin: (sessionID) => Promise.resolve(state.pins.get(sessionID) ?? PIN_OFF),
    setSessionPin: (sessionID, pin) => {
      if (pin.kind === "off") state.pins.delete(sessionID)
      else state.pins.set(sessionID, pin)
      write("session-pin.set", { sessionID, pin })
      return Promise.resolve({ ok: true })
    },
  }
  const actions: AdaptiveActions = {
    resetHealth: (model) => {
      write("health.reset", model)
      return Promise.resolve()
    },
    resume: (sessionID) => {
      const parked =
        state.snapshot?.waiting.some((entry) => entry.sessionID === sessionID) === true ||
        state.snapshot?.held.some((entry) => entry.sessionID === sessionID) === true
      if (!parked) return Promise.resolve("not-parked")
      write("parked.resume", { sessionID })
      return Promise.resolve("resumed")
    },
    cancel: (sessionID) => {
      const parked =
        state.snapshot?.waiting.some((entry) => entry.sessionID === sessionID) === true ||
        state.snapshot?.held.some((entry) => entry.sessionID === sessionID) === true
      if (!parked) return Promise.resolve("not-parked")
      write("parked.cancel", { sessionID })
      return Promise.resolve("cancelled")
    },
    doctor: () => {
      refreshDoctor()
      return Promise.resolve(state.doctor)
    },
  }
  const refreshDoctor = (): void => {
    void rpc
      .call<readonly DoctorCheck[]>("doctor.run", undefined, directory())
      .then((checks) => {
        if (!isDisposed()) state.doctor = checks
      })
      .catch(() => undefined)
  }
  const refreshSessionPin = (sessionID: string): void => {
    void rpc
      .call<{ readonly pin?: unknown }>("session-pin.get", { sessionID }, directory())
      .then((result) => {
        if (isDisposed() || result.pin === undefined) return
        const pin = result.pin as Pin
        if (pin.kind === "off") state.pins.delete(sessionID)
        else state.pins.set(sessionID, pin)
      })
      .catch(() => undefined)
  }
  return {
    state,
    api,
    actions,
    refreshDoctor,
    refreshSessionPin,
  }
}

export function cacheModels(
  state: GuiCacheState,
  fallback: readonly ModelSummary[],
): readonly ModelSummary[] {
  return state.models.length > 0 ? state.models : fallback
}
