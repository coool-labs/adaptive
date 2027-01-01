import type { AdaptiveApi } from "@coool/adaptive-core/flow/controller"
import { buildStatus } from "@coool/adaptive-core/status"
import { defaultSettings, applyPatch } from "@coool/adaptive-core/state/settings/parse"
import type { SettingsPatch, Settings } from "@coool/adaptive-core/state/settings/types"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"

export function fakeApi(initial: Settings = { ...defaultSettings(), inviteDismissed: true }) {
  let settings = initial
  const patches: SettingsPatch[] = []
  const api: AdaptiveApi = {
    settings: () => Promise.resolve(settings),
    setSettings: (patch) => {
      patches.push(patch)
      const result = applyPatch(settings, patch)
      if (result.ok) settings = result.settings
      return Promise.resolve(result)
    },
    status: () =>
      Promise.resolve(
        buildStatus({
          settings,
          health: [],
          capacity: {},
          parked: 0,
          waiting: [],
          held: [],
          requestedRoutes: [],
          receipts: 0,
        }),
      ),
    receipts: () => Promise.resolve([]),
    sessionMode: () => Promise.resolve(null),
    setSessionMode: () => Promise.resolve({ ok: true }),
    sessionPin: () => Promise.resolve({ kind: "off" } satisfies Pin),
    setSessionPin: () => Promise.resolve({ ok: true }),
  }
  return { api, patches }
}
