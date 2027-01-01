// covers: ["ADP-032", "ADP-033", "ADP-034", "ADP-035", "ADP-036", "ADP-044", "ADP-054", "ADP-055", "ADP-066", "ADP-067", "ADP-069", "ADP-070", "ADP-071", "ADP-072", "ADP-073", "ADP-074"]
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { adaptiveRpc } from "../../src/rpc.js"
import type { StatusSnapshot } from "../../src/rpc.js"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import { rpc, startHost } from "../runtime-e2e/helpers.js"
import type { StartedHost } from "../runtime-e2e/helpers.js"
import { StandIn, interceptRpc, loadBuiltBundle, loadSourcePlugin, mountPage } from "./standin.js"
import type { GuiPlugin, Shown } from "./standin.js"
import type { FakeProviderScript } from "@coool/adaptive-testkit/fake-provider/scenarios"
import { WAITING_POLL_MS } from "@coool/adaptive-core/flow/waiting"

const MODELS = { "fake-model": { name: "Fake Model" }, "fake-model-2": { name: "Fake Two" } }
const FAKE: ModelRef = { providerID: "fake", id: "fake-model" }
const FAKE_TWO: ModelRef = { providerID: "fake", id: "fake-model-2" }
const PIN_OFF: Pin = { kind: "off" }
const DESCRIPTION = "Model sets, pins, operating mode and resource health"

interface SeedSet {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly models?: readonly ModelRef[]
  readonly agentSelectable?: boolean
}

const seedSet = (set: SeedSet): Record<string, unknown> => ({
  id: set.id,
  label: set.label,
  description: set.description ?? "",
  models: set.models ?? [],
  agentSelectable: set.agentSelectable ?? true,
})

const STARTER_SETS = [
  seedSet({ id: "quick", label: "Quick", description: "Routine edits and quick lookups." }),
  seedSet({
    id: "standard",
    label: "Standard",
    description: "The everyday default.",
  }),
  seedSet({
    id: "advanced",
    label: "Advanced",
    description: "Multi-step design and hard debugging.",
  }),
]

const patch = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  mode: "observe",
  sets: [],
  defaultSetId: null,
  pin: PIN_OFF,
  inviteDismissed: true,
  ...overrides,
})

const variants: [string, () => Promise<GuiPlugin>][] = [
  ["source", () => Promise.resolve(loadSourcePlugin())],
  ["built bundle", loadBuiltBundle],
]

/** Session state lives in the project's plugin instance: read it where the GUI writes it. */
const located = (host: StartedHost) => {
  const client = host.client.rpc(adaptiveRpc)
  const at = { location: { directory: host.project } }
  return {
    mode: async (sessionID: string) => ({
      mode: (await client["session-mode.get"]({ sessionID }, at)).mode,
    }),
    setMode: (sessionID: string, mode: "off" | "observe" | "active" | null) =>
      client["session-mode.set"]({ sessionID, mode }, at),
    pin: async (sessionID: string) => ({
      pin: (await client["session-pin.get"]({ sessionID }, at)).pin,
    }),
    setPin: (sessionID: string, pin: Pin) => client["session-pin.set"]({ sessionID, pin }, at),
  }
}

/** A rejected call with the given reason, whatever its shape (hosts reject with plain objects too). */
const fail = (reason: unknown): Promise<never> =>
  new Promise((_, reject) => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    reject(reason)
  })

const INVALID = { ok: false, errors: ["bad one", "bad two"] }

/** Titles of the rows a select shows. */
const titles = (dialog: Shown): string[] => dialog.options.map((option) => option.title)

function hex(text: string): string {
  let out = ""
  for (const c of text) out += c.charCodeAt(0).toString(16).padStart(4, "0")
  return out
}

/** Plant receipts in the sandbox's plugin storage between two boots. */
function seedReceipts(home: string, receipts: readonly unknown[]): void {
  const now = Date.now()
  const value = JSON.stringify({ version: 2, receipts })
  const seeded = spawnSync(
    "sqlite3",
    [
      join(home, "data", "opencode", "opencode.db"),
      `INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES ('plugin:${hex("coool.adaptive")}:coool.adaptive/receipts', '${value.replaceAll("'", "''")}', '${String(now)}', '${String(now)}')`,
    ],
    { encoding: "utf8" },
  )
  expect(seeded.status).toBe(0)
}

/** Plant one plugin storage record in a sandbox's sqlite between two boots. */
function seedSettings(home: string, value: unknown): void {
  const now = Date.now()
  const text = JSON.stringify(value)
  const seeded = spawnSync(
    "sqlite3",
    [
      join(home, "data", "opencode", "opencode.db"),
      `INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES ('plugin:${hex("coool.adaptive")}:coool.adaptive/settings', '${text.replaceAll("'", "''")}', '${String(now)}', '${String(now)}')`,
    ],
    { encoding: "utf8" },
  )
  expect(seeded.status).toBe(0)
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** Every decision shape and outcome the receipts browser and page preview can render. */
function variedReceipts(now: number): unknown[] {
  const apply = (reason: string, at: number, extra: object = {}) => ({
    at,
    sessionID: "seed",
    route: { kind: "set", id: "standard" },
    decision: {
      kind: "apply",
      model: FAKE,
      ...(reason === "pin" ? {} : { route: { kind: "set", id: "standard" } }),
      reason,
      evidence: { skipped: [] },
    },
    ...extra,
  })
  const defer = (reason: string, at: number, detail?: string, extra: object = {}) => ({
    at,
    sessionID: "seed",
    decision: { kind: "defer", reason, ...(detail === undefined ? {} : { detail }) },
    ...extra,
  })
  const park = (reason: string, at: number, detail?: string) => ({
    at,
    sessionID: "seed",
    decision: { kind: "park", reason, ...(detail === undefined ? {} : { detail }) },
  })
  const list: object[] = [
    ...["pin", "preferred", "fallback", "probe", "draining"].map((reason, index) =>
      apply(reason, now - 30_000 - index * MINUTE, {
        outcome:
          index % 2 === 0
            ? { status: "succeeded" }
            : { status: "failed", category: "rate_limited" },
        unitID: "unit-1",
      }),
    ),
    {
      at: now - 3 * HOUR,
      sessionID: "seed",
      route: { kind: "tier", tier: "advanced" },
      decision: {
        kind: "escalate",
        target: FAKE_TWO,
        step: "tier",
        tier: "advanced",
        evidence: [{ kind: "agent-request", detail: "needs more" }],
        budgetRemaining: 1,
      },
      outcome: { status: "interrupted", reason: "user" },
    },
    ...[
      "routing-defer",
      "adaptive-off",
      "pin-unverifiable",
      "pin-incompatible",
      "no-default",
      "default-missing",
      "default-empty",
      "escalation-not-justified",
      "escalation-budget-exhausted",
      "escalation-ceiling",
      "escalation-no-candidate",
    ].map((reason, index) =>
      defer(reason, now - 2 * HOUR - index * MINUTE, index % 2 === 0 ? "why" : undefined),
    ),
    ...["all-blocked", "no-candidates", "no-compatible-resource", "broken-pin", "pin-blocked"].map(
      (reason, index) =>
        park(reason, now - 5 * 24 * HOUR - index * MINUTE, index === 0 ? "wait" : undefined),
    ),
    {
      at: now - 10 * MINUTE,
      sessionID: "seed",
      decision: { kind: "observe-only", would: defer("routing-defer", now).decision },
    },
    {
      at: now - 11 * MINUTE,
      sessionID: "seed",
      decision: { kind: "observe-only", would: apply("preferred", now).decision },
    },
  ]
  // Plain filler up to well past one page.
  for (let index = 0; index < 12; index += 1)
    list.push(defer("routing-defer", now - 20 * MINUTE - index))
  return list.map((receipt, index) => ({ id: index + 1, ...receipt }))
}

describe.each(variants)("GUI /adaptive on a real host (%s)", (_name, load) => {
  let fresh: StartedHost
  let main: StartedHost
  let plugin: GuiPlugin
  let sessionID: string
  let pageHome: string
  let pageProject: string
  let seeded: StartedHost
  const sandboxes: string[] = []

  beforeAll(async () => {
    plugin = await load()
    fresh = await startHost({ models: MODELS })
    const root = mkdtempSync(join(tmpdir(), "adaptive-gui-"))
    sandboxes.push(root)
    pageHome = join(root, "home")
    pageProject = join(root, "project")
    for (const dir of ["config", "data", "cache", "state"])
      mkdirSync(join(pageHome, dir), { recursive: true })
    mkdirSync(pageProject, { recursive: true })
    const first = await startHost({
      models: MODELS,
      paths: { home: pageHome, project: pageProject },
    })
    await first.close()
    seedReceipts(pageHome, variedReceipts(Date.now()).slice(0, 25))
    seeded = await startHost({ models: MODELS, paths: { home: pageHome, project: pageProject } })
    await rpc(seeded).settings.set({ inviteDismissed: true })
  })

  afterAll(async () => {
    await fresh.close()
    await seeded.close()
    for (const root of sandboxes) rmSync(root, { recursive: true, force: true })
  })

  beforeEach(async () => {
    main = await startHost({ models: MODELS })
    sessionID = (await main.run({ text: "hello" })).sessionID
    await rpc(main).settings.set({
      mode: "observe",
      defaultSetId: "standard",
      pin: PIN_OFF,
      inviteDismissed: true,
    })
  })

  const installed: StandIn[] = []
  afterEach(async () => {
    for (const gui of installed.splice(0)) gui.dispose()
    await main.close()
  })

  const installOn = (host: StartedHost, options: ConstructorParameters<typeof StandIn>[1] = {}) => {
    const gui = new StandIn(host, options)
    installed.push(gui)
    return { gui, ...gui.install(plugin) }
  }

  const openRoot = async (
    gui: StandIn,
    command: Parameters<StandIn["open"]>[0],
    mode = "observe",
  ): Promise<Shown> => {
    gui.open(command)
    return gui.next(`Adaptive (${mode})`)
  }

  it("serves cached flow reads, writes and the model catalog after hydration", async () => {
    await rpc(main).settings.set(
      patch({
        sets: [seedSet({ id: "standard", label: "Standard", models: [] })],
        defaultSetId: "standard",
      }),
    )
    await located(main).setPin(sessionID, { kind: "model", model: FAKE })
    const { gui, command, page } = installOn(main, { session: { id: sessionID } })
    const mounted = mountPage(page)
    const footer = gui.mountFooter({ sessionId: sessionID })
    try {
      await vi.waitFor(() => {
        expect(mounted.modeValue()).toBe("observe")
      })
      footer.text()
      ;(await openRoot(gui, command)).choose("Mode")
      ;(await gui.next("Mode")).choose("Global")
      ;(await gui.next("Global mode")).choose("active")
      ;(await gui.next("Adaptive (active)")).choose("Model sets")
      ;(await gui.next("Model sets")).choose("Standard · Default · Agent can choose · No models")
      ;(await gui.next("Set: Standard")).choose("Models (0)")
      ;(await gui.next("Models: Standard")).choose("Add model…")
      const picker = await gui.next("Add model")
      expect(titles(picker)).toContain("fake/fake-model")
      picker.dismiss()
      ;(await gui.next("Models: Standard")).dismiss()
      ;(await gui.next("Set: Standard")).dismiss()
      ;(await gui.next("Model sets")).dismiss()
      ;(await gui.next("Adaptive (active)")).dismiss()
      await gui.finished()
      footer.text()
      ;(await openRoot(gui, command, "active")).press("Cancel")
      await gui.finished()
    } finally {
      mounted.dispose()
    }
  })

  it("registers /adaptive, the settings page, flow dialog, waiting pill and footer", () => {
    const { command, page, pill, flowDialog, slot } = installOn(main)
    expect(command).toMatchObject({
      id: "open",
      title: "OpenCode Adaptive",
      description: DESCRIPTION,
      group: "Adaptive",
      suggested: true,
      slash: { name: "adaptive" },
    })
    expect(page).toMatchObject({
      id: "adaptive",
      title: "OpenCode Adaptive",
      description: DESCRIPTION,
      icon: "sliders",
      entries: [
        {
          id: "adaptive-mode",
          title: "OpenCode Adaptive",
          description: DESCRIPTION,
        },
      ],
    })
    expect(pill.id).toBe("waiting")
    expect(slot).toMatchObject({ id: "adaptive-footer", at: "composer.toolbar" })
    expect(flowDialog).toMatchObject({
      id: "flow",
      title: "OpenCode Adaptive",
      size: "tall",
      layer: "standard",
    })
  })

  describe("first run", () => {
    it("invites once, opens the menu on request, and remembers it was shown", async () => {
      await rpc(fresh).settings.set(
        patch({ sets: STARTER_SETS, defaultSetId: "standard", inviteDismissed: false }),
      )
      try {
        const { gui, command } = installOn(fresh)
        gui.open(command)
        const invite = await gui.next("OpenCode Adaptive")
        expect(invite.kind).toBe("confirm")
        expect(invite.description).toBe(
          "Adaptive starts in Observe mode: routing decisions are recorded as receipts, " +
            "but no model is switched. Open /adaptive to add models to a set, pin one, or switch to Active.",
        )
        invite.press("Continue")
        const pick = await gui.next("OpenCode Adaptive")
        expect(titles(pick)).toEqual(["Open the menu now", "Later"])
        pick.choose("Open the menu now")
        const menu = await gui.next("Adaptive (observe)")
        expect(titles(menu)).toEqual([
          "Setup needed",
          "Global pin",
          "Model sets",
          "Mode",
          "Status",
          "Receipts",
          "Diagnostics",
        ])
        expect(menu.options[0]?.description).toBe("Setup needed — add a model to Standard.")
        expect(menu.options[1]?.description).toBe("Off — agent chooses · default: Standard")
        expect(menu.options[2]?.description).toBe("3 sets · default: Standard")
        expect(menu.options[3]?.description).toBe(
          "Global default for sessions without an override (observe)",
        )
        expect(menu.options[4]?.description).toBe(
          "Observing · setup needed — Standard has no models",
        )
        menu.dismiss()
        await gui.finished()
        expect(gui.toasts).toEqual([{ title: "Settings saved", variant: "success" }])
        expect(await rpc(fresh).settings.get()).toMatchObject({ inviteDismissed: true })
      } finally {
        await rpc(fresh).settings.set(patch())
      }
    })

    it("lets the user say Later and skips the invite from then on", async () => {
      await rpc(fresh).settings.set(patch({ inviteDismissed: false }))
      try {
        const { gui, command } = installOn(fresh)
        gui.open(command)
        ;(await gui.next("OpenCode Adaptive")).press("Continue")
        ;(await gui.next("OpenCode Adaptive")).choose("Later")
        await gui.finished()
        expect(await rpc(fresh).settings.get()).toMatchObject({ inviteDismissed: true })

        const again = installOn(fresh)
        const menu = await openRoot(again.gui, again.command)
        expect(titles(menu)).toContain("Global pin")
        menu.dismiss()
        await again.gui.finished()
        expect(again.gui.toasts).toEqual([])
      } finally {
        await rpc(fresh).settings.set(patch())
      }
    })

    it("closes the invite confirm with Cancel without remembering dismissal", async () => {
      await rpc(fresh).settings.set(patch({ inviteDismissed: false }))
      try {
        const { gui, command } = installOn(fresh)
        gui.open(command)
        ;(await gui.next("OpenCode Adaptive")).press("Cancel")
        await gui.finished()
        expect(await rpc(fresh).settings.get()).toMatchObject({ inviteDismissed: false })
      } finally {
        await rpc(fresh).settings.set(patch())
      }
    })

    it("still opens the menu when remembering the invitation fails", async () => {
      await rpc(main).settings.set(patch({ inviteDismissed: false }))
      const client = interceptRpc(main.client, (method, call) =>
        method === "settings.set" ? fail({ message: "plain failure" }) : call(),
      )
      const { gui, command } = installOn(main, { client })
      gui.open(command)
      ;(await gui.next("OpenCode Adaptive")).answer(true)
      ;(await gui.next("OpenCode Adaptive")).choose("Open the menu now")
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: "plain failure", variant: "error" }])
    })
  })

  describe("empty host flows", () => {
    it("explains the setup attention, empty status, empty model pin, empty receipts and diagnostics", async () => {
      const { gui, command } = installOn(fresh)
      const menu = await openRoot(gui, command)
      expect(menu.options[0]).toMatchObject({
        title: "Setup needed",
        description: "No model sets — Adaptive is using OpenCode's model.",
      })
      menu.choose("Status")
      const status = await gui.next("Status")
      expect(status.kind).toBe("alert")
      expect(status.description).toBe("No models configured yet — open Model sets to add some.")
      status.ok()

      let again = await gui.next("Adaptive (observe)")
      again.choose("Global pin")
      let pin = await gui.next("Global pin")
      expect(titles(pin)).toEqual([
        "Off — let the agent choose (current)",
        "Pin a model…",
        "Pin a model set…",
      ])
      expect(pin.options[0]?.description).toBe("no default set")
      expect(pin.options[2]?.description).toBe(
        "Stay within one set for every session with failover",
      )
      pin.choose("Pin a model…")
      const emptyPin = await gui.next("Pin a model")
      expect(emptyPin.description).toBe(
        "No configured models yet. Add a model to a model set first.",
      )
      emptyPin.ok()

      again = await gui.next("Adaptive (observe)")
      again.choose("Global pin")
      pin = await gui.next("Global pin")
      pin.choose("Off — let the agent choose (current)")
      again = await gui.next("Adaptive (observe)")
      again.choose("Receipts")
      const receipts = await gui.next("Receipts")
      expect(receipts.description).toBe("No decisions recorded yet.")
      receipts.ok()

      again = await gui.next("Adaptive (observe)")
      again.choose("Diagnostics")
      const diagnostics = await gui.next("Diagnostics")
      expect(titles(diagnostics)).toEqual(["Health", "Parked work", "Doctor"])
      diagnostics.choose("Health")
      const health = await gui.next("Health")
      expect(health.description).toBe("No models configured yet — open Model sets to add some.")
      health.ok()

      again = await gui.next("Adaptive (observe)")
      again.choose("Diagnostics")
      ;(await gui.next("Diagnostics")).choose("Parked work")
      const parked = await gui.next("Parked work")
      expect(parked.description).toBe("No parked work.")
      parked.ok()

      again = await gui.next("Adaptive (observe)")
      again.choose("Diagnostics")
      ;(await gui.next("Diagnostics")).choose("Doctor")
      const doctor = await gui.next("Adaptive doctor")
      expect(doctor.kind).toBe("custom")
      expect(doctor.text()).toContain("No model sets: Adaptive defers to OpenCode")
      doctor.press("Back")

      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("offers a set picker with only New model set when no set has models", async () => {
      await rpc(main).settings.set(
        patch({ sets: [seedSet({ id: "empty", label: "Empty" })], defaultSetId: "empty" }),
      )
      const { gui, command } = installOn(main)
      ;(await openRoot(gui, command)).choose("Global pin")
      ;(await gui.next("Global pin")).choose("Pin a model set…")
      const sets = await gui.next("Pin a model set")
      expect(titles(sets)).toEqual(["New model set…"])
      expect(sets.options[0]?.description).toBe(
        "Create a set and pin it after adding its first model",
      )
      sets.dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })
  })

  describe("model sets editor", () => {
    it("creates a set through name and description prompts, then edits its description and renames it", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const { gui, command } = installOn(main)
      ;(await openRoot(gui, command)).choose("Model sets")
      let list = await gui.next("Model sets")
      expect(titles(list)).toEqual(["New model set…", "Standard · Default · Agent can choose"])

      list.choose("New model set…")
      let name = await gui.next("New model set")
      expect(name.kind).toBe("input")
      expect(name.placeholder).toBe("Set name (for example: Opus only)")
      name.fill("   ")
      name.submit()
      const emptyName = await gui.next("New model set")
      expect(emptyName.description).toBe("A set needs a name.")
      emptyName.ok()

      list = await gui.next("Model sets")
      list.choose("New model set…")
      name = await gui.next("New model set")
      name.fill("Standard")
      name.submit()
      const duplicate = await gui.next("New model set")
      expect(duplicate.description).toBe('A set named "Standard" already exists.')
      duplicate.ok()

      list = await gui.next("Model sets")
      list.choose("New model set…")
      name = await gui.next("New model set")
      name.dismiss()
      list = await gui.next("Model sets")
      expect(titles(list)).toHaveLength(2)

      list.choose("New model set…")
      name = await gui.next("New model set")
      name.fill("Opus only")
      name.submit()
      let description = await gui.next("Set description")
      expect(description.kind).toBe("input")
      expect(description.placeholder).toBe("Optional: what is this set good at?")
      description.fill("Deep work")
      description.submit()
      let editor = await gui.next("Set: Opus only")
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [
          { id: "standard" },
          {
            id: "opus-only",
            label: "Opus only",
            description: "Deep work",
            models: [],
            agentSelectable: true,
          },
        ],
      })
      expect(titles(editor)).toEqual([
        "Description",
        "Models (0)",
        "Agent can choose: Yes",
        "Make default",
        "Pin globally",
        "Rename set…",
        "Delete set…",
      ])
      expect(editor.options[0]?.description).toBe("Deep work")
      editor.choose("Description")
      description = await gui.next("Set description")
      description.fill("  Specialized review  ")
      description.submit()
      editor = await gui.next("Set: Opus only")
      expect(editor.options[0]?.description).toBe("Specialized review")
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [{ id: "standard" }, { id: "opus-only", description: "Specialized review" }],
      })

      editor.choose("Rename set…")
      let rename = await gui.next("Rename set")
      expect(rename.kind).toBe("input")
      expect(rename.placeholder).toBe("Set name")
      rename.dismiss()
      editor = await gui.next("Set: Opus only")

      editor.choose("Rename set…")
      rename = await gui.next("Rename set")
      rename.fill("  ")
      rename.submit()
      const emptyRename = await gui.next("Rename set")
      expect(emptyRename.description).toBe("A set needs a name.")
      emptyRename.ok()
      editor = await gui.next("Set: Opus only")

      editor.choose("Rename set…")
      rename = await gui.next("Rename set")
      rename.fill("Standard")
      rename.submit()
      const duplicateRename = await gui.next("Rename set")
      expect(duplicateRename.description).toBe('Another set is already named "Standard".')
      duplicateRename.ok()
      editor = await gui.next("Set: Opus only")

      editor.choose("Rename set…")
      rename = await gui.next("Rename set")
      rename.fill("Opus only")
      rename.submit()
      editor = await gui.next("Set: Opus only")

      editor.choose("Rename set…")
      rename = await gui.next("Rename set")
      rename.fill("Opus pro")
      rename.submit()
      editor = await gui.next("Set: Opus pro")
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [{ id: "standard" }, { id: "opus-only", label: "Opus pro" }],
      })

      // Creating with the description prompt cancelled still creates an empty description.
      editor.dismiss()
      list = await gui.next("Model sets")
      list.choose("New model set…")
      name = await gui.next("New model set")
      name.fill("No description")
      name.submit()
      description = await gui.next("Set description")
      description.dismiss()
      editor = await gui.next("Set: No description")
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [expect.anything(), expect.anything(), { id: "no-description", description: "" }],
      })
      editor.dismiss()
      ;(await gui.next("Model sets")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: "Settings saved", variant: "success" }])
    })

    it("closes the whole flow when Cancel is pressed on a text prompt", async () => {
      const { gui, command } = installOn(main)
      ;(await openRoot(gui, command)).choose("Model sets")
      ;(await gui.next("Model sets")).choose("New model set…")
      const prompt = await gui.next("New model set")
      prompt.press("Cancel")
      await gui.finished()
      expect(((await rpc(main).settings.get()) as { sets: unknown[] }).sets).toHaveLength(3)
    })

    it("refuses a new set past the product cap and slugifies odd names uniquely", async () => {
      const many = Array.from({ length: 16 }, (_, index) =>
        seedSet({ id: `cap-${String(index)}`, label: `Cap ${String(index)}` }),
      )
      await rpc(main).settings.set(patch({ sets: many, defaultSetId: "cap-0" }))
      const { gui, command } = installOn(main)
      ;(await openRoot(gui, command)).choose("Model sets")
      ;(await gui.next("Model sets")).choose("New model set…")
      const full = await gui.next("New model set")
      expect(full.description).toBe(
        "You can keep up to 16 model sets. Delete one before adding another.",
      )
      full.ok()
      ;(await gui.next("Model sets")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()

      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "set", label: "First" }), seedSet({ id: "set-2", label: "Second" })],
          defaultSetId: "set",
        }),
      )
      const second = installOn(main)
      ;(await openRoot(second.gui, second.command)).choose("Model sets")
      ;(await second.gui.next("Model sets")).choose("New model set…")
      let prompt = await second.gui.next("New model set")
      prompt.fill("Set!")
      prompt.submit()
      prompt = await second.gui.next("Set description")
      prompt.fill("third")
      prompt.submit()
      const created = await second.gui.next("Set: Set!")
      expect(created).toBeDefined()
      // The unique id skips the taken slug and its suffix.
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [
          { id: "set", label: "First" },
          { id: "set-2", label: "Second" },
          { id: "set-3", label: "Set!", description: "third" },
        ],
      })
    })

    it("edits models: add with variants, order, remove, health tags and back navigation", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [
            seedSet({
              id: "opus",
              label: "Opus only",
              description: "Deep work",
              models: [],
            }),
          ],
          defaultSetId: null,
        }),
      )
      const { gui, command } = installOn(main)
      ;(await openRoot(gui, command)).choose("Model sets")
      const list = await gui.next("Model sets")
      expect(list.options[0]?.description).toBe("Create a named set of models")
      expect(list.options[1]?.title).toBe("Opus only · Agent can choose · No models")
      expect(list.options[1]?.description).toBe("0 models · Deep work")
      list.choose("Opus only · Agent can choose · No models")

      let editor = await gui.next("Set: Opus only")
      expect(editor.options[1]).toMatchObject({
        title: "Models (0)",
        description: "No models yet — add at least one",
      })
      editor.choose("Models (0)")
      let models = await gui.next("Models: Opus only")
      expect(titles(models)).toEqual(["Add model…", "Done"])
      expect(models.options[0]?.description).toBe("Search OpenCode models")
      expect(models.options[1]?.description).toBe("return to the set")
      models.choose("Done")
      editor = await gui.next("Set: Opus only")
      editor.choose("Models (0)")
      models = await gui.next("Models: Opus only")
      models.choose("Add model…")

      let picker = await gui.next("Add model")
      expect(picker.placeholder).toBe("Search provider / model / name")
      expect(titles(picker)).toContain("fake/fake-model")
      picker.choose("fake/fake-model")
      const variant = await gui.next("Variant: fake/fake-model")
      expect(titles(variant)).toEqual(["(model default)", "@low", "@medium", "@high"])
      variant.choose("@low")

      models = await gui.next("Models: Opus only")
      models.choose("Add model…")
      picker = await gui.next("Add model")
      picker.search("fake-model-2")
      expect(titles(picker)).toEqual(["fake/fake-model-2"])
      picker.search("does-not-exist")
      expect(titles(picker)).toEqual([])
      picker.search("")
      picker.choose("fake/fake-model-2")
      ;(await gui.next("Variant: fake/fake-model-2")).choose("(model default)")

      models = await gui.next("Models: Opus only")
      models.choose("Add model…")
      ;(await gui.next("Add model")).choose("opencode/big-pickle")

      models = await gui.next("Models: Opus only")
      expect(titles(models)).toEqual([
        "Add model…",
        "fake/fake-model@low",
        "fake/fake-model-2",
        "opencode/big-pickle",
        "Done",
      ])
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [
          {
            id: "opus",
            models: [
              { providerID: "fake", id: "fake-model", variant: "low" },
              FAKE_TWO,
              { providerID: "opencode", id: "big-pickle" },
            ],
          },
        ],
      })

      models.choose("opencode/big-pickle")
      let resource = await gui.next("Model: opencode/big-pickle")
      expect(titles(resource)).toEqual(["Move to top", "Move up", "Move down", "Remove"])
      resource.choose("Move to top")
      models = await gui.next("Models: Opus only")
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [
          {
            models: [
              { id: "big-pickle" },
              { id: "fake-model", variant: "low" },
              { id: "fake-model-2" },
            ],
          },
        ],
      })

      models.choose("fake/fake-model@low")
      resource = await gui.next("Model: fake/fake-model@low")
      resource.choose("Move up")
      models = await gui.next("Models: Opus only")
      models.choose("fake/fake-model@low")
      resource = await gui.next("Model: fake/fake-model@low")
      resource.choose("Move down")
      models = await gui.next("Models: Opus only")
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [
          {
            models: [
              { id: "big-pickle" },
              { id: "fake-model", variant: "low" },
              { id: "fake-model-2" },
            ],
          },
        ],
      })

      models.choose("fake/fake-model@low")
      resource = await gui.next("Model: fake/fake-model@low")
      resource.dismiss()
      models = await gui.next("Models: Opus only")
      models.choose("fake/fake-model@low")
      resource = await gui.next("Model: fake/fake-model@low")
      resource.choose("Remove")
      const keep = await gui.next("Remove model")
      expect(keep.kind).toBe("confirm")
      expect(keep.description).toBe("Remove fake/fake-model@low from Opus only?")
      keep.press("Back")
      models = await gui.next("Models: Opus only")
      models.choose("fake/fake-model@low")
      ;(await gui.next("Model: fake/fake-model@low")).choose("Remove")
      ;(await gui.next("Remove model")).press("Remove")
      models = await gui.next("Models: Opus only")
      expect(titles(models)).toEqual([
        "Add model…",
        "opencode/big-pickle",
        "fake/fake-model-2",
        "Done",
      ])
      models.dismiss()
      editor = await gui.next("Set: Opus only")
      expect(editor.options[1]).toMatchObject({ title: "Models (2)" })
      editor.dismiss()
      ;(await gui.next("Model sets")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: "Settings saved", variant: "success" }])
    })

    it("toggles agent selectability and picks a replacement default when demoting the default", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [
            seedSet({ id: "standard", label: "Standard", models: [FAKE] }),
            seedSet({ id: "opus", label: "Opus only", models: [FAKE_TWO] }),
            seedSet({ id: "empty", label: "Empty set" }),
          ],
          defaultSetId: "standard",
        }),
      )
      const { gui, command } = installOn(main)
      ;(await openRoot(gui, command)).choose("Model sets")
      ;(await gui.next("Model sets")).choose("Standard · Default · Agent can choose")
      let editor = await gui.next("Set: Standard")
      expect(editor.options[3]).toMatchObject({
        title: "Default set: Yes",
        description: "Used when unpinned and the agent has not chosen",
      })
      editor.choose("Agent can choose: Yes")
      const replacement = await gui.next("Choose a replacement default")
      expect(titles(replacement)).toEqual(["Opus only", "Empty set", "No default"])
      expect(replacement.options[0]?.description).toBe("1 model")
      expect(replacement.options[1]?.description).toBe("No models yet — setup needed if chosen")
      expect(replacement.options[2]?.description).toBe(
        "Defer to OpenCode when unpinned and the agent has not chosen",
      )
      replacement.dismiss()
      editor = await gui.next("Set: Standard")
      expect(editor.options[2]?.title).toBe("Agent can choose: Yes")

      editor.choose("Agent can choose: Yes")
      ;(await gui.next("Choose a replacement default")).choose("Empty set")
      editor = await gui.next("Set: Standard")
      expect(editor.options[2]?.title).toBe("Agent can choose: No — Pin only")
      expect(titles(editor)).not.toContain("Make default")
      expect(await rpc(main).settings.get()).toMatchObject({
        defaultSetId: "empty",
        sets: [
          { id: "standard", agentSelectable: false },
          { id: "opus", agentSelectable: true },
          { id: "empty", agentSelectable: true },
        ],
      })

      editor.choose("Agent can choose: No — Pin only")
      editor = await gui.next("Set: Standard")
      expect(editor.options[2]?.title).toBe("Agent can choose: Yes")
      // It is selectable again but not default; make it default.
      editor.choose("Make default")
      editor = await gui.next("Set: Standard")
      expect(editor.options[3]?.title).toBe("Default set: Yes")
      expect(await rpc(main).settings.get()).toMatchObject({ defaultSetId: "standard" })

      // Demote the default with No default chosen.
      editor.choose("Agent can choose: Yes")
      ;(await gui.next("Choose a replacement default")).choose("No default")
      editor = await gui.next("Set: Standard")
      expect(titles(editor)).not.toContain("Default set: Yes")
      expect(await rpc(main).settings.get()).toMatchObject({ defaultSetId: null })
      editor.dismiss()
      ;(await gui.next("Model sets")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("pins and unpins globally and for a session from the set editor, refusing an empty set", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [
            seedSet({ id: "standard", label: "Standard", models: [FAKE] }),
            seedSet({ id: "empty", label: "Empty" }),
          ],
          defaultSetId: "standard",
        }),
      )
      const { gui, command } = installOn(main, { session: { id: sessionID } })
      ;(await openRoot(gui, command)).choose("Model sets")
      const list = await gui.next("Model sets")
      expect(titles(list)).toEqual([
        "New model set…",
        "Standard · Default · Agent can choose",
        "Empty · Agent can choose · No models",
      ])
      list.choose("Empty · Agent can choose · No models")
      let editor = await gui.next("Set: Empty")
      editor.choose("Pin for this session")
      const alert = await gui.next("Pin model set")
      expect(alert.description).toBe("Add a model to this set before pinning it.")
      alert.ok()
      editor = await gui.next("Set: Empty")
      editor.dismiss()

      ;(await gui.next("Model sets")).choose("Standard · Default · Agent can choose")
      editor = await gui.next("Set: Standard")
      expect(titles(editor)).toContain("Pin for this session")
      editor.choose("Pin for this session")
      editor = await gui.next("Set: Standard")
      expect(editor.options.map((option) => option.title)).toContain("Unpin for this session")
      expect(await located(main).pin(sessionID)).toEqual({
        pin: { kind: "set", setId: "standard" },
      })
      expect(await rpc(main).settings.get()).toMatchObject({ pin: PIN_OFF })

      editor.choose("Unpin for this session")
      editor = await gui.next("Set: Standard")
      expect(titles(editor)).toContain("Pin for this session")
      expect(await located(main).pin(sessionID)).toEqual({ pin: PIN_OFF })

      // Home scope pins globally.
      editor.dismiss()
      ;(await gui.next("Model sets")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()

      const home = installOn(main)
      ;(await openRoot(home.gui, home.command)).choose("Model sets")
      ;(await home.gui.next("Model sets")).choose("Standard · Default · Agent can choose")
      editor = await home.gui.next("Set: Standard")
      expect(titles(editor)).toContain("Pin globally")
      editor.choose("Pin globally")
      editor = await home.gui.next("Set: Standard")
      expect(titles(editor)).toContain("Unpin globally")
      expect(await rpc(main).settings.get()).toMatchObject({
        pin: { kind: "set", setId: "standard" },
      })
      editor.choose("Unpin globally")
      editor = await home.gui.next("Set: Standard")
      expect(titles(editor)).toContain("Pin globally")
      expect(await rpc(main).settings.get()).toMatchObject({ pin: PIN_OFF })
      editor.dismiss()
      ;(await home.gui.next("Model sets")).dismiss()
      ;(await home.gui.next("Adaptive (observe)")).dismiss()
      await home.gui.finished()
    })

    it("deletes a set after confirmation, moving the default and reporting pin and parked effects", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [
            seedSet({ id: "standard", label: "Standard", models: [FAKE] }),
            seedSet({ id: "opus", label: "Opus only", models: [FAKE_TWO] }),
          ],
          defaultSetId: "standard",
          pin: { kind: "set", setId: "opus" },
        }),
      )
      const { gui, command } = installOn(main)
      ;(await openRoot(gui, command)).choose("Model sets")
      let list = await gui.next("Model sets")
      expect(titles(list)).toContain("Opus only · Agent can choose · Pinned globally")
      list.choose("Opus only · Agent can choose · Pinned globally")
      let editor = await gui.next("Set: Opus only")
      editor.choose("Delete set…")
      let confirm = await gui.next("Delete set")
      expect(confirm.description).toContain('Delete "Opus only"?')
      expect(confirm.description).toContain(
        "A pin references it and becomes broken until you change the pin.",
      )
      confirm.press("Back")
      editor = await gui.next("Set: Opus only")
      editor.choose("Delete set…")
      ;(await gui.next("Delete set")).press("Delete")
      list = await gui.next("Model sets")
      expect(titles(list)).toEqual(["New model set…", "Standard · Default · Agent can choose"])
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [{ id: "standard" }],
        pin: { kind: "set", setId: "opus" },
      })

      // Deleting the default moves it to the next usable selectable set.
      list.choose("Standard · Default · Agent can choose")
      editor = await gui.next("Set: Standard")
      editor.choose("Delete set…")
      confirm = await gui.next("Delete set")
      expect(confirm.description).toContain(
        "No agent-selectable set remains, so no default will be set.",
      )
      expect(confirm.description).toContain(
        "Adaptive will defer to OpenCode until a usable set exists.",
      )
      confirm.press("Delete")
      list = await gui.next("Model sets")
      expect(titles(list)).toEqual(["New model set…"])
      expect(await rpc(main).settings.get()).toMatchObject({ sets: [], defaultSetId: null })
      list.dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })
  })

  describe("pin picker and tri-state pins", () => {
    it("pins an exact model and a model set globally and clears the pin again", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [
            seedSet({
              id: "standard",
              label: "Standard",
              description: "Everyday work",
              models: [FAKE, FAKE_TWO],
            }),
            seedSet({
              id: "locked",
              label: "Locked",
              description: "Only when pinned",
              models: [{ providerID: "fake", id: "fake-model", variant: "low" }],
              agentSelectable: false,
            }),
          ],
          defaultSetId: "standard",
        }),
      )
      const { gui, command } = installOn(main)
      let menu = await openRoot(gui, command)
      expect(menu.options.find((option) => option.title === "Global pin")?.description).toBe(
        "Off — agent chooses · default: Standard",
      )
      menu.choose("Global pin")
      let picker = await gui.next("Global pin")
      expect(titles(picker)).toEqual([
        "Off — let the agent choose (current)",
        "Pin a model…",
        "Pin a model set…",
      ])
      expect(picker.options[0]?.description).toBe("default: Standard")
      picker.choose("Off — let the agent choose (current)")
      menu = await gui.next("Adaptive (observe)")

      menu.choose("Global pin")
      ;(await gui.next("Global pin")).choose("Pin a model…")
      let models = await gui.next("Pin a model")
      expect(models.placeholder).toBe("Search configured models")
      expect(titles(models)).toEqual([
        "fake/fake-model",
        "fake/fake-model-2",
        "fake/fake-model@low",
      ])
      expect(models.options[0]?.description).toBe("Exact model and variant — no failover")
      models.choose("fake/fake-model-2")
      menu = await gui.next("Adaptive (observe)")
      expect(menu.options.find((option) => option.title === "Global pin")?.description).toBe(
        "Model: fake/fake-model-2",
      )
      expect(await rpc(main).settings.get()).toMatchObject({
        pin: { kind: "model", model: FAKE_TWO },
      })

      menu.choose("Global pin")
      picker = await gui.next("Global pin")
      expect(titles(picker)[0]).toBe("Off — let the agent choose")
      picker.choose("Pin a model…")
      models = await gui.next("Pin a model")
      models.choose("fake/fake-model-2")
      menu = await gui.next("Adaptive (observe)")

      menu.choose("Global pin")
      ;(await gui.next("Global pin")).choose("Pin a model set…")
      const sets = await gui.next("Pin a model set")
      expect(titles(sets)).toEqual([
        "Standard · Default · Agent can choose",
        "Locked · Pin only",
        "New model set…",
      ])
      expect(sets.options[0]?.description).toBe("2 models · Everyday work")
      expect(sets.options[1]?.description).toBe("1 model · Only when pinned")
      sets.choose("Locked · Pin only")
      menu = await gui.next("Adaptive (observe)")
      expect(menu.options.find((option) => option.title === "Global pin")?.description).toBe(
        "Model set: Locked",
      )
      expect(menu.options.find((option) => option.title === "Status")?.description).toBe(
        "Observing · pinned set Locked",
      )
      expect(await rpc(main).settings.get()).toMatchObject({
        pin: { kind: "set", setId: "locked" },
      })

      menu.choose("Global pin")
      ;(await gui.next("Global pin")).choose("Pin a model set…")
      ;(await gui.next("Pin a model set")).choose("Locked · Pin only")
      menu = await gui.next("Adaptive (observe)")

      menu.choose("Global pin")
      ;(await gui.next("Global pin")).choose("Pin a model set…")
      ;(await gui.next("Pin a model set")).choose("Standard · Default · Agent can choose")
      menu = await gui.next("Adaptive (observe)")
      expect(menu.options.find((option) => option.title === "Global pin")?.description).toBe(
        "Model set: Standard",
      )

      menu.choose("Global pin")
      ;(await gui.next("Global pin")).choose("Off — let the agent choose")
      menu = await gui.next("Adaptive (observe)")
      expect(menu.options.find((option) => option.title === "Global pin")?.description).toBe(
        "Off — agent chooses · default: Standard",
      )
      expect(await rpc(main).settings.get()).toMatchObject({ pin: PIN_OFF })
      menu.dismiss()
      await gui.finished()
    })

    it("creates and pins a new set after adding its first model", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const { gui, command } = installOn(main)
      ;(await openRoot(gui, command)).choose("Global pin")
      ;(await gui.next("Global pin")).choose("Pin a model set…")
      ;(await gui.next("Pin a model set")).choose("New model set…")
      let prompt = await gui.next("New model set")
      prompt.fill("Solo")
      prompt.submit()
      prompt = await gui.next("Set description")
      prompt.fill("Only Solo")
      prompt.submit()
      let editor = await gui.next("Set: Solo")
      editor.choose("Models (0)")
      ;(await gui.next("Models: Solo")).choose("Add model…")
      ;(await gui.next("Add model")).choose("fake/fake-model-2")
      ;(await gui.next("Variant: fake/fake-model-2")).choose("(model default)")
      const models = await gui.next("Models: Solo")
      expect(titles(models)).toContain("fake/fake-model-2")
      const soloState = (await rpc(main).settings.get()) as {
        pin: unknown
        sets: { id: string; label: string; models: readonly unknown[] }[]
      }
      expect(soloState.pin).toEqual({ kind: "set", setId: "solo" })
      expect(soloState.sets.find((set) => set.id === "solo")).toMatchObject({
        label: "Solo",
        models: [FAKE_TWO],
      })
      models.choose("Done")
      editor = await gui.next("Set: Solo")
      editor.dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("reports a broken global pin as attention and repairs it from the picker", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [
            seedSet({ id: "standard", label: "Standard", models: [FAKE] }),
            seedSet({ id: "ghost", label: "Ghost", models: [FAKE] }),
          ],
          defaultSetId: "standard",
          pin: { kind: "set", setId: "ghost" },
        }),
      )
      const broken = await rpc(main).settings.set({
        sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
      })
      expect(broken).toMatchObject({ ok: true })
      const { gui, command } = installOn(main)
      let menu = await openRoot(gui, command)
      expect(menu.options[0]).toMatchObject({
        title: "Fix global pin",
        description: 'Pinned model set "ghost" no longer exists',
      })
      expect(menu.options.find((option) => option.title === "Status")?.description).toBe(
        'Observing · pinned set "ghost" is missing — waiting',
      )
      menu.choose("Fix global pin")
      let picker = await gui.next("Global pin")
      expect(picker.options[0]).toMatchObject({
        title: 'Pinned set "ghost" no longer exists',
        description: "Choose another pin or turn the pin off",
      })
      picker.choose('Pinned set "ghost" no longer exists')
      const alert = await gui.next("Global pin")
      expect(alert.description).toBe(
        "The pinned model set is missing or empty. Choose another pin or turn the pin off.",
      )
      alert.ok()
      picker = await gui.next("Global pin")
      picker.choose("Off — let the agent choose")
      menu = await gui.next("Adaptive (observe)")
      expect(menu.options.find((option) => option.title === "Global pin")?.description).toBe(
        "Off — agent chooses · default: Standard",
      )
      expect(await rpc(main).settings.get()).toMatchObject({ pin: PIN_OFF })
      menu.dismiss()
      await gui.finished()

      await rpc(main).settings.set(
        patch({
          sets: [
            seedSet({ id: "standard", label: "Standard", models: [FAKE] }),
            seedSet({ id: "empty", label: "Empty", models: [FAKE] }),
          ],
          defaultSetId: "standard",
          pin: { kind: "set", setId: "empty" },
        }),
      )
      const emptied = await rpc(main).settings.set({
        sets: [
          seedSet({ id: "standard", label: "Standard", models: [FAKE] }),
          seedSet({ id: "empty", label: "Empty" }),
        ],
      })
      expect(emptied).toMatchObject({ ok: true })
      const second = installOn(main)
      let secondMenu = await openRoot(second.gui, second.command)
      expect(secondMenu.options[0]).toMatchObject({
        title: "Fix global pin",
        description: 'Pinned model set "empty" has no models',
      })
      secondMenu.choose("Fix global pin")
      const emptyPicker = await second.gui.next("Global pin")
      expect(emptyPicker.options[0]?.title).toBe('Pinned set "Empty" has no models')
      expect(emptyPicker.options[1]?.description).toBe("default: Standard")
      emptyPicker.dismiss()
      secondMenu = await second.gui.next("Adaptive (observe)")
      secondMenu.dismiss()
      await second.gui.finished()
    })

    it("collects a broken session pin as attention only inside a session", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [
            seedSet({ id: "standard", label: "Standard", models: [FAKE] }),
            seedSet({ id: "deleted", label: "Deleted", models: [FAKE] }),
          ],
          defaultSetId: "standard",
          pin: PIN_OFF,
        }),
      )
      expect(await located(main).setPin(sessionID, { kind: "set", setId: "deleted" })).toEqual({
        ok: true,
      })
      await rpc(main).settings.set({
        sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
      })
      const { gui, command } = installOn(main, { session: { id: sessionID } })
      const menu = await openRoot(gui, command)
      expect(menu.options[0]).toMatchObject({
        title: "Fix session pin",
        description: 'Pinned model set "deleted" no longer exists',
      })
      menu.choose("Fix session pin")
      const pin = await gui.next("Pin")
      expect(titles(pin)).toEqual(["Global pin", "This session's pin"])
      expect(pin.options[1]?.description).toBe("Model set: deleted (missing)")
      pin.choose("This session's pin")
      const picker = await gui.next("This session's pin")
      expect(picker.options[0]?.title).toBe('Pinned set "deleted" no longer exists')
      picker.choose("Off — let the agent choose")
      const after = await gui.next("Adaptive (observe)")
      expect(after.options.some((option) => option.title === "Fix session pin")).toBe(false)
      expect(await located(main).pin(sessionID)).toEqual({ pin: PIN_OFF })
      after.dismiss()
      await gui.finished()
    })

    it("pins a session model and set, shows global override, and clears both scopes", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
          pin: PIN_OFF,
        }),
      )
      const { gui, command } = installOn(main, { session: { id: sessionID } })
      let menu = await openRoot(gui, command)
      expect(menu.options.find((option) => option.title === "Pin")?.description).toBe(
        "Off — agent chooses · default: Standard",
      )
      menu.choose("Pin")
      let screen = await gui.next("Pin")
      expect(titles(screen)).toEqual(["Global pin", "This session's pin"])
      expect(screen.options[1]?.description).toBe("Off — agent chooses · default: Standard")
      screen.choose("This session's pin")
      const picker = await gui.next("This session's pin")
      expect(picker.options[2]?.description).toBe(
        "Stay within one set for this session with failover",
      )
      picker.choose("Pin a model…")
      ;(await gui.next("Pin a model")).choose("fake/fake-model")
      menu = await gui.next("Adaptive (observe)")
      expect(menu.options.find((option) => option.title === "Pin")?.description).toBe(
        "Model: fake/fake-model",
      )
      expect(await located(main).pin(sessionID)).toEqual({
        pin: { kind: "model", model: FAKE },
      })

      menu.choose("Pin")
      ;(await gui.next("Pin")).choose("This session's pin")
      ;(await gui.next("This session's pin")).choose("Pin a model set…")
      ;(await gui.next("Pin a model set")).choose("Standard · Default · Agent can choose")
      menu = await gui.next("Adaptive (observe)")
      expect(menu.options.find((option) => option.title === "Pin")?.description).toBe(
        "Model set: Standard",
      )
      expect(await located(main).pin(sessionID)).toEqual({
        pin: { kind: "set", setId: "standard" },
      })

      menu.choose("Pin")
      ;(await gui.next("Pin")).choose("Global pin")
      ;(await gui.next("Global pin")).choose("Pin a model set…")
      ;(await gui.next("Pin a model set")).choose("Standard · Default · Agent can choose")
      menu = await gui.next("Adaptive (observe)")
      expect(menu.options.find((option) => option.title === "Pin")?.description).toBe(
        "Overridden by global pin (Model set: Standard)",
      )
      menu.choose("Pin")
      screen = await gui.next("Pin")
      expect(screen.options[1]?.description).toBe("Overridden by global pin (Model set: Standard)")
      screen.choose("This session's pin")
      ;(await gui.next("This session's pin")).choose("Off — let the agent choose")
      menu = await gui.next("Adaptive (observe)")
      expect(await located(main).pin(sessionID)).toEqual({ pin: PIN_OFF })
      expect(menu.options.find((option) => option.title === "Pin")?.description).toBe(
        "Overridden by global pin (Model set: Standard)",
      )

      menu.choose("Pin")
      ;(await gui.next("Pin")).choose("Global pin")
      ;(await gui.next("Global pin")).choose("Off — let the agent choose")
      menu = await gui.next("Adaptive (observe)")
      expect(await rpc(main).settings.get()).toMatchObject({ pin: PIN_OFF })
      menu.dismiss()
      await gui.finished()
    })
  })

  describe("mode flows", () => {
    it("switches the global mode directly from the home menu and persists it", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const { gui, command } = installOn(main)
      ;(await openRoot(gui, command)).choose("Mode")
      let mode = await gui.next("Global mode")
      expect(titles(mode)).toEqual(["off", "observe (current)", "active"])
      expect(mode.options[0]?.description).toBe(
        "Adaptive does nothing; saved pins and defaults resume when turned back on (default for sessions without an override)",
      )
      mode.choose("observe (current)")
      let menu = await gui.next("Adaptive (observe)")

      menu.choose("Mode")
      mode = await gui.next("Global mode")
      mode.dismiss()
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      ;(await gui.next("Global mode")).choose("active")
      menu = await gui.next("Adaptive (active)")
      expect(menu.options.find((option) => option.title === "Mode")?.description).toBe(
        "Global default for sessions without an override (active)",
      )
      expect(await rpc(main).settings.get()).toMatchObject({ mode: "active" })
      menu.dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: "Settings saved", variant: "success" }])
    })

    it("sets and clears a per-session override without touching the global mode", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const { gui, command } = installOn(main, { session: { id: sessionID } })
      let menu = await openRoot(gui, command)
      expect(menu.options.find((option) => option.title === "Mode")?.description).toBe(
        "Follows global (observe)",
      )
      menu.choose("Mode")
      const target = await gui.next("Mode")
      expect(titles(target)).toEqual(["This session", "Global"])
      expect(target.options[0]?.description).toBe("Follows global (observe)")
      expect(target.options[1]?.description).toBe(
        "Default for sessions without an override (observe)",
      )
      target.choose("Global")
      ;(await gui.next("Global mode")).dismiss()
      menu = await gui.next("Adaptive (observe)")

      menu.choose("Mode")
      ;(await gui.next("Mode")).choose("This session")
      let session = await gui.next("This session's mode")
      expect(titles(session)).toEqual([
        "Use global (observe) (current)",
        "off",
        "observe (current)",
        "active",
      ])
      expect(session.options[0]?.description).toBe("Clear this session's override")
      session.choose("Use global (observe) (current)")
      menu = await gui.next("Adaptive (observe)")
      expect(await located(main).mode(sessionID)).toEqual({ mode: null })

      menu.choose("Mode")
      ;(await gui.next("Mode")).choose("This session")
      session = await gui.next("This session's mode")
      session.choose("observe (current)")
      menu = await gui.next("Adaptive (observe)")
      expect(await located(main).mode(sessionID)).toEqual({ mode: null })

      menu.choose("Mode")
      ;(await gui.next("Mode")).choose("This session")
      ;(await gui.next("This session's mode")).choose("active")
      menu = await gui.next("Adaptive (active)")
      expect(menu.options.find((option) => option.title === "Mode")?.description).toBe(
        "active · this session",
      )
      expect(await located(main).mode(sessionID)).toEqual({ mode: "active" })
      expect(await rpc(main).settings.get()).toMatchObject({ mode: "observe" })

      menu.choose("Mode")
      ;(await gui.next("Mode")).choose("This session")
      session = await gui.next("This session's mode")
      expect(titles(session)).toContain("active (override)")
      session.choose("active (override)")
      menu = await gui.next("Adaptive (active)")

      menu.choose("Mode")
      ;(await gui.next("Mode")).choose("This session")
      ;(await gui.next("This session's mode")).choose("Use global (observe)")
      menu = await gui.next("Adaptive (observe)")
      expect(await located(main).mode(sessionID)).toEqual({ mode: null })
      menu.choose("Mode")
      ;(await gui.next("Mode")).choose("This session")
      ;(await gui.next("This session's mode")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })
  })

  describe("status table", () => {
    it("shows configured resources and closes with Back or Escape", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [
            seedSet({ id: "quick", label: "Quick", models: [FAKE] }),
            seedSet({ id: "advanced", label: "Advanced", models: [FAKE_TWO] }),
          ],
          defaultSetId: "quick",
        }),
      )
      const { gui, command } = installOn(main)
      let menu = await openRoot(gui, command)
      expect(menu.options.find((option) => option.title === "Status")?.description).toBe(
        "Observing · default set Quick",
      )
      menu.choose("Status")
      let table = await gui.next("Status")
      expect(table.kind).toBe("custom")
      expect(table.text()).toContain("MODEL")
      expect(table.text()).toContain("fake/fake-model")
      expect(table.text()).toContain("fake/fake-model-2")
      table.press("Back")
      menu = await gui.next("Adaptive (observe)")
      menu.choose("Status")
      table = await gui.next("Status")
      table.escape()
      await gui.finished()
    })

    it("shows health, windows, breakers and the pin in status, set editor and settings rows", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [
            seedSet({
              id: "quick",
              label: "Quick",
              models: [FAKE, FAKE_TWO, { providerID: "opencode", id: "big-pickle" }],
            }),
          ],
          defaultSetId: "quick",
          pin: { kind: "model", model: FAKE },
        }),
      )
      const now = Date.now()
      const client = interceptRpc(main.client, async (method, call) => {
        const out = await call()
        if (method !== "status.get") return out
        const snapshot = out as StatusSnapshot
        const set = snapshot.sets[0]
        const [first, second, third] = set?.resources ?? []
        if (set === undefined || first === undefined || second === undefined || third === undefined)
          return out
        return {
          ...snapshot,
          sets: [
            {
              ...set,
              resources: [
                {
                  ...first,
                  health: "rate_limited" as const,
                  windowed: true,
                  windowUntil: null,
                  usedPercent: 80,
                  resetAt: null,
                },
                {
                  ...second,
                  breaker: "open" as const,
                  windowed: true,
                  windowUntil: now + HOUR,
                  usedPercent: 50,
                  resetAt: now + 2 * HOUR,
                },
                { ...third, breaker: "half_open" as const },
              ],
            },
          ],
        }
      })
      const { gui, command, page } = installOn(main, { client })
      ;(await openRoot(gui, command)).choose("Status")
      const table = await gui.next("Status")
      const text = table.text()
      expect(text).toContain("rate_limited")
      expect(text).toContain("windowed (deadline unknown)")
      expect(text).toContain("used 80%")
      expect(text).toContain("breaker open")
      expect(text).toMatch(/resets \d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
      expect(text).toContain("probing")
      expect(text).toContain("(pinned)")
      table.press("Back")
      ;(await gui.next("Adaptive (observe)")).choose("Model sets")
      const list = await gui.next("Model sets")
      expect(list.options[1]?.description).toBe("3 models · 1 unavailable")
      list.choose("Quick · Default · Agent can choose")
      const editor = await gui.next("Set: Quick")
      expect(editor.options[1]?.description).toBe(
        "fake/fake-model [rate_limited, windowed] · fake/fake-model-2 [breaker-open, windowed] · opencode/big-pickle [half-open]",
      )
      editor.dismiss()
      ;(await gui.next("Model sets")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()

      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.text()).toContain("fake/fake-model [rate_limited, windowed]")
        })
        const rows = mounted.rows().map((row) => {
          const title = typeof row.props["title"] === "string" ? row.props["title"] : ""
          const description =
            typeof row.props["description"] === "string" ? row.props["description"] : ""
          return `${title} ${description}`
        })
        expect(rows).toContain("Global pin Model: fake/fake-model")
        expect(rows.join("\n")).toContain("opencode/big-pickle [half-open]")
      } finally {
        mounted.dispose()
      }
    })
  })

  describe("flow dialog rendering and navigation", () => {
    it("renders nothing without an active flow screen", () => {
      const { flowDialog } = installOn(main)
      const render = flowDialog["render"] as (
        view: unknown,
        props: { readonly data?: unknown },
      ) => unknown
      const view = {
        Memo: (_key: string, _version: unknown, build: () => unknown) => build() ?? null,
      }
      expect(render(view, { data: undefined })).toBeNull()
    })

    it("keeps one flow modal mounted across menu navigation and opens fresh after it closes", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const { gui, command } = installOn(main)
      const before = gui.dialogOpens.filter((id) => id === "flow").length
      gui.open(command)
      let menu = await gui.next("Adaptive (observe)")
      menu.choose("Mode")
      ;(await gui.next("Global mode")).press("Back")
      menu = await gui.next("Adaptive (observe)")
      menu.choose("Model sets")
      ;(await gui.next("Model sets")).press("Back")
      menu = await gui.next("Adaptive (observe)")
      expect(gui.dialogOpens.filter((id) => id === "flow")).toHaveLength(before + 1)
      menu.press("Cancel")
      await gui.finished()
      expect(gui.dialogOpens.filter((id) => id === "flow")).toHaveLength(before + 1)

      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).press("Cancel")
      await gui.finished()
      expect(gui.dialogOpens.filter((id) => id === "flow")).toHaveLength(before + 2)
    })

    it("reopens the flow with working menus after closing it", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      ;(await gui.next("Global mode")).press("Back")
      ;(await gui.next("Adaptive (observe)")).press("Cancel")
      await gui.finished()

      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Model sets")
      ;(await gui.next("Model sets")).press("Back")
      ;(await gui.next("Adaptive (observe)")).press("Cancel")
      await gui.finished()
    })

    it("offers Back one step, Cancel/Escape close the whole flow, and alert Close returns", async () => {
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      ;(await gui.next("Global mode")).press("Back")
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      ;(await gui.next("Global mode")).press("Cancel")
      await gui.finished()

      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).escape()
      await gui.finished()

      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Receipts")
      const list = await gui.next(/^Receipts /)
      const newest = list.options[0]?.title ?? ""
      expect(newest).toMatch(/^#\d+ /)
      list.choose(newest)
      const detail = await gui.next(/^Receipt #\d+$/)
      expect(detail.kind).toBe("alert")
      expect(detail.description).toContain("What happened:")
      detail.press("Close")
      ;(await gui.next(/^Receipts /)).press("Back")
      ;(await gui.next("Adaptive (observe)")).press("Cancel")
      await gui.finished()
    })

    it("shows the TUI-style mode, override, waiting and setup footer in the composer toolbar", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const { gui } = installOn(main, { session: { id: sessionID } })
      const footer = gui.mountFooter({ sessionId: sessionID })
      await vi.waitFor(() => {
        expect(footer.text()).toContain("Adaptive · observe")
      })
      expect(footer.tree()?.kind).toBe("pill")
      expect(footer.tree()?.props).toMatchObject({
        key: "adaptive-footer-chip",
        text: "Adaptive · observe",
      })
      expect(footer.tree()?.props).not.toHaveProperty("tone")

      await rpc(main).settings.set({ mode: "active" })
      await vi.waitFor(() => {
        expect(footer.text()).toContain("Adaptive · active")
        expect(footer.tree()?.props["tone"]).toBe("success")
      })
      footer.press()
      ;(await gui.next("Adaptive (active)")).press("Cancel")
      await gui.finished()

      await located(main).setMode(sessionID, "off")
      await vi.waitFor(() => {
        expect(footer.text()).toContain("Adaptive · off")
        expect(footer.tree()?.props["tone"]).toBe("danger")
      })
      await located(main).setMode(sessionID, null)

      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [] })],
          defaultSetId: "standard",
        }),
      )
      await vi.waitFor(() => {
        expect(footer.text()).toContain("Adaptive · run /adaptive to set up")
        expect(footer.tree()?.props["tone"]).toBe("warning")
      })
      const homeFooter = gui.mountFooter()
      expect(homeFooter.tree()?.props).toMatchObject({
        text: "Adaptive · run /adaptive to set up",
        tone: "warning",
      })
    })

    it("follows the global mode for an unknown override reply and keeps it on override read failures", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
          mode: "active",
        }),
      )
      const bogus = interceptRpc(main.client, (method, call) =>
        method === "session-mode.get" ? Promise.resolve({ mode: "bogus" }) : call(),
      )
      const { gui } = installOn(main, { client: bogus, session: { id: sessionID } })
      const footer = gui.mountFooter({ sessionId: sessionID })
      await vi.waitFor(() => {
        expect(footer.text()).toContain("Adaptive · active")
      })
      expect(footer.tree()?.props["tone"]).toBe("success")

      let failedCalls = 0
      const failing = interceptRpc(main.client, (method, call) => {
        if (method === "session-mode.get") {
          failedCalls += 1
          return Promise.reject(new Error("offline"))
        }
        return call()
      })
      const offline = installOn(main, { client: failing, session: { id: sessionID } })
      const failingFooter = offline.gui.mountFooter({ sessionId: sessionID })
      await vi.waitFor(() => {
        expect(failingFooter.text()).toContain("Adaptive · active")
        expect(failedCalls).toBeGreaterThan(0)
      })
      await vi.waitFor(() => {
        expect(failedCalls).toBeGreaterThan(1)
      })
    })

    it("ignores late override replies after dispose", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
          mode: "active",
        }),
      )
      let release: ((value: unknown) => void) | undefined
      const pending = interceptRpc(main.client, (method, call) =>
        method === "session-mode.get"
          ? new Promise((resolve) => {
              release = resolve
            })
          : call(),
      )
      const late = installOn(main, { client: pending, session: { id: sessionID } })
      const lateFooter = late.gui.mountFooter({ sessionId: sessionID })
      lateFooter.text()
      await vi.waitFor(() => {
        expect(release).toBeDefined()
      })
      late.gui.dispose()
      release?.({ mode: "off" })
      await Promise.resolve()
      await Promise.resolve()
      expect(late.gui.toasts).toEqual([])
    })
  })

  it("migrates legacy v2 settings into model sets on read through the real host", async () => {
    const root = mkdtempSync(join(tmpdir(), "adaptive-gui-migrate-"))
    sandboxes.push(root)
    const home = join(root, "home")
    const project = join(root, "project")
    for (const dir of ["config", "data", "cache", "state"])
      mkdirSync(join(home, dir), { recursive: true })
    mkdirSync(project, { recursive: true })
    const first = await startHost({ models: MODELS, paths: { home, project } })
    await first.close()
    seedSettings(home, {
      version: 2,
      mode: "control",
      tiers: { quick: [], standard: [FAKE], advanced: [] },
      sets: [{ id: "manual", label: "Manual", resources: [FAKE_TWO] }],
      pin: FAKE,
      inviteDismissed: true,
    })
    const migrated = await startHost({ models: MODELS, paths: { home, project } })
    try {
      const { gui, command } = installOn(migrated)
      const menu = await openRoot(gui, command, "active")
      expect(menu.options.find((option) => option.title === "Global pin")?.description).toBe(
        "Model: fake/fake-model",
      )
      expect(menu.options.find((option) => option.title === "Model sets")?.description).toBe(
        "4 sets · default: Standard",
      )
      menu.choose("Model sets")
      const list = await gui.next("Model sets")
      expect(titles(list)).toEqual([
        "New model set…",
        "Quick · Agent can choose · No models",
        "Standard · Default · Agent can choose",
        "Advanced · Agent can choose · No models",
        "Manual · Pin only",
      ])
      list.dismiss()
      ;(await gui.next("Adaptive (active)")).dismiss()
      await gui.finished()
      expect(await rpc(migrated).settings.get()).toMatchObject({
        mode: "active",
        defaultSetId: "standard",
        pin: { kind: "model", model: FAKE },
      })
    } finally {
      await migrated.close()
    }
  })

  describe("settings page", () => {
    it("lays out status rows with badges, controls and receipts in Desktop settings rows", async () => {
      await rpc(main).settings.set(
        patch({
          mode: "active",
          sets: [
            seedSet({
              id: "standard",
              label: "Standard",
              description: "Everyday",
              models: [FAKE],
            }),
            seedSet({ id: "opus", label: "Opus only", models: [], agentSelectable: false }),
          ],
          defaultSetId: "standard",
          pin: { kind: "set", setId: "standard" },
        }),
      )
      const { page } = installOn(main)
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("active")
        })
        const nodes = mounted.nodes()
        const root = nodes[0]
        expect(root?.kind).toBe("col")
        expect(root?.props).toMatchObject({ key: "adaptive-page", w: "full", gap: 16 })
        const lists = nodes.filter((node) => node.kind === "settingsList")
        expect(lists.map((list) => list.props["title"])).toEqual([
          "Status",
          "Settings",
          "Recent receipts",
        ])
        const rows = mounted.rows().map((row) => {
          const title = typeof row.props["title"] === "string" ? row.props["title"] : ""
          const description =
            typeof row.props["description"] === "string" ? row.props["description"] : ""
          return `${title} ${description}`
        })
        expect(rows).toEqual(
          expect.arrayContaining([
            "Mode Global operating mode",
            "Global pin Model set: Standard",
            "Default set Standard",
            "Set Standard default · agent can choose · fake/fake-model",
            "Set Opus only pin only · no models — add models to use this set",
            "Parked 0",
            expect.stringMatching(/^Receipts \d+$/),
          ]),
        )
        const mode = nodes.find(
          (node) => node.kind === "settingsRow" && node.props["key"] === "adaptive-row-mode",
        )
        expect(mode?.props).toMatchObject({
          id: "adaptive-mode",
          title: "Mode",
          description: "Global operating mode",
        })
        expect(mounted.select()?.props).toMatchObject({
          key: "adaptive-mode-select",
          value: "active",
        })
        expect(
          mounted.buttons().map((button) => [button.props["key"], button.props["text"]]),
        ).toEqual([
          ["adaptive-open-pin-button", "Edit…"],
          ["adaptive-open-models-button", "Edit…"],
          ["adaptive-open-mode-button", "Edit…"],
          ["adaptive-open-all-button", "Open…"],
        ])
        expect(nodes.some((node) => node.props["key"] === "adaptive-saved")).toBe(false)
        expect(mounted.receiptLines().length).toBeGreaterThan(0)
        expect(mounted.receiptLines().length).toBeLessThanOrEqual(5)
      } finally {
        mounted.dispose()
      }
    })

    it("marks missing sets and defaults in status rows", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "ghost", label: "Ghost", models: [FAKE] })],
          defaultSetId: "ghost",
          pin: { kind: "set", setId: "ghost" },
        }),
      )
      const { page } = installOn(main)
      const mounted = mountPage(page)
      const rows = () =>
        mounted.rows().map((row) => {
          const title = typeof row.props["title"] === "string" ? row.props["title"] : ""
          const description =
            typeof row.props["description"] === "string" ? row.props["description"] : ""
          return `${title} ${description}`
        })
      try {
        await vi.waitFor(() => {
          expect(rows()).toContain("Set Ghost default · agent can choose · fake/fake-model")
        })
        // Deleting the set leaves the pin referencing it: status keeps the
        // missing set visible so the row explains why it is broken.
        await rpc(main).settings.set({ sets: [], defaultSetId: null })
        await vi.waitFor(() => {
          expect(rows()).toContain(
            "Default set none — agent may choose or OpenCode handles routing",
          )
          expect(rows()).toContain("Missing set ghost missing — a pin or parked work references it")
        })
      } finally {
        mounted.dispose()
      }
    })

    it("shows a missing default set marker from a stale snapshot", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const client = interceptRpc(main.client, async (method, call) => {
        const out = await call()
        if (method !== "status.get") return out
        return { ...(out as StatusSnapshot), defaultSetId: "ghost" }
      })
      const { page } = installOn(main, { client })
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.text()).toContain("ghost (missing) — OpenCode handles routing")
        })
      } finally {
        mounted.dispose()
      }
    })

    it("shows the empty receipt preview on a host with no decisions", async () => {
      await rpc(fresh).settings.set(patch())
      const { page } = installOn(fresh)
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        expect(mounted.text()).toContain("No decisions recorded yet.")
        expect(mounted.receiptLines()).toEqual([])
      } finally {
        mounted.dispose()
      }
    })

    it("shows empty default and empty default set statuses", async () => {
      await rpc(main).settings.set(patch({ sets: STARTER_SETS, defaultSetId: "standard" }))
      const { page } = installOn(main)
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.text()).toContain("Standard (no models) — setup needed")
        })
        expect(mounted.text()).toContain("no models — add models to use this set")
        expect(mounted.text()).toContain("Set Quick agent can choose")
        expect(mounted.text()).toContain("Set Advanced agent can choose")
      } finally {
        mounted.dispose()
      }
    })

    it("shows status, changes the mode through the server and lists receipts", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const { page } = installOn(main)
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        expect(mounted.select()).toBeDefined()
        expect(mounted.receiptLines().length).toBeGreaterThan(0)
        mounted.setMode("bogus")
        mounted.setMode(undefined)
        expect(await rpc(main).settings.get()).toMatchObject({ mode: "observe" })
        mounted.setMode("active")
        await vi.waitFor(() => {
          expect(mounted.text()).toContain("Saved")
        })
        expect(await rpc(main).settings.get()).toMatchObject({ mode: "active" })
        // A change made elsewhere reaches the open page through the event stream.
        await rpc(main).settings.set({ mode: "off" })
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("off")
        })
      } finally {
        mounted.dispose()
      }
    })

    it("opens the shared flow at the initial screen each Settings button names", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const { gui, page } = installOn(main)
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        mounted.pressButtonKey("adaptive-open-pin-button")
        const pin = await gui.next("Global pin")
        expect(titles(pin)).toContain("Pin a model…")
        pin.press("Cancel")
        await gui.quiet()

        mounted.pressButtonKey("adaptive-open-models-button")
        const models = await gui.next("Model sets")
        expect(titles(models)).toContain("New model set…")
        models.press("Cancel")
        await gui.quiet()

        mounted.pressButtonKey("adaptive-open-mode-button")
        const mode = await gui.next("Global mode")
        expect(titles(mode)).toEqual(["off", "observe (current)", "active"])
        mode.press("Cancel")
        await gui.quiet()

        mounted.pressButtonKey("adaptive-open-all-button")
        const all = await gui.next("Adaptive (observe)")
        expect(titles(all)).toContain("Diagnostics")
        all.press("Cancel")
        await gui.quiet()
      } finally {
        mounted.dispose()
      }

      // Inside a session the mode button opens the session/global target first.
      const sessionGui = installOn(main, { session: { id: sessionID } })
      const sessionPage = mountPage(sessionGui.page)
      try {
        await vi.waitFor(() => {
          expect(sessionPage.modeValue()).toBe("observe")
        })
        sessionPage.pressButtonKey("adaptive-open-pin-button")
        const pin = await sessionGui.gui.next("Pin")
        expect(titles(pin)).toEqual(["Global pin", "This session's pin"])
        pin.press("Cancel")
        await sessionGui.gui.quiet()
        sessionPage.pressButtonKey("adaptive-open-mode-button")
        const target = await sessionGui.gui.next("Mode")
        expect(titles(target)).toEqual(["This session", "Global"])
        target.press("Cancel")
        await sessionGui.gui.quiet()
      } finally {
        sessionPage.dispose()
      }
    })

    it("reads the server through the session's location", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const { page } = installOn(main, { session: { id: sessionID } })
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        expect(mounted.receiptLines().length).toBeGreaterThan(0)
      } finally {
        mounted.dispose()
      }
    })

    it("works from a session without a workspace directory", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const { gui, command, page } = installOn(main, {
        session: { id: sessionID, located: false },
      })
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        ;(await openRoot(gui, command)).choose("Pin")
        ;(await gui.next("Pin")).choose("This session's pin")
        ;(await gui.next("This session's pin")).dismiss()
        ;(await gui.next("Adaptive (observe)")).dismiss()
        await gui.finished()
      } finally {
        mounted.dispose()
      }
    })

    it("refreshes and switches command context when the routed session changes", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      let statusReads = 0
      let receiptReads = 0
      let pinReads = 0
      const client = interceptRpc(main.client, (method, call) => {
        if (method === "status.get") statusReads += 1
        if (method === "receipts.list") receiptReads += 1
        if (method === "session-pin.get") pinReads += 1
        return call()
      })
      const { gui, command, page } = installOn(main, { client })
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        const beforeStatus = statusReads
        const beforeReceipts = receiptReads
        gui.show({ id: sessionID })
        await vi.waitFor(() => {
          expect(statusReads).toBeGreaterThan(beforeStatus)
          expect(receiptReads).toBeGreaterThan(beforeReceipts)
        })
        ;(await openRoot(gui, command)).choose("Pin")
        const pin = await gui.next("Pin")
        expect(titles(pin)).toEqual(["Global pin", "This session's pin"])
        expect(pinReads).toBeGreaterThan(0)
        pin.dismiss()
        ;(await gui.next("Adaptive (observe)")).dismiss()
        await gui.finished()
      } finally {
        mounted.dispose()
      }
    })

    it("polls the server on the waiting interval and stops after dispose", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
      try {
        let statusReads = 0
        const client = interceptRpc(main.client, (method, call) => {
          if (method === "status.get") statusReads += 1
          return call()
        })
        const { gui } = installOn(main, { client })
        await vi.waitFor(() => {
          expect(statusReads).toBeGreaterThanOrEqual(2)
        })
        const before = statusReads
        await vi.advanceTimersByTimeAsync(WAITING_POLL_MS)
        await vi.waitFor(() => {
          expect(statusReads).toBeGreaterThanOrEqual(before + 1)
        })
        gui.dispose()
        const stopped = statusReads
        await vi.advanceTimersByTimeAsync(WAITING_POLL_MS)
        await Promise.resolve()
        expect(statusReads).toBe(stopped)
      } finally {
        vi.useRealTimers()
      }
    })

    it("ignores a routed session owned by another server", async () => {
      const calls: string[] = []
      const client = interceptRpc(main.client, (method, call) => {
        calls.push(method)
        return call()
      })
      const { gui, command, page } = installOn(main, {
        client,
        session: { id: sessionID, builtin: false },
      })
      ;(await openRoot(gui, command)).dismiss()
      await gui.finished()
      expect(calls).not.toContain("session-mode.get")
      expect(calls).not.toContain("session-pin.get")
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
      } finally {
        mounted.dispose()
      }
    })
  })

  describe("receipts", () => {
    it("shows the decision a real turn recorded, with its explanation", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      await main.run({ text: "hello" })
      const { gui, command } = installOn(main)
      ;(await openRoot(gui, command)).choose("Receipts")
      const list = await gui.next(/^Receipts \(\d+, newest first\)$/)
      expect(list.kind).toBe("select")
      const row = list.options[0]
      expect(row?.title).toMatch(/^#\d+ /)
      list.choose(row?.title ?? "")
      const detail = await gui.next(/^Receipt #\d+$/)
      expect(detail.kind).toBe("alert")
      expect(detail.description).toContain("What happened:")
      detail.ok()
      ;(await gui.next(/^Receipts /)).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("pages through more receipts than one page and opens every kind", async () => {
      const { gui, command } = installOn(seeded)
      ;(await openRoot(gui, command)).choose("Receipts")
      const total = variedReceipts(Date.now()).slice(0, 25).length
      let list = await gui.next(`Receipts (${String(total)}, newest first)`)
      expect(titles(list).filter((title) => title.startsWith("#"))).toHaveLength(20)
      expect(titles(list).slice(-1)).toEqual(["Next page"])
      const first = titles(list).filter((title) => title.startsWith("#"))
      list.choose(first[0] ?? "")
      for (const [index, title] of first.entries()) {
        if (index > 0) {
          list = await gui.next(/^Receipts /)
          list.choose(title)
        }
        const detail = await gui.next(/^Receipt #\d+$/)
        expect(detail.description).toContain("What happened:")
        detail.ok()
      }
      list = await gui.next(/^Receipts /)
      list.choose("Next page")
      list = await gui.next(/^Receipts /)
      const second = titles(list)
      expect(second).toContain("Previous page")
      expect(second).not.toContain("Next page")
      const rows = second.filter((title) => title.startsWith("#"))
      expect(rows).toHaveLength(total - 20)
      for (const [index, title] of rows.entries()) {
        if (index > 0) list = await gui.next(/^Receipts /)
        list.choose(title)
        ;(await gui.next(/^Receipt #\d+$/)).ok()
      }
      list = await gui.next(/^Receipts /)
      list.choose("Previous page")
      list = await gui.next(/^Receipts /)
      expect(titles(list).slice(-1)).toEqual(["Next page"])
      list.dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })
  })

  describe("settings page under failure", () => {
    it("shows the disconnected row with a warning badge and recovers on reconnect", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      let gone = false
      const client = interceptRpc(main.client, (method, call) =>
        gone && (method === "status.get" || method === "receipts.list")
          ? fail(new Error("gone"))
          : call(),
      )
      const { gui, page } = installOn(main, { client })
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.receiptLines().length).toBeGreaterThan(0)
        })
        gone = true
        await rpc(main).settings.set({ mode: "active" })
        await vi.waitFor(() => {
          expect(mounted.text()).toContain("disconnected")
          expect(mounted.receiptLines()).toHaveLength(0)
        })
        const serverRow = mounted.rows().find((row) => row.props["title"] === "Server")
        expect(serverRow?.control?.kind).toBe("badge")
        expect(serverRow?.control?.props).toMatchObject({
          text: "disconnected",
          variant: "warning",
        })
        gone = false
        gui.reconnect()
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("active")
          expect(mounted.receiptLines().length).toBeGreaterThan(0)
          expect(mounted.text()).not.toContain("disconnected")
        })
        expect(mounted.rows().some((row) => row.control?.kind === "badge")).toBe(false)
      } finally {
        mounted.dispose()
      }
    })

    it("does not claim a save that failed and saves once the server accepts it", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      let refuse = true
      let statusReads = 0
      const client = interceptRpc(main.client, (method, call) => {
        if (method === "settings.set" && refuse) return fail({ message: "refused" })
        if (method === "status.get") statusReads += 1
        return call()
      })
      const { page } = installOn(main, { client })
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        const before = statusReads
        mounted.setMode("bogus")
        expect(statusReads).toBe(before)
        mounted.setMode("active")
        await vi.waitFor(() => {
          expect(statusReads).toBe(before + 1)
        })
        expect(mounted.text()).not.toContain("Saved")
        expect(mounted.modeValue()).toBe("observe")
        refuse = false
        mounted.setMode("active")
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("active")
          expect(mounted.text()).toContain("Saved")
        })
        expect(await rpc(main).settings.get()).toMatchObject({ mode: "active" })
      } finally {
        mounted.dispose()
      }
    })

    it("ignores a mode save that completes after dispose", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      let release: ((value: unknown) => void) | undefined
      const client = interceptRpc(main.client, (method, call) =>
        method === "settings.set"
          ? new Promise((resolve) => {
              release = resolve
            })
          : call(),
      )
      const { gui, page } = installOn(main, { client })
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        mounted.setMode("active")
        await vi.waitFor(() => {
          expect(release).toBeDefined()
        })
        gui.dispose()
        release?.(INVALID)
        await Promise.resolve()
        await Promise.resolve()
        expect(await rpc(main).settings.get()).toMatchObject({ mode: "observe" })
      } finally {
        mounted.dispose()
      }
    })
  })

  describe("rejected writes", () => {
    it("alerts when the server refuses a global mode", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const client = interceptRpc(main.client, (method, call) =>
        method === "settings.set" ? Promise.resolve(INVALID) : call(),
      )
      const { gui, command } = installOn(main, { client })
      ;(await openRoot(gui, command)).choose("Mode")
      ;(await gui.next("Global mode")).choose("active")
      const alert = await gui.next("Invalid settings")
      expect(alert.description).toBe("bad one; bad two")
      alert.ok()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(await rpc(main).settings.get()).toMatchObject({ mode: "observe" })
      expect(gui.toasts).toEqual([])
    })

    it("alerts when the server refuses a session mode, set or cleared", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const client = interceptRpc(main.client, (method, call) =>
        method === "session-mode.set" ? Promise.resolve(INVALID) : call(),
      )
      const { gui, command } = installOn(main, { client, session: { id: sessionID } })
      ;(await openRoot(gui, command)).choose("Mode")
      ;(await gui.next("Mode")).choose("This session")
      ;(await gui.next("This session's mode")).choose("active")
      ;(await gui.next("Invalid settings")).ok()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()

      await located(main).setMode(sessionID, "active")
      const again = installOn(main, { client, session: { id: sessionID } })
      ;(await openRoot(again.gui, again.command, "active")).choose("Mode")
      ;(await again.gui.next("Mode")).choose("This session")
      ;(await again.gui.next("This session's mode")).choose("Use global (observe)")
      ;(await again.gui.next("Invalid settings")).ok()
      ;(await again.gui.next("Adaptive (active)")).dismiss()
      await again.gui.finished()
      expect(await located(main).mode(sessionID)).toEqual({ mode: "active" })
    })

    it("alerts when the server refuses a global pin with the pin title", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const client = interceptRpc(main.client, (method, call) =>
        method === "settings.set" ? Promise.resolve(INVALID) : call(),
      )
      const { gui, command } = installOn(main, { client })
      ;(await openRoot(gui, command)).choose("Global pin")
      ;(await gui.next("Global pin")).choose("Pin a model set…")
      ;(await gui.next("Pin a model set")).choose("Standard · Default · Agent can choose")
      const alert = await gui.next("Invalid pin")
      expect(alert.description).toBe("bad one; bad two")
      alert.ok()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("alerts when the server refuses a session pin set or cleared", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const client = interceptRpc(main.client, (method, call) =>
        method === "session-pin.set" ? Promise.resolve(INVALID) : call(),
      )
      const { gui, command } = installOn(main, { client, session: { id: sessionID } })
      ;(await openRoot(gui, command)).choose("Pin")
      ;(await gui.next("Pin")).choose("This session's pin")
      ;(await gui.next("This session's pin")).choose("Pin a model set…")
      ;(await gui.next("Pin a model set")).choose("Standard · Default · Agent can choose")
      ;(await gui.next("Invalid pin")).ok()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()

      await located(main).setPin(sessionID, { kind: "model", model: FAKE })
      const again = installOn(main, { client, session: { id: sessionID } })
      ;(await openRoot(again.gui, again.command)).choose("Pin")
      ;(await again.gui.next("Pin")).choose("This session's pin")
      ;(await again.gui.next("This session's pin")).choose("Off — let the agent choose")
      ;(await again.gui.next("Invalid pin")).ok()
      ;(await again.gui.next("Adaptive (observe)")).dismiss()
      await again.gui.finished()
      expect(await located(main).pin(sessionID)).toEqual({
        pin: { kind: "model", model: FAKE },
      })
    })

    it("toasts when a session-mode or session-pin write cannot be sent", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const client = interceptRpc(main.client, (method, call) =>
        method === "session-mode.set" || method === "session-pin.set"
          ? fail(new Error(`${method} refused`))
          : call(),
      )
      const { gui, command } = installOn(main, { client, session: { id: sessionID } })
      ;(await openRoot(gui, command)).choose("Mode")
      ;(await gui.next("Mode")).choose("This session")
      ;(await gui.next("This session's mode")).choose("active")
      ;(await gui.next("Adaptive (observe)")).choose("Pin")
      ;(await gui.next("Pin")).choose("This session's pin")
      ;(await gui.next("This session's pin")).choose("Pin a model set…")
      ;(await gui.next("Pin a model set")).choose("Standard · Default · Agent can choose")
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([
        { title: "session-mode.set refused", variant: "error" },
        { title: "session-pin.set refused", variant: "error" },
      ])
    })
  })

  describe("failing reads", () => {
    it("keeps the menu usable and toasts each failure in its own words", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      let settingsReads = 0
      const client = interceptRpc(main.client, (method, call) => {
        switch (method) {
          case "status.get":
            return fail({ message: "status down" })
          case "session-pin.get":
            return fail({ type: "rpc.timeout", retries: 1n })
          case "settings.get":
            settingsReads += 1
            return settingsReads === 1 ? call() : fail("settings gone")
          case "receipts.list":
            return fail(42)
          default:
            return call()
        }
      })
      const { gui, command } = installOn(main, { client, session: { id: sessionID } })
      gui.open(command)
      let menu = await gui.next("Adaptive (observe)")
      expect(menu.options.find((option) => option.title === "Status")?.description).toBe(
        "Observing · default set Standard",
      )
      menu.choose("Status")
      menu = await gui.next("Adaptive (observe)")
      menu.choose("Receipts")
      menu = await gui.next("Adaptive (observe)")
      menu.choose("Model sets")
      menu = await gui.next("Adaptive (observe)")
      menu.dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([
        { title: "status down", variant: "error" },
        { title: "42", variant: "error" },
        { title: "settings gone", variant: "error" },
      ])
    })

    it("closes the set editor when the status cannot be read", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
        }),
      )
      const client = interceptRpc(main.client, (method, call) =>
        method === "status.get" ? fail(new Error("no status")) : call(),
      )
      const { gui, command } = installOn(main, { client })
      ;(await openRoot(gui, command)).choose("Model sets")
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: "no status", variant: "error" }])
    })

    it("keeps the model set page and its last saved rows when a refresh fails", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "quick", label: "Quick", models: [FAKE] })],
          defaultSetId: "quick",
        }),
      )
      let broken = false
      const client = interceptRpc(main.client, (method, call) =>
        broken && (method === "settings.get" || method === "status.get")
          ? fail(new Error("down"))
          : call(),
      )
      const { gui, command } = installOn(main, { client })
      ;(await openRoot(gui, command)).choose("Model sets")
      ;(await gui.next("Model sets")).choose("Quick · Default · Agent can choose")
      const editor = await gui.next("Set: Quick")
      editor.choose("Models (1)")
      let models = await gui.next("Models: Quick")
      models.choose("Add model…")
      ;(await gui.next("Add model")).choose("opencode/big-pickle")
      models = await gui.next("Models: Quick")
      expect(titles(models)).toContain("opencode/big-pickle")
      broken = true
      models.choose("opencode/big-pickle")
      ;(await gui.next("Model: opencode/big-pickle")).choose("Move up")
      // The save persisted, then each menu level's refresh failed and unwound
      // to the main menu with a toast per failed read.
      ;(await gui.next("Adaptive (observe)")).dismiss()
      broken = false
      await gui.finished()
      expect(gui.toasts).toEqual([
        { title: "Settings saved", variant: "success" },
        { title: "down", variant: "error" },
        { title: "down", variant: "error" },
        { title: "down", variant: "error" },
      ])
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [{ id: "quick", models: [{ id: "big-pickle" }, { id: "fake-model" }] }],
      })
    })
  })

  describe("model catalog", () => {
    it.each([
      ["fails to load", { catalogFails: true }],
      ["has no server", { noServer: true }],
    ])("offers an empty picker when the catalog %s", async (_label, options) => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [] })],
          defaultSetId: "standard",
        }),
      )
      const { gui, command } = installOn(main, options)
      ;(await openRoot(gui, command)).choose("Model sets")
      ;(await gui.next("Model sets")).choose("Standard · Default · Agent can choose · No models")
      ;(await gui.next("Set: Standard")).choose("Models (0)")
      ;(await gui.next("Models: Standard")).choose("Add model…")
      const picker = await gui.next("Add model")
      expect(picker.options).toEqual([])
      picker.dismiss()
      ;(await gui.next("Models: Standard")).dismiss()
      ;(await gui.next("Set: Standard")).dismiss()
      ;(await gui.next("Model sets")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("falls back to the window catalog when the catalog read is malformed", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [] })],
          defaultSetId: "standard",
        }),
      )
      const { gui, command } = installOn(main, { catalogPayload: { data: null } })
      ;(await openRoot(gui, command)).choose("Model sets")
      ;(await gui.next("Model sets")).choose("Standard · Default · Agent can choose · No models")
      ;(await gui.next("Set: Standard")).choose("Models (0)")
      ;(await gui.next("Models: Standard")).choose("Add model…")
      const picker = await gui.next("Add model")
      expect(titles(picker)).toContain("fake/fake-model")
      picker.dismiss()
      ;(await gui.next("Models: Standard")).dismiss()
      ;(await gui.next("Set: Standard")).dismiss()
      ;(await gui.next("Model sets")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("skips malformed catalog entries and keeps valid models with variants", async () => {
      await rpc(main).settings.set(
        patch({
          sets: [seedSet({ id: "standard", label: "Standard", models: [] })],
          defaultSetId: "standard",
        }),
      )
      const catalogPayload = {
        data: [
          null,
          { providerID: "incomplete" },
          {
            providerID: "fake",
            modelID: "fake-model",
            name: "Fake Model",
            variants: [null, { id: 5 }, { id: "low" }],
          },
          { providerID: "fake", modelID: "fake-model-2", name: "Fake Two" },
        ],
      }
      const { gui, command } = installOn(main, { catalogPayload })
      ;(await openRoot(gui, command)).choose("Model sets")
      ;(await gui.next("Model sets")).choose("Standard · Default · Agent can choose · No models")
      ;(await gui.next("Set: Standard")).choose("Models (0)")
      ;(await gui.next("Models: Standard")).choose("Add model…")
      const picker = await gui.next("Add model")
      expect(titles(picker)).toEqual(["fake/fake-model", "fake/fake-model-2"])
      picker.choose("fake/fake-model")
      const variant = await gui.next("Variant: fake/fake-model")
      expect(titles(variant)).toEqual(["(model default)", "@low"])
      variant.dismiss()
      ;(await gui.next("Models: Standard")).dismiss()
      ;(await gui.next("Set: Standard")).dismiss()
      ;(await gui.next("Model sets")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("toasts when the flow itself breaks", async () => {
      let armed = false
      const client = new Proxy(main.client, {
        get(target, property) {
          if (armed && property === "rpc") {
            return () => {
              throw new Error("host went away")
            }
          }
          return Reflect.get(target, property) as unknown
        },
      })
      const { gui, command } = installOn(main, { client })
      armed = true
      gui.open(command)
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: "host went away", variant: "error" }])
    })
  })

  describe("waiting pill and parked work", () => {
    const THREE = { providerID: "fake", id: "fake-model-3" }
    const quotaFor = (seconds: number): FakeProviderScript => ({
      behaviors: [
        {
          status: 429,
          headers: { "retry-after": String(seconds) },
          body: JSON.stringify({
            error: { message: "You exceeded your current quota", type: "insufficient_quota" },
          }),
        },
      ],
    })
    const unauthorized: FakeProviderScript = {
      behaviors: [
        {
          status: 401,
          body: JSON.stringify({
            error: { message: "invalid api key", type: "invalid_request_error" },
          }),
        },
      ],
    }

    it("marks a awaiting session parked, shows the pill and footer, and lets date labels vary", async () => {
      const host = await startHost({
        models: { ...MODELS, "fake-model-3": { name: "Fake Three" } },
      })
      const project = host.client.rpc(adaptiveRpc)
      const at = { location: { directory: host.project } }
      const reads = async (): Promise<StatusSnapshot> => project["status.get"](undefined, at)
      const settle = async (patchValue: Record<string, unknown>): Promise<void> => {
        await rpc(host).settings.set(patchValue)
        await project["settings.set"](patchValue, at)
      }
      try {
        await settle({
          mode: "active",
          sets: [
            seedSet({ id: "quick", label: "Quick", models: [THREE] }),
            seedSet({ id: "standard", label: "Standard", models: [FAKE, FAKE_TWO] }),
          ],
          defaultSetId: "standard",
          pin: PIN_OFF,
          inviteDismissed: true,
        })
        const exhausted = quotaFor(3 * 24 * 3600)
        host.provider.setModelScripts({
          "fake-model": exhausted,
          "fake-model-2": exhausted,
          "fake-model-3": unauthorized,
        })
        const session = await host.client.session.create()
        await host.client.session.prompt({ sessionID: session.id, text: "finish this" })
        const parked = await vi.waitFor(
          async () => {
            const snap = await reads()
            const entry = snap.waiting.find((item) => item.sessionID === session.id)
            expect(entry?.resumeAt).toEqual(expect.any(Number))
            return entry?.resumeAt ?? 0
          },
          { timeout: 60_000, interval: 250 },
        )

        const { gui, pill } = installOn(host, { session: { id: session.id } })
        expect(pill.id).toBe("waiting")
        expect(pill.show({ session: { id: "elsewhere" } })).toBeUndefined()
        const shown = await vi.waitFor(
          () => {
            const view = pill.show({ session: { id: session.id } })
            expect(view?.label).toMatch(
              /^Waiting · resumes (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d\d:\d\d$/,
            )
            return view
          },
          { timeout: 15_000, interval: 100 },
        )
        expect(shown).toMatchObject({ tone: "warning", icon: "status" })
        expect(shown?.title).toContain("continues this session automatically")
        const footer = gui.mountFooter({ sessionId: session.id })
        await vi.waitFor(
          () => {
            expect(footer.text()).toMatch(/^Adaptive · waiting/)
            expect(footer.tree()?.props["tone"]).toBe("warning")
          },
          { timeout: 15_000, interval: 100 },
        )

        const viewedAt = async (now: number, label: RegExp): Promise<void> => {
          vi.useFakeTimers({ toFake: ["Date"], now })
          try {
            await project["settings.set"]({ inviteDismissed: true }, at)
            await vi.waitFor(
              () => {
                expect(pill.show({ session: { id: session.id } })?.label).toMatch(label)
              },
              { timeout: 15_000, interval: 100 },
            )
          } finally {
            vi.useRealTimers()
          }
        }
        await viewedAt(parked - 60_000, /^Waiting · resumes \d\d:\d\d$/)
        await viewedAt(
          parked - 10 * 24 * 3600_000,
          /^Waiting · resumes [A-Z][a-z]{2} \d{1,2} \d\d:\d\d$/,
        )
        await viewedAt(parked + 60_000, /^Waiting · resuming$/)

        // A route whose only model fails authentication has no resume time.
        const other = await host.client.session.create()
        const quickPin: Pin = { kind: "set", setId: "quick" }
        await project["session-pin.set"]({ sessionID: other.id, pin: quickPin }, at)
        await host.client.session.prompt({ sessionID: other.id, text: "use the quick model" })
        await vi.waitFor(
          async () => {
            const snap = await reads()
            expect(snap.sets.find((set) => set.id === "quick")?.resources[0]?.health).toBe(
              "unavailable",
            )
          },
          { timeout: 60_000, interval: 250 },
        )
        await settle({ pin: { kind: "model", model: THREE } })
        await vi.waitFor(
          () => {
            expect(pill.show({ session: { id: session.id } })?.label).toBe("Waiting")
          },
          { timeout: 15_000, interval: 100 },
        )

        // Only active sessions wait: switching the session off ends the wait in the pill too.
        await project["session-mode.set"]({ sessionID: session.id, mode: "off" }, at)
        await vi.waitFor(
          () => {
            expect(pill.show({ session: { id: session.id } })).toBeUndefined()
          },
          { timeout: 15_000, interval: 100 },
        )
      } finally {
        await host.close()
      }
    })

    it("resumes and cancels parked work, resets a limited model and runs the doctor", async () => {
      const host = await startHost({ models: MODELS })
      const project = host.client.rpc(adaptiveRpc)
      const at = { location: { directory: host.project } }
      const settle = async (patchValue: Record<string, unknown>): Promise<void> => {
        await rpc(host).settings.set(patchValue)
        await project["settings.set"](patchValue, at)
      }
      try {
        await settle({
          mode: "active",
          sets: [seedSet({ id: "standard", label: "Standard", models: [FAKE] })],
          defaultSetId: "standard",
          pin: PIN_OFF,
          inviteDismissed: true,
        })
        host.provider.setModelScripts({
          "fake-model": {
            behaviors: [
              {
                status: 429,
                headers: { "retry-after": String(3 * 24 * 3600) },
                body: JSON.stringify({
                  error: { message: "You exceeded your current quota", type: "insufficient_quota" },
                }),
              },
            ],
          },
        })
        const session = await host.client.session.create()
        await host.client.session.prompt({ sessionID: session.id, text: "finish this" })
        await vi.waitFor(
          async () => {
            const snap = await project["status.get"](undefined, at)
            expect(snap.waiting.some((item) => item.sessionID === session.id)).toBe(true)
          },
          { timeout: 60_000, interval: 250 },
        )

        const { gui, command } = installOn(host, { session: { id: session.id } })
        ;(await openRoot(gui, command, "active")).choose("Diagnostics")
        let diag = await gui.next("Diagnostics")
        expect(titles(diag)).toEqual(["Health", "Parked work", "Doctor"])
        diag.choose("Parked work")
        const parked = await gui.next("Parked work")
        parked.choose("This session")
        const run = await gui.next("This session's parked work")
        expect(titles(run)).toEqual(["Resume now", "Cancel"])
        run.choose("Resume now")
        const waiting = await gui.next("Parked work")
        expect(waiting.description).toContain("No model in this route is available yet")
        waiting.ok()

        let menu = await gui.next("Adaptive (active)")
        menu.choose("Diagnostics")
        diag = await gui.next("Diagnostics")
        diag.choose("Parked work")
        ;(await gui.next("Parked work")).choose("This session")
        ;(await gui.next("This session's parked work")).choose("Cancel")
        menu = await gui.next("Adaptive (active)")

        menu.choose("Diagnostics")
        ;(await gui.next("Diagnostics")).choose("Health")
        const limited = await gui.next("Health · select a model to reset")
        expect(titles(limited)).toEqual(["fake/fake-model"])
        limited.choose("fake/fake-model")
        const confirmReset = await gui.next("Reset model health?")
        confirmReset.answer(true)
        menu = await gui.next("Adaptive (active)")

        menu.choose("Diagnostics")
        ;(await gui.next("Diagnostics")).choose("Doctor")
        const report = await gui.next("Adaptive doctor")
        expect(report.kind).toBe("custom")
        expect(report.text()).toContain("No parked work")
        report.press("Back")
        ;(await gui.next("Adaptive (active)")).dismiss()
        await gui.finished()
        expect(gui.toasts).toEqual([
          { title: "Parked work cancelled", variant: "success" },
          { title: "Health reset", variant: "success" },
        ])
      } finally {
        await host.close()
      }
    })
  })

  describe("failures and wire errors", () => {
    it("toasts and ends when the settings cannot be read", async () => {
      const client = interceptRpc(main.client, (method, call) =>
        method === "settings.get" ? Promise.reject(new Error("boom")) : call(),
      )
      const { gui, command } = installOn(main, { client })
      gui.open(command)
      await gui.finished()
      expect(gui.toasts).toHaveLength(1)
      expect(gui.toasts[0]).toMatchObject({ variant: "error" })
      expect(gui.toasts[0]?.title).toContain("boom")
    })

    it("toasts and ends when a dialog cannot open", async () => {
      const { gui, command } = installOn(main, { selectFails: true })
      gui.open(command)
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: "dialog broke", variant: "error" }])
    })

    it.each([
      [
        "a malformed success envelope",
        { malformedRpc: "settings.get" },
        "Adaptive returned an unexpected reply",
      ],
      [
        "a success envelope with a null body",
        { malformedRpc: "settings.get", malformedRpcJson: null },
        "Adaptive returned an unexpected reply",
      ],
      [
        "a success envelope with a text body",
        { malformedRpc: "settings.get", malformedRpcJson: "text" },
        "Adaptive returned an unexpected reply",
      ],
      [
        "a failure with an error message",
        { rpcFailure: { method: "settings.get", error: "status down" } },
        "status down",
      ],
      [
        "a failure with only response text",
        { rpcFailure: { method: "settings.get", error: "", text: "raw text" } },
        "raw text",
      ],
      [
        "a bare failure status",
        { rpcFailure: { method: "settings.get", status: 503 } },
        "Adaptive RPC failed (503)",
      ],
    ])("toasts %s", async (_label, options, message) => {
      const { gui, command } = installOn(main, options)
      gui.open(command)
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: message, variant: "error" }])
    })
  })
})

describe("Desktop plugin window registration", () => {
  it("fails open when a window cannot be registered", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const plugin = loadSourcePlugin()
      const setup = plugin.setup
      if (setup === undefined) throw new Error("no source setup")
      const context = {
        CreateSignal: () => {
          throw new Error("registration broke")
        },
        Disposing: { Connect: () => ({ Disconnect: () => undefined }) },
        GetService: () => undefined,
      }
      expect(() => setup(context as never)).not.toThrow()
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
