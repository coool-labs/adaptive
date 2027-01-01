import { expect, it, vi } from "vitest"
import * as scheduler from "@coool/adaptive-core/routing/scheduler/admit"
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import type { Settings } from "@coool/adaptive-core/state/settings/types"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"
import type { ToolCapability } from "../src/capabilities.js"
import { afterRun, recordOutcome, type AdaptiveSources } from "../src/host/extension.js"
import { virtualModels } from "../src/host/routing.js"
import { WaitCancelled } from "../src/parking.js"
import type { JsonFile } from "../src/store.js"
import type { BranchEntry, TaskState } from "../src/task.js"
import { memoryFile } from "./memory-file.js"

const faux = fauxProvider({ provider: "local", models: [{ id: "a" }, { id: "b" }] })
const [a, b] = faux.models
if (b === undefined) throw new Error("faux fixture models missing")
const aRef: ModelRef = { providerID: a.provider, id: a.id }
const bRef: ModelRef = { providerID: b.provider, id: b.id }

function setsFor(standard: readonly ModelRef[], others: Partial<Record<string, ModelRef[]>> = {}) {
  return defaultSettings().sets.map((set) => ({
    ...set,
    models: set.id === "standard" ? standard : (others[set.id] ?? []),
  }))
}
const settings: Settings = {
  ...defaultSettings(),
  mode: "active",
  sets: setsFor([bRef]),
}
const twoStandard: Settings = {
  ...settings,
  sets: setsFor([bRef, aRef]),
}
const branch = { getBranch: () => [] }
const ctx = { modelRegistry: { getAvailable: () => faux.models }, sessionManager: branch }
/** The shared health file of one machine, in memory. */
const lockedFile: JsonFile = {
  read: () => Promise.reject(new Error("health locked")),
  update: () => Promise.reject(new Error("health locked")),
}
function sources(
  read: () => Promise<Settings>,
  capabilities: () => Promise<readonly ToolCapability[]> = () => Promise.resolve([]),
  file: JsonFile = memoryFile(),
): AdaptiveSources {
  let next = 0
  const newId = (): string => {
    next += 1
    return `id-${String(next)}`
  }
  return {
    settings: read,
    capabilities,
    newId,
    capacity: { file: memoryFile(), clock: () => 1_000 },
    parking: { file: memoryFile(), clock: () => 1_000, timer: () => () => undefined },
    health: { file, clock: () => 1_000, newId },
    receipts: memoryFile(),
    preferences: memoryFile(),
  }
}
const request = { model: a, reason: "user" as const, thinkingLevel: "off" as const, messages: [] }

it("registers only the single auto virtual model and routes through shared admission", async () => {
  const definitions = virtualModels(
    sources(() => Promise.resolve(settings)),
    () => [],
  )
  expect(definitions).toHaveLength(1)
  expect(definitions[0]).toMatchObject({ provider: "adaptive", id: "auto", name: "Adaptive Auto" })
  const result = await definitions[0]?.route(request, ctx)
  expect(result?.model.id).toBe("b")
})

it("preserves previous physical choices for in-unit continuations and excludes virtual catalogue entries", async () => {
  const [definition] = virtualModels(
    sources(() => Promise.resolve(settings)),
    () => [],
  )
  if (definition === undefined) throw new Error("missing fixture")
  const result = await definition.route(
    { ...request, reason: "continuation", previous: { model: a } },
    {
      modelRegistry: { getAvailable: () => [...faux.models, { ...a, provider: "adaptive" }] },
      sessionManager: branch,
    },
  )
  expect(result.model.id).toBe("a")
})

it("routes identically under observe and off, routes exact model pins, and rejects broken set pins", async () => {
  for (const mode of ["observe", "off"] as const) {
    const [definition] = virtualModels(
      sources(() => Promise.resolve({ ...settings, mode })),
      () => [],
    )
    expect((await definition?.route(request, ctx))?.model.id).toBe("b")
  }
  const [empty] = virtualModels(
    sources(() => Promise.resolve(defaultSettings())),
    () => [],
  )
  await expect(empty?.route(request, ctx)).rejects.toThrow("Adaptive is not set up: default-empty")
  // A virtual model with no routable default falls back to compatible configured
  // model-set resources instead of failing while any configured resource fits.
  const noDefault: Settings = {
    ...settings,
    defaultSetId: null,
    sets: setsFor([], { quick: [{ providerID: "local", id: "missing" }, aRef] }),
  }
  const [fallback] = virtualModels(
    sources(() => Promise.resolve(noDefault)),
    () => [],
  )
  expect((await fallback?.route(request, ctx))?.model.id).toBe("a")
  // Direct auxiliary requests without state also use the configured fallback set.
  expect((await fallback?.route({ ...request, reason: "direct" }, ctx))?.model.id).toBe("a")
  const [incompatible] = virtualModels(
    sources(() => Promise.resolve(noDefault)),
    () => ["read"],
  )
  await expect(incompatible?.route(request, ctx)).rejects.toThrow("Adaptive is not set up")
  const [ghost] = virtualModels(
    sources(() =>
      Promise.resolve({
        ...settings,
        pin: { kind: "model", model: { providerID: "local", id: "ghost" } },
      }),
    ),
    () => [],
  )
  await expect(ghost?.route(request, ctx)).rejects.toThrow("pin-unverifiable")
  const [pin] = virtualModels(
    sources(() =>
      Promise.resolve({ ...settings, mode: "observe", pin: { kind: "model", model: aRef } }),
    ),
    () => [],
  )
  expect((await pin?.route(request, ctx))?.model.id).toBe("a")
  const [broken] = virtualModels(
    sources(() => Promise.resolve({ ...settings, pin: { kind: "set", setId: "missing" } })),
    () => [],
  )
  await expect(broken?.route(request, ctx)).rejects.toThrow("broken-pin")
  const [pinnedSet] = virtualModels(
    sources(() =>
      Promise.resolve({
        ...settings,
        sets: setsFor([aRef], { standard: [aRef] }),
        pin: { kind: "set", setId: "standard" },
      }),
    ),
    () => [],
  )
  expect((await pinnedSet?.route(request, ctx))?.model.id).toBe("a")
  // A restored legacy tier virtual selection maps to the migrated set pin.
  const [legacy] = virtualModels(
    sources(() => Promise.resolve({ ...settings, sets: setsFor([bRef], { quick: [aRef] }) })),
    () => [],
  )
  expect(
    (
      await legacy?.route(
        { ...request, model: { ...request.model, provider: "adaptive", id: "quick" } },
        ctx,
      )
    )?.model.id,
  ).toBe("a")
})

it("rejects tool support that Pi's catalogue cannot verify, oversized context, and unsupported images", async () => {
  const [tools] = virtualModels(
    sources(() => Promise.resolve(settings)),
    () => ["read"],
  )
  await expect(tools?.route(request, ctx)).rejects.toThrow(
    "Adaptive unavailable: no-compatible-resource. Run /adaptive tools to declare which of your models call tools.",
  )
  const [definition] = virtualModels(
    sources(() => Promise.resolve(settings)),
    () => [],
  )
  await expect(
    definition?.route(
      { ...request, messages: [{ role: "user", timestamp: 0, content: "large".repeat(1000) }] },
      {
        modelRegistry: {
          getAvailable: () => faux.models.map((model) => ({ ...model, contextWindow: 1 })),
        },
        sessionManager: branch,
      },
    ),
  ).rejects.toThrow("no-compatible-resource")
  await expect(
    definition?.route(
      {
        ...request,
        messages: [
          {
            role: "user",
            timestamp: 0,
            content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
          },
        ],
      },
      {
        modelRegistry: {
          getAvailable: () => faux.models.map((model) => ({ ...model, input: ["text"] })),
        },
        sessionManager: branch,
      },
    ),
  ).rejects.toThrow("no-compatible-resource")
})

it("uses only exact, explicit tool declarations including negative declarations", async () => {
  for (const tools of [true, false]) {
    const [definition] = virtualModels(
      sources(
        () => Promise.resolve(settings),
        () =>
          Promise.resolve([
            { providerID: "other", id: "b", tools: true },
            { providerID: "local", id: "unknown", tools: true },
            { providerID: "local", id: "b", tools },
          ]),
      ),
      () => ["read"],
    )
    if (definition === undefined) throw new Error("missing fixture")
    if (tools) expect((await definition.route(request, ctx)).model.id).toBe("b")
    else await expect(definition.route(request, ctx)).rejects.toThrow("no-compatible-resource")
  }
})

it("does not dispatch an unexpected resource returned across the scheduler boundary", async () => {
  const injected = vi.spyOn(scheduler, "admit").mockReturnValueOnce({
    kind: "apply",
    model: { providerID: "unconfigured", id: "model" },
    reason: "preferred",
    evidence: { skipped: [] },
  })
  try {
    const [definition] = virtualModels(
      sources(() => Promise.resolve(settings)),
      () => [],
    )
    await expect(definition?.route(request, ctx)).rejects.toThrow("inventory changed")
  } finally {
    injected.mockRestore()
  }
})

it("reports no-candidates setup, a detail-free broken pin, and rethrows wait cancellation", async () => {
  const noCandidates = vi
    .spyOn(scheduler, "admit")
    .mockReturnValueOnce({ kind: "park", reason: "no-candidates" })
  const [first] = virtualModels(
    sources(() => Promise.resolve(settings)),
    () => [],
  )
  await expect(first?.route(request, ctx)).rejects.toThrow("Adaptive unavailable: no-candidates")
  noCandidates.mockRestore()
  const broken = vi
    .spyOn(scheduler, "admit")
    .mockReturnValueOnce({ kind: "park", reason: "broken-pin" })
  const [second] = virtualModels(
    sources(() => Promise.resolve(settings)),
    () => [],
  )
  await expect(second?.route(request, ctx)).rejects.toThrow("Pinned set unavailable")
  broken.mockRestore()
  const park = vi
    .spyOn(scheduler, "admit")
    .mockReturnValueOnce({ kind: "park", reason: "all-blocked" })
  const [third] = virtualModels(
    sources(() => Promise.resolve(settings)),
    () => [],
    {
      takeInput: () => undefined,
      blocked: () => Promise.reject(new WaitCancelled()),
    },
  )
  await expect(third?.route(request, ctx)).rejects.toBeInstanceOf(WaitCancelled)
  park.mockRestore()
})

it("stores v2 task state only when the plan changes it", async () => {
  const [auto] = virtualModels(
    sources(() => Promise.resolve(settings)),
    () => [],
  )
  if (auto === undefined) throw new Error("missing fixture")
  const started = await auto.route(request, ctx)
  expect(started.state).toEqual({
    version: 2,
    task: "id-1",
    unit: "id-2",
    route: { kind: "set", id: "standard" },
    restarts: 0,
    tried: [],
  })
  // Pi compares by identity: handing back its own object appends nothing.
  const stored: unknown = JSON.parse(JSON.stringify(started.state))
  const continued = await auto.route(
    { ...request, reason: "continuation", previous: { model: b }, state: stored },
    ctx,
  )
  expect(continued.state).toBe(stored)
  await expect(auto.route({ ...request, state: { version: 3 } }, ctx)).rejects.toThrow(
    "Adaptive task state: version must be 2",
  )
})

const failedRun: readonly BranchEntry[] = [
  {
    type: "custom",
    customType: "pi.virtual-model-state",
    data: {
      provider: "adaptive",
      modelId: "auto",
      state: {
        version: 2,
        task: "t",
        unit: "u",
        route: { kind: "set", id: "standard" },
        restarts: 0,
        tried: [],
      },
    },
  },
  { type: "message", message: { role: "user" } },
  {
    type: "message",
    message: {
      role: "assistant",
      provider: "local",
      model: "b",
      stopReason: "error",
      errorMessage: "prompt is too long: 9000 tokens > 8000 maximum",
    },
  },
]
function settle(
  model: { provider: string; id: string } | undefined,
  hasUI = true,
  run: readonly BranchEntry[] = failedRun,
) {
  const notices: string[] = []
  return {
    notices,
    ctx: {
      ...ctx,
      sessionManager: { getBranch: () => run },
      model,
      hasUI,
      ui: {
        notify: (message: string) => {
          notices.push(message)
        },
      },
    },
  }
}

it("does not escalate capability failures and surfaces bad work without a continuation", async () => {
  for (const hasUI of [true, false]) {
    const sent: unknown[] = []
    const { ctx: settled, notices } = settle({ provider: "adaptive", id: "auto" }, hasUI)
    await afterRun(
      { aborted: false },
      settled,
      sources(() => Promise.resolve(settings)),
      (message) => sent.push(message),
    )
    expect(sent).toEqual([])
    expect(notices).toEqual([])
  }
})

it("clears a served wake lineage when the resumed run succeeds", async () => {
  const woken: BranchEntry = {
    type: "custom",
    customType: "pi.virtual-model-state",
    data: {
      provider: "adaptive",
      modelId: "auto",
      state: {
        version: 2,
        task: "t",
        unit: "u9",
        route: { kind: "set", id: "standard" },
        restarts: 0,
        tried: [],
        wakeToken: "p1",
      },
    },
  }
  const success: readonly BranchEntry[] = [
    woken,
    { type: "message", message: { role: "user" } },
    {
      type: "message",
      message: { role: "assistant", provider: "local", model: "a", stopReason: "stop" },
    },
  ]
  const cleared: string[] = []
  await afterRun(
    { aborted: false },
    settle({ provider: "adaptive", id: "auto" }, true, success).ctx,
    sources(() => Promise.resolve(settings)),
    () => undefined,
    undefined,
    (task) => {
      cleared.push(task)
      return Promise.resolve()
    },
  )
  expect(cleared).toEqual(["t"])
  // Without a clear callback the same success simply stays uncleared.
  await afterRun(
    { aborted: false },
    settle({ provider: "adaptive", id: "auto" }, true, success).ctx,
    sources(() => Promise.resolve(settings)),
    () => undefined,
  )
  expect(cleared).toEqual(["t"])
})

it("never continues aborted, manual, model-pinned or failing-open runs", async () => {
  const sent: unknown[] = []
  const send = (message: unknown) => sent.push(message)
  const read = sources(() => Promise.resolve(settings))
  await afterRun({ aborted: true }, settle({ provider: "adaptive", id: "auto" }).ctx, read, send)
  await afterRun({ aborted: false }, settle({ provider: "local", id: "b" }).ctx, read, send)
  await afterRun({ aborted: false }, settle(undefined).ctx, read, send)
  await afterRun(
    { aborted: false },
    settle({ provider: "adaptive", id: "standard" }).ctx,
    read,
    send,
  )
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined)
  try {
    await afterRun(
      { aborted: false },
      settle({ provider: "adaptive", id: "auto" }).ctx,
      sources(() => Promise.reject(new Error("settings unreadable"))),
      send,
    )
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("settings unreadable"))
  } finally {
    logged.mockRestore()
  }
  expect(sent).toEqual([])
})

const QUOTA = "429 You exceeded your current quota, please check your plan and billing details."
const RATE_LIMITED = "429 Rate limit reached for requests per min"
const auto = { provider: "adaptive", id: "auto" }

it.each(["observe", "off"] as const)(
  "recovers virtual set-routed runs under global %s but never physical selections",
  async (mode) => {
    const run = failedRun.map((entry) =>
      entry.message?.role === "assistant"
        ? {
            ...entry,
            message: {
              ...entry.message,
              errorMessage: RATE_LIMITED,
            },
          }
        : entry,
    )
    const read = sources(() => Promise.resolve({ ...settings, mode }))
    const send = vi.fn()
    await afterRun({ aborted: false }, settle(auto, false, run).ctx, read, send)
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls).toMatchObject([
      [
        {
          customType: "adaptive.continuation",
          display: false,
          details: {
            task: "t",
            route: { kind: "set", id: "standard" },
            restarts: 1,
            tried: [bRef],
          },
        },
      ],
    ])
    send.mockClear()
    await afterRun(
      { aborted: false },
      settle({ provider: "local", id: "b" }, false, run).ctx,
      read,
      send,
    )
    expect(send).not.toHaveBeenCalled()
  },
)

it("never recovers an exact model-pinned task", async () => {
  const branch: readonly BranchEntry[] = [
    {
      type: "custom",
      customType: "pi.virtual-model-state",
      data: {
        provider: "adaptive",
        modelId: "auto",
        state: {
          version: 2,
          task: "t",
          unit: "u",
          restarts: 0,
          tried: [],
        } satisfies TaskState,
      },
    },
    { type: "message", message: { role: "user" } },
    {
      type: "message",
      message: {
        role: "assistant",
        provider: "local",
        model: "b",
        stopReason: "error",
        errorMessage: QUOTA,
      },
    },
  ]
  const send = vi.fn()
  await afterRun(
    { aborted: false },
    settle(auto, false, branch).ctx,
    sources(() => Promise.resolve({ ...settings, pin: { kind: "model", model: bRef } })),
    send,
  )
  expect(send).not.toHaveBeenCalled()
})

it("steers the next admission away from a model another request just saw limited", async () => {
  const file = memoryFile()
  const shared = sources(() => Promise.resolve(twoStandard), undefined, file)
  const [definition] = virtualModels(shared, () => [])
  if (definition === undefined) throw new Error("missing fixture")
  expect((await definition.route(request, ctx)).model.id).toBe("b")
  await recordOutcome(
    {
      role: "assistant",
      provider: "local",
      model: "b",
      stopReason: "error",
      errorMessage: RATE_LIMITED,
    },
    { model: auto, sessionManager: { getBranch: () => [] } },
    shared,
  )
  expect(file.value()).toMatchObject({
    records: [{ key: { providerID: "local", modelID: "b" }, health: "rate_limited" }],
  })
  expect((await definition.route(request, ctx)).model.id).toBe("a")
  await recordOutcome(
    { role: "assistant", provider: "local", model: "b", stopReason: "stop" },
    { model: auto, sessionManager: { getBranch: () => [] } },
    shared,
  )
  expect((await definition.route(request, ctx)).model.id).toBe("b")
})

it("records routed assistant outcomes unless the effective mode is off", async () => {
  const outage = { role: "assistant", provider: "local", model: "b", stopReason: "error" }
  const record = (
    file: JsonFile,
    model: { provider: string; id: string } | undefined,
    mode: Settings["mode"] = "active",
  ) =>
    recordOutcome(
      outage,
      { model, sessionManager: { getBranch: () => [] } },
      sources(() => Promise.resolve({ ...settings, mode }), undefined, file),
    )
  const skipped = memoryFile()
  await record(skipped, { provider: "local", id: "b" }, "off")
  await recordOutcome(
    { ...outage, role: "user" },
    { model: auto, sessionManager: { getBranch: () => [] } },
    sources(() => Promise.resolve(settings), undefined, skipped),
  )
  await recordOutcome(
    { role: "assistant", model: "b", stopReason: "error" },
    { model: auto, sessionManager: { getBranch: () => [] } },
    sources(() => Promise.resolve(settings), undefined, skipped),
  )
  await recordOutcome(
    { ...outage, provider: "adaptive" },
    { model: auto, sessionManager: { getBranch: () => [] } },
    sources(() => Promise.resolve(settings), undefined, skipped),
  )
  await recordOutcome(
    { role: "assistant", provider: "local", stopReason: "error" },
    { model: auto, sessionManager: { getBranch: () => [] } },
    sources(() => Promise.resolve(settings), undefined, skipped),
  )
  await recordOutcome(
    { role: "assistant", provider: "local", model: "b" },
    { model: auto, sessionManager: { getBranch: () => [] } },
    sources(() => Promise.resolve(settings), undefined, skipped),
  )
  expect(skipped.value()).toBeUndefined()
  const unknown = memoryFile()
  await record(unknown, undefined)
  expect(unknown.value()).toMatchObject({ records: [{ key: { modelID: "b" } }] })
  const observe = memoryFile()
  await record(observe, { provider: "local", id: "b" })
  expect(observe.value()).toMatchObject({ records: [{ key: { modelID: "b" } }] })
  const off = memoryFile()
  await record(off, auto, "off")
  expect(off.value()).toMatchObject({ records: [{ key: { modelID: "b" } }] })
})

it("fails open when the shared health file cannot be used", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined)
  try {
    const locked = sources(() => Promise.resolve(settings), undefined, lockedFile)
    const [definition] = virtualModels(locked, () => [])
    expect((await definition?.route(request, ctx))?.model.id).toBe("b")
    await recordOutcome(
      { role: "assistant", provider: "local", model: "b", stopReason: "stop" },
      { model: auto, sessionManager: { getBranch: () => [] } },
      locked,
    )
    expect(logged).toHaveBeenCalledTimes(2)
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("health locked"))
  } finally {
    logged.mockRestore()
  }
})

it("redirects a natively retried infra failure to another model of the same set", async () => {
  const [definition] = virtualModels(
    sources(() => Promise.resolve(twoStandard)),
    () => [],
  )
  if (definition === undefined) throw new Error("missing fixture")
  const state = {
    version: 2,
    task: "t",
    unit: "u",
    route: { kind: "set", id: "standard" },
    restarts: 0,
    tried: [],
  }
  const retried = await definition.route(
    {
      ...request,
      reason: "retry",
      previous: { model: b },
      state,
      failed: {
        model: b,
        message: fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "503 status code (no body)",
        }),
      },
    },
    ctx,
  )
  expect(retried.model.id).toBe("a")
  expect(retried.state).toMatchObject({ tried: [{ providerID: "local", id: "b" }] })
})

function quotaRun(
  restarts: number,
  failed: object = { provider: "local", model: "b" },
): readonly BranchEntry[] {
  return [
    {
      type: "custom",
      customType: "pi.virtual-model-state",
      data: {
        provider: "adaptive",
        modelId: "auto",
        state: {
          version: 2,
          task: "t",
          unit: "u",
          route: { kind: "set", id: "standard" },
          restarts,
          tried: [],
        },
      },
    },
    { type: "message", message: { role: "user" } },
    {
      type: "message",
      message: { role: "assistant", ...failed, stopReason: "error", errorMessage: QUOTA },
    },
  ]
}

it("restarts a run that ended on a non-retried infra failure on the same set, within budget", async () => {
  const sent: unknown[] = []
  const { ctx: settled, notices } = settle({ provider: "adaptive", id: "auto" }, true, quotaRun(0))
  await afterRun(
    { aborted: false },
    settled,
    sources(() => Promise.resolve(twoStandard)),
    (message) => sent.push(message),
  )
  expect(sent).toMatchObject([
    {
      customType: "adaptive.continuation",
      display: false,
      details: {
        task: "t",
        route: { kind: "set", id: "standard" },
        restarts: 1,
        tried: [{ providerID: "local", id: "b" }],
      },
    },
  ])
  expect(notices).toEqual(["Adaptive: b failed; continuing in set standard."])
  const spent: unknown[] = []
  await afterRun(
    { aborted: false },
    settle({ provider: "adaptive", id: "auto" }, true, quotaRun(2)).ctx,
    sources(() => Promise.resolve(twoStandard)),
    (message) => spent.push(message),
  )
  expect(spent).toEqual([])
  const unnamed = settle({ provider: "adaptive", id: "auto" }, true, quotaRun(0, {}))
  await afterRun(
    { aborted: false },
    unnamed.ctx,
    sources(() => Promise.resolve(twoStandard)),
    (message) => spent.push(message),
  )
  expect(spent).toMatchObject([{ details: { restarts: 1, tried: [] } }])
  expect(unnamed.notices).toEqual(["Adaptive: the request failed; continuing in set standard."])
})

it("parks exhausted terminal recovery without adding an early continuation", async () => {
  const send = vi.fn()
  const park = vi.fn(() => Promise.resolve(true))
  const read = sources(() => Promise.resolve(twoStandard))
  const ctx = settle({ provider: "adaptive", id: "auto" }, true, quotaRun(0)).ctx
  await afterRun({ aborted: false }, ctx, read, send, park)
  expect(park).toHaveBeenCalledWith(expect.objectContaining({ restarts: 1 }))
  expect(send).not.toHaveBeenCalled()
  await afterRun(
    { aborted: false },
    settle({ provider: "adaptive", id: "auto" }, true, quotaRun(2)).ctx,
    read,
    send,
    park,
  )
  expect(park).toHaveBeenLastCalledWith(expect.objectContaining({ restarts: 2 }))
  expect(send).not.toHaveBeenCalled()
})
