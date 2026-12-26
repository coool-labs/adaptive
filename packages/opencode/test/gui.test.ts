// @vitest-environment node
// covers: ["ADP-024", "ADP-031", "ADP-034", "ADP-036"]
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  defineAdaptivePlugin,
  renderFooterChip,
  renderSettingsPage,
} from "../src/ui/gui/desktop.js"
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
    pin: null,
    tiers: { quick: [], standard: [], advanced: [] },
    sets: [],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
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
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve()
}

function configuredSnapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return snapshot({
    tiers: {
      quick: [],
      standard: [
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
      advanced: [],
    },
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
      pin: FAKE,
      tiers: {
        quick: [],
        standard: [
          {
            ref: FAKE,
            health: "rate_limited",
            breaker: "open",
            windowed: true,
            windowUntil: null,
            usedPercent: 80,
            resetAt: null,
          },
        ],
        advanced: [],
      },
      parked: 2,
      receipts: 7,
    })
    const receipts = Array.from({ length: 7 }, (_, index) => receipt(index + 1))
    const node = renderSettingsPage(ui, {
      snapshot: status,
      receipts,
      saved: true,
      onModeChange: (mode) => changed.push(mode),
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
    expect(
      rows.find((entry) => entry.props["title"] === "Tier standard")?.props["description"],
    ).toContain("rate_limited")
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
    }) as UiNodeRecord
    const nodes = walk(node)
    expect(
      nodes.find((entry) => entry.props["key"] === "adaptive-receipt-empty")?.props["title"],
    ).toBe("No decisions recorded yet.")
    expect(nodes.some((entry) => entry.props["key"] === "adaptive-saved")).toBe(false)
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
      sets: [
        {
          id: "opus",
          label: "Opus only",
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
          exists: true,
        },
      ],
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
      waiting: [{ sessionID: "ses_1", route: { kind: "tier", tier: "standard" }, resumeAt }],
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
      { sessionID: "ses_1", route: { kind: "tier", tier: "standard" }, resumeAt: null },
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
    waiting = [{ sessionID: "ses_1", route: { kind: "tier", tier: "standard" }, resumeAt }]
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
            waiting: [
              { sessionID: "ses_1", route: { kind: "tier", tier: "standard" }, resumeAt: 1 },
            ],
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
})
