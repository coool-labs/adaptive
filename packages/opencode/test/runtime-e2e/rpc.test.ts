// covers: ["ADP-030", "ADP-036", "ADP-041", "ADP-051", "ADP-069", "ADP-074"]
import { afterAll, describe, expect, it } from "vitest"
import { rpc, rpcRaw, startHost, type StartedHost } from "./helpers.js"
import type { FakeProviderScript } from "@coool/adaptive-testkit/fake-provider/scenarios"

const successScript: FakeProviderScript = {
  behaviors: [
    {
      body: JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "fake says hi" },
            finish_reason: "stop",
          },
        ],
      }),
    },
  ],
}

const STANDARD_SET = {
  id: "standard",
  label: "Standard",
  description: "Everyday work",
  models: [{ providerID: "fake", id: "fake-model" }],
  agentSelectable: true,
}

describe("runtime e2e: typed rpc surface on a real opencode host", () => {
  const cases: StartedHost[] = []

  const start = async (options: Parameters<typeof startHost>[0] = {}): Promise<StartedHost> => {
    const host = await startHost(options)
    cases.push(host)
    return host
  }

  afterAll(async () => {
    for (const host of cases.reverse()) {
      await host.close()
    }
  })

  it("serves the default settings snapshot on a fresh install", { timeout: 120_000 }, async () => {
    const host = await start()
    const settings = (await rpc(host).settings.get()) as Record<string, unknown>
    expect(settings).toEqual({
      version: 3,
      mode: "observe",
      sets: [
        {
          id: "quick",
          label: "Quick",
          description: "Routine edits, mechanical steps, and quick lookups.",
          models: [],
          agentSelectable: true,
        },
        {
          id: "standard",
          label: "Standard",
          description: "The everyday default for implementation, debugging, and reviews.",
          models: [],
          agentSelectable: true,
        },
        {
          id: "advanced",
          label: "Advanced",
          description: "Multi-step design, broad refactors, and hard debugging.",
          models: [],
          agentSelectable: true,
        },
      ],
      defaultSetId: "standard",
      pin: { kind: "off" },
      inviteDismissed: false,
      retiredSetIds: [],
    })
  })

  it("persists a valid patch and mirrors it in status", { timeout: 120_000 }, async () => {
    const host = await start()
    const patch = (await rpc(host).settings.set({
      mode: "active",
      sets: [STANDARD_SET],
      defaultSetId: "standard",
      pin: { kind: "model", model: { providerID: "fake", id: "fake-model" } },
    })) as { ok: boolean; settings: Record<string, unknown> }
    expect(patch.ok).toBe(true)

    const settings = (await rpc(host).settings.get()) as {
      mode: string
      pin: unknown
      defaultSetId: string | null
      sets: unknown[]
    }
    expect(settings.mode).toBe("active")
    expect(settings.pin).toEqual({ kind: "model", model: { providerID: "fake", id: "fake-model" } })
    expect(settings.defaultSetId).toBe("standard")
    expect(settings.sets).toEqual([STANDARD_SET])

    const status = (await rpc(host).status.get()) as {
      mode: string
      pin: unknown
      defaultSetId: string | null
      sets: {
        id: string
        isDefault: boolean
        resources: {
          ref: { id: string }
          health: string
          breaker: string
          windowed: boolean
          windowUntil: number | null
          usedPercent: number | null
          resetAt: number | null
        }[]
      }[]
      parked: number
    }
    expect(status.mode).toBe("active")
    expect(status.pin).toEqual({ kind: "model", model: { providerID: "fake", id: "fake-model" } })
    expect(status.defaultSetId).toBe("standard")
    expect(status.sets.find((set) => set.id === "standard")).toEqual({
      id: "standard",
      label: "Standard",
      description: "Everyday work",
      exists: true,
      isDefault: true,
      agentSelectable: true,
      resources: [
        {
          ref: { providerID: "fake", id: "fake-model" },
          health: "healthy",
          breaker: "closed",
          windowed: false,
          windowUntil: null,
          usedPercent: null,
          resetAt: null,
        },
      ],
    })
    expect(status.parked).toBe(0)
  })

  it(
    "reports per-field errors for an invalid patch and changes nothing",
    { timeout: 120_000 },
    async () => {
      const host = await start()
      await rpc(host).settings.set({ mode: "active" })
      const rejected = (await rpc(host).settings.set({ mode: "bogus" })) as {
        ok: boolean
        errors: string[]
      }
      expect(rejected.ok).toBe(false)
      expect(rejected.errors.length).toBeGreaterThan(0)
      const settings = (await rpc(host).settings.get()) as { mode: string }
      expect(settings.mode).toBe("active")

      // A default naming a pin-only set is a per-field error and persists nothing.
      const pinOnly = (await rpc(host).settings.set({
        sets: [
          STANDARD_SET,
          {
            id: "pin-only",
            label: "Pin only",
            description: "Manual only",
            models: [{ providerID: "fake", id: "fake-model" }],
            agentSelectable: false,
          },
        ],
        defaultSetId: "pin-only",
      })) as { ok: boolean; errors: string[] }
      expect(pinOnly.ok).toBe(false)
      expect(pinOnly.errors.join(" ")).toContain("Pin only")
      const after = (await rpc(host).settings.get()) as {
        defaultSetId: string | null
        sets: unknown[]
      }
      expect(after.defaultSetId).toBe("standard")
      expect(after.sets).toHaveLength(3)
    },
  )

  it("rejects wire-level invalid input at the schema gate", { timeout: 120_000 }, async () => {
    const host = await start()
    const badPatch = await rpcRaw(host, "settings.set", { input: "not an object" })
    expect(badPatch.ok).toBe(false)
    const badVoid = await rpcRaw(host, "settings.get", { input: { unexpected: true } })
    expect(badVoid.ok).toBe(false)
    const goodVoid = await rpcRaw(host, "settings.get", {})
    expect(goodVoid.ok).toBe(true)
    for (const method of ["session-mode.get", "session-pin.get"]) {
      for (const sessionID of ["", "s".repeat(129)]) {
        const response = await rpcRaw(host, method, { input: { sessionID } })
        // The host rejects gated input with a non-2xx wire error (same shape
        // as the badPatch/badVoid cases above), so the HTTP status is the
        // contract here.
        expect(response.ok).toBe(false)
      }
    }
    const badPin = await rpcRaw(host, "session-pin.set", {
      input: { sessionID: "ses_1", pin: { kind: "tier", tier: "quick" } },
    })
    expect(badPin.ok).toBe(false)
    const oldRouteMethod = await rpcRaw(host, "route-request.get", {
      input: { sessionID: "ses_1" },
    })
    expect(oldRouteMethod.ok).toBe(false)
  })

  it(
    "lists receipts with identities that agree with the status count",
    { timeout: 120_000 },
    async () => {
      const host = await start({ script: successScript })
      await rpc(host).settings.set({
        mode: "active",
        sets: [STANDARD_SET],
        defaultSetId: "standard",
      })
      await host.run({ text: "hi" })
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const list = (await rpc(host).receipts.list()) as {
        id: number
        sessionID: string
        decision: { kind: string }
      }[]
      expect(Array.isArray(list)).toBe(true)
      expect(list.length).toBeGreaterThan(0)
      for (const receipt of list) {
        expect(typeof receipt.id).toBe("number")
        expect(receipt.sessionID.startsWith("ses_")).toBe(true)
        expect(typeof receipt.decision.kind).toBe("string")
      }
      const status = (await rpc(host).status.get()) as { receipts: number }
      expect(status.receipts).toBe(list.length)
    },
  )
})
