import { expect, it, vi } from "vitest"
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import type { RoutePlan } from "../src/task.js"
import { memoryFile } from "./memory-file.js"
import type * as RoutingModule from "../src/host/routing.js"

const prepared = vi.hoisted(() => ({ plan: undefined as RoutePlan | undefined }))
vi.mock("../src/host/routing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof RoutingModule>()
  return {
    ...actual,
    prepareAdmission: () =>
      Promise.resolve({
        choose: () =>
          Promise.resolve({
            decision: { kind: "park" as const, reason: "all-blocked" as const },
            due: 901_000,
          }),
        plan: prepared.plan,
        models: [],
        state: undefined,
        deferFallback: () => undefined,
      }),
  }
})

const { parkingHandlers } = await import("../src/host/parking.js")

it("returns continue instead of parking when the preview has no task state or set route", async () => {
  prepared.plan = {
    routing: { kind: "defer", reason: "no-default" },
    route: undefined,
    sticky: false,
    exclude: [],
    state: undefined,
  }
  const faux = fauxProvider({ provider: "local", models: [{ id: "a" }] })
  const sources = {
    settings: () => Promise.resolve(defaultSettings()),
    capabilities: () => Promise.resolve([]),
    newId: () => "id",
    health: { file: memoryFile(), clock: () => 1_000, newId: () => "probe" },
    capacity: { file: memoryFile(), clock: () => 1_000 },
    parking: { file: memoryFile(), clock: () => 1_000, timer: () => () => undefined },
    receipts: memoryFile(),
    preferences: memoryFile(),
  }
  const host = {
    getActiveTools: () => [],
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
  }
  const handlers = parkingHandlers(host, sources)
  const ctx = {
    model: { ...faux.models[0], provider: "adaptive", id: "auto" },
    mode: "tui",
    hasUI: true,
    sessionManager: {
      getSessionId: () => "session",
      getBranch: () => [{ type: "message", message: { role: "user" } }],
    },
    modelRegistry: { getAvailable: () => faux.models },
    ui: {
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      setWorkingMessage: vi.fn(),
      confirm: vi.fn(() => Promise.resolve(true)),
      notify: vi.fn(),
    },
  }
  expect(
    await handlers.input({ type: "input", source: "interactive", text: "hello" }, ctx),
  ).toEqual({ action: "continue" })
  handlers.shutdown()
})
