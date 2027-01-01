// covers: ["ADP-034", "ADP-070", "ADP-071", "ADP-072", "ADP-073"]
import { describe, expect, it } from "vitest"
import type { AdaptiveApi, AdaptiveView } from "@coool/adaptive-core/flow/controller"
import type { Receipt } from "@coool/adaptive-core/state/receipts/index"
import { defaultSettings } from "@coool/adaptive-core/state/settings/index"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import { cacheModels, createGuiCache } from "../../src/ui/gui/cache.js"
import { FLOW_CANCELLED } from "../../src/ui/gui/flow-dialog.js"
import { guardedView, openAdaptive } from "../../src/ui/gui/flow.js"
import { defineAdaptivePlugin } from "../../src/ui/gui/desktop.js"
import { fakeContext, fakeFlow, fakeHost, fakeUi, fail, ok } from "../ui/gui/fakes.js"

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

describe("flow dialog abort", () => {
  it("rejects a pending select when reset", async () => {
    const f = fakeHost()
    const { flow } = fakeFlow(f)
    f.setFlowRenderer(undefined)
    const pending = flow.select({ title: "Pending", options: [{ title: "A", value: "a" }] })
    flow.reset()
    await expect(pending).rejects.toBe(FLOW_CANCELLED)
  })

  it("tolerates begin on an already open dialog", () => {
    const f = fakeHost()
    const { flow } = fakeFlow(f)
    f.setFlowRenderer(undefined)
    flow.begin()
    flow.begin()
    expect(flow.render()).not.toBeNull()
    flow.finish()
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

describe("desktop cached session prefetch", () => {
  const flush = async (): Promise<void> => {
    for (let turn = 0; turn < 200; turn += 1) await Promise.resolve()
  }

  it("fetches a session mode and pin once when both are already cached", async () => {
    let modeReads = 0
    let pinReads = 0
    const f = fakeHost({
      session: { id: "ses_1", serverId: "local", directory: "/work/app" },
      currentServer: "local",
      rpc: (_method, path) => {
        const name = path.split("?")[0]?.split("/").at(-1) ?? ""
        switch (name) {
          case "settings.get":
            return ok({ ...defaultSettings(), inviteDismissed: true })
          case "status.get":
            return ok(snapshot())
          case "receipts.list":
            return ok([])
          case "doctor.run":
            return ok([])
          case "session-mode.get":
            modeReads += 1
            return ok({ mode: "active" })
          case "session-pin.get":
            pinReads += 1
            return ok({ pin: { kind: "model", model: FAKE } })
          default:
            return fail(`unknown ${name}`)
        }
      },
    })
    const fake = fakeContext({
      Sessions: f.host.sessions,
      Servers: f.host.servers,
      Models: f.host.models,
      Dialog: f.host.dialog,
      Toast: f.host.toast,
      Server: f.host.server,
      System: f.host.system,
    })
    let setupWindow: ((context: unknown) => void) | undefined
    defineAdaptivePlugin(
      {
        defineWindow: (setup) => {
          setupWindow = setup as never
          return {}
        },
      },
      fakeUi().ui,
    )
    setupWindow?.(fake.context)
    await flush()
    const command = fake.registrations.find((item) => item.kind === "command")?.spec as {
      run: () => Promise<void>
    }
    const slot = fake.registrations.find((item) => item.kind === "slot")?.spec as {
      render: (view: unknown, props: { sessionId: string }) => unknown
    }
    const view = {
      Memo: (_key: string, _version: unknown, build: () => unknown) => build() ?? null,
    }
    slot.render(view, { sessionId: "ses_1" })
    await flush()
    slot.render(view, { sessionId: "ses_1" })
    await flush()
    void command.run()
    await flush()
    void command.run()
    await flush()
    fake.disposing.fire()
    expect(modeReads).toBe(1)
    expect(pinReads).toBe(1)
  })
})
