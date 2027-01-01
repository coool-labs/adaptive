// @vitest-environment node
// covers: ["ADP-024", "ADP-031", "ADP-034", "ADP-036", "ADP-055", "ADP-067", "ADP-069", "ADP-070", "ADP-071"]
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  defineAdaptivePlugin,
  renderFooterChip,
  renderSettingsPage,
} from "../src/ui/gui/desktop.js"
import { cacheModels, createGuiCache } from "../src/ui/gui/cache.js"
import { GUI_PAGE_ID, SETTINGS_TARGET_ID } from "../src/ui/gui/constants.js"
import { pluginManifest } from "../scripts/gui-manifest.js"
import type {
  PluginLibraryLike,
  ScriptSignalLike,
  UiNode,
  ViewLike,
  WindowContextLike,
} from "../src/ui/gui/host.js"
import type { Receipt } from "@coool/adaptive-core/state/receipts/index"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import { defaultSettings } from "@coool/adaptive-core/state/settings/index"
import {
  fakeContext,
  fakeHost,
  fakeUi,
  fail,
  ok,
  voidOk,
  walk,
  type FakeHost,
  type UiNodeRecord,
} from "./ui/gui/fakes.js"
import type { DesktopResponse } from "../src/ui/gui/rpc.js"

const FAKE = { providerID: "prov", id: "a" }

function snapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    mode: "observe",
    pin: { kind: "off" },
    defaultSetId: null,
    sets: [],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
    ...overrides,
  }
}

function setStatus(
  id: string,
  label: string,
  resources: StatusSnapshot["sets"][number]["resources"],
  overrides: Partial<StatusSnapshot["sets"][number]> = {},
): StatusSnapshot["sets"][number] {
  return {
    id,
    label,
    description: "",
    exists: true,
    isDefault: false,
    agentSelectable: true,
    resources,
    ...overrides,
  }
}

function resource(
  ref: { providerID: string; id: string },
  overrides: Partial<StatusSnapshot["sets"][number]["resources"][number]> = {},
): StatusSnapshot["sets"][number]["resources"][number] {
  return {
    ref,
    health: "healthy",
    breaker: "closed",
    windowed: false,
    windowUntil: null,
    usedPercent: null,
    resetAt: null,
    ...overrides,
  }
}

function receipt(id: number): Receipt {
  return {
    id,
    at: 10,
    sessionID: "s1",
    decision: {
      kind: "apply",
      model: FAKE,
      reason: "preferred",
      evidence: { skipped: [] },
    },
  }
}

function fakeView(): ViewLike {
  return {
    Memo: (_key, _version, build) => build() ?? null,
  }
}

function findNode(
  root: UiNodeRecord,
  predicate: (node: UiNodeRecord) => boolean,
): UiNodeRecord | undefined {
  return walk(root).find(predicate)
}

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 200; turn += 1) await Promise.resolve()
}

function configuredSnapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return snapshot({
    defaultSetId: "standard",
    sets: [setStatus("standard", "Standard", [resource(FAKE)], { isDefault: true })],
    ...overrides,
  })
}

function rpcHandler(
  status: () => StatusSnapshot,
  overrides: Partial<Record<string, (body: unknown) => DesktopResponse>> = {},
): (method: string, path: string, body?: unknown) => DesktopResponse {
  return (_method, path, body) => {
    const name = path.split("?")[0]?.split("/").at(-1) ?? ""
    const custom = overrides[name]
    if (custom !== undefined) return custom(body)
    switch (name) {
      case "settings.get":
        return ok({ ...defaultSettings(), inviteDismissed: true })
      case "settings.set":
        return ok({
          ok: true,
          settings: { ...status(), inviteDismissed: true },
        })
      case "status.get":
        return ok(status())
      case "receipts.list":
        return ok([receipt(1)])
      case "health.reset":
        return voidOk()
      case "parked.resume":
        return ok("resumed")
      case "parked.cancel":
        return ok("cancelled")
      case "doctor.run":
        return ok([])
      case "session-pin.get":
        return ok({ pin: { kind: "off" } })
      case "session-pin.set":
        return ok({ ok: true })
      default:
        return fail(`unknown ${name}`)
    }
  }
}

describe("plugin manifest", () => {
  it("renders the Psychoscript manifest with the package version and search entry", () => {
    const text = pluginManifest("1.6.11")
    expect(text).toContain("#:schema ./plugin.schema.json")
    expect(text).toContain('id = "coool-adaptive"')
    expect(text).toContain('version = "1.6.11"')
    expect(text).toContain('contract = "1.22"')
    expect(text).toContain('entry = "init.js"')
    expect(text).toContain('capabilities = ["server-rpc"]')
    expect(text).toContain(`id = "${SETTINGS_TARGET_ID}", page = "${GUI_PAGE_ID}"`)
    expect(text).toContain('title = "OpenCode Adaptive"')
  })
})

describe("renderSettingsPage", () => {
  it("shows the disconnected row and no stale receipts when the server is unreachable", () => {
    const { ui } = fakeUi()
    const node = renderSettingsPage(ui, {
      snapshot: undefined,
      receipts: [receipt(1)],
      saved: true,
      onModeChange: () => undefined,
      onOpen: () => undefined,
    }) as UiNodeRecord
    const nodes = walk(node)
    const row = nodes.find((entry) => entry.kind === "settingsRow")
    expect(row?.props["title"]).toBe("Server")
    expect(row?.control?.kind).toBe("badge")
    expect(row?.control?.props["text"]).toBe("disconnected")
    expect(nodes.some((entry) => entry.props["key"] === "adaptive-receipts-list")).toBe(false)
    expect(nodes.some((entry) => entry.props["key"] === "adaptive-saved")).toBe(true)
  })

  it("renders status rows, a live mode selector, saved confirmation and capped receipts", () => {
    const changed: string[] = []
    const { ui } = fakeUi()
    const status = snapshot({
      mode: "active",
      pin: { kind: "model", model: FAKE },
      defaultSetId: "standard",
      sets: [
        setStatus(
          "standard",
          "Standard",
          [
            resource(FAKE, {
              health: "rate_limited",
              breaker: "open",
              windowed: true,
              usedPercent: 80,
            }),
          ],
          { isDefault: true },
        ),
        setStatus("opus-only", "Opus only", [], { agentSelectable: false }),
      ],
      parked: 2,
      receipts: 7,
    })
    const receipts = Array.from({ length: 7 }, (_, index) => receipt(index + 1))
    const node = renderSettingsPage(ui, {
      snapshot: status,
      receipts,
      saved: true,
      onModeChange: (mode) => changed.push(mode),
      onOpen: () => undefined,
    }) as UiNodeRecord
    const nodes = walk(node)
    const select = nodes.find((entry) => entry.kind === "select")
    expect(select?.props["value"]).toBe("active")
    expect(select?.props["options"]).toEqual([
      { value: "off", label: "off" },
      { value: "observe", label: "observe" },
      { value: "active", label: "active (current)" },
    ])
    const onChange = select?.props["onChange"] as (event: { value?: string }) => void
    onChange({ value: "bogus" })
    onChange({})
    onChange({ value: "observe" })
    expect(changed).toEqual(["observe"])
    const rows = nodes.filter((entry) => entry.kind === "settingsRow")
    expect(rows.find((entry) => entry.props["title"] === "Mode")?.props["id"]).toBe(
      SETTINGS_TARGET_ID,
    )
    expect(rows.find((entry) => entry.props["title"] === "Global pin")?.props["description"]).toBe(
      "Model: prov/a",
    )
    expect(rows.find((entry) => entry.props["title"] === "Default set")?.props["description"]).toBe(
      "Standard",
    )
    const standardRow = rows.find((entry) => entry.props["title"] === "Set Standard")
    expect(standardRow?.props["description"]).toContain("default · agent can choose")
    expect(standardRow?.props["description"]).toContain("rate_limited")
    const opusRow = rows.find((entry) => entry.props["title"] === "Set Opus only")
    expect(opusRow?.props["description"]).toBe("pin only · no models — add models to use this set")
    expect(nodes.find((entry) => entry.props["key"] === "adaptive-saved")?.props["content"]).toBe(
      "Saved",
    )
    expect(
      nodes.filter((entry) => entry.props["key"]?.toString().startsWith("adaptive-receipt-")),
    ).toHaveLength(5)
    expect(nodes.some((entry) => entry.props["key"] === "adaptive-receipts-list")).toBe(true)
  })

  it("shows the empty receipts row when a live server has no decisions", () => {
    const { ui } = fakeUi()
    const node = renderSettingsPage(ui, {
      snapshot: snapshot({ mode: "observe" }),
      receipts: [],
      saved: false,
      onModeChange: () => undefined,
      onOpen: () => undefined,
    }) as UiNodeRecord
    const nodes = walk(node)
    expect(
      nodes.find((entry) => entry.props["key"] === "adaptive-receipt-empty")?.props["title"],
    ).toBe("No decisions recorded yet.")
    expect(nodes.some((entry) => entry.props["key"] === "adaptive-saved")).toBe(false)
  })

  it("renders warning badges for disconnected or missing status and the settings controls", () => {
    const { ui } = fakeUi()
    const offline = walk(
      renderSettingsPage(ui, {
        snapshot: undefined,
        receipts: [],
        saved: false,
        onModeChange: () => undefined,
        onOpen: () => undefined,
      }) as UiNodeRecord,
    )
    const disconnected = offline.find((entry) => entry.kind === "settingsRow")
    expect(disconnected?.control?.kind).toBe("badge")
    expect(disconnected?.control?.props).toMatchObject({
      text: "disconnected",
      variant: "warning",
    })

    const opened: (string | undefined)[] = []
    const node = renderSettingsPage(ui, {
      snapshot: snapshot({ defaultSetId: "gone", sets: [] }),
      receipts: [],
      saved: false,
      onModeChange: () => undefined,
      onOpen: (initial) => opened.push(initial),
    }) as UiNodeRecord
    const nodes = walk(node)
    const defaultRow = nodes.find(
      (entry) => entry.kind === "settingsRow" && entry.props["title"] === "Default set",
    )
    expect(defaultRow?.props["description"]).toBe("gone (missing) — OpenCode handles routing")
    const button = (key: string): void => {
      const found = nodes.find((entry) => entry.props["key"] === key)
      const onPress = found?.props["onPress"]
      if (typeof onPress !== "function") throw new Error(`no button ${key}`)
      ;(onPress as () => void)()
    }
    button("adaptive-open-pin-button")
    button("adaptive-open-models-button")
    button("adaptive-open-mode-button")
    button("adaptive-open-all-button")
    expect(opened).toEqual(["pin", "models", "mode", undefined])
  })
})

describe("Desktop window registration", () => {
  const installed: FakeHost[] = []
  afterEach(() => {
    vi.useRealTimers()
    installed.splice(0)
  })

  function setup(
    host: FakeHost,
    options: { throwOnSignal?: boolean } = {},
  ): {
    registrations: { kind: string; spec: Record<string, unknown> }[]
    disposing: ReturnType<typeof fakeContext>["disposing"]
    dialogState: ReturnType<typeof fakeContext>["dialogState"]
    setupWindow: (context: WindowContextLike) => void
  } {
    installed.push(host)
    const services = {
      Sessions: host.host.sessions,
      Servers: host.host.servers,
      Models: host.host.models,
      Dialog: host.host.dialog,
      Toast: host.host.toast,
      Server: host.host.server,
      System: host.host.system,
    }
    const fake = fakeContext(services)
    if (options.throwOnSignal === true) {
      Object.defineProperty(fake.context, "CreateSignal", {
        value: () => {
          throw new Error("no signal")
        },
      })
    }
    let setupWindow: ((context: WindowContextLike) => void) | undefined
    const plugin: PluginLibraryLike = {
      defineWindow: (setup) => {
        setupWindow = setup
        return { brand: "half" }
      },
    }
    const { ui } = fakeUi()
    const half = defineAdaptivePlugin(plugin, ui)
    expect(half).toEqual({ brand: "half" })
    if (setupWindow === undefined) throw new Error("defineWindow did not receive a setup function")
    setupWindow(fake.context)
    let flowSignal: ScriptSignalLike | undefined
    const flowMemos = new Map<string, { readonly version: unknown; readonly node: UiNode | null }>()
    const flowView: ViewLike = {
      Memo: (key, version, build) => {
        const cached = flowMemos.get(key)
        if (cached !== undefined && cached.version === version) return cached.node
        const node = build() ?? null
        flowMemos.set(key, { version, node })
        return node
      },
    }
    fake.onSignalFire((signal) => {
      if (signal === flowSignal) host.redriveFlow()
    })
    host.setFlowRenderer((data) => {
      const spec = fake.registrations.find(
        (entry) => entry.kind === "dialog" && entry.spec["id"] === "flow",
      )?.spec as
        { render?: (view: ViewLike, props: { readonly data?: unknown }) => unknown } | undefined
      if (spec?.render === undefined) return null
      const read = fake.readSignal(() => spec.render?.(flowView, { data }))
      if (read.signal !== undefined) flowSignal = read.signal
      return read.result as UiNode | null
    })
    return {
      registrations: fake.registrations,
      disposing: fake.disposing,
      dialogState: fake.dialogState,
      setupWindow,
    }
  }

  function pageSpec(registrations: { kind: string; spec: Record<string, unknown> }[]) {
    const entry = registrations.find((item) => item.kind === "settingsPage")
    if (entry === undefined) throw new Error("settings page not registered")
    return entry.spec as {
      id: string
      title: string
      description: string
      icon: string
      entries: { id: string; title: string; description: string }[]
      render: (view: ViewLike) => unknown
    }
  }

  it("registers the settings page, /adaptive command, flow dialog, waiting pill and footer", async () => {
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      rpc: rpcHandler(() => snapshot()),
    })
    const { registrations } = setup(f)
    await flush()
    expect(registrations.map((item) => item.kind)).toEqual([
      "settingsPage",
      "command",
      "dialog",
      "composerPill",
      "slot",
    ])
    const dialogs = registrations.filter((item) => item.kind === "dialog")
    expect(dialogs.map((item) => item.spec["id"])).toEqual(["flow"])
    expect(dialogs[0]?.spec).toMatchObject({
      title: "OpenCode Adaptive",
      size: "tall",
      layer: "standard",
    })
    const slot = registrations.find((item) => item.kind === "slot")?.spec
    expect(slot).toMatchObject({ id: "adaptive-footer", at: "composer.toolbar" })
    const page = pageSpec(registrations)
    expect(page.id).toBe(GUI_PAGE_ID)
    expect(page.title).toBe("OpenCode Adaptive")
    expect(page.icon).toBe("sliders")
    expect(page.entries).toEqual([
      { id: SETTINGS_TARGET_ID, title: "OpenCode Adaptive", description: page.description },
    ])
    const command = registrations.find((item) => item.kind === "command")?.spec as {
      id: string
      title: string
      slash?: { name: string }
      suggested?: boolean
      run: () => Promise<void>
    }
    expect(command.id).toBe("open")
    expect(command.title).toBe("OpenCode Adaptive")
    expect(command.slash).toEqual({ name: "adaptive" })
    expect(command.suggested).toBe(true)
    expect(typeof command.run).toBe("function")
    expect(f.eventPrefixes).toEqual(["rpc.coool.adaptive."])
    expect(
      f.requests.every((request) => request.path.includes("location%5Bdirectory%5D=%2Fwork%2Fapp")),
    ).toBe(true)
  })

  it("renders the footer pill with tones and nothing when absent", () => {
    const { ui } = fakeUi()
    const pressed = vi.fn()
    expect(renderFooterChip(ui, null, pressed)).toBeNull()
    const observe = renderFooterChip(ui, { text: "Adaptive · observe" }, pressed) as UiNodeRecord
    expect(observe.kind).toBe("pill")
    expect(observe.props).toMatchObject({
      key: "adaptive-footer-chip",
      text: "Adaptive · observe",
      icon: "sliders",
    })
    expect(observe.props).not.toHaveProperty("tone")
    const onPress = observe.props["onPress"]
    if (typeof onPress !== "function") throw new Error("footer pill has no press handler")
    ;(onPress as () => void)()
    expect(pressed).toHaveBeenCalledTimes(1)
    const active = renderFooterChip(
      ui,
      { text: "Adaptive · active", tone: "success" },
      pressed,
    ) as UiNodeRecord
    expect(active.props).toMatchObject({ text: "Adaptive · active", tone: "success" })
  })

  it("renders the composer toolbar footer chip and opens the flow from it", async () => {
    let current = configuredSnapshot({ mode: "observe" })
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      rpc: rpcHandler(() => current),
    })
    const { registrations } = setup(f)
    await flush()
    const slot = registrations.find((item) => item.kind === "slot")?.spec as {
      render: (view: ViewLike, props: { readonly sessionId?: string }) => unknown
    }
    const idle = slot.render(fakeView(), {}) as UiNodeRecord
    expect(idle.kind).toBe("pill")
    expect(idle.props).toMatchObject({ text: "Adaptive · observe", icon: "sliders" })
    expect(idle.props).not.toHaveProperty("tone")
    const onPress = idle.props["onPress"]
    if (typeof onPress !== "function") throw new Error("slot pill has no press handler")
    ;(onPress as () => void)()
    await flush()
    expect(f.dialogOpened.some((entry) => entry.id === "flow")).toBe(true)

    current = configuredSnapshot({ mode: "active" })
    f.events.fire({})
    await flush()
    expect((slot.render(fakeView(), {}) as UiNodeRecord).props).toMatchObject({
      text: "Adaptive · active",
      tone: "success",
    })

    // A configured manual set counts as setup: the chip must not offer the
    // first-run hint on a host that only uses sets.
    current = snapshot({
      mode: "observe",
      sets: [setStatus("opus", "Opus only", [resource(FAKE)])],
    })
    f.events.fire({})
    await flush()
    expect((slot.render(fakeView(), {}) as UiNodeRecord).props).toMatchObject({
      text: "Adaptive · observe",
    })
    expect((slot.render(fakeView(), {}) as UiNodeRecord).props).not.toHaveProperty("tone")

    current = snapshot()
    f.events.fire({})
    await flush()
    expect((slot.render(fakeView(), {}) as UiNodeRecord).props).toMatchObject({
      text: "Adaptive · run /adaptive to set up",
      tone: "warning",
    })

    const resumeAt = Date.now() + 3_600_000
    current = configuredSnapshot({
      mode: "off",
      waiting: [{ sessionID: "ses_1", route: { kind: "set", id: "standard" }, resumeAt }],
    })
    f.events.fire({})
    await flush()
    const waiting = slot.render(fakeView(), { sessionId: "ses_1" }) as UiNodeRecord
    expect(waiting.props["text"]).toMatch(/^Adaptive · waiting/)
    expect(waiting.props["tone"]).toBe("warning")
  })

  it("caches session overrides, dedupes and refreshes them, and ignores late replies", async () => {
    let modeCalls = 0
    let reply: () => Promise<DesktopResponse> = () => Promise.resolve(ok({ mode: "off" }))
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      rpc: (method, path, body) => {
        const name = path.split("?")[0]?.split("/").at(-1) ?? ""
        if (name === "session-mode.get") {
          modeCalls += 1
          return reply()
        }
        return rpcHandler(() => configuredSnapshot())(method, path, body)
      },
    })
    let release: ((response: DesktopResponse) => void) | undefined
    reply = () =>
      new Promise<DesktopResponse>((resolve) => {
        release = resolve
      })
    const { registrations, disposing } = setup(f)
    await flush()
    const slot = registrations.find((item) => item.kind === "slot")?.spec as {
      render: (view: ViewLike, props: { readonly sessionId?: string }) => unknown
    }
    expect((slot.render(fakeView(), { sessionId: "ses_1" }) as UiNodeRecord).props).toMatchObject({
      text: "Adaptive · observe",
    })
    expect(modeCalls).toBe(1)
    // Rendering again while the first override read is pending does not duplicate it.
    slot.render(fakeView(), { sessionId: "ses_1" })
    expect(modeCalls).toBe(1)
    if (release === undefined) throw new Error("override read did not start")
    release(ok({ mode: "off" }))
    await flush()
    expect((slot.render(fakeView(), { sessionId: "ses_1" }) as UiNodeRecord).props).toMatchObject({
      text: "Adaptive · off",
      tone: "danger",
    })
    expect(modeCalls).toBe(1)

    reply = () => Promise.resolve(ok({ mode: "active" }))
    f.events.fire({})
    await flush()
    expect(modeCalls).toBe(2)
    expect((slot.render(fakeView(), { sessionId: "ses_1" }) as UiNodeRecord).props).toMatchObject({
      text: "Adaptive · active",
      tone: "success",
    })

    reply = () => Promise.reject(new Error("offline"))
    f.events.fire({})
    await flush()
    expect(modeCalls).toBe(3)
    expect((slot.render(fakeView(), { sessionId: "ses_1" }) as UiNodeRecord).props["text"]).toBe(
      "Adaptive · active",
    )

    let lateRelease: ((response: DesktopResponse) => void) | undefined
    reply = () =>
      new Promise<DesktopResponse>((resolve) => {
        lateRelease = resolve
      })
    f.events.fire({})
    await flush()
    expect(modeCalls).toBe(4)
    disposing.fire()
    if (lateRelease === undefined) throw new Error("late override read did not start")
    lateRelease(ok({ mode: "off" }))
    await flush()
  })

  it("renders the settings page from live RPC state and saves mode changes", async () => {
    let mode: "observe" | "active" = "observe"
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      rpc: rpcHandler(() => snapshot({ mode }), {
        "settings.set": (body) => {
          const input = body as { input?: { mode?: "observe" | "active" } }
          if (input.input?.mode !== undefined) mode = input.input.mode
          return ok({ ok: true, settings: { ...defaultSettings(), mode } })
        },
      }),
    })
    const { registrations } = setup(f)
    await flush()
    const page = pageSpec(registrations)
    let node = page.render(fakeView()) as UiNodeRecord
    let select = findNode(node, (entry) => entry.kind === "select")
    expect(select?.props["value"]).toBe("observe")
    const onChange = select?.props["onChange"] as (event: { value?: string }) => void
    onChange({ value: "bogus" })
    expect(f.requests.filter((request) => request.path.includes("settings.set"))).toHaveLength(0)
    onChange({ value: "active" })
    await flush()
    node = page.render(fakeView()) as UiNodeRecord
    select = findNode(node, (entry) => entry.kind === "select")
    expect(select?.props["value"]).toBe("active")
    expect(
      findNode(node, (entry) => entry.props["key"] === "adaptive-saved")?.props["content"],
    ).toBe("Saved")
  })

  it("opens the shared flow from the settings page controls at the chosen screen", async () => {
    const seen: string[] = []
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      rpc: rpcHandler(() => configuredSnapshot()),
      select: (spec) => {
        seen.push(spec.title)
        return undefined
      },
    })
    const { registrations } = setup(f)
    await flush()
    const page = pageSpec(registrations)
    const node = page.render(fakeView()) as UiNodeRecord
    const press = (key: string): void => {
      const found = walk(node).find((entry) => entry.props["key"] === key)
      const onPress = found?.props["onPress"]
      if (typeof onPress !== "function") throw new Error(`no button ${key}`)
      ;(onPress as () => void)()
    }
    for (const [key, title] of [
      ["adaptive-open-pin-button", "Pin"],
      ["adaptive-open-models-button", "Model sets"],
      ["adaptive-open-mode-button", "Mode"],
      ["adaptive-open-all-button", "Adaptive (observe)"],
    ] as const) {
      seen.length = 0
      press(key)
      await flush()
      expect(seen[0]).toBe(title)
      const dialog = registrations.find((item) => item.kind === "dialog")?.spec as
        { onDismiss?: () => void } | undefined
      dialog?.onDismiss?.()
      await flush()
    }
  })

  it("does not claim a save when the write fails or the page refresh is stale", async () => {
    const f = fakeHost({
      rpc: rpcHandler(() => snapshot({ mode: "observe" }), {
        "settings.set": () => ok({ ok: false, errors: [] }),
      }),
    })
    const { registrations } = setup(f)
    await flush()
    const page = pageSpec(registrations)
    const node = page.render(fakeView()) as UiNodeRecord
    const select = findNode(node, (entry) => entry.kind === "select")
    expect(select?.props["value"]).toBe("observe")
    // Invalid selection never writes.
    const onChange = select?.props["onChange"] as (event: { value?: string }) => void
    onChange({ value: "unknown" })
    expect(f.requests.some((request) => request.path.includes("settings.set"))).toBe(false)

    // A failed update keeps the confirmed value and never shows Saved.
    const f2 = fakeHost({
      rpc: rpcHandler(() => snapshot({ mode: "observe" }), {
        "settings.set": () => ok({ ok: false, errors: ["bad"] }),
      }),
    })
    const second = setup(f2)
    await flush()
    const page2 = pageSpec(second.registrations)
    const node2 = page2.render(fakeView()) as UiNodeRecord
    const onChange2 = findNode(node2, (entry) => entry.kind === "select")?.props[
      "onChange"
    ] as (event: { value?: string }) => void
    onChange2({ value: "active" })
    await flush()
    expect(
      findNode(
        page2.render(fakeView()) as UiNodeRecord,
        (entry) => entry.props["key"] === "adaptive-saved",
      ),
    ).toBeUndefined()
  })

  it("refreshes on adaptive events, connection changes and routed session changes", async () => {
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      rpc: rpcHandler(() => snapshot()),
    })
    setup(f)
    await flush()
    const base = f.requests.length
    f.events.fire({})
    f.connected.fire(true)
    f.setSession({ id: "ses_2", serverId: "local", directory: "/work/other" })
    await flush()
    expect(f.requests.length).toBeGreaterThan(base)
    expect(f.requests.some((request) => request.path.includes("%2Fwork%2Fother"))).toBe(true)
  })

  it("shows a waiting composer pill only for parked sessions and updates it from polling", async () => {
    vi.useFakeTimers()
    let waiting: StatusSnapshot["waiting"] = [
      { sessionID: "ses_1", route: { kind: "set", id: "standard" }, resumeAt: null },
    ]
    let failing = false
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      now: 0,
      rpc: (method, path, body) => {
        if (failing) return fail("gone")
        const name = path.split("?")[0]?.split("/").at(-1) ?? ""
        if (name === "status.get") return ok(snapshot({ waiting }))
        return rpcHandler(() => snapshot())(method, path, body)
      },
    })
    const { registrations } = setup(f)
    await flush()
    const pill = registrations.find((item) => item.kind === "composerPill")?.spec as {
      id: string
      show: (input: {
        sessionId: string
      }) => { label: string; icon?: string; tone?: string; title?: string } | undefined
    }
    expect(pill.id).toBe("waiting")
    expect(pill.show({ sessionId: "elsewhere" })).toBeUndefined()
    expect(pill.show({ sessionId: "ses_1" })).toMatchObject({
      label: "Waiting",
      icon: "status",
      tone: "warning",
    })
    f.setNow(new Date(2026, 10, 7, 18, 41).getTime())
    const resumeAt = new Date(2026, 10, 8, 18, 42).getTime()
    waiting = [{ sessionID: "ses_1", route: { kind: "set", id: "standard" }, resumeAt }]
    await vi.advanceTimersByTimeAsync(10_000)
    await flush()
    expect(pill.show({ sessionId: "ses_1" })?.label).toMatch(/^Waiting · resumes /)
    failing = true
    await vi.advanceTimersByTimeAsync(10_000)
    await flush()
    // A failed poll keeps the last known wait.
    expect(pill.show({ sessionId: "ses_1" })?.label).toMatch(/^Waiting · resumes /)
    failing = false
    waiting = []
    await vi.advanceTimersByTimeAsync(10_000)
    await flush()
    expect(pill.show({ sessionId: "ses_1" })).toBeUndefined()
  })

  it("runs the /adaptive command through the shared dialog flow and closes its table screen", async () => {
    let doctorPicked = false
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      rpc: rpcHandler(() => snapshot()),
      select: (spec) => {
        if (spec.title === "Adaptive (observe)" && !doctorPicked) {
          return spec.options.find((option) => option.label === "Diagnostics")?.value
        }
        if (spec.title === "Diagnostics" && !doctorPicked) {
          doctorPicked = true
          return spec.options.find((option) => option.label === "Doctor")?.value
        }
        return undefined
      },
    })
    const { registrations, dialogState } = setup(f)
    await flush()
    const command = registrations.find((item) => item.kind === "command")?.spec as {
      run: () => Promise<void>
    }
    const dialogSpec = registrations.find((item) => item.kind === "dialog")?.spec as {
      render: (view: ViewLike, props: { readonly data?: unknown }) => unknown
      onDismiss?: () => void
    }
    expect(dialogSpec.render(fakeView(), { data: undefined })).toBeNull()
    const opened = command.run()
    await flush()
    expect(dialogState.open).toBe(true)
    expect(f.dialogOpened.at(-1)?.id).toBe("flow")
    const rendered = dialogSpec.render(fakeView(), {
      data: f.dialogOpened.at(-1)?.data,
    }) as UiNodeRecord
    expect(findNode(rendered, (entry) => entry.kind === "dialogHeader")?.props["title"]).toBe(
      "Adaptive doctor",
    )
    const back = findNode(
      rendered,
      (entry) => entry.kind === "button" && entry.props["key"] === "adaptive-flow-back",
    )
    const cancel = findNode(
      rendered,
      (entry) => entry.kind === "button" && entry.props["key"] === "adaptive-flow-cancel",
    )
    expect(typeof back?.props["onPress"]).toBe("function")
    expect(typeof cancel?.props["onPress"]).toBe("function")
    f.pressFlowButton("Back")
    await opened
    expect(f.closeCalls).toBeGreaterThan(0)
  })

  it("cleans up polling and closes the flow on dispose", async () => {
    vi.useFakeTimers()
    let doctorPicked = false
    const f = fakeHost({
      rpc: rpcHandler(() => snapshot()),
      select: (spec) => {
        if (spec.title === "Adaptive (observe)" && !doctorPicked) {
          return spec.options.find((option) => option.label === "Diagnostics")?.value
        }
        if (spec.title === "Diagnostics" && !doctorPicked) {
          doctorPicked = true
          return spec.options.find((option) => option.label === "Doctor")?.value
        }
        return undefined
      },
    })
    const { registrations, disposing, dialogState } = setup(f)
    await flush()
    const command = registrations.find((item) => item.kind === "command")?.spec as {
      run: () => Promise<void>
    }
    const running = command.run()
    await flush()
    expect(dialogState.open).toBe(true)
    disposing.fire()
    await running
    const reads = f.requests.length
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    expect(f.requests.length).toBe(reads)
  })

  it("ignores late page, mode and waiting responses after dispose and latest-read ordering", async () => {
    vi.useFakeTimers()
    const pending: {
      path: string
      resolve: (response: DesktopResponse) => void
    }[] = []
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      rpc: (_method, path) => {
        if (
          path.includes("status.get") ||
          path.includes("receipts.list") ||
          path.includes("settings.set")
        ) {
          return new Promise<DesktopResponse>((resolve) => {
            pending.push({ path, resolve })
          })
        }
        return rpcHandler(() => snapshot())(_method, path)
      },
    })
    const { disposing } = setup(f)
    await flush()
    expect(pending.length).toBeGreaterThanOrEqual(2)
    // Dispose while the initial reads are still in flight: their late answers
    // must neither fire the signal nor change state.
    disposing.fire()
    for (const entry of pending.splice(0)) entry.resolve(ok(snapshot()))
    await flush()

    // A second setup drives overlapping waiting reads: only the latest lands.
    vi.useRealTimers()
    const pending2: { resolve: (response: DesktopResponse) => void }[] = []
    const f2 = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      rpc: (_method, path) => {
        if (path.includes("status.get")) {
          return new Promise<DesktopResponse>((resolve) => {
            pending2.push({ resolve })
          })
        }
        if (path.includes("receipts.list")) return ok([])
        return rpcHandler(() => snapshot())(_method, path)
      },
    })
    const second = setup(f2)
    await flush()
    // initial refreshPage and refreshWaiting each issued a status read
    expect(pending2.length).toBeGreaterThanOrEqual(2)
    // Fire another refreshAll while both are pending.
    f2.events.fire({})
    await flush()
    const count = pending2.length
    for (let index = 0; index < count; index += 1) {
      const entry = pending2[index]
      entry?.resolve(
        ok(
          snapshot({
            waiting: [{ sessionID: "ses_1", route: { kind: "set", id: "standard" }, resumeAt: 1 }],
          }),
        ),
      )
    }
    pending2.splice(0)
    await flush()
    const pill = second.registrations.find((item) => item.kind === "composerPill")?.spec as {
      show: (input: { sessionId: string }) => unknown
    }
    expect(pill.show({ sessionId: "ses_1" })).toBeDefined()
  })

  it("starts with the disconnected settings row when the first status read fails", async () => {
    const f = fakeHost({
      rpc: rpcHandler(() => snapshot(), { "status.get": () => fail("status down") }),
    })
    const { registrations } = setup(f)
    await flush()
    const node = pageSpec(registrations).render(fakeView()) as UiNodeRecord
    const row = findNode(node, (entry) => entry.kind === "settingsRow")
    expect(row?.control?.props["text"]).toBe("disconnected")
  })

  it("keeps an empty receipt preview when the receipts read fails", async () => {
    const f = fakeHost({
      rpc: rpcHandler(() => snapshot(), { "receipts.list": () => fail("receipts down") }),
    })
    const { registrations } = setup(f)
    await flush()
    const page = pageSpec(registrations)
    const node = page.render(fakeView()) as UiNodeRecord
    expect(
      findNode(node, (entry) => entry.props["key"] === "adaptive-receipt-empty")?.props["title"],
    ).toBe("No decisions recorded yet.")
  })

  it("ignores a mode save that completes after dispose", async () => {
    let release: ((response: DesktopResponse) => void) | undefined
    const f = fakeHost({
      rpc: (_method, path) => {
        if (path.includes("settings.set")) {
          return new Promise<DesktopResponse>((resolve) => {
            release = resolve
          })
        }
        return rpcHandler(() => snapshot())(_method, path)
      },
    })
    const { registrations, disposing } = setup(f)
    await flush()
    const page = pageSpec(registrations)
    const node = page.render(fakeView()) as UiNodeRecord
    const onChange = findNode(node, (entry) => entry.kind === "select")?.props[
      "onChange"
    ] as (event: { value?: string }) => void
    onChange({ value: "active" })
    await flush()
    if (release === undefined) throw new Error("settings.set was not called")
    disposing.fire()
    release(ok({ ok: true, settings: { ...defaultSettings(), mode: "active" } }))
    await flush()
    expect(f.requests.filter((request) => request.path.includes("settings.set"))).toHaveLength(1)
  })

  it("does not crash the window when registration fails (fail-open)", () => {
    const f = fakeHost()
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const fake = fakeContext({
        Sessions: f.host.sessions,
        Servers: f.host.servers,
        Models: f.host.models,
        Dialog: f.host.dialog,
        Toast: f.host.toast,
        Server: f.host.server,
        System: f.host.system,
      })
      Object.defineProperty(fake.context, "CreateSignal", {
        value: () => {
          throw new Error("no signal")
        },
      })
      let setupWindow: ((context: WindowContextLike) => void) | undefined
      const plugin: PluginLibraryLike = {
        defineWindow: (setup) => {
          setupWindow = setup
          return {}
        },
      }
      defineAdaptivePlugin(plugin, fakeUi().ui)
      expect(() => setupWindow?.(fake.context)).not.toThrow()
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
  it("writes settings from the flow and runs background refresh hooks", async () => {
    let wrote = false
    let doctorCalls = 0
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      models: [{ providerId: "prov", modelId: "a", name: "Model A" }],
      rpc: rpcHandler(() => configuredSnapshot(), {
        "settings.set": () => {
          wrote = true
          return ok({ ok: true, settings: { ...defaultSettings(), inviteDismissed: true } })
        },
        "doctor.run": () => {
          doctorCalls += 1
          return ok([])
        },
      }),
      select: (spec) => {
        if (spec.title === "Mode") {
          return spec.options.find((option) => option.label === "Global")?.value
        }
        if (spec.title !== "Global mode") return undefined
        return spec.options.find((option) => option.label === "off")?.value
      },
    })
    const { registrations } = setup(f)
    await flush()
    const node = pageSpec(registrations).render(fakeView()) as UiNodeRecord
    const button = findNode(node, (entry) => entry.props["key"] === "adaptive-open-mode-button")
    const onPress = button?.props["onPress"]
    if (typeof onPress === "function") (onPress as () => void)()
    await flush()
    expect(wrote).toBe(true)
    expect(doctorCalls).toBeGreaterThan(0)
  })

  it("uses the host model catalog when adding a model and skips cached pin reads", async () => {
    let pinGets = 0
    const answers: Record<string, string> = {
      "Model sets": "Standard",
      "Set: Standard": "Models",
      "Models: Standard": "Add model…",
    }
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      models: [],
      rpc: rpcHandler(() => configuredSnapshot(), {
        "session-pin.get": () => {
          pinGets += 1
          return ok({ pin: { kind: "set", setId: "standard" } })
        },
      }),
      select: (spec) => {
        const prefix = answers[spec.title]
        if (prefix === undefined || prefix === "") return undefined
        const option = spec.options.find((candidate) => candidate.label.startsWith(prefix))
        if (option === undefined) return undefined
        answers[spec.title] = ""
        return option.value
      },
    })
    const { registrations } = setup(f)
    await flush()
    const node = pageSpec(registrations).render(fakeView()) as UiNodeRecord
    const button = findNode(node, (entry) => entry.props["key"] === "adaptive-open-models-button")
    const onPress = button?.props["onPress"]
    if (typeof onPress === "function") (onPress as () => void)()
    await flush()
    const slot = registrations.find((item) => item.kind === "slot")?.spec as
      { render: (view: ViewLike, props: { readonly sessionId?: string }) => unknown } | undefined
    slot?.render(fakeView(), { sessionId: "ses_1" })
    await flush()
    slot?.render(fakeView(), { sessionId: "ses_1" })
    await flush()
    expect(pinGets).toBe(1)
  })

  it("prefetches a session override and pin once and skips settings when status fails", async () => {
    let modeReads = 0
    let pinReads = 0
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      rpc: rpcHandler(() => configuredSnapshot(), {
        "session-mode.get": () => {
          modeReads += 1
          return ok({ mode: "active" })
        },
        "session-pin.get": () => {
          pinReads += 1
          return ok({ pin: { kind: "set", setId: "standard" } })
        },
      }),
    })
    const { registrations } = setup(f)
    await flush()
    const command = registrations.find((item) => item.kind === "command")?.spec as
      { run: () => Promise<void> } | undefined
    await command?.run()
    await flush()
    await command?.run()
    await flush()
    expect(modeReads).toBe(1)
    expect(pinReads).toBe(1)

    const broken = fakeHost({
      rpc: rpcHandler(() => configuredSnapshot(), {
        "status.get": () => fail("status down"),
      }),
    })
    setup(broken)
    await flush()
    expect(broken.requests.some((request) => request.path.includes("settings.get"))).toBe(false)

    const unreadable = fakeHost({
      rpc: rpcHandler(() => configuredSnapshot(), {
        "settings.get": () => fail("settings down"),
      }),
    })
    setup(unreadable)
    await flush()
    expect(unreadable.requests.some((request) => request.path.includes("settings.get"))).toBe(true)
  })
})

describe("desktop gui cache", () => {
  const flushMicrotasks = async (): Promise<void> => {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
  }

  function rpcStub(responders: ((method: string, input: unknown) => Promise<unknown>)[]): {
    calls: { method: string; input: unknown }[]
    rpc: { call: <T>(method: string, input?: unknown) => Promise<T> }
  } {
    const calls: { method: string; input: unknown }[] = []
    return {
      calls,
      rpc: {
        call: <T>(method: string, input?: unknown): Promise<T> => {
          calls.push({ method, input })
          const responder = responders.shift()
          return (
            responder === undefined ? Promise.resolve(undefined) : responder(method, input)
          ) as Promise<T>
        },
      },
    }
  }

  it("serves cached settings, optimistic patches, session state and model fallback", async () => {
    const defaultSettingsValue = defaultSettings()
    const base = {
      ...defaultSettingsValue,
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "Default",
          models: [FAKE],
          agentSelectable: true,
        },
      ],
      defaultSetId: "standard",
    } as typeof defaultSettingsValue
    const initialSnapshot: StatusSnapshot = snapshot({
      defaultSetId: "standard",
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "Default",
          exists: true,
          isDefault: true,
          agentSelectable: true,
          resources: [
            {
              ref: FAKE,
              health: "healthy",
              breaker: "closed",
              windowed: false,
              windowUntil: null,
              usedPercent: null,
              resetAt: null,
            },
          ],
        },
      ],
    })
    const writes: string[] = []
    const done: number[] = []
    const { rpc } = rpcStub([() => Promise.resolve()])
    const state = {
      settings: base,
      snapshot: initialSnapshot,
      receipts: [] as Receipt[],
      models: [] as { providerID: string; modelID: string; name: string; variants: string[] }[],
      doctor: [],
      overrides: new Map<string, "off" | "observe" | "active" | null>(),
      pins: new Map<
        string,
        { kind: "off" } | { kind: "model"; model: typeof FAKE } | { kind: "set"; setId: string }
      >(),
    }
    const cache = createGuiCache({
      rpc: rpc,
      directory: () => "/work",
      state: state,
      isDisposed: () => false,
      onWriteDone: () => done.push(1),
    })
    await expect(cache.api.settings()).resolves.toBe(base)
    await expect(cache.api.status()).resolves.toBe(initialSnapshot)
    await expect(cache.api.receipts()).resolves.toEqual([])
    await expect(cache.api.sessionMode("ses_1")).resolves.toBeNull()
    await expect(cache.api.sessionPin("ses_1")).resolves.toEqual({ kind: "off" })

    const invalid = await cache.api.setSettings({ defaultSetId: "missing" })
    expect(invalid).toMatchObject({ ok: false })
    const patched = await cache.api.setSettings({
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "Default",
          models: [FAKE, { providerID: "prov", id: "b" }],
          agentSelectable: true,
        },
      ],
    })
    expect(patched).toMatchObject({ ok: true })
    await flushMicrotasks()
    expect(done).toHaveLength(1)
    expect(
      cacheModels(state as never, [
        { providerID: "fallback", modelID: "m", name: "Fallback", variants: [] },
      ]),
    ).toEqual([{ providerID: "fallback", modelID: "m", name: "Fallback", variants: [] }])
    state.models = [{ providerID: "prov", modelID: "a", name: "A", variants: [] }]
    expect(cacheModels(state as never, [])).toEqual(state.models)

    const modeSet = await cache.api.setSessionMode("ses_1", "active")
    expect(modeSet).toEqual({ ok: true })
    await expect(cache.api.sessionMode("ses_1")).resolves.toBe("active")
    await cache.api.setSessionMode("ses_1", null)
    await expect(cache.api.sessionMode("ses_1")).resolves.toBeNull()
    await cache.api.setSessionPin("ses_1", { kind: "set", setId: "standard" })
    await expect(cache.api.sessionPin("ses_1")).resolves.toEqual({ kind: "set", setId: "standard" })
    await cache.api.setSessionPin("ses_1", { kind: "off" })
    await expect(cache.api.sessionPin("ses_1")).resolves.toEqual({ kind: "off" })
    await flushMicrotasks()
    expect(done.length).toBeGreaterThanOrEqual(2)

    // No snapshot yet: status falls back to an empty snapshot reconciled from settings.
    const fallbackState = { ...state, settings: base, snapshot: undefined }
    const cacheFallback = createGuiCache({
      rpc: rpcStub([() => Promise.reject(new Error("write failed"))]).rpc,
      directory: () => undefined,
      state: fallbackState,
      isDisposed: () => false,
      onWriteDone: () => undefined,
    })
    const fallback = await cacheFallback.api.status()
    expect(fallback.sets[0]?.resources[0]?.ref).toEqual(FAKE)
    await cacheFallback.api.setSettings({ mode: "observe" })
    await flushMicrotasks()
    writes.push("done")
  })

  it("covers doctor, parked actions and session-pin refresh branches", async () => {
    const parkedSnapshot = snapshot({
      waiting: [{ sessionID: "ses_wait", route: { kind: "set", id: "standard" }, resumeAt: null }],
      held: [{ sessionID: "ses_held", route: { kind: "set", id: "standard" } }],
    })
    let disposed = false
    const calls: { method: string; input: unknown }[] = []
    const responders: (() => Promise<unknown>)[] = []
    const rpc = {
      call: <T>(method: string, input?: unknown): Promise<T> => {
        calls.push({ method, input })
        const responder = responders.shift() ?? (() => Promise.resolve(undefined))
        return responder() as Promise<T>
      },
    }
    const state = {
      settings: defaultSettings(),
      snapshot: parkedSnapshot,
      receipts: [] as Receipt[],
      models: [],
      doctor: [{ id: "check", status: "ok", detail: "fine" }],
      overrides: new Map(),
      pins: new Map(),
    }
    const done: number[] = []
    const cache = createGuiCache({
      rpc: rpc,
      directory: () => undefined,
      state: state as never,
      isDisposed: () => disposed,
      onWriteDone: () => done.push(1),
    })
    await expect(cache.actions.doctor?.()).resolves.toEqual([
      { id: "check", status: "ok", detail: "fine" },
    ])
    await cache.actions.resetHealth?.(FAKE)
    await expect(cache.actions.resume?.("ses_wait")).resolves.toBe("resumed")
    await expect(cache.actions.resume?.("ses_held")).resolves.toBe("resumed")
    await expect(cache.actions.resume?.("ses_none")).resolves.toBe("not-parked")
    await expect(cache.actions.cancel?.("ses_wait")).resolves.toBe("cancelled")
    await expect(cache.actions.cancel?.("ses_held")).resolves.toBe("cancelled")
    await expect(cache.actions.cancel?.("ses_none")).resolves.toBe("not-parked")
    await flushMicrotasks()
    expect(calls.map((entry) => entry.method)).toEqual(
      expect.arrayContaining(["doctor.run", "health.reset", "parked.resume", "parked.cancel"]),
    )
    expect(done.length).toBeGreaterThan(0)

    // Doctor: rejection is swallowed; disposed ignores late success.
    responders.push(() => Promise.reject(new Error("doctor down")))
    cache.refreshDoctor()
    await flushMicrotasks()
    disposed = true
    responders.push(() => Promise.resolve([{ id: "late", status: "ok", detail: "x" }]))
    cache.refreshDoctor()
    await flushMicrotasks()
    disposed = false

    // Session pin refresh: off deletes, set stores, missing/disposed/rejection ignored.
    state.pins.set("ses_1", { kind: "set", setId: "standard" })
    responders.push(() => Promise.resolve({ pin: { kind: "off" } }))
    cache.refreshSessionPin("ses_1")
    await flushMicrotasks()
    expect(state.pins.has("ses_1")).toBe(false)
    responders.push(() => Promise.resolve({ pin: { kind: "model", model: FAKE } }))
    cache.refreshSessionPin("ses_1")
    await flushMicrotasks()
    expect(state.pins.get("ses_1")).toEqual({ kind: "model", model: FAKE })
    responders.push(() => Promise.resolve({}))
    cache.refreshSessionPin("ses_1")
    await flushMicrotasks()
    disposed = true
    responders.push(() => Promise.resolve({ pin: { kind: "off" } }))
    cache.refreshSessionPin("ses_1")
    await flushMicrotasks()
    disposed = false
    responders.push(() => Promise.reject(new Error("pin down")))
    cache.refreshSessionPin("ses_1")
    await flushMicrotasks()

    // Empty snapshot means no parked work.
    const emptyCache = createGuiCache({
      rpc: rpc,
      directory: () => undefined,
      state: { ...state, snapshot: undefined } as never,
      isDisposed: () => false,
      onWriteDone: () => undefined,
    })
    await expect(emptyCache.actions.resume?.("ses_wait")).resolves.toBe("not-parked")
    await expect(emptyCache.actions.cancel?.("ses_wait")).resolves.toBe("not-parked")
  })
})
