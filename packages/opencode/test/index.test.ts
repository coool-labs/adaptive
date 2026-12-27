/**
 * Plugin entry integration (T-17): setup glues hooks, the event pump and the
 * supervisor; cleanup disposes every registration. The host `Context` carries
 * ~30 domains — the entry touches four, so the fixture passes a structural
 * object through an explicit cast instead of faking the rest.
 */
// covers: ["ADP-029", "ADP-031"]
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import adaptivePlugin, { PLUGIN_ID } from "../src/index.js"
import { SETTINGS_KEY } from "@coool/adaptive-core/state/settings/types"
import { PARKED_KEY } from "@coool/adaptive-core/state/parked-work/types"
import { parseReceiptsPayload } from "@coool/adaptive-core/state/receipts/index"
import { makeInfo, fakeEvents, wireRef } from "./adapters/opencode/helpers.js"
import { SUBAGENT_NOTE } from "../src/adapters/opencode/index.js"
import type { ModelSource } from "../src/adapters/opencode/index.js"
import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import {
  FakeSupervisorSession,
  flush,
  KeyFailStorage,
  seed,
  settingsJSON,
  storedReceipts,
  storedSettings,
} from "./supervisor/helpers.js"

// Every entry instance shares the process-wide ledger; a mark one test's
// supervisor leaves (a continuation, a claim) must not reach the next test.
beforeEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("coool.adaptive/process-ledger/7"))
})

const HOOK_NAMES = [
  "retry",
  "context",
  "model.request",
  "http.response",
  "experimental.idle",
  "prompt",
]

/** A structural host context over the fake session/model/storage/event. */
function fakeContext(options: {
  storage: KeyFailStorage
  session: FakeSupervisorSession
  events: ReturnType<typeof fakeEvents>
  infos?: ReturnType<typeof makeInfo>[]
  addedTools?: unknown[]
  addedCommands?: unknown[]
  said?: { sessionID: string; text: string; description: string; resume: boolean }[]
  instructed?: { sessionID: string; key: string; value: string }[]
  registeredRpc?: (record: { definition: unknown; handlers: unknown }) => void
  emitted?: unknown[][]
  form?: {
    create: (input: {
      sessionID: string
      metadata?: Record<string, unknown>
    }) => Promise<{ id: string }>
    get: (input: { sessionID: string; formID: string }) => Promise<{
      metadata?: Record<string, unknown>
    }>
  }
  push?: {
    send: (input: { id: string; sessionID: string; body: string }) => Promise<void>
    clear: (ids: readonly string[]) => Promise<void>
  }
}): Parameters<typeof adaptivePlugin.setup>[0] {
  const infos = options.infos ?? [makeInfo("prov", "a")]
  const model: ModelSource = {
    transform: (cb) => {
      const editor = {
        list: () => infos,
        get: (providerID: string, modelID: string) =>
          infos.find((info) => info.providerID === providerID && info.id === modelID),
      }
      cb(editor as never)
      return Promise.resolve({ dispose: () => Promise.resolve() })
    },
  }
  return {
    session: {
      ...options.session.source,
      synthetic: (input: {
        sessionID: string
        text: string
        description: string
        resume: boolean
      }) => {
        options.said?.push(input)
        return Promise.resolve()
      },
      instructions: {
        entry: {
          put: (input: { sessionID: string; key: string; value: string }) => {
            options.instructed?.push(input)
            return Promise.resolve()
          },
        },
      },
      ...(options.form === undefined ? {} : { form: options.form }),
    },
    experimental: { push: options.push },
    command: {
      transform: (cb: (editor: unknown) => void) => {
        cb({
          add: (command: unknown) => {
            options.addedCommands?.push(command)
          },
        })
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
    model,
    storage: options.storage.source,
    event: options.events.source,
    tool: {
      transform: (cb: (editor: unknown) => void) => {
        cb({
          add: (tool: unknown) => {
            options.addedTools?.push(tool)
          },
        })
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
    rpc: {
      register: (definition: unknown, handlers: unknown) => {
        options.registeredRpc?.({ definition, handlers })
        return Promise.resolve({
          dispose: () => Promise.resolve(),
          events: {
            emit: (...args: unknown[]) => {
              options.emitted?.push(args)
              return Promise.resolve()
            },
          },
        })
      },
    },
  } as unknown as Parameters<typeof adaptivePlugin.setup>[0]
}

function startedEvent(): unknown {
  return { type: "session.execution.started", created: 100, data: { sessionID: "s1" } }
}

describe("plugin entry", () => {
  it("posts the mobile mode picker and applies the chosen mode (ADP-069)", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    const events = fakeEvents()
    const created: { sessionID: string; metadata?: Record<string, unknown> }[] = []
    const said: { sessionID: string; text: string; description: string; resume: boolean }[] = []
    const addedCommands: unknown[] = []
    const context = fakeContext({
      storage,
      session,
      events,
      addedCommands,
      said,
      push: {
        send: () => Promise.resolve(),
        clear: () => Promise.resolve(),
      },
      form: {
        create: (input) => {
          created.push(input)
          return Promise.resolve({ id: "f1" })
        },
        get: () => Promise.resolve({ metadata: { "coool.adaptive.mode": "active" } }),
      },
    })
    const cleanup = await adaptivePlugin.setup(context)
    const command = addedCommands[0] as {
      execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void>
    }
    await command.execute({ sessionID: "s1", prompt: { text: "/web-adaptive" } })
    expect(created).toHaveLength(1)
    // The picker is the whole reply; no text status is posted beside it.
    expect(said).toEqual([])
    events.push({
      type: "form.replied",
      created: 100,
      data: { id: "f1", sessionID: "s1", answer: { mode: "off" } },
    })
    await flush()
    expect(storedSettings(storage).mode).toBe("off")
    expect(said.map((message) => message.text)).toEqual([
      "Adaptive switched to off — Adaptive does nothing.",
    ])
    // Neither a failing confirmation nor a stream error may escape the pump.
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    vi.spyOn(context.session, "synthetic").mockRejectedValue(new Error("synthetic failed"))
    events.push({
      type: "form.replied",
      created: 100,
      data: { id: "f1", sessionID: "s1", answer: { mode: "observe" } },
    })
    await flush()
    events.fail(new Error("form stream down"))
    await flush()
    await cleanup?.()
  })

  it.each(["tool", "rpc"] as const)(
    "rolls back hooks and events when %s registration fails, despite disposal errors",
    async (stage) => {
      const session = new FakeSupervisorSession()
      const storage = new KeyFailStorage("unused")
      const events = fakeEvents()
      const context = fakeContext({ storage, session, events })
      const failure = new Error("setup failed")
      const disposed: string[] = []
      vi.spyOn(console, "error").mockImplementation(() => undefined)
      vi.spyOn(context.session, "hook").mockImplementation((name) =>
        Promise.resolve({
          dispose: () => {
            disposed.push(name)
            return Promise.reject(new Error("hook disposal failed"))
          },
        }),
      )
      if (stage === "tool") {
        vi.spyOn(context.tool, "transform").mockRejectedValue(failure)
      } else {
        vi.spyOn(context.tool, "transform").mockResolvedValue({
          dispose: () => {
            disposed.push("tool")
            throw new Error("synchronous disposal failure")
          },
        })
        vi.spyOn(context.rpc, "register").mockRejectedValue(failure)
      }
      await expect(adaptivePlugin.setup(context)).rejects.toBe(failure)
      expect(disposed).toEqual([...HOOK_NAMES, ...(stage === "rpc" ? ["tool"] : [])])
      expect(events.signal()?.aborted).toBe(true)
    },
  )

  it("rolls back tool and rpc registrations too when the web command fails to register", async () => {
    const session = new FakeSupervisorSession()
    const events = fakeEvents()
    const context = fakeContext({ storage: new KeyFailStorage("unused"), session, events })
    const failure = new Error("command registration failed")
    const disposed: string[] = []
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    vi.spyOn(context.session, "hook").mockImplementation((name) =>
      Promise.resolve({
        dispose: () => {
          disposed.push(name)
          return Promise.resolve()
        },
      }),
    )
    vi.spyOn(context.tool, "transform").mockResolvedValue({
      dispose: () => {
        disposed.push("tool")
        return Promise.resolve()
      },
    })
    vi.spyOn(context.rpc, "register").mockResolvedValue({
      events: { emit: () => Promise.resolve() },
      dispose: () => {
        disposed.push("rpc")
        return Promise.reject(new Error("rpc disposal failed"))
      },
    })
    vi.spyOn(context.command, "transform").mockRejectedValue(failure)
    await expect(adaptivePlugin.setup(context)).rejects.toBe(failure)
    expect(disposed).toEqual([...HOOK_NAMES, "tool", "rpc"])
    expect(events.signal()?.aborted).toBe(true)
  })

  it("awaits every registration during cleanup even when disposals reject", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    const events = fakeEvents()
    const context = fakeContext({ storage, session, events })
    const disposed: string[] = []
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    vi.spyOn(context.session, "hook").mockImplementation((name) =>
      Promise.resolve({
        dispose: () => {
          disposed.push(name)
          return Promise.reject(new Error("hook disposal failed"))
        },
      }),
    )
    vi.spyOn(context.tool, "transform").mockResolvedValue({
      dispose: () => {
        disposed.push("tool")
        throw new Error("synchronous disposal failure")
      },
    })
    vi.spyOn(context.rpc, "register").mockResolvedValue({
      events: { emit: () => Promise.resolve() },
      dispose: async () => {
        await Promise.resolve()
        disposed.push("rpc")
        throw new Error("rpc disposal failed")
      },
    })
    const cleanup = await adaptivePlugin.setup(context)
    if (typeof cleanup !== "function") throw new Error("Expected plugin cleanup")
    await expect(cleanup()).resolves.toBeUndefined()
    expect(disposed).toEqual([...HOOK_NAMES, "tool", "rpc"])
    expect(events.signal()?.aborted).toBe(true)
  })

  it("exposes the stable plugin id", () => {
    expect(PLUGIN_ID).toBe("coool.adaptive")
    expect(adaptivePlugin.id).toBe(PLUGIN_ID)
  })

  it("registers the six session hooks and the event subscription", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    const events = fakeEvents()
    const cleanup = await adaptivePlugin.setup(fakeContext({ storage, session, events }))
    expect([...session.registered.keys()].sort()).toEqual([...HOOK_NAMES].sort())
    expect(events.signal()).toBeInstanceOf(AbortSignal)
    expect(cleanup).toBeTypeOf("function")
  })

  it("sets up beside a ledger an older release left on the process", async () => {
    // Regression (user-reported): 1.6.0 published a ledger without health
    // resets, and 1.6.1 loaded into the same process died on it in setup.
    const legacy = Symbol.for("coool.adaptive/process-ledger")
    Reflect.set(globalThis, legacy, {
      live: new Set<symbol>(),
      claims: new Set<string>(),
      takeovers: new Map<string, number>(),
      switches: new Map(),
      continuations: new Map(),
      wakes: new Map<symbol, number>(),
      parked: new Set<string>(),
    })
    try {
      const storage = new KeyFailStorage("unused")
      seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
      const cleanup = await adaptivePlugin.setup(
        fakeContext({ storage, session: new FakeSupervisorSession(), events: fakeEvents() }),
      )
      expect(cleanup).toBeTypeOf("function")
    } finally {
      Reflect.deleteProperty(globalThis, legacy)
    }
  })

  it("arms the parked-work wake at setup and cancels it on cleanup", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const session = new FakeSupervisorSession()
      const storage = new KeyFailStorage("unused")
      seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
      seed(storage, PARKED_KEY, {
        version: 1,
        parked: [
          { id: "s1#1", sessionID: "s1", tier: "standard", reason: "all-blocked", parkedAt: 5 },
        ],
      })
      const cleanup = (await adaptivePlugin.setup(
        fakeContext({ storage, session, events: fakeEvents() }),
      )) as () => void
      await vi.waitFor(() => {
        expect(vi.getTimerCount()).toBe(1)
      })
      cleanup()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("cancels the parked-work wake when hook registration fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const session = new FakeSupervisorSession()
      const storage = new KeyFailStorage("unused")
      seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
      seed(storage, PARKED_KEY, {
        version: 1,
        parked: [
          { id: "s1#1", sessionID: "s1", tier: "standard", reason: "all-blocked", parkedAt: 5 },
        ],
      })
      const context = fakeContext({ storage, session, events: fakeEvents() })
      const failure = new Error("hooks failed")
      let reject: (error: Error) => void = () => undefined
      vi.spyOn(context.session, "hook").mockImplementation(
        () =>
          new Promise((_, rejectHook: (error: Error) => void) => {
            reject = rejectHook
          }),
      )
      const setup = adaptivePlugin.setup(context)
      await vi.waitFor(() => {
        expect(vi.getTimerCount()).toBe(1)
      })
      reject(failure)
      await expect(setup).rejects.toBe(failure)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("pumps execution events into admission (switch + receipt)", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    const events = fakeEvents()
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events }),
    )) as () => void
    events.push(startedEvent())
    await vi.waitFor(() => {
      expect(session.log).toEqual(["switch:s1:prov/a"])
      expect(parseReceiptsPayload(storedReceipts(storage))).toHaveLength(1)
    })
    cleanup()
  })

  it("installs the orchestrator note when a session spawns a child", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    const events = fakeEvents()
    const instructed: { sessionID: string; key: string; value: string }[] = []
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events, instructed }),
    )) as () => void
    events.push({
      type: "session.created",
      created: 100,
      data: { sessionID: "c1", agent: "general", parentID: "p1" },
    })
    await vi.waitFor(() => {
      expect(instructed).toEqual([
        { sessionID: "p1", key: "adaptive-subagents", value: SUBAGENT_NOTE },
      ])
    })
    cleanup()
  })

  it("is inert end-to-end in OFF mode", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("off", { standard: [wireRef("prov", "a")] }))
    const events = fakeEvents()
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events }),
    )) as () => void
    events.push(startedEvent())
    await new Promise((resolve) => {
      setTimeout(resolve, 10)
    })
    expect(session.log).toEqual([])
    expect(storedReceipts(storage)).toBeUndefined()
    cleanup()
  })

  it("disposes all hook registrations and the subscription on cleanup", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    const events = fakeEvents()
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events }),
    )) as () => void
    cleanup()
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    // Six hook registrations were disposed (tags 1..6 after their pending
    // markers) and the event pump aborted quietly.
    const disposedTags = session.disposed.filter(
      (entry) =>
        entry !== "pending:1" &&
        entry !== "pending:2" &&
        entry !== "pending:3" &&
        entry !== "pending:4" &&
        entry !== "pending:5" &&
        entry !== "pending:6",
    )
    expect(disposedTags.sort()).toEqual(["1", "2", "3", "4", "5", "6"])
    expect(events.signal()?.aborted).toBe(true)
  })

  it("routes hook callbacks into the supervisor (retry veto through the entry)", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(
      storage,
      SETTINGS_KEY,
      settingsJSON("active", { standard: [wireRef("prov", "a"), wireRef("prov", "b")] }),
    )
    const events = fakeEvents()
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events }),
    )) as () => void
    const input = {
      sessionID: "s1",
      model: { providerID: "other", id: "x" },
      error: { type: "", message: "", status: 429 },
      attempt: 1,
      decision: { retry: true, delay: 500 },
    }
    await session.call("retry", input)
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    // The failed resource is not a tier candidate, so admission offers `a` as
    // the recovery and the entry vetoes the native retry.
    expect(input.decision).toEqual({ retry: false })
    expect(session.log).toEqual(["wait:s1", "switch:s1:prov/a", `prompt:s1:${CONTINUATION_PROMPT}`])
    cleanup()
  })

  it("tracks a context-hook model request and attributes the next failure to it", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(
      storage,
      SETTINGS_KEY,
      settingsJSON("active", { standard: [wireRef("prov", "a"), wireRef("prov", "b")] }),
    )
    const events = fakeEvents()
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({
        storage,
        session,
        events,
        infos: [makeInfo("prov", "a"), makeInfo("prov", "b")],
      }),
    )) as () => void
    await session.call("context", { sessionID: "s1", model: { providerID: "prov", id: "a" } })
    events.push(startedEvent())
    await vi.waitFor(() => {
      expect(session.log).toEqual(["switch:s1:prov/a"])
    })
    // The host acknowledges the switch; then a 429 fails the unit.
    events.push({
      type: "session.model.selected",
      created: 110,
      data: { sessionID: "s1", model: { providerID: "prov", id: "a" } },
    })
    events.push({
      type: "session.execution.failed",
      created: 120,
      data: { sessionID: "s1", error: { type: "", message: "", status: 429 } },
    })
    // a is rate-limited, so the unit continues on b from session state.
    await vi.waitFor(() => {
      expect(session.log).toEqual([
        "switch:s1:prov/a",
        "wait:s1",
        "switch:s1:prov/b",
        `prompt:s1:${CONTINUATION_PROMPT}`,
      ])
    })
    const receipts = parseReceiptsPayload(storedReceipts(storage))
    expect(receipts[0]?.decision).toMatchObject({
      kind: "apply",
      model: { providerID: "prov", id: "a" },
    })
    expect(receipts[1]?.decision).toMatchObject({
      kind: "apply",
      model: { providerID: "prov", id: "b" },
      reason: "fallback",
    })
    cleanup()
  })

  it("tracks a model.request hook with its request kind", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    const events = fakeEvents()
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events }),
    )) as () => void
    await session.call("model.request", {
      sessionID: "s1",
      model: { providerID: "prov", id: "a" },
      kind: "title",
    })
    cleanup()
  })

  it("processes an http.response hook without an attributable model", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    const events = fakeEvents()
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events }),
    )) as () => void
    await session.call("http.response", {
      sessionID: "s1",
      response: new Response("{}", { status: 200 }),
    })
    expect(storedReceipts(storage)).toBeUndefined()
    cleanup()
  })

  it("feeds an idle hook into the resume path (no parked records: no-op)", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    const events = fakeEvents()
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events }),
    )) as () => void
    await session.call("experimental.idle", { sessionID: "s1" })
    expect(session.log).toEqual([])
    cleanup()
  })

  it("logs event-pump stream errors fail-open", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    const events = fakeEvents()
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events }),
    )) as () => void
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
    events.fail(new Error("stream broken"))
    await vi.waitFor(() => {
      expect(
        errors.mock.calls.some((call) => String(call[0]).includes("[coool.adaptive] events:")),
      ).toBe(true)
    })
    cleanup()
  })

  it("registers the typed escalation tool and routes it into the supervisor", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    const events = fakeEvents()
    const addedTools: unknown[] = []
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events, addedTools }),
    )) as () => void
    const tool = addedTools[0] as { name: string } | undefined
    expect(tool?.name).toBe("adaptive_escalate")
    const tierToolInstance = addedTools[1] as
      | {
          name: string
          execute: (input: unknown, context: { sessionID: string }) => Promise<unknown>
        }
      | undefined
    expect(tierToolInstance?.name).toBe("adaptive_tier")
    // The tool records against the session's active unit.
    events.push(startedEvent())
    await vi.waitFor(() => {
      expect(session.log).toEqual(["switch:s1:prov/a"])
    })
    const execute = (
      tool as unknown as {
        execute: (input: unknown, context: { sessionID: string }) => Promise<unknown>
      }
    ).execute
    const result = (await execute({ reason: "ctx", evidence: "413" }, { sessionID: "s1" })) as {
      content: string
    }
    expect(result.content).toContain("recorded")
    // The tier tool (ADP-055) routes through the same supervisor.
    const tierResult = (await tierToolInstance?.execute(
      { tier: "quick" },
      {
        sessionID: "s1",
      },
    )) as { content: { text: string }[] }
    expect(tierResult.content[0]?.text).toContain("Tier request recorded: quick")
    cleanup()
  })

  it("registers the web command that reports and switches the mode", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    const events = fakeEvents()
    const addedCommands: unknown[] = []
    const said: { sessionID: string; text: string; description: string; resume: boolean }[] = []
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events, addedCommands, said }),
    )) as () => void
    const command = addedCommands[0] as {
      name: string
      execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void>
    }
    expect(command.name).toBe("web-adaptive")

    await command.execute({ sessionID: "s1", prompt: { text: "/web-adaptive" } })
    expect(said.every((message) => message.sessionID === "s1" && !message.resume)).toBe(true)
    // Each line is a message of its own, labelled by a description (the web
    // timeline only shows synthetic messages that have one).
    expect(said.every((message) => message.description === message.text)).toBe(true)
    expect(said.map((message) => message.text).slice(0, 2)).toEqual([
      "Adaptive: active — Apply routing and recovery decisions.",
      "prov/a (standard, healthy)",
    ])
    const count = said.length

    await command.execute({ sessionID: "s1", prompt: { text: "/web-adaptive off" } })
    expect(said.slice(count).map((message) => message.text)).toEqual([
      "Adaptive switched to off — Adaptive does nothing.",
    ])
    await command.execute({ sessionID: "s1", prompt: { text: "/web-adaptive status" } })
    expect(said[count + 1]?.text).toBe("Adaptive: off — Adaptive does nothing.")
    cleanup()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })
})

describe("plugin entry: rpc surface", () => {
  interface RpcRecord {
    definition: { id: string; methods: Record<string, unknown> }
    handlers: Record<string, (input: unknown) => Promise<unknown>>
  }

  it("registers the adaptive rpc definition with all handlers", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    let record: RpcRecord | undefined
    const context = fakeContext({
      storage,
      session,
      events: fakeEvents(),
      registeredRpc: (captured) => {
        record = captured as RpcRecord
      },
    })
    await adaptivePlugin.setup(context)
    expect(record?.definition.id).toBe("coool.adaptive")
    expect(Object.keys(record?.definition.methods ?? {}).sort()).toEqual([
      "doctor.run",
      "health.reset",
      "parked.cancel",
      "parked.resume",
      "receipts.list",
      "route-request.get",
      "route-request.set",
      "session-mode.get",
      "session-mode.set",
      "settings.get",
      "settings.set",
      "status.get",
    ])
    const handlers = record?.handlers ?? {}
    const settings = (await handlers["settings.get"]?.(undefined)) as { mode: string }
    expect(settings.mode).toBe("active")
    const result = (await handlers["settings.set"]?.({ mode: "observe" })) as { ok: boolean }
    expect(result.ok).toBe(true)
    expect(storedSettings(storage).mode).toBe("observe")
    const mode = (await handlers["session-mode.get"]?.({ sessionID: "s1" })) as {
      mode: string | null
    }
    expect(mode).toEqual({ mode: null })
    const set = (await handlers["session-mode.set"]?.({ sessionID: "s1", mode: "observe" })) as {
      ok: boolean
    }
    expect(set.ok).toBe(true)
    const routeGet = (await handlers["route-request.get"]?.({ sessionID: "s1" })) as {
      route: unknown
    }
    expect(routeGet).toEqual({ route: null })
    const routeSet = (await handlers["route-request.set"]?.({
      sessionID: "s1",
      route: { kind: "tier", tier: "quick" },
    })) as { ok: boolean }
    expect(routeSet.ok).toBe(true)
    expect(
      (await handlers["route-request.get"]?.({ sessionID: "s1" })) as { route: unknown },
    ).toEqual({ route: { kind: "tier", tier: "quick" } })
  })
})

describe("plugin entry: change events (ADP-036/044)", () => {
  type Handler = (input: unknown, context?: unknown) => Promise<unknown>

  async function boot() {
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    const emitted: unknown[][] = []
    const addedCommands: unknown[] = []
    let handlers: Record<string, Handler> = {}
    const context = fakeContext({
      storage,
      session: new FakeSupervisorSession(),
      events: fakeEvents(),
      emitted,
      addedCommands,
      registeredRpc: (captured) => {
        handlers = (captured as { handlers: Record<string, Handler> }).handlers
      },
    })
    await adaptivePlugin.setup(context)
    const command = addedCommands[0] as {
      execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void>
    }
    return { emitted, handlers, command }
  }

  it("announces every successful write on the registered rpc emitter, and nothing else", async () => {
    const { emitted, handlers, command } = await boot()
    await handlers["settings.set"]?.({ mode: "observe" })
    await handlers["session-mode.set"]?.({ sessionID: "s1", mode: "off" })
    await handlers["route-request.set"]?.({
      sessionID: "s1",
      route: { kind: "tier", tier: "quick" },
    })
    expect(emitted).toEqual([
      ["settings-changed", { version: 2 }],
      ["session-mode-changed", { sessionID: "s1" }],
      ["route-request-changed", { sessionID: "s1" }],
    ])
    // The web command is another writer: open TUI/GUI views must refresh too.
    emitted.length = 0
    await command.execute({ sessionID: "s1", prompt: { text: "/web-adaptive active" } })
    expect(emitted).toEqual([["settings-changed", { version: 2 }]])
    // Rejected writes and reads announce nothing.
    emitted.length = 0
    await handlers["settings.set"]?.({ mode: "bogus" })
    await handlers["session-mode.set"]?.({ sessionID: "", mode: "off" })
    await handlers["route-request.set"]?.({
      sessionID: "s1",
      route: { kind: "tier", tier: "bogus" },
    })
    await command.execute({ sessionID: "s1", prompt: { text: "/web-adaptive banana" } })
    await handlers["settings.get"]?.(undefined)
    expect(emitted).toEqual([])
  })

  it("an invalid rpc write is answered with the field to fix, through the real supervisor", async () => {
    const { handlers } = await boot()
    expect(await handlers["settings.set"]?.({ mode: "bogus" })).toEqual({
      ok: false,
      errors: ["invalid mode"],
    })
    expect(await handlers["session-mode.set"]?.({ sessionID: "s1", mode: "bogus" })).toEqual({
      ok: false,
      errors: ["mode must be one of off, observe, active or null"],
    })
    expect(
      await handlers["route-request.set"]?.({
        sessionID: "s1",
        route: { kind: "tier", tier: "bogus" },
      }),
    ).toEqual({
      ok: false,
      errors: ["route.tier must be one of quick, standard, advanced"],
    })
  })
})

describe("prompt hook through the entry", () => {
  it("routes the prompt report into admission (switch + receipt at prompt time)", async () => {
    const session = new FakeSupervisorSession()
    const storage = new KeyFailStorage("unused")
    seed(storage, SETTINGS_KEY, settingsJSON("active", { standard: [wireRef("prov", "a")] }))
    const events = fakeEvents()
    const cleanup = (await adaptivePlugin.setup(
      fakeContext({ storage, session, events }),
    )) as () => void
    await session.call("prompt", { sessionID: "s1" })
    expect(session.log).toContain("switch:s1:prov/a")
    const receipts = parseReceiptsPayload(storedReceipts(storage))
    expect(receipts).toHaveLength(1)
    expect(receipts[0]?.unitID).toBeUndefined()
    cleanup()
  })
})
