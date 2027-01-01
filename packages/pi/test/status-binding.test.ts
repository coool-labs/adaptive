// covers: ["ADP-024", "ADP-056", "ADP-059", "ADP-062"]
import { expect, it } from "vitest"
import { ResourceHealthRegistry, DEFAULT_HEALTH_CONFIG } from "@coool/adaptive-core/health/index"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import type { Settings } from "@coool/adaptive-core/state/settings/types"
import { readParked, readStatus } from "../src/host/status.js"
import { memoryFile } from "./support/memory-file.js"

function settings(): Settings {
  return {
    ...defaultSettings(),
    sets: [
      {
        id: "quick",
        label: "Quick",
        description: "",
        models: [{ providerID: "other", id: "m" }],
        agentSelectable: true,
      },
      {
        id: "standard",
        label: "Standard",
        description: "",
        models: [{ providerID: "p", id: "m", variant: "high" }],
        agentSelectable: true,
      },
      { id: "advanced", label: "Advanced", description: "", models: [], agentSelectable: true },
    ],
  }
}

it("shows inherited health and fresh capacity readings, never scheduler signals or stale estimates", async () => {
  const registry = new ResourceHealthRegistry(() => 1000, DEFAULT_HEALTH_CONFIG)
  registry.observe({
    kind: "failure",
    key: { providerID: "p" },
    category: "quota_exhausted",
    definitive: true,
    retryAfterMs: 5000,
  })
  const raw: unknown = JSON.parse(JSON.stringify({ version: 1, records: registry.snapshot() }))
  const sources = {
    settings: () => Promise.resolve(settings()),
    health: { file: memoryFile(raw), clock: () => 1000, newId: () => "probe" },
    capacity: {
      file: memoryFile({
        version: 1,
        readings: [
          {
            key: { providerID: "p" },
            reading: {
              usedRatio: 0.824,
              resetAt: 6000,
              observedAt: 1000,
              confidence: "high",
              evidence: "codex-headers",
            },
          },
        ],
      }),
      clock: () => 1000,
    },
    receipts: memoryFile(),
    parked: memoryFile(),
    effectiveMode: () => "observe" as const,
  }
  const status = await readStatus(sources)
  const standard = status.sets.find((set) => set.id === "standard")
  expect(standard?.resources[0]).toMatchObject({
    health: "quota_exhausted",
    usedPercent: 82,
    resetAt: 6000,
  })
  expect(status.sets.find((set) => set.id === "quick")?.resources[0]).toMatchObject({
    health: "healthy",
    usedPercent: null,
    resetAt: null,
  })
  const stale = await readStatus({
    ...sources,
    capacity: { ...sources.capacity, clock: () => 1_000_000_000 },
  })
  expect(stale.sets.find((set) => set.id === "quick")?.resources[0]).toMatchObject({
    usedPercent: null,
    resetAt: null,
  })
  expect(stale.sets.find((set) => set.id === "standard")?.resources[0]).toMatchObject({
    usedPercent: null,
    resetAt: null,
  })
  const parked = memoryFile({
    version: 1,
    records: [
      {
        session: "s",
        token: "t",
        route: { kind: "set", id: "standard" },
        reason: "all-blocked",
        due: 6000,
        wakes: 0,
        claimed: false,
      },
      {
        session: "claimed",
        token: "c",
        route: { kind: "set", id: "quick" },
        reason: "all-blocked",
        due: 5000,
        wakes: 1,
        claimed: true,
      },
    ],
  })
  expect(await readStatus({ ...sources, parked })).toMatchObject({
    parked: 1,
    waiting: [{ sessionID: "s", route: { kind: "set", id: "standard" }, resumeAt: 6000 }],
    held: [],
  })
})

it("classifies broken pins and deleted-set work as held and keeps missing sets visible", async () => {
  const parked = memoryFile({
    version: 1,
    records: [
      {
        session: "broken",
        token: "t",
        route: { kind: "set", id: "standard" },
        reason: "broken-pin",
        due: 6000,
        wakes: 0,
        claimed: false,
      },
      {
        session: "deleted",
        token: "u",
        route: { kind: "set", id: "gone" },
        reason: "all-blocked",
        due: 7000,
        wakes: 0,
        claimed: false,
      },
    ],
  })
  const status = await readStatus({
    settings: () =>
      Promise.resolve({ ...settings(), pin: { kind: "set" as const, setId: "gone" } }),
    health: { file: memoryFile(), clock: () => 1000, newId: () => "probe" },
    capacity: { file: memoryFile(), clock: () => 1000 },
    receipts: memoryFile(),
    parked,
    effectiveMode: () => "active" as const,
    requestedRoutes: () => [{ kind: "set", id: "pinned-gone" }],
  })
  expect(status.waiting).toEqual([])
  expect(status.held).toEqual([
    { sessionID: "broken", route: { kind: "set", id: "standard" } },
    { sessionID: "deleted", route: { kind: "set", id: "gone" } },
  ])
  expect(status.sets.map((set) => set.id)).toEqual([
    "quick",
    "standard",
    "advanced",
    "gone",
    "pinned-gone",
  ])
  expect(status.sets.find((set) => set.id === "pinned-gone")).toMatchObject({
    exists: false,
    label: "pinned-gone",
  })
})

it("reads parked state strictly without repairing or migrating on disk", async () => {
  expect(await readParked(memoryFile())).toEqual([])
  const legacy = {
    version: 1,
    records: [{ session: "s", token: "t", tier: "standard", due: 6000, wakes: 0, claimed: false }],
  }
  expect(await readParked(memoryFile(legacy))).toEqual([
    {
      session: "s",
      token: "t",
      route: { kind: "set", id: "standard" },
      reason: "all-blocked",
      due: 6000,
      wakes: 0,
      claimed: false,
    },
  ])
  for (const raw of [
    null,
    { version: 2, records: [] },
    { version: 1, records: null },
    { version: 1, records: [null] },
    { version: 1, records: Array.from({ length: 513 }, () => null) },
    { version: 1, records: [{ ...legacy.records[0], extra: true }] },
    {
      version: 1,
      records: [
        {
          ...legacy.records[0],
          route: { kind: "set", id: "standard" },
          reason: "bad",
          tier: undefined,
        },
      ],
    },
  ]) {
    const file = memoryFile(raw)
    await expect(readParked(file)).rejects.toThrow("Adaptive parked")
    expect(file.value()).toBe(raw)
  }
})
