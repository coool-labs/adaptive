// covers: ["ADP-032", "ADP-063"]
import { expect, it } from "vitest"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import { runOnboarding, editSetProposal, type OnboardingOptions } from "../src/host/onboarding.js"
import { PI_COPY } from "../src/ui/copy.js"
import { fakeView } from "./support/view.js"
import { fakeApi } from "./support/api.js"

function setup(choices: (string | number | undefined)[] = [], confirms: boolean[] = []) {
  const state = fakeApi(defaultSettings())
  const view = fakeView(choices, confirms)
  const activations: string[] = []
  const options: OnboardingOptions = {
    hasUI: true,
    api: state.api,
    view: view.view,
    edit: (draft) => Promise.resolve(draft),
    activate: () => {
      activations.push("active")
      return Promise.resolve(true)
    },
  }
  return { ...state, ...view, options, activations }
}

it("dismisses once without saving model sets, changing models, or prompting headless", async () => {
  const state = setup()
  await runOnboarding(state.options)
  await runOnboarding(state.options)
  expect(state.selects).toHaveLength(1)
  expect(state.patches).toEqual([{ inviteDismissed: true }])
  expect(state.activations).toEqual([])
  const headless = setup()
  await runOnboarding({ ...headless.options, hasUI: false })
  expect(headless.selects).toEqual([])
  expect(headless.patches).toEqual([])
})

it("keeps proposal edits local until a positive confirmation", async () => {
  const state = setup([2, 1, 1], [false, true])
  await runOnboarding({
    ...state.options,
    edit: (draft) => {
      expect(state.patches).toEqual([])
      return Promise.resolve({
        ...draft,
        sets: draft.sets.map((set) =>
          set.id === "quick" ? { ...set, models: [{ providerID: "p", id: "1" }] } : set,
        ),
      })
    },
  })
  expect(state.patches).toHaveLength(1)
  expect(state.patches[0]).toMatchObject({
    mode: "observe",
    inviteDismissed: true,
    sets: [
      { id: "quick", models: [{ providerID: "p", id: "1" }] },
      { id: "standard" },
      { id: "advanced" },
    ],
  })
  expect(state.activations).toEqual([])
})

it("only activates after a confirmed successful save, and reports failures", async () => {
  const use = setup([0], [true])
  await runOnboarding(use.options)
  expect(use.activations).toEqual(["active"])
  const failed = setup([0], [true])
  await runOnboarding({ ...failed.options, activate: () => Promise.resolve(false) })
  expect(failed.toasts.at(-1)?.variant).toBe("error")
  const invalid = setup([1], [true])
  await runOnboarding({
    ...invalid.options,
    api: {
      ...invalid.api,
      setSettings: () => Promise.resolve({ ok: false, errors: ["invalid sets"] }),
    },
  })
  expect(invalid.alerts[0]?.message).toBe("invalid sets")
})

it("preserves existing model sets and starts fresh installs with empty starter sets", async () => {
  const state = setup([1], [true])
  const existing = {
    ...defaultSettings(),
    sets: defaultSettings().sets.map((set) =>
      set.id === "standard" ? { ...set, models: [{ providerID: "existing", id: "m" }] } : set,
    ),
  }
  await state.api.setSettings({ sets: existing.sets })
  await runOnboarding(state.options)
  expect(
    (await state.api.settings()).sets.find((set) => set.id === "standard")?.models[0]?.providerID,
  ).toBe("existing")
  const fresh = setup()
  await runOnboarding(fresh.options)
  expect(fresh.selects[0]?.title).toContain("no models yet")
  expect(fresh.selects[0]?.title).toContain("empty model sets")
  expect((await fresh.api.settings()).sets.every((set) => set.models.length === 0)).toBe(true)
})

it("keeps the draft and reports invalid patches from the shared editor", async () => {
  const state = fakeApi()
  const editor = fakeView([2, 5, undefined, undefined, undefined, undefined], [], ["x".repeat(49)])
  const draft = await editSetProposal(
    {
      copy: PI_COPY,
      api: state.api,
      view: editor.view,
      models: () => [],
    },
    { ...defaultSettings(), inviteDismissed: true },
  )
  expect(editor.alerts[0]?.title).toBe("Invalid settings")
  expect(draft).toEqual({ ...defaultSettings(), inviteDismissed: true })
})

it("reuses the shared model-set editor with a draft-only settings API", async () => {
  const state = fakeApi()
  // Model sets -> Quick -> Models -> Add model -> pick p/1 (no variants) -> close.
  const editor = fakeView([1, 1, 0, 0])
  const initial = { ...defaultSettings(), inviteDismissed: true }
  const draft = await editSetProposal(
    {
      copy: PI_COPY,
      api: state.api,
      view: editor.view,
      models: () => [{ providerID: "p", modelID: "1", name: "Model", variants: [] }],
    },
    initial,
  )
  expect(draft.sets.find((set) => set.id === "quick")?.models).toEqual([
    { providerID: "p", id: "1" },
  ])
  expect(state.patches).toEqual([])
})
