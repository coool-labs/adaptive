// covers: ["ADP-033", "ADP-034", "ADP-066", "ADP-067", "ADP-069", "ADP-070"]
import { describe, expect, it } from "vitest"

import {
  fetchModelSummaries,
  guardedView,
  guiView,
  modelSummaries,
  openAdaptive,
  ownSession,
  rpcDirectory,
} from "../../../src/ui/gui/flow.js"
import { hostServices } from "../../../src/ui/gui/host.js"
import { createFlowDialog, FLOW_CANCELLED } from "../../../src/ui/gui/flow-dialog.js"
import type { AdaptiveApi, AdaptiveView } from "@coool/adaptive-core/flow/controller"
import { defaultSettings } from "@coool/adaptive-core/state/settings/index"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import {
  fakeContext,
  fakeFlow,
  fakeHost,
  fakeUi,
  fail,
  ok,
  voidOk,
  walk,
  type FakeHost,
  type SelectSpecLike,
  type UiNodeRecord,
} from "./fakes.js"
import type { DesktopResponse } from "../../../src/ui/gui/rpc.js"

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

function starterStatus(): StatusSnapshot {
  const settings = defaultSettings()
  return snapshot({
    defaultSetId: settings.defaultSetId,
    sets: settings.sets.map((set) =>
      setStatus(set.id, set.label, [], {
        description: set.description,
        isDefault: settings.defaultSetId === set.id,
        agentSelectable: set.agentSelectable,
      }),
    ),
  })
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

function pick(spec: SelectSpecLike, label: string): string | undefined {
  return spec.options.find((option) => option.label === label)?.value
}

describe("host resolution", () => {
  it("extracts the used services from the window context", () => {
    const f = fakeHost()
    const services = {
      Sessions: f.host.sessions,
      Servers: f.host.servers,
      Models: f.host.models,
      Dialog: f.host.dialog,
      Toast: f.host.toast,
      Server: f.host.server,
      System: f.host.system,
    }
    const { context } = fakeContext(services)
    const host = hostServices(context)
    expect(host.sessions).toBe(f.host.sessions)
    expect(host.servers).toBe(f.host.servers)
    expect(host.models).toBe(f.host.models)
    expect(host.dialog).toBe(f.host.dialog)
    expect(host.toast).toBe(f.host.toast)
    expect(host.server).toBe(f.host.server)
    expect(host.system).toBe(f.host.system)
  })

  it("owns a routed session only when the active server matches", () => {
    const own = fakeHost({
      session: { id: "s1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
    })
    expect(ownSession(own.host)?.id).toBe("s1")
    expect(rpcDirectory(own.host)).toBe("/work/app")

    const foreign = fakeHost({
      session: { id: "s2", serverId: "other", directory: "/tmp" },
      currentServer: "local",
    })
    expect(ownSession(foreign.host)).toBeUndefined()
    expect(rpcDirectory(foreign.host)).toBeUndefined()

    const noServer = fakeHost({ session: { id: "s3", directory: "/tmp" } })
    expect(ownSession(noServer.host)?.id).toBe("s3")

    const blankServer = fakeHost({
      session: { id: "s4", serverId: "local", directory: "/tmp" },
      currentServer: "",
    })
    expect(ownSession(blankServer.host)?.id).toBe("s4")

    const empty = fakeHost({ session: null })
    expect(ownSession(empty.host)).toBeUndefined()
    expect(ownSession(fakeHost().host)).toBeUndefined()
  })

  it("maps the Desktop model catalog onto the shared model summaries", () => {
    const f = fakeHost({
      models: [{ providerId: "prov", modelId: "a", name: "Model A" }],
    })
    expect(modelSummaries(f.host)).toEqual([
      { providerID: "prov", modelID: "a", name: "Model A", variants: [] },
    ])
  })
})

describe("guiView", () => {
  it("encodes option values and forwards placeholder and descriptions", async () => {
    const answers: (string | null | undefined)[] = []
    const f = fakeHost({ select: () => answers.shift() })
    const { flow } = fakeFlow(f)
    const view = guiView(f.host, flow)
    const choose = async (placeholder?: string) =>
      view.select({
        title: "Pick",
        ...(placeholder === undefined ? {} : { placeholder }),
        options: [
          { title: "A", value: "a" },
          { title: "B", value: "b", description: "second" },
        ],
      })
    answers.push("pick:1")
    await expect(choose("Search")).resolves.toBe("b")
    answers.push("pick:0")
    await expect(choose()).resolves.toBe("a")
    answers.push(null)
    await expect(choose()).resolves.toBeUndefined()
    answers.push(undefined)
    await expect(choose()).resolves.toBeUndefined()
    answers.push("pick:99")
    await expect(choose()).resolves.toBeUndefined()
    expect(f.selectSpecs[0]).toEqual({
      title: "Pick",
      placeholder: "Search",
      options: [
        { value: "pick:0", label: "A" },
        { value: "pick:1", label: "B", description: "second" },
      ],
    })
    expect(f.selectSpecs[1]).not.toHaveProperty("placeholder")
  })

  it("reports a paged select as a pick, an action, a dismissal, or an unknown choice", async () => {
    const answers: (string | null | undefined)[] = []
    const f = fakeHost({ select: () => answers.shift() })
    const { flow } = fakeFlow(f)
    const view = guiView(f.host, flow)
    const spec = {
      title: "Receipts",
      options: [
        { title: "one", value: 7 },
        { title: "two", value: 8 },
      ],
      actions: [{ title: "Next page", value: "next", bind: "ctrl+f" }],
    }
    answers.push("pick:1")
    await expect(view.selectPaged(spec)).resolves.toEqual({ picked: 8, action: undefined })
    answers.push("action:0")
    await expect(view.selectPaged(spec)).resolves.toEqual({ picked: undefined, action: "next" })
    answers.push(null)
    await expect(view.selectPaged(spec)).resolves.toEqual({ picked: undefined, action: undefined })
    answers.push(undefined)
    await expect(view.selectPaged(spec)).resolves.toEqual({ picked: undefined, action: undefined })
    answers.push("pick:99")
    await expect(view.selectPaged(spec)).resolves.toEqual({ picked: undefined, action: undefined })
    expect(f.selectSpecs[0]?.options.map((option) => option.label)).toEqual([
      "one",
      "two",
      "Next page",
    ])
  })

  it("maps confirm, alert, toast and table onto the host", async () => {
    const f = fakeHost({
      confirm: () => true,
      alert: () => undefined,
    })
    const { ui } = fakeUi()
    const { flow } = fakeFlow(f, ui)
    const view = guiView(f.host, flow)
    await expect(view.confirm({ title: "Remove?", message: "Gone for good" })).resolves.toBe(true)
    await view.alert({ title: "Oops", message: "details" })
    view.toast("saved", "success")
    view.toast("broke", "error")
    expect(f.confirmSpecs).toEqual([{ title: "Remove?", body: "Gone for good" }])
    expect(f.alertSpecs).toEqual([{ title: "Oops", body: "details" }])
    expect(f.toasts).toEqual([
      { title: "saved", variant: "success" },
      { title: "broke", variant: "error" },
    ])
    const shown = view.table({ title: "Status", lines: ["A  B"] })
    const tableNode = f.flowNode() as UiNodeRecord
    const tableNodes = walk(tableNode)
    expect(tableNodes.find((entry) => entry.kind === "dialogHeader")?.props["title"]).toBe("Status")
    expect(
      tableNodes.find((entry) => entry.props["key"] === "adaptive-flow-table-text")?.props[
        "content"
      ],
    ).toBe("A  B")
    f.pressFlowButton("Back")
    await shown
  })
})

describe("guiView input", () => {
  /**
   * A flow dialog the test drives itself: `fakeFlow` scripts every field screen
   * as a select, so the input screen is inspected through `render()` here.
   */
  function dialog(f: FakeHost): {
    readonly flow: ReturnType<typeof createFlowDialog>
    readonly text: () => string
    readonly type: (next: string) => void
  } {
    let text = ""
    const editor = {
      Text: () => text,
      SetText: (next: string) => {
        text = next
      },
      Focus: () => undefined,
      Changed: { Connect: () => ({ Disconnect: () => undefined }) },
    }
    let version = 0
    const signal = {
      Fire: () => {
        version += 1
      },
      Version: () => version,
    }
    return {
      flow: createFlowDialog(f.host, fakeUi().ui, editor, signal),
      text: () => text,
      type: (next) => {
        text = next
      },
    }
  }

  function pressKey(flow: ReturnType<typeof createFlowDialog>, key: string): void {
    const rendered = flow.render()
    if (rendered === null) throw new Error("no flow screen")
    const button = walk(rendered as UiNodeRecord).find(
      (entry) => entry.kind === "button" && entry.props["key"] === key,
    )
    const onPress = button?.props["onPress"]
    if (typeof onPress !== "function") throw new Error(`no button ${key}`)
    ;(onPress as () => void)()
  }

  it("renders a text field with the current value and resolves the typed text on Save", async () => {
    const f = fakeHost()
    const { flow, text, type } = dialog(f)
    const view = guiView(f.host, flow)
    const answer = view.input({
      title: "Rename set",
      placeholder: "Set name",
      value: "Opus only",
    })
    const rendered = flow.render()
    if (rendered === null) throw new Error("no flow screen")
    const nodes = walk(rendered as UiNodeRecord)
    const field = nodes.find((entry) => entry.props["key"] === "adaptive-flow-input")
    expect(field?.kind).toBe("field")
    expect(field?.props["placeholder"]).toBe("Set name")
    // The prefilled value is handed to the editor the field renders through.
    expect(text()).toBe("Opus only")
    type("Opus only v2")
    pressKey(flow, "adaptive-flow-submit")
    await expect(answer).resolves.toBe("Opus only v2")
  })

  it("resolves undefined when the input screen is backed out of or dismissed", async () => {
    const f = fakeHost()
    const { flow } = dialog(f)
    const backed = flow.input({ title: "Rename set", placeholder: "Set name" })
    pressKey(flow, "adaptive-flow-back")
    await expect(backed).resolves.toBeUndefined()

    const dismissed = flow.input({ title: "Rename set", placeholder: "Set name" })
    flow.dismiss()
    await expect(dismissed).resolves.toBeUndefined()
  })
})

describe("fetchModelSummaries", () => {
  const payload = {
    data: [
      null,
      { providerID: "missing-fields" },
      {
        providerID: "prov",
        modelID: "a",
        name: "Model A",
        variants: [null, { id: 5 }, { id: "high" }],
      },
      { providerID: "prov", modelID: "b", name: "Model B" },
    ],
  }

  it("reads the server catalog with variants and skips malformed entries", async () => {
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      rpc: (method, path) => {
        expect(method).toBe("GET")
        expect(path).toBe("/api/model?location%5Bdirectory%5D=%2Fwork%2Fapp")
        return { ok: true, status: 200, json: payload }
      },
    })
    await expect(fetchModelSummaries(f.host)).resolves.toEqual([
      { providerID: "prov", modelID: "a", name: "Model A", variants: ["high"] },
      { providerID: "prov", modelID: "b", name: "Model B", variants: [] },
    ])
  })

  it("falls back to the host catalog when the read fails, is non-2xx, or malformed", async () => {
    const models = [{ providerId: "host", modelId: "m", name: "Host Model" }]
    const fallback = [{ providerID: "host", modelID: "m", name: "Host Model", variants: [] }]

    const rejected = fakeHost({
      models,
      rpc: () => {
        throw new Error("offline")
      },
    })
    await expect(fetchModelSummaries(rejected.host)).resolves.toEqual(fallback)
    expect(rejected.requests[0]?.path).toBe("/api/model")

    const notOk = fakeHost({
      models,
      rpc: () => fail("model catalog down"),
    })
    await expect(fetchModelSummaries(notOk.host)).resolves.toEqual(fallback)

    const malformed = fakeHost({
      models,
      rpc: () => ({ ok: true, status: 200, json: { data: null } }),
    })
    await expect(fetchModelSummaries(malformed.host)).resolves.toEqual(fallback)
  })
})

describe("openAdaptive", () => {
  function rpcHandler(
    status: StatusSnapshot = snapshot(),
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
          return ok({ ok: true, settings: { ...defaultSettings(), inviteDismissed: true } })
        case "status.get":
          return ok(status)
        case "receipts.list":
          return ok([])
        case "models.list":
          return ok([{ providerID: "prov", modelID: "a", name: "Model A", variants: [] }])
        case "session-mode.get":
          return ok({ mode: null })
        case "session-mode.set":
          return ok({ ok: true })
        case "session-pin.get":
          return ok({ pin: { kind: "off" } })
        case "session-pin.set":
          return ok({ ok: true })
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

  function scriptedHost(
    answers: Record<string, string[] | ((spec: SelectSpecLike) => string | undefined)>,
    options: Parameters<typeof fakeHost>[0] = {},
  ): FakeHost {
    const queues = new Map<string, string[]>()
    for (const [key, value] of Object.entries(answers)) {
      if (Array.isArray(value)) queues.set(key, [...value])
    }
    return fakeHost({
      ...options,
      rpc: options.rpc ?? rpcHandler(),
      select: (spec) => {
        const scripted = answers[spec.title]
        if (typeof scripted === "function") return scripted(spec)
        const queue = queues.get(spec.title)
        const label = queue?.shift()
        return label === undefined ? undefined : pick(spec, label)
      },
    })
  }

  it("runs the shared flow with real model choices and a session location", async () => {
    const order: string[] = []
    const script: (readonly [string, string | undefined])[] = [
      ["Adaptive (observe)", "Model sets"],
      ["Model sets", "Standard · Default · Agent can choose · No models"],
      ["Set: Standard", "Models (0)"],
      ["Models: Standard", "Add model…"],
      ["Add model", "prov/a"],
      ["Models: Standard", undefined],
      ["Set: Standard", undefined],
      ["Model sets", undefined],
      ["Adaptive (observe)", undefined],
    ]
    let step = 0
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      models: [{ providerId: "prov", modelId: "a", name: "Model A" }],
      rpc: rpcHandler(starterStatus()),
      select: (spec) => {
        order.push(spec.title)
        const expected = script[step]
        step += 1
        if (expected === undefined) throw new Error(`unexpected dialog: ${spec.title}`)
        expect(spec.title).toBe(expected[0])
        if (expected[1] === undefined) return undefined
        if (spec.title === "Add model") {
          expect(spec.placeholder).toBe("Search provider / model / name")
          expect(spec.options.map((option) => option.label)).toEqual(["prov/a"])
        }
        return pick(spec, expected[1])
      },
    })
    const { ui } = fakeUi()
    const { flow } = fakeFlow(f, ui)
    await openAdaptive(f.host, flow)
    expect(order).toEqual(script.map(([title]) => title))
    const rpc = (method: string): string =>
      `/api/rpc/coool.adaptive/${method}?location%5Bdirectory%5D=%2Fwork%2Fapp`
    expect(f.requests.map((request) => request.path)).toEqual([
      "/api/model?location%5Bdirectory%5D=%2Fwork%2Fapp",
      rpc("settings.get"),
      rpc("session-mode.get"),
      rpc("settings.get"),
      rpc("status.get"),
      rpc("session-mode.get"),
      rpc("session-pin.get"),
      rpc("settings.get"),
      rpc("status.get"),
      rpc("session-pin.get"),
      rpc("settings.get"),
      rpc("status.get"),
      rpc("session-pin.get"),
      rpc("settings.get"),
      rpc("status.get"),
      rpc("settings.set"),
      rpc("settings.get"),
      rpc("status.get"),
      rpc("settings.get"),
      rpc("status.get"),
      rpc("session-pin.get"),
      rpc("settings.get"),
      rpc("status.get"),
      rpc("session-pin.get"),
      rpc("settings.get"),
      rpc("status.get"),
      rpc("session-mode.get"),
      rpc("session-pin.get"),
    ])
    expect(f.toasts).toEqual([{ title: "Settings saved", variant: "success" }])
  })

  it("wires health reset, parked work and the doctor table to the session location", async () => {
    const status = snapshot({
      parked: 1,
      defaultSetId: "standard",
      waiting: [{ sessionID: "ses_1", route: { kind: "set", id: "standard" }, resumeAt: 5 }],
      sets: [
        setStatus(
          "standard",
          "Standard",
          [
            {
              ref: FAKE,
              health: "rate_limited",
              breaker: "closed",
              windowed: false,
              windowUntil: null,
              usedPercent: null,
              resetAt: null,
            },
          ],
          { isDefault: true },
        ),
      ],
    })
    const mainAnswers: (string | undefined)[] = [
      "Diagnostics",
      "Diagnostics",
      "Parked work (1)",
      "Diagnostics",
    ]
    const diagnosticsAnswers: (string | undefined)[] = ["Health", "Parked work", "Doctor"]
    const parkedAnswers: (string | undefined)[] = ["This session", "This session"]
    const parkedSessionAnswers: (string | undefined)[] = ["Cancel", "Resume now"]
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      rpc: rpcHandler(status, { "parked.resume": () => ok("waiting") }),
      confirm: () => true,
      select: (spec) => {
        if (spec.title === "Adaptive (observe)") {
          const next = mainAnswers.shift()
          return next === undefined ? undefined : pick(spec, next)
        }
        if (spec.title === "Diagnostics") {
          const next = diagnosticsAnswers.shift()
          return next === undefined ? undefined : pick(spec, next)
        }
        if (spec.title === "Health · select a model to reset") return pick(spec, "prov/a")
        if (spec.title === "Parked work") {
          const next = parkedAnswers.shift()
          return next === undefined ? undefined : pick(spec, next)
        }
        if (spec.title === "This session's parked work") {
          const next = parkedSessionAnswers.shift()
          return next === undefined ? undefined : pick(spec, next)
        }
        return undefined
      },
    })
    const { ui } = fakeUi()
    const { flow } = fakeFlow(f, ui)
    const running = openAdaptive(f.host, flow)
    for (let turn = 0; turn < 500; turn += 1) await Promise.resolve()
    const tableNode = f.flowNode() as UiNodeRecord | null
    if (tableNode === null) throw new Error("doctor table did not open")
    const tableNodes = walk(tableNode)
    expect(tableNodes.find((entry) => entry.kind === "dialogHeader")?.props["title"]).toBe(
      "Adaptive doctor",
    )
    expect(
      tableNodes.find((entry) => entry.props["key"] === "adaptive-flow-table-text")?.props[
        "content"
      ],
    ).toContain("All 0 checks OK")
    f.pressFlowButton("Back")
    await running
    const actions = f.requests
      .map((request) => [request.path.split("?")[0]?.split("/").at(-1), request.body] as const)
      .filter(([method]) =>
        ["health.reset", "parked.resume", "parked.cancel", "doctor.run"].includes(method ?? ""),
      )
    expect(actions.map(([method, body]) => ({ method, body }))).toEqual([
      { method: "health.reset", body: { input: FAKE } },
      { method: "parked.cancel", body: { input: { sessionID: "ses_1" } } },
      { method: "parked.resume", body: { input: { sessionID: "ses_1" } } },
      { method: "doctor.run", body: {} },
    ])
    expect(
      f.requests.every((request) => request.path.includes("location%5Bdirectory%5D=%2Fwork%2Fapp")),
    ).toBe(true)
  })

  it("ignores a foreign session and falls back to home-side calls without a location", async () => {
    const f = scriptedHost(
      {
        "Adaptive (observe)": ["Model sets"],
        "Model sets": ["Standard · Default · Agent can choose · No models"],
        "Set: Standard": ["Models (0)"],
        "Models: Standard": ["Add model…"],
        "Add model": ["prov/a"],
      },
      { session: { id: "ses_f", serverId: "other", directory: "/tmp" }, currentServer: "local" },
    )
    // A foreign session yields no session-mode/session-pin reads and a location-less path.
    const { ui } = fakeUi()
    const { flow } = fakeFlow(f, ui)
    await openAdaptive(f.host, flow)
    expect(f.requests.some((request) => request.path.includes("location"))).toBe(false)
    expect(f.requests.some((request) => request.path.includes("session-mode.get"))).toBe(false)
    expect(f.requests.some((request) => request.path.includes("session-pin.get"))).toBe(false)
  })

  it("unwinds a cancelled invite without a toast or remembering dismissal", async () => {
    const f = fakeHost({
      rpc: rpcHandler(snapshot(), {
        "settings.get": () => ok({ ...defaultSettings(), inviteDismissed: false }),
      }),
    })
    const { ui } = fakeUi()
    const { flow } = fakeFlow(f, ui)
    await openAdaptive(f.host, flow)
    expect(f.toasts).toEqual([])
    expect(f.requests.some((request) => request.path.includes("settings.set"))).toBe(false)
  })

  it("opens on home with no session and toasts when the dialog layer fails", async () => {
    const f = fakeHost({
      rpc: rpcHandler(),
      select: () => {
        throw new Error("dialog broke")
      },
    })
    await expect(openAdaptive(f.host, fakeFlow(f).flow)).resolves.toBeUndefined()
    expect(f.toasts).toEqual([{ title: "dialog broke", variant: "error" }])
    expect(f.requests.some((request) => request.path.includes("location"))).toBe(false)
  })
})

describe("guardedView and superseded flows", () => {
  it("passes active dialogs and rejects every stale call", async () => {
    let active = true
    let toasts = 0
    const base = {
      select: () => Promise.resolve("picked"),
      selectPaged: () => Promise.resolve({ picked: "paged", action: undefined }),
      confirm: () => Promise.resolve(true),
      input: () => Promise.resolve("name"),
      alert: () => Promise.resolve(undefined),
      table: () => Promise.resolve(undefined),
      toast: () => {
        toasts += 1
      },
    } as unknown as AdaptiveView
    const view = guardedView(base, () => active)
    await expect(view.select({ title: "t", options: [] })).resolves.toBe("picked")
    await expect(view.selectPaged({ title: "t", options: [], actions: [] })).resolves.toEqual({
      picked: "paged",
      action: undefined,
    })
    await expect(view.confirm({ title: "t", message: "m" })).resolves.toBe(true)
    await expect(view.input({ title: "t", placeholder: "p" })).resolves.toBe("name")
    await expect(view.alert({ title: "t", message: "m" })).resolves.toBeUndefined()
    await expect(view.table({ title: "t", lines: [] })).resolves.toBeUndefined()
    view.toast("ok", "success")
    expect(toasts).toBe(1)

    active = false
    await expect(view.select({ title: "t", options: [] })).rejects.toBe(FLOW_CANCELLED)
    await expect(view.selectPaged({ title: "t", options: [], actions: [] })).rejects.toBe(
      FLOW_CANCELLED,
    )
    await expect(view.confirm({ title: "t", message: "m" })).rejects.toBe(FLOW_CANCELLED)
    await expect(view.input({ title: "t", placeholder: "p" })).rejects.toBe(FLOW_CANCELLED)
    await expect(view.alert({ title: "t", message: "m" })).rejects.toBe(FLOW_CANCELLED)
    await expect(view.table({ title: "t", lines: [] })).rejects.toBe(FLOW_CANCELLED)
    view.toast("ignored", "error")
    expect(toasts).toBe(1)
  })

  it("lets a superseded invocation unwind without finishing the replacement", async () => {
    const f = fakeHost()
    const { ui } = fakeUi()
    const { flow } = fakeFlow(f, ui)
    const api: AdaptiveApi = {
      settings: () => Promise.resolve({ ...defaultSettings(), inviteDismissed: true }),
      setSettings: () => Promise.resolve({ ok: true, settings: defaultSettings() }),
      status: () => Promise.resolve(snapshot()),
      receipts: () => Promise.resolve([]),
      sessionMode: () => Promise.resolve(null),
      setSessionMode: () => Promise.resolve({ ok: true }),
      sessionPin: () => Promise.resolve({ kind: "off" }),
      setSessionPin: () => Promise.resolve({ ok: true }),
    }
    const deps = { api, actions: {}, models: () => [] }
    const first = openAdaptive(f.host, flow, undefined, deps)
    const second = openAdaptive(f.host, flow, undefined, deps)
    await Promise.all([first, second])
  })
})
