// covers: ["ADP-032", "ADP-063"]
import {
  runAdaptive,
  type AdaptiveApi,
  type AdaptiveEnv,
  type AdaptiveView,
} from "@coool/adaptive-core/flow/controller"
import type { Settings } from "@coool/adaptive-core/state/settings/types"
import { resourceLabel } from "@coool/adaptive-core/flow/tiers"
import { applyPatch } from "@coool/adaptive-core/state/settings/parse"
import { buildStatus } from "@coool/adaptive-core/status"

/** The shared set editor writes a local draft; only the wizard commits it. */
export async function editSetProposal(env: AdaptiveEnv, initial: Settings): Promise<Settings> {
  let draft = initial
  await runAdaptive(
    {
      copy: env.copy,
      view: env.view,
      models: env.models,
      api: {
        ...env.api,
        settings: () => Promise.resolve(draft),
        setSettings: (patch) => {
          const result = applyPatch(draft, patch)
          if (result.ok) draft = result.settings
          return Promise.resolve(result)
        },
        status: () =>
          Promise.resolve(
            buildStatus({
              settings: draft,
              health: [],
              capacity: {},
              parked: 0,
              waiting: [],
              held: [],
              requestedRoutes: [],
              receipts: 0,
            }),
          ),
      },
    },
    "models",
  )
  return draft
}

export interface OnboardingOptions {
  readonly hasUI: boolean
  readonly api: Pick<AdaptiveApi, "settings" | "setSettings">
  readonly view: AdaptiveView
  readonly edit: (draft: Settings) => Promise<Settings>
  readonly activate: () => Promise<boolean>
}

export async function runOnboarding(options: OnboardingOptions): Promise<void> {
  const current = await options.api.settings()
  if (current.inviteDismissed) return
  // Print and JSON runs keep stdout/stderr machine-clean; they observe by default.
  if (!options.hasUI) return
  let draft: Settings = {
    ...current,
    mode: "observe",
    inviteDismissed: true,
  }
  for (;;) {
    const summary = draft.sets
      .map((set) => `${set.id}: ${set.models.map(resourceLabel).join(" · ") || "no models yet"}`)
      .join("\n")
    const choice = await options.view.select({
      title: `Adaptive is installed\n${summary}\nAdaptive starts with empty model sets; add models in /adaptive → Model sets. Tool support must be confirmed separately; /adaptive doctor checks it.`,
      options: [
        { title: "Save defaults and use Adaptive this session", value: "use" },
        { title: "Save defaults, keep my current model", value: "save" },
        { title: "Edit model sets…", value: "edit" },
        { title: "Not now", value: "later" },
      ],
    })
    if (choice === "edit") {
      const edited = await options.edit(draft)
      draft = { ...edited, mode: "observe", inviteDismissed: true }
      continue
    }
    if (choice !== "save" && choice !== "use") {
      await options.api.setSettings({ inviteDismissed: true })
      return
    }
    const confirmed = await options.view.confirm({
      title: "Save these model sets?",
      message: `${summary}\nGlobal mode stays Observe. Nothing changes until you confirm.`,
    })
    if (confirmed !== true) continue
    const saved = await options.api.setSettings({
      sets: draft.sets,
      mode: "observe",
      inviteDismissed: true,
    })
    if (!saved.ok) {
      await options.view.alert({
        title: "Could not save model sets",
        message: saved.errors.join("; "),
      })
      return
    }
    options.view.toast("Defaults saved", "success")
    if (choice === "use" && !(await options.activate()))
      options.view.toast(
        "Defaults saved, but Adaptive could not be selected. Open Pi's model picker.",
        "error",
      )
    return
  }
}
