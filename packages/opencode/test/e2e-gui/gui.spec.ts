// covers: ["ADP-033", "ADP-034", "ADP-035", "ADP-036", "ADP-054", "ADP-055", "ADP-066", "ADP-067"]
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { adaptiveRpc } from "../../src/rpc.js"
import type { StatusSnapshot } from "../../src/rpc.js"
import type { RouteRef } from "@coool/adaptive-core/routing/tier-policy/types"
import { rpc, rpcRaw, startHost } from "../runtime-e2e/helpers.js"
import type { StartedHost } from "../runtime-e2e/helpers.js"
import { StandIn, interceptRpc, loadBuiltBundle, loadSourcePlugin, mountPage } from "./standin.js"
import type { GuiPlugin, Shown } from "./standin.js"
import type { FakeProviderScript } from "@coool/adaptive-testkit/fake-provider/scenarios"
import { WAITING_POLL_MS } from "@coool/adaptive-core/flow/waiting"

const MODELS = { "fake-model": { name: "Fake Model" }, "fake-model-2": { name: "Fake Two" } }
const FAKE = { providerID: "fake", id: "fake-model" }
const FAKE_TWO = { providerID: "fake", id: "fake-model-2" }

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
    route: async (sessionID: string) => ({
      route: (await client["route-request.get"]({ sessionID }, at)).route,
    }),
    setRoute: (sessionID: string, route: RouteRef | null) =>
      client["route-request.set"]({ sessionID, route }, at),
  }
}

/** A rejected call with the given reason, whatever its shape (hosts reject with plain objects too). */
const fail = (reason: unknown): Promise<never> =>
  new Promise((_, reject) => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    reject(reason)
  })

const INVALID = { ok: false, errors: ["bad one", "bad two"] }

const EMPTY_TIERS = { quick: [], standard: [], advanced: [] }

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
  const value = JSON.stringify({ version: 1, receipts })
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

const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** Every decision shape and outcome the receipts browser can render. */
function variedReceipts(now: number): unknown[] {
  const apply = (reason: string, at: number, extra: object = {}) => ({
    at,
    sessionID: "seed",
    tier: "standard",
    decision: {
      kind: "apply",
      model: FAKE,
      ...(reason === "pin" ? {} : { tier: "standard" }),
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
      tier: "advanced",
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
      "escalation-not-justified",
      "escalation-budget-exhausted",
      "escalation-ceiling",
      "escalation-no-candidate",
    ].map((reason, index) =>
      defer(reason, now - 2 * HOUR - index * MINUTE, index % 2 === 0 ? "why" : undefined),
    ),
    ...["all-blocked", "no-candidates", "no-compatible-resource", "pin-blocked"].map(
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
    main = await startHost({ models: MODELS })
    sessionID = (await main.run({ text: "hello" })).sessionID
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
    seedReceipts(pageHome, variedReceipts(Date.now()))
    seeded = await startHost({ models: MODELS, paths: { home: pageHome, project: pageProject } })
    await rpc(seeded).settings.set({ inviteDismissed: true })
  })

  afterAll(async () => {
    await fresh.close()
    await main.close()
    await seeded.close()
    for (const root of sandboxes) rmSync(root, { recursive: true, force: true })
  })

  beforeEach(async () => {
    const host = rpc(main)
    await host.settings.set({
      mode: "observe",
      tiers: EMPTY_TIERS,
      sets: [],
      pin: null,
      inviteDismissed: true,
    })
    await located(main).setMode(sessionID, null)
    await located(main).setRoute(sessionID, null)
  })

  const installed: StandIn[] = []
  afterEach(() => {
    for (const gui of installed.splice(0)) gui.dispose()
  })

  const installOn = (host: StartedHost, options: ConstructorParameters<typeof StandIn>[1] = {}) => {
    const gui = new StandIn(host, options)
    installed.push(gui)
    return { gui, ...gui.install(plugin) }
  }

  it("registers /adaptive, the settings page, flow dialog, waiting pill and footer", () => {
    const { command, page, pill, flowDialog, slot } = installOn(main)
    expect(command).toMatchObject({
      id: "open",
      title: "OpenCode Adaptive",
      description: "Execution tier routing, operating mode and resource health",
      group: "Adaptive",
      suggested: true,
      slash: { name: "adaptive" },
    })
    expect(page).toMatchObject({
      id: "adaptive",
      title: "OpenCode Adaptive",
      description: "Execution tier routing, operating mode and resource health",
      icon: "sliders",
      entries: [
        {
          id: "adaptive-mode",
          title: "OpenCode Adaptive",
          description: "Execution tier routing, operating mode and resource health",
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
      await rpc(fresh).settings.set({ inviteDismissed: false })
      const { gui, command } = installOn(fresh)
      gui.open(command)
      const invite = await gui.next("OpenCode Adaptive")
      expect(invite.kind).toBe("confirm")
      expect(invite.description).toContain("Observe mode")
      invite.press("Continue")
      const pick = await gui.next("OpenCode Adaptive")
      expect(titles(pick)).toEqual(["Open the menu now", "Later"])
      pick.choose("Open the menu now")
      const menu = await gui.next("Adaptive (observe)")
      expect(titles(menu)).toEqual([
        "Status",
        "Models",
        "Mode",
        "This session",
        "Pin",
        "Receipts",
        "Health",
        "Parked work",
        "Doctor",
      ])
      menu.dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: "Settings saved", variant: "success" }])
      expect(await rpc(fresh).settings.get()).toMatchObject({ inviteDismissed: true })
    })

    it("lets the user say Later and skips the invite from then on", async () => {
      await rpc(fresh).settings.set({ inviteDismissed: false })
      const { gui, command } = installOn(fresh)
      gui.open(command)
      ;(await gui.next("OpenCode Adaptive")).press("Continue")
      ;(await gui.next("OpenCode Adaptive")).choose("Later")
      await gui.finished()
      expect(await rpc(fresh).settings.get()).toMatchObject({ inviteDismissed: true })

      const again = installOn(fresh)
      again.gui.open(again.command)
      ;(await again.gui.next("Adaptive (observe)")).dismiss()
      await again.gui.finished()
      expect(again.gui.toasts).toEqual([])
    })

    it("closes the invite confirm with Cancel without remembering dismissal", async () => {
      await rpc(fresh).settings.set({ inviteDismissed: false })
      try {
        const { gui, command } = installOn(fresh)
        gui.open(command)
        ;(await gui.next("OpenCode Adaptive")).press("Cancel")
        await gui.finished()
        expect(await rpc(fresh).settings.get()).toMatchObject({ inviteDismissed: false })
      } finally {
        await rpc(fresh).settings.set({ inviteDismissed: true })
      }
    })
  })

  describe("status, pin and receipts on an unconfigured host", () => {
    it("explains an empty status, pin list and receipt history", async () => {
      const { gui, command } = installOn(fresh)
      gui.open(command)
      let menu = await gui.next("Adaptive (observe)")
      expect(menu.options[0]?.description).toBe("no models configured yet")
      menu.choose("Status")
      const status = await gui.next("Status")
      expect(status.kind).toBe("alert")
      status.ok()
      menu = await gui.next("Adaptive (observe)")
      menu.choose("Pin")
      const pin = await gui.next("Pin")
      expect(pin.description).toBe("(no configured resources to pin)")
      pin.ok()
      ;(await gui.next("Adaptive (observe)")).choose("Receipts")
      const receipts = await gui.next("Receipts")
      expect(receipts.description).toBe("No decisions recorded yet.")
      receipts.ok()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })
  })

  describe("models editor", () => {
    it("adds, orders and removes resources, and every step persists on the server", async () => {
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      const tiers = await gui.next("Models")
      expect(titles(tiers)).toEqual(["quick (0)", "standard (0)", "advanced (0)", "New model set…"])
      tiers.choose("quick (0)")
      let page = await gui.next("Tier: quick")
      expect(titles(page)).toEqual(["Add model…"])
      page.choose("Add model…")

      // Add a model with a variant.
      let picker = await gui.next("Add model")
      expect(picker.placeholder).toBe("Search provider / model / name")
      expect(titles(picker)).toContain("fake/fake-model")
      picker.choose("fake/fake-model")
      const variant = await gui.next("Variant: fake/fake-model")
      expect(titles(variant)).toEqual(["(model default)", "@low", "@medium", "@high"])
      variant.choose("@low")

      // Add a second model on its default variant.
      page = await gui.next("Tier: quick")
      expect(titles(page)).toHaveLength(2)
      page.choose("Add model…")
      picker = await gui.next("Add model")
      picker.choose("fake/fake-model-2")
      ;(await gui.next("Variant: fake/fake-model-2")).choose("(model default)")

      // A model with no variants skips the variant step.
      page = await gui.next("Tier: quick")
      page.choose("Add model…")
      ;(await gui.next("Add model")).choose("opencode/big-pickle")

      page = await gui.next("Tier: quick")
      expect(titles(page)).toHaveLength(4)
      const labels = titles(page).slice(1)
      expect(await rpc(main).settings.get()).toMatchObject({
        tiers: {
          quick: [
            { providerID: "fake", id: "fake-model", variant: "low" },
            FAKE_TWO,
            { providerID: "opencode", id: "big-pickle" },
          ],
        },
      })

      // Move the last resource to the top, then down and up again.
      page.choose(labels[2] ?? "")
      let resource = await gui.next(`Resource: ${(labels[2] ?? "").split(" [")[0] ?? ""}`)
      expect(titles(resource)).toEqual(["Move to top", "Move up", "Move down", "Remove"])
      resource.choose("Move to top")
      page = await gui.next("Tier: quick")
      expect(await rpc(main).settings.get()).toMatchObject({
        tiers: { quick: [{ id: "big-pickle" }, { id: "fake-model" }, { id: "fake-model-2" }] },
      })
      page.choose(titles(page)[2] ?? "")
      resource = await gui.next(/^Resource: /)
      resource.choose("Move up")
      page = await gui.next("Tier: quick")
      page.choose(titles(page)[2] ?? "")
      resource = await gui.next(/^Resource: /)
      resource.choose("Move down")
      page = await gui.next("Tier: quick")
      expect(await rpc(main).settings.get()).toMatchObject({
        tiers: { quick: [{ id: "fake-model" }, { id: "fake-model-2" }, { id: "big-pickle" }] },
      })

      // Cancelling a removal keeps the resource; confirming drops it.
      page.choose(titles(page)[1] ?? "")
      resource = await gui.next(/^Resource: /)
      resource.choose("Remove")
      const keep = await gui.next("Remove resource")
      expect(keep.kind).toBe("confirm")
      expect(keep.description).toMatch(/^Remove .+ from quick\?$/)
      keep.press("Back")
      page = await gui.next("Tier: quick")
      expect(titles(page)).toHaveLength(4)
      page.choose(titles(page)[1] ?? "")
      ;(await gui.next(/^Resource: /)).choose("Remove")
      ;(await gui.next("Remove resource")).press("Remove")
      page = await gui.next("Tier: quick")
      expect(titles(page)).toHaveLength(3)

      // Escape unwinds the editor one level at a time.
      page.dismiss()
      ;(await gui.next("Models")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: "Settings saved", variant: "success" }])
    })

    it("backs out of the model picker and the variant step without saving", async () => {
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).choose("standard (0)")
      ;(await gui.next("Tier: standard")).choose("Add model…")
      ;(await gui.next("Add model")).dismiss()
      ;(await gui.next("Tier: standard")).choose("Add model…")
      ;(await gui.next("Add model")).choose("fake/fake-model")
      ;(await gui.next("Variant: fake/fake-model")).dismiss()
      ;(await gui.next("Tier: standard")).choose("Add model…")
      ;(await gui.next("Add model")).dismiss()
      ;(await gui.next("Tier: standard")).dismiss()
      ;(await gui.next("Models")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(await rpc(main).settings.get()).toMatchObject({ tiers: EMPTY_TIERS })
      expect(gui.toasts).toEqual([])
    })

    it("filters the model picker and shows when nothing matches", async () => {
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).choose("standard (0)")
      ;(await gui.next("Tier: standard")).choose("Add model…")
      const picker = await gui.next("Add model")
      expect(titles(picker)).toContain("fake/fake-model")
      picker.search("fake-model-2")
      expect(titles(picker)).toEqual(["fake/fake-model-2"])
      picker.search("does-not-exist")
      expect(titles(picker)).toEqual([])
      picker.search("")
      expect(titles(picker)).toContain("fake/fake-model")
      picker.press("Back")
      ;(await gui.next("Tier: standard")).press("Back")
      ;(await gui.next("Models")).press("Back")
      ;(await gui.next("Adaptive (observe)")).press("Cancel")
      await gui.finished()
    })

    it("backs out of a resource menu without changing the order", async () => {
      await rpc(main).settings.set({ tiers: { ...EMPTY_TIERS, advanced: [FAKE] } })
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).choose("advanced (1)")
      const page = await gui.next("Tier: advanced")
      page.choose(titles(page)[1] ?? "")
      ;(await gui.next(/^Resource: /)).dismiss()
      ;(await gui.next("Tier: advanced")).dismiss()
      ;(await gui.next("Models")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })
  })

  describe("status table", () => {
    it("shows configured resources and closes with the button or Escape", async () => {
      await rpc(main).settings.set({
        tiers: { ...EMPTY_TIERS, quick: [FAKE], advanced: [FAKE_TWO] },
      })
      const { gui, command } = installOn(main)
      gui.open(command)
      let menu = await gui.next("Adaptive (observe)")
      expect(menu.options[0]?.description).toBe("2 resources")
      menu.choose("Status")
      let table = await gui.next("Status")
      expect(table.kind).toBe("custom")
      expect(table.text()).toContain("fake/fake-model")
      expect(table.text()).toContain("fake/fake-model-2")
      table.press("Back")
      menu = await gui.next("Adaptive (observe)")
      menu.choose("Status")
      table = await gui.next("Status")
      table.escape()
      await gui.finished()
    })
  })

  describe("flow dialog render", () => {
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
  })

  describe("operating mode", () => {
    it("switches the global mode and persists it", async () => {
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      const target = await gui.next("Operating mode")
      expect(titles(target)).toEqual(["Global mode…", "This session…"])
      target.choose("Global mode…")
      const global = await gui.next("Global mode")
      expect(titles(global)).toEqual(["off", "observe (current)", "active"])
      global.choose("active")
      const menu = await gui.next("Adaptive (active)")
      menu.choose("Mode")
      ;(await gui.next("Operating mode")).choose("Global mode…")
      ;(await gui.next("Global mode")).choose("active (current)")
      ;(await gui.next("Adaptive (active)")).choose("Mode")
      ;(await gui.next("Operating mode")).choose("Global mode…")
      ;(await gui.next("Global mode")).dismiss()
      ;(await gui.next("Adaptive (active)")).dismiss()
      await gui.finished()
      expect(await rpc(main).settings.get()).toMatchObject({ mode: "active" })
      expect(gui.toasts).toEqual([{ title: "Settings saved", variant: "success" }])
    })

    it("explains that a session override needs a session when on Home", async () => {
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      ;(await gui.next("Operating mode")).choose("This session…")
      const alert = await gui.next("This session")
      expect(alert.description).toContain("inside a session")
      alert.ok()
      ;(await gui.next("Operating mode")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("sets and clears a per-session override inside a session", async () => {
      const { gui, command } = installOn(main, { session: { id: sessionID } })
      gui.open(command)
      let menu = await gui.next("Adaptive (observe)")
      menu.choose("Mode")
      ;(await gui.next("Operating mode")).choose("This session…")
      let session = await gui.next("This session's mode")
      expect(titles(session)).toEqual([
        "Follow global (observe)",
        "off",
        "observe (current)",
        "active",
      ])
      // Following global with no override changes nothing.
      session.choose("Follow global (observe)")
      menu = await gui.next("Adaptive (observe)")
      expect(await located(main).mode(sessionID)).toEqual({ mode: null })
      // The effective mode picked again is a no-op.
      menu.choose("Mode")
      ;(await gui.next("Operating mode")).choose("This session…")
      ;(await gui.next("This session's mode")).choose("observe (current)")
      // An override changes the session only.
      menu = await gui.next("Adaptive (observe)")
      menu.choose("Mode")
      ;(await gui.next("Operating mode")).choose("This session…")
      ;(await gui.next("This session's mode")).choose("active")
      menu = await gui.next("Adaptive (active)")
      expect(await located(main).mode(sessionID)).toEqual({ mode: "active" })
      expect(await rpc(main).settings.get()).toMatchObject({ mode: "observe" })
      // Picking the override again is a no-op; following global clears it.
      menu.choose("Mode")
      ;(await gui.next("Operating mode")).choose("This session…")
      session = await gui.next("This session's mode")
      expect(titles(session)).toContain("active (override)")
      session.choose("active (override)")
      ;(await gui.next("Adaptive (active)")).choose("Mode")
      ;(await gui.next("Operating mode")).choose("This session…")
      ;(await gui.next("This session's mode")).choose("Follow global (observe)")
      menu = await gui.next("Adaptive (observe)")
      expect(await located(main).mode(sessionID)).toEqual({ mode: null })
      // Escape leaves the session menu.
      menu.choose("Mode")
      ;(await gui.next("Operating mode")).choose("This session…")
      ;(await gui.next("This session's mode")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })
  })

  describe("route request", () => {
    it("explains that a route request needs a session when on Home", async () => {
      const { gui, command } = installOn(main)
      gui.open(command)
      const menu = await gui.next("Adaptive (observe)")
      expect(menu.options[3]?.description).toBe("automatic routing or a model set for this session")
      menu.choose("This session")
      const alert = await gui.next("This session")
      expect(alert.description).toContain("inside a session")
      alert.ok()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("pins and clears a tier route for the session", async () => {
      const { gui, command } = installOn(main, { session: { id: sessionID } })
      gui.open(command)
      let menu = await gui.next("Adaptive (observe)")
      expect(menu.options[3]?.description).toBe("automatic — the routing ladder decides")
      menu.choose("This session")
      let route = await gui.next("This session's models")
      expect(titles(route)).toEqual([
        "Automatic (recommended)",
        "Always quick",
        "Always standard",
        "Always advanced",
      ])
      route.choose("Automatic (recommended)")
      menu = await gui.next("Adaptive (observe)")
      menu.choose("This session")
      ;(await gui.next("This session's models")).choose("Always quick")
      menu = await gui.next("Adaptive (observe)")
      expect(menu.options[3]?.description).toBe("always quick — steers this session")
      expect(await located(main).route(sessionID)).toEqual({
        route: { kind: "tier", tier: "quick" },
      })
      menu.choose("This session")
      route = await gui.next("This session's models")
      expect(titles(route)).toContain("Always quick (pinned)")
      route.choose("Always quick (pinned)")
      ;(await gui.next("Adaptive (observe)")).choose("This session")
      ;(await gui.next("This session's models")).choose("Automatic (recommended)")
      menu = await gui.next("Adaptive (observe)")
      expect(await located(main).route(sessionID)).toEqual({ route: null })
      menu.choose("This session")
      ;(await gui.next("This session's models")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })
  })

  describe("model sets", () => {
    it("creates a named set through the text prompt, routes a session with it and deletes it", async () => {
      const { gui, command } = installOn(main, { session: { id: sessionID } })
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).choose("New model set…")
      const prompt = await gui.next("New model set")
      expect(prompt.kind).toBe("input")
      expect(prompt.placeholder).toBe("Set name (for example: Opus only)")
      prompt.fill("Opus only")
      prompt.submit()
      let models = await gui.next("Models")
      expect(titles(models)).toContain("Opus only (0)")
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [{ id: "opus-only", label: "Opus only", resources: [] }],
      })
      models.choose("Opus only (0)")
      const editor = await gui.next("Set: Opus only")
      expect(titles(editor)).toEqual(["Add model…", "Rename set…", "Delete set…"])
      editor.dismiss()
      ;(await gui.next("Models")).dismiss()
      ;(await gui.next("Adaptive (observe)")).choose("This session")
      const routes = await gui.next("This session's models")
      expect(titles(routes)).toContain("Opus only")
      routes.choose("Opus only")
      const menu = await gui.next("Adaptive (observe)")
      expect(menu.options[3]?.description).toBe("always Opus only — steers this session")
      expect(await located(main).route(sessionID)).toEqual({
        route: { kind: "set", id: "opus-only" },
      })
      // Delete the set again so the shared host starts clean for other tests.
      menu.choose("Models")
      ;(await gui.next("Models")).choose("Opus only (0)")
      ;(await gui.next("Set: Opus only")).choose("Delete set…")
      ;(await gui.next("Delete set")).press("Delete")
      models = await gui.next("Models")
      expect(titles(models)).not.toContain("Opus only (0)")
      models.dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(await rpc(main).settings.get()).toMatchObject({ sets: [] })
    })

    it("renames a set while keeping its id stable", async () => {
      await rpc(main).settings.set({
        sets: [{ id: "opus-only", label: "Opus only", resources: [] }],
      })
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).choose("Opus only (0)")
      ;(await gui.next("Set: Opus only")).choose("Rename set…")
      const rename = await gui.next("Rename set")
      rename.fill("Opus pro")
      rename.submit()
      ;(await gui.next("Set: Opus pro")).dismiss()
      ;(await gui.next("Models")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [{ id: "opus-only", label: "Opus pro" }],
      })
      // Leave the shared host clean for the tests that follow.
      await rpc(main).settings.set({ sets: [] })
    })

    it("closes the set prompt with Back or Escape without creating anything", async () => {
      const { gui, command } = installOn(main, { session: { id: sessionID } })
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).choose("New model set…")
      ;(await gui.next("New model set")).dismiss()
      ;(await gui.next("Models")).choose("New model set…")
      ;(await gui.next("New model set")).escape()
      await gui.finished()
      expect(await rpc(main).settings.get()).toMatchObject({ sets: [] })
    })

    it("adds, orders and removes models inside a set", async () => {
      await rpc(main).settings.set({
        version: 2,
        sets: [{ id: "opus", label: "Opus only", resources: [] }],
      })
      const { gui, command } = installOn(main, { session: { id: sessionID } })
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).choose("Opus only (0)")
      let page = await gui.next("Set: Opus only")
      expect(titles(page)).toEqual(["Add model…", "Rename set…", "Delete set…"])
      page.choose("Add model…")
      ;(await gui.next("Add model")).choose("fake/fake-model")
      ;(await gui.next("Variant: fake/fake-model")).choose("@low")
      page = await gui.next("Set: Opus only")
      page.choose("Add model…")
      ;(await gui.next("Add model")).choose("fake/fake-model-2")
      ;(await gui.next("Variant: fake/fake-model-2")).choose("(model default)")
      page = await gui.next("Set: Opus only")
      expect(titles(page)).toHaveLength(5)
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [
          {
            id: "opus",
            resources: [{ providerID: "fake", id: "fake-model", variant: "low" }, FAKE_TWO],
          },
        ],
      })

      // Rows are "Add model…", then one per resource in order, then the set
      // actions. Resource rows start at index 1.
      const labels = titles(page).slice(1, 3)
      page.choose(labels[1] ?? "")
      let resource = await gui.next(/^Resource: /)
      expect(titles(resource)).toEqual(["Move to top", "Move up", "Move down", "Remove"])
      resource.choose("Move to top")
      page = await gui.next("Set: Opus only")
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [
          {
            id: "opus",
            resources: [FAKE_TWO, { providerID: "fake", id: "fake-model", variant: "low" }],
          },
        ],
      })

      page.choose(titles(page)[1] ?? "")
      resource = await gui.next(/^Resource: /)
      resource.choose("Remove")
      ;(await gui.next("Remove resource")).press("Remove")
      page = await gui.next("Set: Opus only")
      expect(titles(page)).toHaveLength(4)
      expect(await rpc(main).settings.get()).toMatchObject({
        sets: [
          {
            id: "opus",
            resources: [{ providerID: "fake", id: "fake-model", variant: "low" }],
          },
        ],
      })

      page.dismiss()
      ;(await gui.next("Models")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      await rpc(main).settings.set({ sets: [] })
    })
  })

  describe("pin", () => {
    it("pins one configured resource and clears it again", async () => {
      await rpc(main).settings.set({
        tiers: { ...EMPTY_TIERS, quick: [FAKE], standard: [FAKE_TWO] },
      })
      const { gui, command } = installOn(main)
      gui.open(command)
      let menu = await gui.next("Adaptive (observe)")
      expect(menu.options[4]?.description).toBe("force one resource")
      menu.choose("Pin")
      let pin = await gui.next("Pin")
      expect(titles(pin)).toEqual([
        "No pin",
        "fake/fake-model (quick)",
        "fake/fake-model-2 (standard)",
      ])
      pin.choose("fake/fake-model-2 (standard)")
      menu = await gui.next("Adaptive (observe)")
      expect(menu.options[4]?.description).toBe("pinned to fake/fake-model-2")
      expect(await rpc(main).settings.get()).toMatchObject({ pin: FAKE_TWO })
      menu.choose("Pin")
      pin = await gui.next("Pin")
      pin.choose("No pin")
      ;(await gui.next("Adaptive (observe)")).choose("Pin")
      ;(await gui.next("Pin")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(await rpc(main).settings.get()).toMatchObject({ pin: null })
    })
  })

  describe("receipts", () => {
    it("shows the decision a real turn recorded, with its explanation", async () => {
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Receipts")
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
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Receipts")
      const total = variedReceipts(Date.now()).length
      let list = await gui.next(`Receipts (${String(total)}, newest first)`)
      expect(titles(list).filter((title) => title.startsWith("#"))).toHaveLength(20)
      expect(titles(list).slice(-1)).toEqual(["Next page"])
      // Open each receipt of the first page: every decision/outcome wording renders.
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

  describe("settings page", () => {
    it("lays out status, mode and receipts in Desktop settings rows", async () => {
      const { page } = installOn(main)
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        const nodes = mounted.nodes()
        const root = nodes[0]
        expect(root?.kind).toBe("col")
        expect(root?.props).toMatchObject({ key: "adaptive-page", w: "full", gap: 16 })
        const lists = nodes.filter((node) => node.kind === "settingsList")
        expect(lists.map((list) => list.props["title"])).toEqual(["Status", "Recent receipts"])
        const receipts = nodes.filter(
          (node) =>
            node.kind === "settingsRow" &&
            typeof node.props["key"] === "string" &&
            node.props["key"].startsWith("adaptive-receipt-"),
        )
        expect(receipts.length).toBeGreaterThan(0)
        expect(receipts.length).toBeLessThanOrEqual(5)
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
          value: "observe",
        })
        expect(nodes.some((node) => node.props["key"] === "adaptive-saved")).toBe(false)
      } finally {
        mounted.dispose()
      }
    })

    it("shows a set's models and marks it missing once a live route outlives the set", async () => {
      await rpc(main).settings.set({
        sets: [{ id: "ghost", label: "Ghost", resources: [FAKE] }],
      })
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
          expect(rows()).toContain("Set Ghost fake/fake-model")
        })

        // A session routes to the set, then the user deletes it. The route
        // request outlives the set, so the row must explain why that route no
        // longer reaches a model instead of disappearing from the page.
        await located(main).setRoute(sessionID, { kind: "set", id: "ghost" })
        await rpc(main).settings.set({ sets: [] })
        await vi.waitFor(() => {
          // A deleted set has no label left to show, so the row falls back to the id.
          expect(rows()).toContain(
            "Set ghost missing — parked work or a session route references it",
          )
        })
      } finally {
        mounted.dispose()
        await located(main).setRoute(sessionID, null)
        await rpc(main).settings.set({ sets: [] })
      }
    })

    it("shows status, changes the mode through the server and lists receipts", async () => {
      const { page } = installOn(main)
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        expect(mounted.select()).toBeDefined()
        expect(mounted.receiptLines().length).toBeGreaterThan(0)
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
  })

  describe("settings page on an empty host", () => {
    it("shows the empty receipt preview", async () => {
      const { page } = installOn(fresh)
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        expect(mounted.text()).toContain("No decisions recorded yet.")
      } finally {
        mounted.dispose()
      }
    })
  })

  describe("settings page in a session", () => {
    it("reads the server through the session's location", async () => {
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
  })

  describe("settings page polling and ownership", () => {
    it("refreshes and switches command context when the routed session changes", async () => {
      let statusReads = 0
      let receiptReads = 0
      const client = interceptRpc(main.client, (method, call) => {
        if (method === "status.get") statusReads += 1
        if (method === "receipts.list") receiptReads += 1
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
        gui.open(command)
        ;(await gui.next("Adaptive (observe)")).choose("Mode")
        ;(await gui.next("Operating mode")).choose("This session…")
        const sessionMode = await gui.next("This session's mode")
        expect(titles(sessionMode)).toContain("Follow global (observe)")
        sessionMode.dismiss()
        ;(await gui.next("Adaptive (observe)")).dismiss()
        await gui.finished()
      } finally {
        mounted.dispose()
      }
    })

    it("works from a session without a workspace directory", async () => {
      const { gui, command, page } = installOn(main, {
        session: { id: sessionID, located: false },
      })
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        gui.open(command)
        ;(await gui.next("Adaptive (observe)")).choose("This session")
        ;(await gui.next("This session's models")).dismiss()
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
        const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150))
        await settle()
        expect(statusReads).toBeGreaterThanOrEqual(2)
        const before = statusReads
        await vi.advanceTimersByTimeAsync(WAITING_POLL_MS)
        await settle()
        expect(statusReads).toBeGreaterThanOrEqual(before + 1)
        gui.dispose()
        const stopped = statusReads
        await vi.advanceTimersByTimeAsync(WAITING_POLL_MS)
        await settle()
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
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(calls).not.toContain("session-mode.get")
      expect(calls).not.toContain("route-request.get")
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

  describe("rejected writes", () => {
    it("alerts when the server refuses a global mode", async () => {
      const client = interceptRpc(main.client, (method, call) =>
        method === "settings.set" ? Promise.resolve(INVALID) : call(),
      )
      const { gui, command } = installOn(main, { client })
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      ;(await gui.next("Operating mode")).choose("Global mode…")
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
      const client = interceptRpc(main.client, (method, call) =>
        method === "session-mode.set" ? Promise.resolve(INVALID) : call(),
      )
      const { gui, command } = installOn(main, { client, session: { id: sessionID } })
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      ;(await gui.next("Operating mode")).choose("This session…")
      ;(await gui.next("This session's mode")).choose("active")
      ;(await gui.next("Invalid settings")).ok()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()

      await located(main).setMode(sessionID, "active")
      const again = installOn(main, { client, session: { id: sessionID } })
      again.gui.open(again.command)
      ;(await again.gui.next("Adaptive (active)")).choose("Mode")
      ;(await again.gui.next("Operating mode")).choose("This session…")
      ;(await again.gui.next("This session's mode")).choose("Follow global (observe)")
      ;(await again.gui.next("Invalid settings")).ok()
      ;(await again.gui.next("Adaptive (active)")).dismiss()
      await again.gui.finished()
      expect(await located(main).mode(sessionID)).toEqual({ mode: "active" })
    })

    it("alerts when the server refuses a route request", async () => {
      const client = interceptRpc(main.client, (method, call) =>
        method === "route-request.set" ? Promise.resolve(INVALID) : call(),
      )
      const { gui, command } = installOn(main, { client, session: { id: sessionID } })
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("This session")
      ;(await gui.next("This session's models")).choose("Always quick")
      const alert = await gui.next("Invalid session route")
      expect(alert.description).toBe("bad one; bad two")
      alert.ok()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(await located(main).route(sessionID)).toEqual({ route: null })
    })

    it("toasts when a session-mode or route-request write cannot be sent", async () => {
      const client = interceptRpc(main.client, (method, call) =>
        method === "session-mode.set" || method === "route-request.set"
          ? fail(new Error(`${method} refused`))
          : call(),
      )
      const { gui, command } = installOn(main, { client, session: { id: sessionID } })
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      ;(await gui.next("Operating mode")).choose("This session…")
      ;(await gui.next("This session's mode")).choose("active")
      ;(await gui.next("Adaptive (observe)")).choose("This session")
      ;(await gui.next("This session's models")).choose("Always quick")
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([
        { title: "session-mode.set refused", variant: "error" },
        { title: "route-request.set refused", variant: "error" },
      ])
    })

    it("still opens the menu when remembering the invitation fails", async () => {
      await rpc(main).settings.set({ inviteDismissed: false })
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

  describe("failing reads", () => {
    it("keeps the menu usable and toasts each failure in its own words", async () => {
      let settingsReads = 0
      const client = interceptRpc(main.client, (method, call) => {
        switch (method) {
          case "status.get":
            return fail({ message: "status down" })
          case "route-request.get":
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
      expect(menu.options[0]?.description).toBe("how every configured model is doing")
      expect(menu.options[3]?.description).toBe("automatic routing or a model set for this session")
      menu.choose("Status")
      menu = await gui.next("Adaptive (observe)")
      menu.choose("This session")
      menu = await gui.next("Adaptive (observe)")
      menu.choose("Models")
      menu = await gui.next("Adaptive (observe)")
      menu.choose("Receipts")
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([
        { title: "status down", variant: "error" },
        { title: '{"type":"rpc.timeout","retries":"1"}', variant: "error" },
        { title: "settings gone", variant: "error" },
        { title: "42", variant: "error" },
      ])
    })

    it("closes the tier editor when the status cannot be read", async () => {
      const client = interceptRpc(main.client, (method, call) =>
        method === "status.get" ? fail(new Error("no status")) : call(),
      )
      const { gui, command } = installOn(main, { client })
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: "no status", variant: "error" }])
    })

    it("keeps the tier page and its last saved rows when a refresh fails", async () => {
      await rpc(main).settings.set({ tiers: { ...EMPTY_TIERS, quick: [FAKE] } })
      let broken = false
      const client = interceptRpc(main.client, (method, call) =>
        broken && (method === "settings.get" || method === "status.get")
          ? fail(new Error("down"))
          : call(),
      )
      const { gui, command } = installOn(main, { client })
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).choose("quick (1)")
      let page = await gui.next("Tier: quick")
      broken = true
      page.choose(titles(page)[1] ?? "")
      // Moving the only resource is a no-op that still saves.
      ;(await gui.next(/^Resource: /)).choose("Move up")
      page = await gui.next("Tier: quick")
      expect(titles(page)).toHaveLength(2)
      page.choose("Add model…")
      ;(await gui.next("Add model")).choose("opencode/big-pickle")
      page = await gui.next("Tier: quick")
      expect(titles(page)).toHaveLength(3)
      page.choose(titles(page)[2] ?? "")
      ;(await gui.next(/^Resource: /)).choose("Move down")
      page = await gui.next("Tier: quick")
      broken = false
      page.dismiss()
      ;(await gui.next("Models")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
      expect(gui.toasts).toEqual([{ title: "Settings saved", variant: "success" }])
      expect(await rpc(main).settings.get()).toMatchObject({
        tiers: { quick: [{ id: "fake-model" }, { id: "big-pickle" }] },
      })
    })
  })

  describe("model catalog", () => {
    it.each([
      ["fails to load", { catalogFails: true }],
      ["has no server", { noServer: true }],
    ])("offers an empty picker when the catalog %s", async (_label, options) => {
      const { gui, command } = installOn(main, options)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).choose("standard (0)")
      ;(await gui.next("Tier: standard")).choose("Add model…")
      const picker = await gui.next("Add model")
      expect(picker.options).toEqual([])
      picker.dismiss()
      ;(await gui.next("Tier: standard")).dismiss()
      ;(await gui.next("Models")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("falls back to the window catalog when the catalog read is malformed", async () => {
      const { gui, command } = installOn(main, { catalogPayload: { data: null } })
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).choose("standard (0)")
      ;(await gui.next("Tier: standard")).choose("Add model…")
      const picker = await gui.next("Add model")
      expect(titles(picker)).toContain("fake/fake-model")
      picker.dismiss()
      ;(await gui.next("Tier: standard")).dismiss()
      ;(await gui.next("Models")).dismiss()
      ;(await gui.next("Adaptive (observe)")).dismiss()
      await gui.finished()
    })

    it("skips malformed catalog entries and keeps valid models with variants", async () => {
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
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).choose("standard (0)")
      ;(await gui.next("Tier: standard")).choose("Add model…")
      const picker = await gui.next("Add model")
      expect(titles(picker)).toEqual(["fake/fake-model", "fake/fake-model-2"])
      picker.choose("fake/fake-model")
      const variant = await gui.next("Variant: fake/fake-model")
      expect(titles(variant)).toEqual(["(model default)", "@low"])
      variant.dismiss()
      ;(await gui.next("Tier: standard")).dismiss()
      ;(await gui.next("Models")).dismiss()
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

  describe("resources in trouble", () => {
    it("shows health, windows, breakers and the pin in every view", async () => {
      await rpc(main).settings.set({
        tiers: {
          ...EMPTY_TIERS,
          quick: [FAKE, FAKE_TWO, { providerID: "opencode", id: "big-pickle" }],
        },
        pin: FAKE,
      })
      const now = Date.now()
      const client = interceptRpc(main.client, async (method, call) => {
        const out = await call()
        if (method !== "status.get") return out
        const snapshot = out as StatusSnapshot
        const [first, second, third] = snapshot.tiers.quick
        if (first === undefined || second === undefined || third === undefined) return out
        return {
          ...snapshot,
          tiers: {
            ...snapshot.tiers,
            quick: [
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
        }
      })
      const { gui, command, page } = installOn(main, { client })
      gui.open(command)
      let menu = await gui.next("Adaptive (observe)")
      expect(menu.options[0]?.description).toBe("3 resources · 2 windowed")
      menu.choose("Status")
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
      menu = await gui.next("Adaptive (observe)")
      menu.choose("Models")
      ;(await gui.next("Models")).choose("quick (3)")
      const tier = await gui.next("Tier: quick")
      expect(titles(tier).slice(1)).toEqual([
        "fake/fake-model [rate_limited, windowed]",
        "fake/fake-model-2 [breaker-open, windowed]",
        "opencode/big-pickle [half-open]",
      ])
      tier.dismiss()
      ;(await gui.next("Models")).dismiss()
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
        expect(rows).toContain("Pin fake/fake-model")
        expect(rows.join("\n")).toContain("opencode/big-pickle [half-open]")
      } finally {
        mounted.dispose()
      }
    })
  })

  describe("settings page under failure", () => {
    it("shows the disconnected row when the server stops answering and recovers on reconnect", async () => {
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
        // The page and the waiting pill both read status; count from here on.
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
  })

  describe("settings page writes after dispose", () => {
    it("ignores a mode save that completes after dispose", async () => {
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
        await new Promise((resolve) => setTimeout(resolve, 50))
        if (release === undefined) throw new Error("settings.set was not called")
        gui.dispose()
        release(INVALID)
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(await rpc(main).settings.get()).toMatchObject({ mode: "observe" })
      } finally {
        mounted.dispose()
      }
    })

    it("ignores a missing select value", async () => {
      const { page } = installOn(main)
      const mounted = mountPage(page)
      try {
        await vi.waitFor(() => {
          expect(mounted.modeValue()).toBe("observe")
        })
        mounted.setMode(undefined)
        expect(mounted.modeValue()).toBe("observe")
      } finally {
        mounted.dispose()
      }
    })
  })

  describe("waiting pill", () => {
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

    it("marks a session parked until quota returns, with when it resumes", async () => {
      const host = await startHost({
        models: { ...MODELS, "fake-model-3": { name: "Fake Three" } },
      })
      // Settings go to the project's plugin instance: it runs the sessions and serves the GUI.
      const project = host.client.rpc(adaptiveRpc)
      const at = { location: { directory: host.project } }
      const reads = async (): Promise<StatusSnapshot> => project["status.get"](undefined, at)
      // The host also runs an unlocated instance that handles session events;
      // settings are per-instance memory, so both get the same patch.
      const settle = async (patch: Record<string, unknown>): Promise<void> => {
        await rpc(host).settings.set(patch)
        await project["settings.set"](patch, at)
      }
      try {
        await settle({
          mode: "active",
          tiers: { quick: [THREE], standard: [FAKE, FAKE_TWO], advanced: [] },
          inviteDismissed: true,
        })
        // Three days of quota: the session stays parked for the whole test.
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
        // Three calendar days out: the weekday names the day it resumes.
        const shown = await vi.waitFor(() => {
          const view = pill.show({ session: { id: session.id } })
          expect(view?.label).toMatch(/^Waiting · resumes (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d\d:\d\d$/)
          return view
        })
        expect(shown).toMatchObject({ tone: "warning", icon: "status" })
        const footer = gui.mountFooter({ sessionId: session.id })
        await vi.waitFor(
          () => {
            expect(footer.text()).toMatch(/^Adaptive · waiting/)
            expect(footer.tree()?.props["tone"]).toBe("warning")
          },
          { timeout: 15_000, interval: 100 },
        )
        expect(shown?.title).toContain("continues this session automatically")

        // The GUI's clock, not the server's, decides how the label reads.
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

        // Pinned to a model whose key was rejected, nothing says when the session can go on.
        const other = await host.client.session.create()
        // Both instances route prompts, so both hear the route request.
        const quickRoute: RouteRef = { kind: "tier", tier: "quick" }
        const sent = await rpcRaw(host, "route-request.set", {
          input: { sessionID: other.id, route: quickRoute },
        })
        expect(sent.ok).toBe(true)
        await project["route-request.set"]({ sessionID: other.id, route: quickRoute }, at)
        await host.client.session.prompt({ sessionID: other.id, text: "use the quick model" })
        await vi.waitFor(
          async () => {
            expect((await reads()).tiers.quick[0]?.health).toBe("unavailable")
          },
          { timeout: 60_000, interval: 250 },
        )
        await settle({ pin: THREE })
        await vi.waitFor(
          () => {
            expect(pill.show({ session: { id: session.id } })?.label).toBe("Waiting")
          },
          { timeout: 15_000, interval: 100 },
        )

        // Only active sessions wait: switching the session off ends the wait in the pill too.
        await located(host).setMode(session.id, "off")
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
  })

  describe("flow actions and footer", () => {
    it("keeps one flow modal mounted across menu navigation and opens fresh after it closes", async () => {
      const { gui, command } = installOn(main)
      const before = gui.dialogOpens.filter((id) => id === "flow").length
      gui.open(command)
      let menu = await gui.next("Adaptive (observe)")
      menu.choose("Mode")
      ;(await gui.next("Operating mode")).press("Back")
      menu = await gui.next("Adaptive (observe)")
      menu.choose("Models")
      ;(await gui.next("Models")).press("Back")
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
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      ;(await gui.next("Operating mode")).press("Back")
      ;(await gui.next("Adaptive (observe)")).press("Cancel")
      await gui.finished()

      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Models")
      ;(await gui.next("Models")).press("Back")
      ;(await gui.next("Adaptive (observe)")).press("Cancel")
      await gui.finished()
    })

    it("offers Back one step, Cancel/Escape close the whole flow, and alert Close returns", async () => {
      const { gui, command } = installOn(main)
      gui.open(command)
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      ;(await gui.next("Operating mode")).press("Back")
      ;(await gui.next("Adaptive (observe)")).choose("Mode")
      ;(await gui.next("Operating mode")).press("Cancel")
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
      detail.press("Close")
      ;(await gui.next(/^Receipts /)).press("Back")
      ;(await gui.next("Adaptive (observe)")).press("Cancel")
      await gui.finished()
    })

    it("shows the TUI-style mode, override and setup footer in the composer toolbar", async () => {
      await rpc(main).settings.set({
        mode: "observe",
        tiers: { ...EMPTY_TIERS, standard: [FAKE] },
        pin: null,
        inviteDismissed: true,
      })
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

      // A configured manual set counts as setup too (ADP-066): the chip must
      // not tell a set-only host to run /adaptive for the first time.
      await rpc(main).settings.set({
        mode: "observe",
        tiers: EMPTY_TIERS,
        sets: [{ id: "opus", label: "Opus only", resources: [FAKE] }],
        pin: null,
      })
      await vi.waitFor(() => {
        expect(footer.text()).toContain("Adaptive · observe")
        expect(footer.tree()?.props).not.toHaveProperty("tone")
      })

      await rpc(main).settings.set({ mode: "observe", tiers: EMPTY_TIERS, sets: [], pin: null })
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

    it("follows the global mode for an unknown override reply", async () => {
      await rpc(main).settings.set({
        mode: "active",
        tiers: { ...EMPTY_TIERS, standard: [FAKE] },
        pin: null,
        inviteDismissed: true,
      })
      const bogus = interceptRpc(main.client, (method, call) =>
        method === "session-mode.get" ? Promise.resolve({ mode: "bogus" }) : call(),
      )
      const { gui } = installOn(main, { client: bogus, session: { id: sessionID } })
      const footer = gui.mountFooter({ sessionId: sessionID })
      await vi.waitFor(() => {
        expect(footer.text()).toContain("Adaptive · active")
      })
      expect(footer.tree()?.props["tone"]).toBe("success")
    })

    it("keeps the global footer on override read failures and ignores late replies after dispose", async () => {
      await rpc(main).settings.set({
        mode: "active",
        tiers: { ...EMPTY_TIERS, standard: [FAKE] },
        pin: null,
        inviteDismissed: true,
      })
      let failedCalls = 0
      const failing = interceptRpc(main.client, (method, call) => {
        if (method === "session-mode.get") {
          failedCalls += 1
          return Promise.reject(new Error("offline"))
        }
        return call()
      })
      const offline = installOn(main, { client: failing, session: { id: sessionID } })
      const footer = offline.gui.mountFooter({ sessionId: sessionID })
      await vi.waitFor(() => {
        expect(footer.text()).toContain("Adaptive · active")
        expect(failedCalls).toBeGreaterThan(0)
      })
      footer.text()
      await vi.waitFor(() => {
        expect(failedCalls).toBeGreaterThan(1)
      })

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
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(late.gui.toasts).toEqual([])
    })
  })

  describe("failures", () => {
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
  })

  describe("wire failures", () => {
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

  describe("manual actions", () => {
    it("resumes and cancels parked work, resets a limited model and runs the doctor", async () => {
      const host = await startHost({ models: MODELS })
      const project = host.client.rpc(adaptiveRpc)
      const at = { location: { directory: host.project } }
      const settle = async (patch: Record<string, unknown>): Promise<void> => {
        await rpc(host).settings.set(patch)
        await project["settings.set"](patch, at)
      }
      try {
        await settle({
          mode: "active",
          tiers: { quick: [], standard: [FAKE], advanced: [] },
          inviteDismissed: true,
        })
        // Days of quota: the session parks and the model is marked limited,
        // which gives Health something to reset.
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
        gui.open(command)
        let menu = await gui.next("Adaptive (active)")
        // Resume now finds the tier still unavailable and says the wait goes on.
        menu.choose("Parked work")
        const parked = await gui.next("Parked work")
        parked.choose("This session")
        const run = await gui.next("This session's parked work")
        run.choose("Resume now")
        const waiting = await gui.next("Parked work")
        expect(waiting.description).toContain("No model in this route is available yet")
        waiting.ok()
        menu = await gui.next("Adaptive (active)")
        // Cancel drops the wait entirely.
        menu.choose("Parked work")
        const parkedAgain = await gui.next("Parked work")
        parkedAgain.choose("This session")
        const drop = await gui.next("This session's parked work")
        drop.choose("Cancel")
        menu = await gui.next("Adaptive (active)")
        // Health lists the limited model; confirming resets it.
        menu.choose("Health")
        const limited = await gui.next("Health · select a model to reset")
        limited.choose("fake/fake-model")
        const confirmReset = await gui.next("Reset model health?")
        confirmReset.answer(true)
        menu = await gui.next("Adaptive (active)")
        // The doctor reports from the same instance's status.
        menu.choose("Doctor")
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
