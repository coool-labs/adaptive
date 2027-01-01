// covers: ["ADP-024", "ADP-032", "ADP-033", "ADP-054", "ADP-055", "ADP-066", "ADP-067", "ADP-069", "ADP-070", "ADP-073"]
import { describe, expect, it, vi } from "vitest"

import tuiPlugin, { chipFor, sessionChip, setupChip, waitingChip } from "../src/tui.js"
import { byTitle, fakeTuiContext, modelInfo } from "./tui/fake-context.js"
import {
  REF,
  configuredStatus,
  resource,
  set,
  setStatus,
  settings,
  status,
} from "./tui/fixtures.js"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import { WAITING_POLL_MS } from "@coool/adaptive-core/flow/waiting"

function starterStatus(overrides: Parameters<typeof status>[0] = {}): ReturnType<typeof status> {
  const base = settings("observe")
  return status({
    defaultSetId: base.defaultSetId,
    sets: base.sets.map((entry) =>
      setStatus(entry.id, entry.label, [], {
        description: entry.description,
        isDefault: base.defaultSetId === entry.id,
        agentSelectable: entry.agentSelectable,
      }),
    ),
    ...overrides,
  })
}

describe("tui entry", () => {
  it("runs the menu's action rows through location-scoped RPC", async () => {
    const rpcCalls: { method: string; options: unknown }[] = []
    const location = { directory: "/project" }
    const ref = REF
    const { context, layers, dialogs } = fakeTuiContext({
      settings: settings("active", {
        sets: [set("standard", "Standard", [ref])],
        defaultSetId: "standard",
      }),
      clientPatches: [],
      rpcCalls,
      location,
      route: { type: "session", sessionID: "s1" },
      status: status({
        mode: "active",
        defaultSetId: "standard",
        parked: 1,
        waiting: [{ sessionID: "s1", route: { kind: "set", id: "standard" }, resumeAt: null }],
        sets: [setStatus("standard", "Standard", [resource(ref)], { isDefault: true })],
      }),
    })
    const dispose = await tuiPlugin.setup(context)
    const command = (layers[0] as { commands: { run: () => void }[] }).commands[0]
    if (command === undefined) throw new Error("command missing")
    dialogs.selectQueue.push(byTitle("Diagnostics"), byTitle("Health"), ref)
    dialogs.confirmQueue.push(true)
    dialogs.selectQueue.push(byTitle("Parked work (1)"), byTitle("This session"), byTitle("Cancel"))
    dialogs.selectQueue.push(byTitle("Diagnostics"), byTitle("Doctor"))
    // Resuming continues the session's run, so it closes the menu.
    dialogs.selectQueue.push(
      byTitle("Parked work (1)"),
      byTitle("This session"),
      byTitle("Resume now"),
    )
    command.run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The doctor report stays open until Escape closes it.
    dialogs.shows.at(-1)?.onClose?.()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const method of ["health.reset", "parked.resume", "parked.cancel", "doctor.run"])
      expect(rpcCalls).toContainEqual({ method, options: { location } })
    expect(dialogs.toasts.map((toast) => toast.message)).toEqual([
      "Health reset",
      "Parked work cancelled",
      "Resuming parked work",
    ])
    expect(dialogs.selectQueue).toEqual([])
    expect(dialogs.selects.at(-1)?.title).toBe("This session's parked work")
    await dispose?.()
  })

  it("registers the /adaptive slash command", async () => {
    const { context, layers } = fakeTuiContext({
      settings: settings("observe"),
      clientPatches: [],
    })
    await tuiPlugin.setup(context)
    const layer = layers[0] as {
      mode?: string
      commands: {
        id: string
        slash: { name: string; arguments?: true }
        palette?: boolean
        suggested?: boolean
      }[]
    }
    expect(layer.commands[0]?.id).toBe("coool.adaptive.menu")
    expect(layer.commands[0]?.slash.name).toBe("adaptive")
    // An argument command only lands in the prompt and runs on the submit
    // key; with Enter bound to newline, picking /adaptive did nothing
    // (regression: a user's ctrl+return submit binding).
    expect(layer.commands[0]?.slash.arguments).toBeUndefined()
    // palette:true keeps the menu discoverable outside the editor slash list.
    expect(layer.commands[0]?.palette).toBe(true)
    // suggested:true surfaces the command in the palette's suggested row.
    expect(layer.commands[0]?.suggested).toBe(true)
    // mode:"global" opts the layer out of input-mode scoping; the default
    // ("base") bound the command to one OpenCode input mode and the palette
    // never matched it (regression: found by the Termwright /adaptive E2E).
    expect(layer.mode).toBe("global")
  })

  it("runs the invite flow through the host dialogs", async () => {
    const patches: Record<string, unknown>[] = []
    const { context, dialogs, layers } = fakeTuiContext({
      settings: settings("observe", { inviteDismissed: false }),
      clientPatches: patches,
      modelList: [modelInfo("prov", "a", "Alpha", [])],
    })
    await tuiPlugin.setup(context)
    const layer = layers[0] as { commands: { run: () => void }[] }
    // confirm -> follow-up select (pick "Later" = undefined) ends the run.
    dialogs.selectQueue.push(undefined)
    layer.commands[0]?.run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(patches.map((patch) => patch["inviteDismissed"])).toEqual([true])
    expect(dialogs.selects[0]?.title).toBe("OpenCode Adaptive")
  })

  it("toasts when the settings call fails", async () => {
    const { context, dialogs, layers } = fakeTuiContext({
      settings: settings("observe"),
      clientPatches: [],
      failSettingsGet: true,
    })
    await tuiPlugin.setup(context)
    const layer = layers[0] as { commands: { run: () => void }[] }
    layer.commands[0]?.run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(dialogs.toasts.map((toast) => toast.message)).toEqual(["boom"])
  })

  it("adapts host model info into picker summaries", async () => {
    const patches: Record<string, unknown>[] = []
    const { context, dialogs, layers } = fakeTuiContext({
      settings: settings("active", {
        sets: [set("standard", "Standard", [])],
        defaultSetId: "standard",
      }),
      clientPatches: patches,
      modelList: [modelInfo("prov", "a", "Alpha", ["high"])],
      status: status({
        mode: "active",
        defaultSetId: "standard",
        sets: [setStatus("standard", "Standard", [], { isDefault: true })],
      }),
    })
    await tuiPlugin.setup(context)
    const layer = layers[0] as { commands: { run: () => void }[] }
    // status → model sets → standard → models → add → model → variant → unwind
    dialogs.selectQueue.push(
      "models",
      { kind: "set", id: "standard" },
      { kind: "models" },
      { kind: "add" },
      { providerID: "prov", modelID: "a", name: "Alpha", variants: ["high"] },
      { variant: "high" },
      undefined,
      undefined,
      undefined,
      undefined,
    )
    layer.commands[0]?.run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(dialogs.alerts).toEqual([])
    expect(patches.at(-1)).toEqual({
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "Standard work",
          models: [{ providerID: "prov", id: "a", variant: "high" }],
          agentSelectable: true,
        },
      ],
    })
  })
})

describe("tui entry: full flows", () => {
  function setup(options: Parameters<typeof fakeTuiContext>[0]) {
    return fakeTuiContext(options)
  }

  it("drives status, receipts, and a mode change through the entry api", async () => {
    const patches: Record<string, unknown>[] = []
    const { context, dialogs, layers } = setup({
      settings: settings("observe"),
      clientPatches: patches,
      modelList: [modelInfo("prov", "a", "Alpha", [])],
    })
    await tuiPlugin.setup(context)
    const run = (layers[0] as { commands: { run: () => void }[] }).commands[0]?.run
    if (run === undefined) throw new Error("slash command was not registered")
    const selects = dialogs.selectQueue
    // menu: status -> receipts -> mode -> active -> exit
    selects.push("status", "receipts", "mode", "active", undefined)
    run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(dialogs.alerts.some((a) => a.message.includes("No models configured yet"))).toBe(true)
    expect(dialogs.alerts.some((a) => a.message.includes("No decisions recorded yet."))).toBe(true)
    expect(patches.map((patch) => patch["mode"])).toEqual(["active"])
  })

  it("toasts with the error variant when a dialog throws", async () => {
    const { context, dialogs, layers } = setup({
      settings: settings("observe"),
      clientPatches: [],
      failSettingsGet: true,
    })
    await tuiPlugin.setup(context)
    const run = (layers[0] as { commands: { run: () => void }[] }).commands[0]?.run
    if (run === undefined) throw new Error("slash command was not registered")
    run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(dialogs.toasts.length).toBeGreaterThan(0)
  })

  it("toasts the error variant when a dialog rejects with an Error", async () => {
    const { context, dialogs, layers } = setup({
      settings: settings("observe"),
      clientPatches: [],
      failSelect: new Error("dialog broke"),
    })
    await tuiPlugin.setup(context)
    const run = (layers[0] as { commands: { run: () => void }[] }).commands[0]?.run
    if (run === undefined) throw new Error("slash command was not registered")
    run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(dialogs.toasts).toContainEqual({ message: "dialog broke", variant: "error" })
  })

  it("toasts the error variant when a dialog rejects with a non-error", async () => {
    const { context, dialogs, layers } = setup({
      settings: settings("observe"),
      clientPatches: [],
      failSelect: "raw",
    })
    await tuiPlugin.setup(context)
    const run = (layers[0] as { commands: { run: () => void }[] }).commands[0]?.run
    if (run === undefined) throw new Error("slash command was not registered")
    run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(dialogs.toasts).toContainEqual({ message: "raw", variant: "error" })
  })

  it.each([new Error("receipt dialog broke"), "receipt dialog broke"])(
    "toasts and stops the receipts flow when the paged host dialog rejects with %s",
    async (failure) => {
      const patches: Record<string, unknown>[] = []
      const { context, dialogs, layers } = setup({
        settings: settings("observe"),
        clientPatches: patches,
        failPagedSelect: failure,
        receipts: [
          {
            id: 1,
            at: 0,
            sessionID: "session",
            decision: { kind: "defer", reason: "routing-defer" },
          },
        ],
      })
      await tuiPlugin.setup(context)
      const run = (layers[0] as { commands: { run: () => void }[] }).commands[0]?.run
      if (run === undefined) throw new Error("slash command was not registered")
      dialogs.selectQueue.push("receipts", "mode")
      run()
      // Drain the bounded async UI flow without real timers.
      for (let turn = 0; turn < 30; turn += 1) await Promise.resolve()
      expect(dialogs.toasts).toEqual([{ message: "receipt dialog broke", variant: "error" }])
      expect(dialogs.selects.map((select) => select.title)).toEqual([
        "Adaptive (observe)",
        "Receipts (1, newest first)",
      ])
      expect(dialogs.selectQueue).toEqual(["mode"])
      expect(patches).toEqual([])
    },
  )

  it("maps an absent model list to an empty picker", async () => {
    const { context, dialogs, layers } = setup({
      settings: settings("observe"),
      clientPatches: [],
      modelList: undefined,
      status: starterStatus(),
    })
    await tuiPlugin.setup(context)
    const run = (layers[0] as { commands: { run: () => void }[] }).commands[0]?.run
    if (run === undefined) throw new Error("slash command was not registered")
    // model sets -> quick -> models -> add -> cancel picker -> unwind
    dialogs.selectQueue.push(
      "models",
      { kind: "set", id: "quick" },
      { kind: "models" },
      { kind: "add" },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    )
    run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const addSelect = dialogs.selects.find((entry) => entry.title === "Add model")
    expect(addSelect?.values).toEqual([])
  })

  it("maps host model info into picker summaries with variants", async () => {
    const patches: Record<string, unknown>[] = []
    const { context, dialogs, layers } = setup({
      settings: settings("observe", {
        sets: [set("standard", "Standard", [])],
        defaultSetId: "standard",
      }),
      clientPatches: patches,
      modelList: [modelInfo("prov", "a", "Alpha", ["high", "low"])],
      status: status({
        defaultSetId: "standard",
        sets: [setStatus("standard", "Standard", [], { isDefault: true })],
      }),
    })
    await tuiPlugin.setup(context)
    const run = (layers[0] as { commands: { run: () => void }[] }).commands[0]?.run
    if (run === undefined) throw new Error("slash command was not registered")
    dialogs.selectQueue.push(
      "models",
      { kind: "set", id: "standard" },
      { kind: "models" },
      { kind: "add" },
      { providerID: "prov", modelID: "a", name: "Alpha", variants: ["high", "low"] },
      { variant: "high" },
      undefined,
      undefined,
      undefined,
      undefined,
    )
    run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const addSelect = dialogs.selects.find((entry) => entry.title === "Add model")
    expect(addSelect?.values).toEqual([
      { providerID: "prov", modelID: "a", name: "Alpha", variants: ["high", "low"] },
    ])
    const variantSelect = dialogs.selects.find((entry) => entry.title.includes("Variant"))
    expect(variantSelect?.values).toEqual([
      { variant: undefined },
      { variant: "high" },
      { variant: "low" },
    ])
    expect(patches.at(-1)).toEqual({
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "Standard work",
          models: [{ providerID: "prov", id: "a", variant: "high" }],
          agentSelectable: true,
        },
      ],
    })
  })
})

describe("tui entry: footer chip", () => {
  it("registers both footer status slots", async () => {
    const { context, slots } = fakeTuiContext({
      settings: settings("observe"),
      clientPatches: [],
    })
    await tuiPlugin.setup(context)
    // Each slot exists on only one screen: home renders home.footer.status,
    // sessions render prompt.footer.status — both must be claimed.
    expect(slots.map((slot) => slot.append)).toEqual(["home.footer.status", "prompt.footer.status"])
  })

  it("returns a dispose that unregisters the slots and the event watch", async () => {
    const { context, slots, counts } = fakeTuiContext({
      settings: settings("observe"),
      clientPatches: [],
    })
    const dispose = await tuiPlugin.setup(context)
    if (dispose === undefined) throw new Error("setup did not return a dispose function")
    expect(slots.length).toBe(2)
    await dispose()
    expect(counts.slotDisposals).toBe(2)
    expect(counts.eventDisposals).toBe(2)
  })

  it("fetches settings at boot and refetches on settings-changed", async () => {
    const { context, events, counts } = fakeTuiContext({
      settings: settings("active"),
      clientPatches: [],
    })
    await tuiPlugin.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The chip mirrors the server mode: one boot fetch, then the event.
    expect(counts.settingsGets).toBe(1)
    expect(events.map((event) => event.name)).toEqual(["settings-changed", "session-mode-changed"])
    const handler = events[0]?.handler
    if (handler !== undefined) handler({ data: { version: 1 } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(counts.settingsGets).toBe(2)
  })

  it("refetches a session's override on the session-mode-changed event", async () => {
    const { context, events, counts } = fakeTuiContext({
      settings: settings("observe"),
      clientPatches: [],
      route: { type: "session", sessionID: "ses_1" },
      sessionMode: "active",
    })
    await tuiPlugin.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(counts.sessionModeGets).toBe(0)
    const handler = events.find((event) => event.name === "session-mode-changed")?.handler
    if (handler === undefined) throw new Error("session-mode-changed watch was not registered")
    handler({ data: { sessionID: "ses_1" } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(counts.sessionModeGets).toBe(1)
    // A malformed payload is ignored (fail-open) instead of steering a bogus
    // session.
    handler({ data: { sessionID: 7 } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(counts.sessionModeGets).toBe(1)
  })

  it("refetches cached overrides when the global settings change", async () => {
    const { context, events, slots, counts } = fakeTuiContext({
      settings: settings("observe"),
      clientPatches: [],
      sessionMode: "active",
      status: configuredStatus(),
    })
    await tuiPlugin.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 0))
    // A chip render for the session warms the override cache.
    const slot = slots[1]
    if (slot === undefined) throw new Error("no prompt slot was claimed")
    const node = slot.render({ sessionID: "ses_1", mode: "normal", showDetails: false })
    if (!(node instanceof Element)) throw new Error("the slot did not render a node")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(counts.sessionModeGets).toBe(1)
    const handler = events.find((event) => event.name === "settings-changed")?.handler
    if (handler === undefined) throw new Error("settings-changed watch was not registered")
    handler({ data: { version: 1 } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The cached override is refreshed so a stale mirror cannot stick.
    expect(counts.sessionModeGets).toBe(2)
  })
})

describe("tui entry: waiting chip (ADP-024)", () => {
  it("reads parked sessions at boot, polls them, and stops polling on dispose", async () => {
    vi.useFakeTimers()
    try {
      const { context, counts } = fakeTuiContext({
        settings: settings("active"),
        clientPatches: [],
      })
      const dispose = await tuiPlugin.setup(context)
      if (dispose === undefined) throw new Error("setup did not return a dispose function")
      await vi.advanceTimersByTimeAsync(0)
      expect(counts.statusGets).toBe(1)
      // Work parks and resumes on the server without any TUI action: the chip polls.
      await vi.advanceTimersByTimeAsync(WAITING_POLL_MS)
      expect(counts.statusGets).toBe(2)
      await dispose()
      await vi.advanceTimersByTimeAsync(3 * WAITING_POLL_MS)
      expect(counts.statusGets).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("re-reads parked sessions when a mode changes", async () => {
    const { context, events, counts } = fakeTuiContext({
      settings: settings("active"),
      clientPatches: [],
    })
    await tuiPlugin.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(counts.statusGets).toBe(1)
    for (const event of events) event.handler({ data: { version: 1, sessionID: "ses_1" } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(counts.statusGets).toBe(3)
  })

  it("lets only the latest of overlapping status reads land", async () => {
    // Regression: a slow poll answering after an event-driven read restored
    // the older snapshot's wait.
    const replies: ((snapshot: unknown) => void)[] = []
    const snapshot = (waiting: StatusSnapshot["waiting"]) =>
      status({
        mode: "active",
        waiting,
        sets: [setStatus("standard", "Standard", [resource()])],
      })
    const { context, slots, events } = fakeTuiContext({
      // OBSERVE: its chip is uncolored, which jsdom can render.
      settings: settings("observe"),
      clientPatches: [],
      sessionMode: null,
      statusGet: () =>
        new Promise((resolve) => {
          replies.push(resolve)
        }),
    })
    await tuiPlugin.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const event of events) event.handler({ data: { version: 1, sessionID: "ses_1" } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const [boot, ...later] = replies
    for (const reply of later) reply(snapshot([]))
    boot?.(
      snapshot([{ sessionID: "ses_1", route: { kind: "set", id: "standard" }, resumeAt: null }]),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    const node = slots[1]?.render({ sessionID: "ses_1", mode: "normal", showDetails: false })
    if (!(node instanceof Element)) throw new Error("the slot did not render a node")
    expect(node.textContent).toBe("Adaptive · observe")
  })

  it("keeps the chip on the mode when the status read fails", async () => {
    const { context, slots, counts } = fakeTuiContext({
      settings: settings("observe"),
      clientPatches: [],
      sessionMode: null,
      failStatusGet: true,
    })
    await tuiPlugin.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(counts.statusGets).toBe(1)
    const node = slots[1]?.render({ sessionID: "ses_1", mode: "normal", showDetails: false })
    if (!(node instanceof Element)) throw new Error("the slot did not render a node")
    expect(node.textContent).toBe("Adaptive · observe")
  })
})

describe("sessionChip", () => {
  const NOW = new Date(2026, 10, 7, 14, 5).getTime()
  const AT = new Date(2026, 10, 7, 18, 42).getTime()

  it("shows a parked session's wait over its mode", () => {
    expect(
      sessionChip({ mode: "active", override: null, resumeAt: AT, now: NOW, configured: true }),
    ).toEqual({
      text: "Adaptive · waiting · resumes 18:42",
      fg: "#e5c07b",
    })
    expect(
      sessionChip({ mode: null, override: undefined, resumeAt: null, now: NOW, configured: true }),
    ).toEqual(waitingChip(null, NOW))
  })

  it("falls back to the override, then the global mode", () => {
    const base = { resumeAt: undefined, now: NOW, configured: true as const }
    expect(sessionChip({ ...base, mode: "active", override: "off" })).toEqual(chipFor("off"))
    expect(sessionChip({ ...base, mode: "active", override: null })).toEqual(chipFor("active"))
    expect(sessionChip({ ...base, mode: "observe", override: undefined })).toEqual(
      chipFor("observe"),
    )
    expect(sessionChip({ ...base, mode: null, override: undefined })).toBeNull()
  })

  it("asks for setup while no model set has models, but the wait still wins", () => {
    expect(setupChip()).toEqual({ text: "Adaptive · run /adaptive to set up", fg: "#e5c07b" })
    expect(
      sessionChip({
        mode: "active",
        override: null,
        resumeAt: undefined,
        now: NOW,
        configured: false,
      }),
    ).toEqual(setupChip())
    expect(
      sessionChip({ mode: null, override: undefined, resumeAt: AT, now: NOW, configured: false }),
    ).toEqual(waitingChip(AT, NOW))
  })
})

describe("tui entry: session-scoped flows (ADP-054)", () => {
  it("passes the open session into the flows and steers its override", async () => {
    const patches: Record<string, unknown>[] = []
    const sessionPatches: { sessionID: string; mode: OperatingMode | null }[] = []
    const { context, dialogs, layers } = fakeTuiContext({
      settings: settings("observe"),
      clientPatches: patches,
      route: { type: "session", sessionID: "ses_1" },
      sessionMode: "active",
      sessionModePatches: sessionPatches,
    })
    await tuiPlugin.setup(context)
    const run = (layers[0] as { commands: { run: () => void }[] }).commands[0]?.run
    if (run === undefined) throw new Error("slash command was not registered")
    // The menu is titled after the session's EFFECTIVE mode (override active),
    // and the mode menu steers the session, not the global settings.
    dialogs.selectQueue.push("mode", "session", { kind: "mode", mode: "observe" }, undefined)
    run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(dialogs.selects[0]?.title).toBe("Adaptive (active)")
    expect(sessionPatches).toEqual([{ sessionID: "ses_1", mode: "observe" }])
    expect(patches).toEqual([])
  })

  it("runs the global mode menu when the command is opened on home", async () => {
    const patches: Record<string, unknown>[] = []
    const sessionPatches: { sessionID: string; mode: OperatingMode | null }[] = []
    const { context, dialogs, layers } = fakeTuiContext({
      settings: settings("observe"),
      clientPatches: patches,
      sessionModePatches: sessionPatches,
    })
    await tuiPlugin.setup(context)
    const run = (layers[0] as { commands: { run: () => void }[] }).commands[0]?.run
    if (run === undefined) throw new Error("slash command was not registered")
    dialogs.selectQueue.push("mode", "active", undefined)
    run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(patches.map((patch) => patch["mode"])).toEqual(["active"])
    expect(sessionPatches).toEqual([])
  })

  it("passes the open session into the pin flow and pins the session", async () => {
    const patches: Record<string, unknown>[] = []
    const pinPatches: { sessionID: string; pin: Pin }[] = []
    const { context, dialogs, layers } = fakeTuiContext({
      settings: settings("observe", {
        sets: [set("standard", "Standard", [REF])],
        defaultSetId: "standard",
      }),
      clientPatches: patches,
      route: { type: "session", sessionID: "ses_1" },
      sessionPinPatches: pinPatches,
    })
    await tuiPlugin.setup(context)
    const run = (layers[0] as { commands: { run: () => void }[] }).commands[0]?.run
    if (run === undefined) throw new Error("slash command was not registered")
    // root Pin -> session scope -> set pin action -> pick the standard set
    dialogs.selectQueue.push("pin", "session", "set", { kind: "set", id: "standard" }, undefined)
    run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pinPatches).toEqual([{ sessionID: "ses_1", pin: { kind: "set", setId: "standard" } }])
    expect(patches).toEqual([])
    expect(dialogs.selects.map((entry) => entry.title)).toContain("This session's pin")
    expect(dialogs.selects.map((entry) => entry.title)).toContain("Pin a model set")
  })

  it("carries the TUI location on every rpc call (project-local installs)", async () => {
    // Regression: rpc handlers resolve per location, so a location-less call
    // never reaches a project-local plugin's handlers ("RPC is unavailable").
    const location = { directory: "/work/project" }
    const rpcCalls: { method: string; options: unknown }[] = []
    const { context, dialogs, layers } = fakeTuiContext({
      settings: settings("observe", {
        sets: [set("standard", "Standard", [REF])],
        defaultSetId: "standard",
      }),
      clientPatches: [],
      route: { type: "session", sessionID: "ses_1" },
      location,
      rpcCalls,
    })
    await tuiPlugin.setup(context)
    const run = (layers[0] as { commands: { run: () => void }[] }).commands[0]?.run
    if (run === undefined) throw new Error("slash command was not registered")
    dialogs.selectQueue.push(
      "status",
      "receipts",
      "mode",
      "session",
      { kind: "mode", mode: "active" },
      "pin",
      "session",
      "set",
      { kind: "set", id: "standard" },
      "mode",
      "global",
      "active",
      undefined,
    )
    run()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(new Set(rpcCalls.map((call) => call.method))).toEqual(
      new Set([
        "settings.get",
        "settings.set",
        "status.get",
        "receipts.list",
        "session-mode.get",
        "session-mode.set",
        "session-pin.get",
        "session-pin.set",
      ]),
    )
    expect(
      rpcCalls.every((call) => JSON.stringify(call.options) === JSON.stringify({ location })),
    ).toBe(true)
  })
})

describe("chipFor", () => {
  it("maps active to a green chip", () => {
    expect(chipFor("active")).toEqual({ text: "Adaptive · active", fg: "green" })
  })

  it("maps observe to the neutral default color", () => {
    expect(chipFor("observe")).toEqual({ text: "Adaptive · observe", fg: null })
  })

  it("maps off to the soft red", () => {
    expect(chipFor("off")).toEqual({ text: "Adaptive · off", fg: "#e57373" })
  })
})
