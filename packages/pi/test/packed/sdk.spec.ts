// covers: ["ADP-001", "ADP-002", "ADP-003", "ADP-005", "ADP-010", "ADP-011", "ADP-013", "ADP-014", "ADP-015", "ADP-016", "ADP-017", "ADP-018", "ADP-019", "ADP-021", "ADP-022", "ADP-023", "ADP-024", "ADP-026", "ADP-027", "ADP-028", "ADP-029", "ADP-030", "ADP-031", "ADP-044", "ADP-051", "ADP-054", "ADP-055", "ADP-057", "ADP-058", "ADP-059", "ADP-060", "ADP-061", "ADP-062", "ADP-064", "ADP-066", "ADP-067", "ADP-070", "ADP-071", "ADP-072", "ADP-073", "ADP-074"]
import assert from "node:assert/strict"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent"
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai"

const cwd = process.cwd()
const agentDir = process.env["PI_CODING_AGENT_DIR"]
const extension = process.env["PI_MATRIX_EXTENSION"]
assert.ok(agentDir)
assert.ok(extension)
const settingsPath = join(agentDir, "adaptive/settings.json")
const originalSettings = readFileSync(settingsPath, "utf8")
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function ref(id: string) {
  return { providerID: "adaptive-faux", id }
}
function v3(overrides: Record<string, unknown> = {}) {
  return {
    version: 3,
    mode: "active",
    inviteDismissed: true,
    defaultSetId: "standard",
    pin: { kind: "off" },
    sets: [
      {
        id: "quick",
        label: "Quick",
        description: "Routine work",
        models: [ref("quick")],
        agentSelectable: true,
      },
      {
        id: "standard",
        label: "Standard",
        description: "Everyday work",
        models: [ref("standard"), ref("standard-b")],
        agentSelectable: true,
      },
      {
        id: "advanced",
        label: "Advanced",
        description: "Hard work",
        models: [ref("advanced")],
        agentSelectable: true,
      },
      {
        id: "manual",
        label: "Manual",
        description: "Pin only",
        models: [ref("manual-physical")],
        agentSelectable: false,
      },
    ],
    ...overrides,
  }
}
const runtime = await ModelRuntime.create({
  authPath: join(cwd, "sdk-auth.json"),
  modelsPath: null,
  modelsStorePath: join(cwd, "sdk-models.json"),
  refreshOnCreate: false,
})
const faux = fauxProvider({
  provider: "adaptive-faux",
  models: [
    ...["quick", "standard", "standard-b", "advanced", "manual-physical"].map((id) => ({ id })),
    { id: "standard-small", contextWindow: 16 },
  ],
})
runtime.registerNativeProvider(faux.provider)
await runtime.setRuntimeApiKey("adaptive-faux", "local-faux-test-data")
await runtime.refresh()
let directDemandCharacters = 0
const resolveModel = runtime.resolveModel.bind(runtime)
runtime.resolveModel = (model, messages, options) => {
  if (options.reason === "direct") directDemandCharacters = JSON.stringify(messages).length
  return resolveModel(model, messages, options)
}
let probes = 0
const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  additionalExtensionPaths: [extension],
  extensionFactories: [
    (pi) => {
      pi.registerTool({
        name: "matrix_probe",
        label: "Matrix probe",
        description: "Local durable side effect",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        execute: () => {
          probes += 1
          return Promise.resolve({ content: [{ type: "text", text: "PROBE_OK" }], details: {} })
        },
      })
    },
  ],
})
await loader.reload()
assert.equal(loader.getExtensions().errors.length, 0)
const physical = runtime.getModel("adaptive-faux", "manual-physical")
assert.ok(physical)
const { session } = await createAgentSession({
  cwd,
  agentDir,
  modelRuntime: runtime,
  model: physical,
  resourceLoader: loader,
  sessionManager: SessionManager.inMemory(cwd),
  settingsManager: SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 128, reserveTokens: 256 },
    retry: { enabled: true, baseDelayMs: 1, maxRetries: 2 },
  }),
})
const models: string[] = []
session.subscribe((event) => {
  if (event.type === "message_end" && event.message.role === "assistant")
    models.push(event.message.model)
})
try {
  await session.bindExtensions({})
  session.setActiveToolsByName([])
  assert.equal(runtime.getModel("adaptive", "quick"), undefined)
  assert.equal(runtime.getModel("adaptive", "standard"), undefined)
  assert.equal(runtime.getModel("adaptive", "advanced"), undefined)
  const auto = runtime.getModel("adaptive", "auto")
  assert.ok(auto)
  await session.setModel(auto)
  faux.setResponses([fauxAssistantMessage("MATRIX_OK")])
  await session.prompt("Exercise packed routing")
  assert.equal(models.at(-1), "standard")

  session.setActiveToolsByName(["matrix_probe"])
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("matrix_probe", {})]),
    fauxAssistantMessage("MATRIX_OK"),
  ])
  await session.prompt("Exercise one local side effect")
  assert.equal(probes, 1)
  assert.deepEqual(models.slice(-2), ["standard", "standard"])
  session.setActiveToolsByName([])

  // Compaction's direct request has no separate tier and uses the configured default set.
  faux.setResponses([fauxAssistantMessage("MATRIX_OK")])
  await session.prompt("Compaction demand ".repeat(1024))
  let summaryModel = ""
  faux.setResponses([
    (_context, _options, _state, model) => {
      summaryModel = model.id
      return fauxAssistantMessage("MATRIX_COMPACTED")
    },
  ])
  const compacted = await session.compact()
  assert.equal(summaryModel, "standard", "direct routing must use the selected set, not a tier")
  assert.ok(directDemandCharacters > 16_000, "direct routing did not receive the active context")
  assert.ok(compacted.summary.includes("MATRIX_COMPACTED"))

  // v3 model-set schema controls compatibility, capacity draining and recovery.
  writeFileSync(
    settingsPath,
    JSON.stringify(
      v3({
        sets: v3().sets.map((set) =>
          set.id === "standard"
            ? { ...set, models: [ref("standard-small"), ref("standard")] }
            : set,
        ),
      }),
    ),
  )
  faux.setResponses([fauxAssistantMessage("MATRIX_COMPATIBLE")])
  await session.prompt("Only dispatch a model that fits the active context")
  assert.equal(models.at(-1), "standard", "a preferred but incompatible model was dispatched")

  // Old v2 tier settings still migrate deterministically to v3 sets on read.
  writeFileSync(settingsPath, originalSettings)
  faux.setResponses([fauxAssistantMessage("MATRIX_MIGRATED")])
  await session.prompt("Legacy tier settings still route the migrated set")
  assert.equal(models.at(-1), "standard")

  const capacityPath = join(agentDir, "adaptive/capacity.json")
  const capacity = (usedRatio: number) => ({
    version: 1,
    readings: [
      {
        key: { providerID: "adaptive-faux", modelID: "standard" },
        reading: {
          usedRatio,
          remainingRatio: 1 - usedRatio,
          confidence: "high",
          observedAt: Date.now(),
          resetAt: Date.now() + 60_000,
        },
      },
    ],
  })
  writeFileSync(capacityPath, JSON.stringify(capacity(0.95)))
  faux.setResponses([fauxAssistantMessage("MATRIX_DRAINED")])
  await session.prompt("Do not admit new work to a draining preferred model")
  assert.equal(models.at(-1), "standard-b")
  writeFileSync(capacityPath, JSON.stringify(capacity(0.1)))
  faux.setResponses([fauxAssistantMessage("MATRIX_RECOVERED")])
  await session.prompt("A recovered preferred model returns only at this new safe boundary")
  assert.equal(models.at(-1), "standard")

  const secret = "MATRIX_SECRET_MUST_NOT_LEAK"
  const malformed = JSON.stringify({ version: 999, token: secret })
  writeFileSync(capacityPath, malformed)
  faux.setResponses([
    (context) => {
      assert.ok(
        !JSON.stringify(context).includes(secret),
        "private adapter data entered model context",
      )
      return fauxAssistantMessage("MATRIX_FAIL_OPEN")
    },
  ])
  await session.prompt("An optional capacity failure must fail open without rewriting its file")
  assert.equal(models.at(-1), "standard")
  assert.equal(readFileSync(capacityPath, "utf8"), malformed)
  writeFileSync(capacityPath, JSON.stringify({ version: 1, readings: [] }))

  const receiptsPath = join(agentDir, "adaptive/receipts.json")
  const payload: unknown = JSON.parse(readFileSync(receiptsPath, "utf8"))
  assert.ok(object(payload) && Array.isArray(payload["receipts"]))
  const template: unknown = payload["receipts"].at(-1)
  assert.ok(object(template))
  writeFileSync(
    receiptsPath,
    JSON.stringify({
      version: 2,
      receipts: Array.from({ length: 200 }, (_, index) => ({ ...template, id: index + 1 })),
    }),
  )
  faux.setResponses([fauxAssistantMessage("MATRIX_BOUNDED")])
  await session.prompt("MATRIX_PRIVATE_PROMPT_MUST_NOT_ENTER_RECEIPTS")
  const bounded: unknown = JSON.parse(readFileSync(receiptsPath, "utf8"))
  assert.ok(object(bounded) && Array.isArray(bounded["receipts"]))
  assert.equal(bounded["receipts"].length, 200)
  const oldest: unknown = bounded["receipts"][0]
  const newest: unknown = bounded["receipts"].at(-1)
  assert.ok(object(oldest) && object(newest))
  assert.equal(oldest["id"], 2)
  assert.equal(newest["id"], 201)
  assert.ok(
    !readFileSync(receiptsPath, "utf8").includes("MATRIX_PRIVATE_PROMPT_MUST_NOT_ENTER_RECEIPTS"),
  )
  assert.ok(!readFileSync(receiptsPath, "utf8").includes(secret))

  // Agent catalog/select and session/global pin precedence on the packed artifact.
  writeFileSync(settingsPath, JSON.stringify(v3()))
  session.setActiveToolsByName(["adaptive_model_sets", "adaptive_select_set"])
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("adaptive_model_sets", {})]),
    fauxAssistantMessage([fauxToolCall("adaptive_select_set", { setId: "quick", target: "self" })]),
    fauxAssistantMessage("MATRIX_SELECTED"),
  ])
  await session.prompt("Catalog and select quick")
  faux.setResponses([fauxAssistantMessage("MATRIX_OK")])
  await session.prompt("Use selected quick")
  assert.equal(models.at(-1), "quick")
  faux.setResponses([fauxAssistantMessage("MATRIX_OK")])
  await session.prompt("Back to default")
  assert.equal(models.at(-1), "standard")
  session.setActiveToolsByName([])

  session.sessionManager.appendCustomEntry("adaptive.session", {
    version: 2,
    pin: { kind: "set", setId: "advanced" },
  })
  faux.setResponses([fauxAssistantMessage("MATRIX_OK")])
  await session.prompt("Session pin")
  assert.equal(models.at(-1), "advanced")
  writeFileSync(settingsPath, JSON.stringify(v3({ pin: { kind: "set", setId: "quick" } })))
  faux.setResponses([fauxAssistantMessage("MATRIX_OK")])
  await session.prompt("Global pin wins")
  assert.equal(models.at(-1), "quick")
  writeFileSync(settingsPath, JSON.stringify(v3({ defaultSetId: "standard" })))
  faux.setResponses([fauxAssistantMessage("MATRIX_OK")])
  await session.prompt("Dormant session pin returns")
  assert.equal(models.at(-1), "advanced")

  // Exact model pin routes that model; an invalid model pin stays a visible error.
  session.sessionManager.appendCustomEntry("adaptive.session", {
    version: 2,
    pin: { kind: "off" },
  })
  writeFileSync(
    settingsPath,
    JSON.stringify(v3({ pin: { kind: "model", model: ref("standard-b") } })),
  )
  faux.setResponses([fauxAssistantMessage("MATRIX_OK")])
  await session.prompt("Exact model pin")
  assert.equal(models.at(-1), "standard-b")

  // Broken set pin parks visibly and never falls back to another set.
  writeFileSync(settingsPath, JSON.stringify(v3({ pin: { kind: "set", setId: "gone" } })))
  await session.prompt("Broken set pin")
  assert.match(
    String(
      session.agent.state.messages.filter((message) => message.role === "assistant").at(-1)
        ?.errorMessage,
    ),
    /broken-pin/,
  )
  const parked: unknown = JSON.parse(readFileSync(join(agentDir, "adaptive/parked.json"), "utf8"))
  assert.ok(object(parked) && Array.isArray(parked["records"]))
  assert.ok(
    parked["records"].some(
      (record) =>
        object(record) &&
        object(record["route"]) &&
        record["route"]["id"] === "gone" &&
        record["reason"] === "broken-pin",
    ),
  )
  rmSync(join(agentDir, "adaptive/parked.json"), { force: true })
  writeFileSync(settingsPath, originalSettings)

  await session.setModel(physical)
  faux.setResponses([fauxAssistantMessage("MATRIX_OK")])
  await session.prompt("Manual physical takeover")
  assert.equal(models.at(-1), "manual-physical")
  assert.ok(faux.state.callCount >= 19)
  console.log(
    JSON.stringify({
      surface: "sdk",
      models,
      probes,
      summaryModel,
      directDemandCharacters,
      result: "PASS",
    }),
  )
} finally {
  writeFileSync(settingsPath, originalSettings)
  session.dispose()
}
