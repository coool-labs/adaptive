/**
 * Typed-RPC adapters for the Desktop surfaces. Every call resolves to
 * `undefined` (reads) or `false` (writes) when the server is unreachable, so
 * the settings page can render an explicit disconnected state; the `/adaptive`
 * flow uses the throwing API so its controller can report failures as toasts.
 */
import type {
  AdaptiveActions,
  CancelOutcome,
  ResumeOutcome,
} from "@coool/adaptive-core/flow/actions"
import type { AdaptiveApi } from "@coool/adaptive-core/flow/controller"
import type { DoctorCheck } from "@coool/adaptive-core/flow/doctor"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { TierName } from "@coool/adaptive-core/routing/tier-policy/types"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"
import type { SessionModeSetResult } from "@coool/adaptive-core/state/session-modes/types"
import type {
  PatchResult,
  SettingsPatch,
  SettingsV1,
} from "@coool/adaptive-core/state/settings/types"
import type { TierRequestSetResult } from "@coool/adaptive-core/state/tier-requests/types"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import type { RpcClient } from "./rpc.js"

/** Settings-page data seam (disconnect-safe). */
export interface GuiApi {
  status(): Promise<StatusSnapshot | undefined>
  receipts(): Promise<Receipt[] | undefined>
  update(patch: SettingsPatch): Promise<boolean>
}

export function adaptiveGuiApi(rpc: RpcClient, directory: () => string | undefined): GuiApi {
  const unreachable = (): undefined => undefined
  return {
    status: () => rpc.call<StatusSnapshot>("status.get", undefined, directory()).catch(unreachable),
    receipts: () => rpc.call<Receipt[]>("receipts.list", undefined, directory()).catch(unreachable),
    update: async (patch) => {
      try {
        const result = await rpc.call<PatchResult>("settings.set", patch, directory())
        return result.ok
      } catch {
        return false
      }
    },
  }
}

export function createAdaptiveApi(
  rpc: RpcClient,
  directory: () => string | undefined,
): AdaptiveApi {
  return {
    settings: () => rpc.call<SettingsV1>("settings.get", undefined, directory()),
    setSettings: (patch) => rpc.call<PatchResult>("settings.set", patch, directory()),
    status: () => rpc.call<StatusSnapshot>("status.get", undefined, directory()),
    receipts: () => rpc.call<Receipt[]>("receipts.list", undefined, directory()),
    sessionMode: (sessionID) =>
      rpc
        .call<{ readonly mode: OperatingMode | null }>(
          "session-mode.get",
          { sessionID },
          directory(),
        )
        .then((out) => out.mode),
    setSessionMode: (sessionID, mode) =>
      rpc.call<SessionModeSetResult>("session-mode.set", { sessionID, mode }, directory()),
    tierRequest: (sessionID) =>
      rpc
        .call<{ readonly tier: TierName | null }>("tier-request.get", { sessionID }, directory())
        .then((out) => out.tier),
    setTierRequest: (sessionID, tier) =>
      rpc.call<TierRequestSetResult>("tier-request.set", { sessionID, tier }, directory()),
  }
}

export function createAdaptiveActions(
  rpc: RpcClient,
  directory: () => string | undefined,
): AdaptiveActions {
  return {
    resetHealth: (model: ModelRef) =>
      rpc.call<unknown>("health.reset", model, directory()).then(() => undefined),
    resume: (sessionID) => rpc.call<ResumeOutcome>("parked.resume", { sessionID }, directory()),
    cancel: (sessionID) => rpc.call<CancelOutcome>("parked.cancel", { sessionID }, directory()),
    doctor: () => rpc.call<readonly DoctorCheck[]>("doctor.run", undefined, directory()),
  }
}
