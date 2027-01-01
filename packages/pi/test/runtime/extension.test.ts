// covers: ["ADP-001", "ADP-002", "ADP-003", "ADP-010", "ADP-011", "ADP-013", "ADP-014", "ADP-015", "ADP-016", "ADP-017", "ADP-018", "ADP-019", "ADP-022", "ADP-023", "ADP-024", "ADP-026", "ADP-027", "ADP-028", "ADP-029", "ADP-030", "ADP-031", "ADP-032", "ADP-044", "ADP-045", "ADP-051", "ADP-054", "ADP-055", "ADP-056", "ADP-057", "ADP-058", "ADP-059", "ADP-060", "ADP-061", "ADP-062", "ADP-063", "ADP-064", "ADP-066", "ADP-067", "ADP-070", "ADP-071", "ADP-072", "ADP-073", "ADP-074"]
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import type { AgentSession, ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  VERSION,
} from "@earendil-works/pi-coding-agent"
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux"
import type { Settings, SettingsPatch } from "@coool/adaptive-core/state/settings/types"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import { registerAdaptive } from "../../src/host/extension.js"
import { jsonFile, type JsonFile } from "../../src/store.js"
import { readSettings, updateSettings } from "../../src/settings.js"
import { withHealth } from "../../src/health.js"
import { NOTE_ENTRY } from "../../src/host/entries.js"
import type { AdaptiveSources } from "../../src/host/extension.js"

interface Harness {
  readonly cwd: string
  readonly runtime: ModelRuntime
  readonly faux: ReturnType<typeof fauxProvider>
  readonly session: AgentSession
  readonly probeCalls: readonly string[]
  readonly sources: AdaptiveSources
  readonly settingsFile: JsonFile
  readonly shown: readonly string[]
  readonly waits: readonly number[]
  update(patch: SettingsPatch): Promise<boolean>
  setOnWait(callback: (() => void) | undefined): void
}

const starterModels = {
  quick: [{ providerID: "adaptive-faux", id: "quick" }],
  standard: [
    { providerID: "adaptive-faux", id: "standard" },
    { providerID: "adaptive-faux", id: "standard-b" },
  ],
  advanced: [{ providerID: "adaptive-faux", id: "advanced" }],
}
function withSets(
  overrides: Partial<Settings> = {},
  models: Partial<Record<string, { providerID: string; id: string; variant?: string }[]>> = {},
): Settings {
  return {
    ...defaultSettings(),
    inviteDismissed: true,
    mode: "active",
    ...overrides,
    sets:
      overrides.sets ??
      defaultSettings().sets.map((set) => ({
        ...set,
        models: models[set.id] ?? starterModels[set.id as "quick" | "standard" | "advanced"],
      })),
  }
}
const settings = withSets()

/** Scripted answers for the dialogs of an RPC-style host; omitted means no UI. */
interface Dialogs {
  select(title: string, options: readonly string[]): string | undefined
  confirm(title: string, message: string, harness: Pick<Harness, "settingsFile">): Promise<boolean>
  input?(title: string, placeholder?: string): string | undefined
}

interface SessionOptions {
  readonly settings?: Settings
  readonly dialogs?: Dialogs
  readonly retry?: boolean
}

/** A real Pi 1.5 session with Adaptive and a scripted local faux provider. */
async function withSession(
  run: (harness: Harness) => Promise<void>,
  options: SessionOptions = {},
): Promise<void> {
  const routed = options.settings ?? settings
  const cwd = await mkdtemp(join(tmpdir(), "adaptive-pi-sdk-"))
  try {
    const runtime = await ModelRuntime.create({
      authPath: join(cwd, "auth.json"),
      modelsPath: null,
      modelsStorePath: join(cwd, "models.json"),
      refreshOnCreate: false,
    })
    const faux = fauxProvider({
      provider: "adaptive-faux",
      models: [
        { id: "quick" },
        { id: "standard" },
        { id: "standard-b" },
        { id: "advanced" },
        { id: "manual-physical" },
        { id: "focus" },
      ],
    })
    runtime.registerNativeProvider(faux.provider)
    await runtime.setRuntimeApiKey("adaptive-faux", "local-faux-test-data")
    await runtime.refresh()
    let ids = 0
    const settingsFile = jsonFile(join(cwd, "adaptive", "settings.json"))
    await settingsFile.update(() => ({ next: routed, result: undefined }))
    const shown: string[] = []
    const probeCalls: string[] = []
    const waits: number[] = []
    let now = 1_000
    let onWait: (() => void) | undefined
    let sources: AdaptiveSources | undefined
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        (pi) => {
          const resolved: AdaptiveSources = {
            capacity: { file: jsonFile(join(cwd, "adaptive", "capacity.json")), clock: () => now },
            settings: () => readSettings(settingsFile),
            capabilities: () =>
              Promise.resolve(
                faux.models.map((model) => ({
                  providerID: model.provider,
                  id: model.id,
                  tools: true,
                })),
              ),
            newId: () => {
              ids += 1
              return `id-${String(ids)}`
            },
            health: {
              file: jsonFile(join(cwd, "adaptive", "health.json")),
              clock: () => now,
              newId: () => {
                ids += 1
                return `probe-${String(ids)}`
              },
            },
            receipts: jsonFile(join(cwd, "adaptive", "receipts.json")),
            preferences: jsonFile(join(cwd, "adaptive", "preferences.json")),
            parking: {
              file: jsonFile(join(cwd, "adaptive", "parked.json")),
              clock: () => now,
              timer: (callback, delay) => {
                waits.push(delay)
                let cancelled = false
                queueMicrotask(() => {
                  onWait?.()
                  if (!cancelled) {
                    now += delay
                    callback()
                  }
                })
                return () => {
                  cancelled = true
                }
              },
            },
          }
          sources = resolved
          registerAdaptive(pi, resolved, {
            settings: settingsFile,
            capabilities: jsonFile(join(cwd, "adaptive", "capabilities.json")),
            version: VERSION,
            minimum: "1.5.0",
            testedUpTo: undefined,
          })
          pi.registerTool({
            name: "adaptive_test_probe",
            label: "Probe",
            description: "Deterministic local tool fixture",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            execute: () => {
              probeCalls.push("probe")
              return Promise.resolve({ content: [{ type: "text", text: "PROBE_OK" }], details: {} })
            },
          })
        },
      ],
    })
    await loader.reload()
    const physical = runtime.getModel("adaptive-faux", "manual-physical")
    if (physical === undefined) throw new Error("faux model missing")
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      modelRuntime: runtime,
      model: physical,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: options.retry ?? false, maxRetries: 3, baseDelayMs: 1 },
      }),
    })
    try {
      const dialogs = options.dialogs
      const base = session.extensionRunner.getUIContext()
      const harnessSettings = { settingsFile }
      await session.bindExtensions(
        dialogs === undefined
          ? {}
          : {
              mode: "rpc",
              uiContext: {
                ...base,
                select: (title, choices) => {
                  shown.push(`${title}\n${choices.join("\n")}`)
                  return Promise.resolve(dialogs.select(title, choices))
                },
                confirm: (title, message) => {
                  shown.push(`${title}\n${message}`)
                  return dialogs.confirm(title, message, harnessSettings)
                },
                input: (title, placeholder) => {
                  shown.push(`${title}\n${placeholder ?? ""}`)
                  return Promise.resolve(dialogs.input?.(title, placeholder) ?? undefined)
                },
                notify: (message) => {
                  shown.push(message)
                },
              } satisfies ExtensionUIContext,
            },
      )
      session.setActiveToolsByName([])
      if (sources === undefined) throw new Error("sources missing")
      await run({
        cwd,
        runtime,
        faux,
        session,
        probeCalls,
        sources,
        settingsFile,
        shown,
        waits,
        async update(patch) {
          const result = await updateSettings(settingsFile, patch)
          return result.ok
        },
        setOnWait: (callback) => {
          onWait = callback
        },
      })
    } finally {
      session.dispose()
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

async function selectVirtual(harness: Harness): Promise<void> {
  const virtual = harness.runtime.getModel("adaptive", "auto")
  if (virtual === undefined) throw new Error("missing virtual auto")
  await harness.session.setModel(virtual)
}

function assistants(session: AgentSession) {
  return session.agent.state.messages.filter((message) => message.role === "assistant")
}
function toolResults(
  session: AgentSession,
  name: string,
): readonly { readonly details: unknown }[] {
  const found: { readonly details: unknown }[] = []
  for (const message of session.agent.state.messages) {
    if (message.role !== "toolResult" || message.toolName !== name) continue
    found.push({
      details: "details" in message ? message.details : undefined,
    })
  }
  return found
}
function outcomes(session: AgentSession) {
  return session.sessionManager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "assistant"
        ? [[entry.message.model, entry.message.stopReason]]
        : [],
    )
}
function continuations(session: AgentSession) {
  return session.sessionManager
    .getBranch()
    .filter(
      (entry) => entry.type === "custom_message" && entry.customType === "adaptive.continuation",
    )
}
function notes(session: AgentSession): string[] {
  return session.sessionManager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "custom" &&
      entry.customType === NOTE_ENTRY &&
      typeof entry.data === "object" &&
      entry.data !== null &&
      "text" in entry.data &&
      typeof entry.data.text === "string"
        ? [entry.data.text]
        : [],
    )
}
const OUTAGE = "503 status code (no body)"
const RATE_LIMITED = "429 Rate limit reached for requests per min"
const QUOTA = "429 You exceeded your current quota, please check your plan and billing details."
const AUTH = "401 Incorrect API key provided: sk-***."
const OVERFLOW = "prompt is too long: 250000 tokens > 200000 maximum"
function failing(errorMessage: string) {
  return fauxAssistantMessage("", { stopReason: "error", errorMessage })
}
async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"))
}

it("loads one virtual model, routes the default set, keeps tool continuations in-unit, and hands off manually", async () => {
  await withSession(async (harness) => {
    const { faux, session, runtime } = harness
    expect(runtime.getModel("adaptive", "quick")).toBeUndefined()
    expect(runtime.getModel("adaptive", "standard")).toBeUndefined()
    expect(runtime.getModel("adaptive", "advanced")).toBeUndefined()
    expect(runtime.getModel("adaptive", "auto")).toBeDefined()
    await selectVirtual(harness)
    faux.setResponses([fauxAssistantMessage("Answered")])
    await session.prompt("Test routing")
    expect(assistants(session).at(-1)).toMatchObject({ model: "standard", stopReason: "stop" })
    expect(notes(session)).toContain("set standard → adaptive-faux/standard")
    session.setActiveToolsByName(["adaptive_test_probe"])
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("adaptive_test_probe", {})]),
      fauxAssistantMessage("Tool continuation complete"),
    ])
    await session.prompt("Call the local probe")
    expect(harness.probeCalls).toEqual(["probe"])
    expect(
      assistants(session)
        .slice(-2)
        .map((message) => message.model),
    ).toEqual(["standard", "standard"])
    // A physical model selection hands control back with a paused note.
    const physical = runtime.getModel("adaptive-faux", "manual-physical")
    if (physical === undefined) throw new Error("model missing")
    await session.setModel(physical)
    faux.setResponses([fauxAssistantMessage("Manual choice")])
    await session.prompt("Manual model")
    expect(assistants(session).at(-1)?.model).toBe("manual-physical")
    expect(notes(session)).toContain("Paused · you picked adaptive-faux/manual-physical")
  })
})

it("publishes the agent catalog, selects one set for the next prompt only, replaces pending calls, and revalidates", async () => {
  await withSession(async (harness) => {
    const { faux, session } = harness
    await selectVirtual(harness)
    session.setActiveToolsByName(["adaptive_model_sets", "adaptive_select_set"])
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("adaptive_model_sets", {})]),
      fauxAssistantMessage([
        fauxToolCall("adaptive_select_set", { setId: "quick", target: "self" }),
      ]),
      fauxAssistantMessage("Selected quick"),
    ])
    await session.prompt("Choose a set")
    const catalog = toolResults(session, "adaptive_model_sets").at(-1)
    expect(catalog).toMatchObject({
      details: expect.objectContaining({
        mode: "active",
        locked: false,
        defaultSetId: "standard",
        sets: expect.arrayContaining([
          expect.objectContaining({
            id: "quick",
            models: ["adaptive-faux/quick"],
            default: false,
          }),
          expect.objectContaining({
            id: "standard",
            default: true,
          }),
        ]) as unknown,
      }) as unknown,
    })
    expect(toolResults(session, "adaptive_select_set").at(-1)).toMatchObject({
      details: { setId: "quick" },
    })
    // The selection applies to the next prompt once, then is consumed.
    faux.setResponses([fauxAssistantMessage("Quick answer")])
    await session.prompt("Use quick")
    expect(assistants(session).at(-1)?.model).toBe("quick")
    faux.setResponses([fauxAssistantMessage("Default answer")])
    await session.prompt("Back to default")
    expect(assistants(session).at(-1)?.model).toBe("standard")
    // A later valid call replaces an earlier pending one.
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("adaptive_select_set", { setId: "quick" })]),
      fauxAssistantMessage([fauxToolCall("adaptive_select_set", { setId: "advanced" })]),
      fauxAssistantMessage("Chose advanced last"),
    ])
    await session.prompt("Replace selection")
    faux.setResponses([fauxAssistantMessage("Advanced answer")])
    await session.prompt("Use latest")
    expect(assistants(session).at(-1)?.model).toBe("advanced")
    // An invalid selection at the boundary is discarded in favour of the default.
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("adaptive_select_set", { setId: "quick" })]),
      fauxAssistantMessage("Selected quick again"),
    ])
    await session.prompt("Select quick before it empties")
    await harness.update({
      sets: (await readSettings(harness.settingsFile)).sets.map((set) =>
        set.id === "quick" ? { ...set, models: [] } : set,
      ),
    })
    faux.setResponses([fauxAssistantMessage("Fallback default")])
    await session.prompt("Set vanished")
    expect(assistants(session).at(-1)?.model).toBe("standard")
  })
})

it("keeps agent selection a no-op in Observe/Off and under any active pin", async () => {
  for (const mode of ["observe", "off"] as const) {
    await withSession(
      async (harness) => {
        const { faux, session } = harness
        await selectVirtual(harness)
        session.setActiveToolsByName(["adaptive_select_set"])
        faux.setResponses([
          fauxAssistantMessage([fauxToolCall("adaptive_select_set", { setId: "quick" })]),
          fauxAssistantMessage("No-op"),
        ])
        await session.prompt("Try selecting in inactive mode")
        expect(toolResults(session, "adaptive_select_set").at(-1)?.details).toEqual({})
        faux.setResponses([fauxAssistantMessage("Still default")])
        await session.prompt("Next")
        expect(assistants(session).at(-1)?.model).toBe("standard")
      },
      { settings: withSets({ mode }) },
    )
  }
  await withSession(
    async (harness) => {
      const { faux, session } = harness
      await selectVirtual(harness)
      session.setActiveToolsByName(["adaptive_select_set", "adaptive_model_sets"])
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("adaptive_model_sets", {})]),
        fauxAssistantMessage([fauxToolCall("adaptive_select_set", { setId: "quick" })]),
        fauxAssistantMessage("Pinned"),
      ])
      await session.prompt("Pinned session")
      expect(toolResults(session, "adaptive_model_sets").at(-1)).toMatchObject({
        details: expect.objectContaining({ locked: true }) as unknown,
      })
      expect(toolResults(session, "adaptive_select_set").at(-1)?.details).toEqual({})
      faux.setResponses([fauxAssistantMessage("Pinned answer")])
      await session.prompt("Pinned prompt")
      expect(assistants(session).at(-1)?.model).toBe("advanced")
      // A session pin also locks selection; Observe no-op is discarded on mode change.
      await harness.update({ pin: { kind: "off" } })
      session.sessionManager.appendCustomEntry("adaptive.session", {
        version: 2,
        pin: { kind: "set", setId: "quick" },
      })
      faux.setResponses([fauxAssistantMessage("Session pinned")])
      await session.prompt("Session pin wins")
      expect(assistants(session).at(-1)?.model).toBe("quick")
    },
    { settings: withSets({ pin: { kind: "set", setId: "advanced" } }) },
  )
})

it("applies pin precedence, migrates v1 session tier pins, and holds broken set pins", async () => {
  await withSession(async (harness) => {
    const { faux, session } = harness
    await selectVirtual(harness)
    // Legacy v1 tier patch migrates to the migrated set id.
    session.sessionManager.appendCustomEntry("adaptive.session", {
      version: 1,
      tier: "quick",
    })
    faux.setResponses([fauxAssistantMessage("Legacy session pin")])
    await session.prompt("Legacy branch")
    expect(assistants(session).at(-1)?.model).toBe("quick")
    // Session v2 pin overrides legacy/previous pin; global pin overrides session.
    session.sessionManager.appendCustomEntry("adaptive.session", {
      version: 2,
      pin: { kind: "set", setId: "advanced" },
    })
    faux.setResponses([fauxAssistantMessage("Session pin")])
    await session.prompt("Session pin")
    expect(assistants(session).at(-1)?.model).toBe("advanced")
    await harness.update({ pin: { kind: "set", setId: "standard" } })
    faux.setResponses([fauxAssistantMessage("Global pin")])
    await session.prompt("Global pin")
    expect(assistants(session).at(-1)?.model).toBe("standard")
    await harness.update({ pin: { kind: "off" } })
    faux.setResponses([fauxAssistantMessage("Dormant session pin returns")])
    await session.prompt("Dormant pin applies")
    expect(assistants(session).at(-1)?.model).toBe("advanced")
    // Deleting the pinned set leaves a dangling pin held visibly, never remapped.
    await harness.update({
      sets: (await readSettings(harness.settingsFile)).sets.filter((set) => set.id !== "advanced"),
    })
    faux.setResponses([fauxAssistantMessage("never reached")])
    await session.prompt("Broken pin")
    expect(assistants(session).at(-1)?.stopReason).toBe("error")
    expect(assistants(session).at(-1)?.errorMessage).toContain("broken-pin")
    expect(await readJson(join(harness.cwd, "adaptive", "parked.json"))).toMatchObject({
      records: [
        expect.objectContaining({
          route: { kind: "set", id: "advanced" },
          reason: "broken-pin",
        }) as unknown,
      ],
    })
  })
})

it("routes exact model pins without failover and defers zero-set setups with clear copy", async () => {
  await withSession(
    async (harness) => {
      const { faux, session } = harness
      await selectVirtual(harness)
      faux.setResponses([fauxAssistantMessage("Exact model")])
      await session.prompt("Pinned model")
      expect(assistants(session).at(-1)?.model).toBe("standard-b")
      await harness.update({
        pin: { kind: "model", model: { providerID: "adaptive-faux", id: "ghost" } },
      })
      faux.setResponses([fauxAssistantMessage("never reached")])
      await session.prompt("Missing model pin")
      expect(assistants(session).at(-1)?.stopReason).toBe("error")
      expect(assistants(session).at(-1)?.errorMessage).toContain("pin-unverifiable")
      expect(
        await readFile(join(harness.cwd, "adaptive", "parked.json"), "utf8").catch(() => ""),
      ).toBe("")
    },
    {
      settings: withSets({
        pin: { kind: "model", model: { providerID: "adaptive-faux", id: "standard-b" } },
      }),
    },
  )
  await withSession(
    async (harness) => {
      const { faux, session } = harness
      await selectVirtual(harness)
      faux.setResponses([fauxAssistantMessage("never reached")])
      await session.prompt("No sets configured")
      expect(assistants(session).at(-1)?.stopReason).toBe("error")
      expect(assistants(session).at(-1)?.errorMessage).toContain("not set up")
      expect(faux.state.callCount).toBe(0)
    },
    {
      settings: withSets({ sets: defaultSettings().sets, defaultSetId: "standard" }),
    },
  )
  await withSession(
    async (harness) => {
      const { faux, session } = harness
      await selectVirtual(harness)
      faux.setResponses([fauxAssistantMessage("Fallback configured")])
      await session.prompt("No default but usable sets")
      expect(assistants(session).at(-1)?.model).toBe("quick")
    },
    { settings: withSets({ defaultSetId: null }) },
  )
})

it("onboards with empty starter defaults without guessing models and saves only after consent", async () => {
  let atConfirmation: unknown
  const answers = {
    select: (title: string, options: readonly string[]): string | undefined => {
      if (title.startsWith("Adaptive is installed")) {
        return options.find((option) => option.includes("use Adaptive this session"))
      }
      return undefined
    },
    confirm: async (_title: string, _message: string, harness: Pick<Harness, "settingsFile">) => {
      atConfirmation = await harness.settingsFile.read()
      return true
    },
  }
  await withSession(
    async (harness) => {
      expect(harness.shown[0]).toContain("Adaptive is installed")
      expect(harness.shown[0]).toContain("no models yet")
      expect(harness.shown[0]).toContain("empty model sets")
      expect(atConfirmation).toMatchObject({ version: 3, inviteDismissed: false })
      const saved = await readSettings(harness.settingsFile)
      expect(saved).toMatchObject({
        mode: "observe",
        inviteDismissed: true,
        defaultSetId: "standard",
        pin: { kind: "off" },
      })
      expect(saved.sets.every((set) => set.models.length === 0)).toBe(true)
    },
    {
      settings: { ...defaultSettings() },
      dialogs: answers,
    },
  )
})

it("creates, edits, renames, pins, demotes and deletes model sets through the shared /adaptive flow", async () => {
  const selections: (string | undefined)[] = [
    "Model sets",
    "New model set…",
    "Models (0)",
    "Add model…",
    "adaptive-faux/focus",
    "(model default)",
    "Add model…",
    "adaptive-faux/standard-b",
    "(model default)",
    "adaptive-faux/standard-b",
    "Move to top",
    "Done",
    "Description",
    "Agent can choose: Yes",
    "Agent can choose: No — Pin only",
    "Make default",
    "Agent can choose: Yes",
    "No default",
    "Agent can choose: No — Pin only",
    "Make default",
    "Rename set…",
    "Delete set…",
  ]
  const inputs: (string | undefined)[] = [
    "Focus",
    "Focused work",
    "Focused work description",
    "Focus renamed",
  ]
  const confirmations: boolean[] = [true]
  const dialog: Dialogs = {
    select: (_title, options) => {
      const wanted = selections.shift()
      return wanted === undefined ? undefined : options.find((option) => option.includes(wanted))
    },
    input: () => inputs.shift(),
    confirm: () => Promise.resolve(confirmations.shift() ?? true),
  }
  await withSession(
    async (harness) => {
      const { session } = harness
      session.sessionManager.appendCustomEntry("adaptive.session", { version: 2, mode: "active" })
      await session.prompt("/adaptive")
      const saved = await readSettings(harness.settingsFile)
      expect(saved.sets.find((set) => set.id === "focus")).toBeUndefined()
      expect(saved.defaultSetId).toBe("quick")
      expect(saved.sets.map((set) => set.id)).toEqual(["quick", "standard", "advanced"])
      expect(harness.shown.some((text) => text.includes("Set: Focus"))).toBe(true)
      expect(harness.shown.some((text) => text.includes('The default moves to "Quick"'))).toBe(true)
      expect(harness.shown.some((text) => text.includes("Description"))).toBe(true)
    },
    { settings: withSets(), dialogs: dialog },
  )
})

it("uses direct auxiliary requests without a separate tier and recovers infra failures within the set", async () => {
  await withSession(
    async (harness) => {
      const { faux, session } = harness
      await selectVirtual(harness)
      faux.setResponses([failing(OUTAGE), fauxAssistantMessage("Recovered")])
      await session.prompt("Outage")
      expect(outcomes(session)).toEqual([
        ["standard", "error"],
        ["standard-b", "stop"],
      ])
      expect(faux.state.callCount).toBe(2)
      expect(continuations(session)).toEqual([])
    },
    { settings: withSets(), retry: true },
  )
  await withSession(
    async (harness) => {
      const { faux, session } = harness
      await selectVirtual(harness)
      faux.setResponses([failing(RATE_LIMITED), fauxAssistantMessage("Recovered")])
      await session.prompt("Rate limited")
      expect(outcomes(session)).toEqual([
        ["standard", "error"],
        ["standard-b", "stop"],
      ])
      expect(await readJson(join(harness.cwd, "adaptive", "health.json"))).toMatchObject({
        records: expect.arrayContaining([
          expect.objectContaining({
            key: { providerID: "adaptive-faux", modelID: "standard" },
            health: "rate_limited",
          }) as unknown,
        ]) as unknown,
      })
      faux.setResponses([fauxAssistantMessage("Fresh task")])
      await session.prompt("Next task")
      expect(assistants(session).at(-1)?.model).toBe("standard-b")
    },
    { settings: withSets(), retry: true },
  )
  await withSession(
    async (harness) => {
      const { faux, session } = harness
      await selectVirtual(harness)
      faux.setResponses([failing(QUOTA), fauxAssistantMessage("Continued")])
      await session.prompt("Quota")
      expect(outcomes(session)).toEqual([
        ["standard", "error"],
        ["standard-b", "stop"],
      ])
      expect(continuations(session)).toMatchObject([
        {
          display: false,
          details: {
            route: { kind: "set", id: "standard" },
            restarts: 1,
            tried: [{ providerID: "adaptive-faux", id: "standard" }],
          },
        },
      ])
    },
    { settings: withSets({ mode: "observe" }), retry: true },
  )
})

it("never escalates capability failures, auth failures or user aborts, and bounds restarts", async () => {
  await withSession(async (harness) => {
    const { faux, session } = harness
    await selectVirtual(harness)
    faux.setResponses([failing(OVERFLOW), fauxAssistantMessage("never reached")])
    await session.prompt("Hard task")
    expect(outcomes(session)).toEqual([["standard", "error"]])
    expect(continuations(session)).toEqual([])
  })
  await withSession(
    async (harness) => {
      const { faux, session } = harness
      await selectVirtual(harness)
      faux.setResponses([failing(AUTH), fauxAssistantMessage("never reached")])
      await session.prompt("Bad key")
      expect(outcomes(session)).toEqual([["standard", "error"]])
      expect(continuations(session)).toEqual([])
    },
    { settings: withSets(), retry: true },
  )
  await withSession(
    async (harness) => {
      const { faux, session } = harness
      await selectVirtual(harness)
      faux.setResponses([
        async (_context, options) => {
          void session.abort()
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted === true) resolve()
            else
              options?.signal?.addEventListener("abort", () => {
                resolve()
              })
          })
          return fauxAssistantMessage("cut off")
        },
        fauxAssistantMessage("never reached"),
      ])
      await session.prompt("Cancel me")
      await session.waitForIdle()
      expect(outcomes(session)).toEqual([["standard", "aborted"]])
      expect(continuations(session)).toEqual([])
    },
    { settings: withSets(), retry: true },
  )
  await withSession(
    async (harness) => {
      const { faux, session } = harness
      await selectVirtual(harness)
      faux.setResponses([
        failing(OUTAGE),
        failing(OUTAGE),
        failing(OUTAGE),
        fauxAssistantMessage("never reached"),
      ])
      await session.prompt("Flaky")
      expect(outcomes(session)).toHaveLength(3)
      expect(continuations(session)).toHaveLength(2)
    },
    { settings: withSets() },
  )
})

it("parks a headless quota failure with a durable wake, observes manual models, and runs diagnostics", async () => {
  await withSession(
    async (harness) => {
      const { session, faux, sources } = harness
      await selectVirtual(harness)
      await withHealth(sources.health, (registry) => {
        registry.observe({
          kind: "failure",
          key: { providerID: "adaptive-faux", modelID: "standard" },
          category: "quota_exhausted",
          definitive: true,
          retryAfterMs: 180_000,
        })
      })
      faux.setResponses([fauxAssistantMessage("Woke safely")])
      await session.prompt("Never dispatched before the reset")
      await session.waitForIdle()
      expect(faux.state.callCount).toBe(1)
      expect(harness.waits.reduce((sum, delay) => sum + delay, 0)).toBeGreaterThanOrEqual(180_000)
      expect(await readJson(join(harness.cwd, "adaptive", "parked.json"))).toMatchObject({
        records: [{ claimed: true, wakes: 0 }],
      })
    },
    { settings: withSets({}, { standard: [{ providerID: "adaptive-faux", id: "standard" }] }) },
  )
  await withSession(
    async (harness) => {
      const { faux, session } = harness
      faux.setResponses([fauxAssistantMessage("Manual answer")])
      await session.prompt("Manual task")
      expect(assistants(session).map((message) => message.model)).toEqual(["manual-physical"])
      await session.prompt("/adaptive why")
      expect(harness.shown.at(-1)).toContain("Latest decision")
      await session.prompt("/adaptive doctor")
      expect(harness.shown.at(-1)).toContain("Adaptive doctor")
      await session.prompt("/adaptive status")
      expect(harness.shown.some((text) => text.includes("adaptive-faux/standard"))).toBe(true)
    },
    { dialogs: { select: () => undefined, confirm: () => Promise.resolve(false) } },
  )
})

it("supports passive capacity status, custom request handlers, and /adaptive commands with ignored legacy models", async () => {
  await withSession(
    async (harness) => {
      const { session, faux, runtime } = harness
      await selectVirtual(harness)
      const physical = runtime.getModel("adaptive-faux", "standard")
      if (physical === undefined) throw new Error("model missing")
      faux.setResponses([
        async (_context, options) => {
          await options?.onResponse?.(
            {
              status: 200,
              headers: {
                "x-codex-primary-used-percent": "45",
                "x-codex-primary-reset-after-seconds": "60",
              },
            },
            physical,
          )
          return fauxAssistantMessage("Observed")
        },
      ])
      await session.prompt("Capture passive capacity")
      expect(await readJson(join(harness.cwd, "adaptive", "capacity.json"))).toMatchObject({
        readings: [{ key: { providerID: "adaptive-faux" }, reading: { usedRatio: 0.45 } }],
      })
      await session.prompt("/adaptive status")
      expect(harness.shown.some((text) => text.includes("used 45%"))).toBe(true)
    },
    { dialogs: { select: () => undefined, confirm: () => Promise.resolve(false) } },
  )
})
