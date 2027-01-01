// covers: ["ADP-062"]
import { expect, it } from "vitest"
import { fauxProvider } from "@earendil-works/pi-ai"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import type { ModelSet, Settings } from "@coool/adaptive-core/state/settings/types"
import { doctorLines } from "@coool/adaptive-core/flow/doctor"
import { buildStatus, type StatusSnapshot, type ResourceStatus } from "@coool/adaptive-core/status"
import { DEFAULT_HEALTH_CONFIG, ResourceHealthRegistry } from "@coool/adaptive-core/health/index"
import { versionChecks } from "../src/ui/doctor.js"
import { doctorChecks, type DoctorOptions } from "../src/host/doctor.js"

it("distinguishes supported range from actual matrix evidence without fabricating tested-up-to", () => {
  expect(versionChecks("1.5.0", "1.5.0", "1.5.0").every((check) => check.state === "ok")).toBe(true)
  expect(doctorLines(versionChecks("1.6.0", "1.5.0", "1.5.0")).join("\n")).toContain(
    "newer than last tested",
  )
  expect(versionChecks("1.5.1", "1.5.0", "1.5.0").at(-1)?.state).toBe("warning")
  expect(versionChecks("1.5.0", "1.5.0", undefined).at(-1)?.message).toContain("not recorded")
  expect(versionChecks("1.5.0", "1.5.0", "bad").at(-1)?.state).toBe("warning")
  for (const version of ["1.4.0", "2.0.0", "0.9.0"])
    expect(versionChecks(version, "1.5.0", "1.5.0")[0]?.state).toBe("error")
  expect(versionChecks("1.5.0-rc", "1.5.0", undefined)[0]?.state).toBe("warning")
  expect(versionChecks("1.5.0", "bad", undefined)[0]?.state).toBe("warning")
})

function resource(id: string, health: ResourceStatus["health"]): ResourceStatus {
  return {
    ref: { providerID: "local", id },
    health,
    breaker: "closed",
    windowed: false,
    windowUntil: null,
    usedPercent: null,
    resetAt: null,
  }
}

function sets(config: readonly (readonly [string, readonly string[]])[]): ModelSet[] {
  return config.map(([id, models]) => ({
    id,
    label: id.charAt(0).toUpperCase() + id.slice(1),
    description: "",
    models: models.map((model) => ({ providerID: "local", id: model })),
    agentSelectable: true,
  }))
}

function status(overrides: Partial<StatusSnapshot> = {}): () => Promise<StatusSnapshot> {
  const settings: Settings = {
    ...defaultSettings(),
    sets: sets([
      ["quick", ["a"]],
      ["standard", ["b"]],
      ["advanced", ["m"]],
    ]),
  }
  const registry = new ResourceHealthRegistry(() => 1_000, DEFAULT_HEALTH_CONFIG)
  registry.observe({
    kind: "failure",
    key: { providerID: "local", modelID: "b" },
    category: "quota_exhausted",
    definitive: true,
    retryAfterMs: 60_000,
  })
  return () =>
    Promise.resolve({
      ...buildStatus({
        settings,
        health: registry.snapshot(),
        capacity: {},
        parked: 2,
        waiting: [],
        held: [],
        requestedRoutes: [],
        receipts: 0,
      }),
      ...overrides,
    })
}

function options(): DoctorOptions {
  const provider = fauxProvider({ provider: "local", models: [{ id: "a" }, { id: "b" }] })
  const base = provider.models[0]
  const virtual = { ...base, id: "auto", provider: "adaptive", api: "pi-virtual" }
  const models = [...provider.models, virtual]
  return {
    version: "1.5.0",
    minimum: "1.5.0",
    testedUpTo: "1.5.0",
    registry: {
      getAll: () => models,
      find: (provider, id) =>
        models.find((model) => model.provider === provider && model.id === id),
      hasConfiguredAuth: (model) => model.id !== "b",
      getRegisteredProviderConfig: () => undefined,
    },
    settings: () =>
      Promise.resolve({
        ...defaultSettings(),
        sets: sets([
          ["quick", ["a"]],
          ["standard", ["b"]],
          ["advanced", ["missing"]],
        ]),
      }),
    capabilities: () => Promise.resolve([{ providerID: "local", id: "a", tools: true }]),
    storage: () => Promise.resolve(),
    status: status(),
  }
}

it("reports credentials, capability gaps, storage, health and parked work with remedies", async () => {
  const checks = await doctorChecks(options())
  const text = doctorLines(checks).join("\n")
  expect(text).toContain("All Adaptive models registered")
  expect(text).toContain("Credentials configured for 1 model\n")
  expect(text).toContain("/login local")
  expect(text).toContain("model missing")
  expect(text).toContain("Tool support not declared: local/b, local/missing")
  expect(text).not.toContain("local/a: tool")
  expect(text).toContain("exclusive lock works")
  expect(text).toContain("Health: 1 model limited")
  expect(text).toContain("2 parked tasks")
  expect(
    checks.filter((check) => check.state !== "ok").every((check) => check.action !== undefined),
  ).toBe(true)
})

it("checks empty sets, no parked work, registration and potential router conflicts without exposing configs", async () => {
  const base = options()
  const models = base.registry.getAll()
  const first = models[0]
  if (first === undefined) throw new Error("faux model missing")
  const empty = {
    ...defaultSettings(),
    sets: sets([
      ["quick", []],
      ["standard", []],
      ["advanced", []],
    ]),
  }
  const checks = await doctorChecks({
    ...base,
    settings: () => Promise.resolve(empty),
    status: status({
      sets: [
        {
          id: "quick",
          label: "Quick",
          description: "",
          exists: true,
          isDefault: false,
          agentSelectable: true,
          resources: [resource("a", "healthy")],
        },
      ],
      parked: 0,
    }),
    registry: {
      ...base.registry,
      find: () => undefined,
      getAll: () => [...models, { ...first, provider: "other", api: "pi-virtual" }],
      getRegisteredProviderConfig: () => ({
        apiKey: "SECRET",
        streamSimple: () => {
          throw new Error("not invoked")
        },
      }),
    },
  })
  const text = doctorLines(checks).join("\n")
  expect(text).toContain("Missing Adaptive models")
  expect(text).toContain("No default set")
  expect(text).toContain("Other router model")
  expect(text).toContain("Custom request handler")
  expect(text).toContain("No parked work")
  expect(text).toContain("Health: no models limited")
  expect(text).not.toContain("No health action needed")
  expect(text).not.toContain("SECRET")
})

it("uses fixed secret-free error copy for every optional probe failure", async () => {
  const fail = () => Promise.reject(new Error("SECRET"))
  const base = options()
  const text = doctorLines(
    await doctorChecks({ ...base, settings: fail, storage: fail, status: fail }),
  ).join("\n")
  expect(text).not.toContain("SECRET")
  expect(text).toContain("Settings or capabilities could not be read")
  expect(text).toContain("lock unavailable")
  expect(text).toContain("Health or parked work could not be read")
  expect(doctorLines(await doctorChecks({ ...base, capabilities: fail })).join("\n")).not.toContain(
    "SECRET",
  )
})
