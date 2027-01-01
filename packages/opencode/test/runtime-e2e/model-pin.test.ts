// covers: ["ADP-067", "ADP-069", "ADP-073", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: a model pin routes exactly that model
 * and never fails over to the default set on a provider failure; a pin naming
 * an unknown model defers (`pin-unverifiable`) instead of choosing another.
 */
import { afterAll, describe, expect, it } from "vitest"

import { startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  configureSets,
  pinSession,
  poll,
  receipts,
  reply,
  sessionPinOf,
  setOf,
} from "./sets.js"
import type { FakeProviderScript } from "@coool/adaptive-testkit/fake-provider/scenarios"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const exhausted: FakeProviderScript = {
  behaviors: [
    {
      status: 400,
      body: JSON.stringify({ error: { message: "Model quota exhausted", type: "quota_error" } }),
    },
  ],
}

const modelOf = (call: { body: string }): string | undefined => {
  try {
    const parsed = JSON.parse(call.body) as { model?: unknown }
    return typeof parsed.model === "string" ? parsed.model : undefined
  } catch {
    return undefined
  }
}

const promptOf = (call: { body: string }): string => {
  try {
    const parsed = JSON.parse(call.body) as { messages?: { role?: string; content?: string }[] }
    const last = [...(parsed.messages ?? [])].reverse().find((m) => m.role === "user")
    return typeof last?.content === "string" ? last.content : ""
  } catch {
    return ""
  }
}

describe("runtime e2e: a model pin is exact and never fails over", () => {
  it(
    "keeps a pinned model's quota failure visible instead of switching to the default set",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("premium", "Premium", [MODEL_B])],
        { defaultSetId: "standard" },
      )
      host.provider.setModelScripts({
        "fake-model": reply("host/default success"),
        "fake-model-2": exhausted,
      })

      const session = await host.client.session.create()
      await pinSession(host, session.id, { kind: "model", model: MODEL_B })
      expect(await sessionPinOf(host, session.id)).toEqual({ kind: "model", model: MODEL_B })
      const marker = "model-pin-no-failover-marker"
      await host.client.session.prompt({ sessionID: session.id, text: marker })
      await host.client.session.wait({ sessionID: session.id }).catch(() => undefined)

      const list = await poll(
        () => receipts(host),
        (all) =>
          all.some(
            (receipt) =>
              receipt.sessionID === session.id &&
              receipt.decision.kind === "apply" &&
              receipt.decision.model.id === "fake-model-2",
          ),
        60_000,
      )
      const applied = list.filter(
        (receipt) => receipt.sessionID === session.id && receipt.decision.kind === "apply",
      )
      expect(applied).toHaveLength(1)
      const only = applied[0]
      expect(only?.decision).toMatchObject({
        kind: "apply",
        reason: "pin",
        model: { providerID: "fake", id: "fake-model-2" },
      })
      if (only?.decision.kind !== "apply") return
      expect(only.decision.route).toBeUndefined()
      expect(only.route).toBeUndefined()
      expect(only.outcome).toEqual({ status: "failed", category: "quota_exhausted" })

      // No failover to the default set's model for the pinned turn.
      const promptCalls = host.provider.calls.filter((call) => promptOf(call) === marker)
      expect(promptCalls.length).toBeGreaterThan(0)
      expect(promptCalls.every((call) => modelOf(call) === "fake-model-2")).toBe(true)
      expect(list.some((receipt) => receipt.decision.kind === "escalate")).toBe(false)
    },
  )

  it(
    "defers with pin-unverifiable when the pinned model is not in the inventory",
    { timeout: 120_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      await configureSets(host, [setOf("standard", "Standard", [MODEL_A])], {
        defaultSetId: "standard",
      })
      host.provider.setModelScripts({ "fake-model": reply("host model stands") })

      const session = await host.client.session.create()
      await pinSession(host, session.id, {
        kind: "model",
        model: { providerID: "fake", id: "ghost-model" },
      })
      await host.run({ text: "pinned ghost model", sessionID: session.id })

      const list = await poll(
        () => receipts(host),
        (all) => all.some((receipt) => receipt.sessionID === session.id),
        60_000,
      )
      const decision = list.find((receipt) => receipt.sessionID === session.id)
      expect(decision?.decision).toEqual({ kind: "defer", reason: "pin-unverifiable" })
      // No model was switched, and no fallback to the default set's model.
      expect(list.some((receipt) => receipt.decision.kind === "apply")).toBe(false)
      expect(host.provider.calls.map(modelOf).filter((m) => m !== undefined)).toEqual(
        expect.arrayContaining(["fake-model"]),
      )
      expect(host.provider.calls.map(modelOf)).not.toContain("ghost-model")
    },
  )
})
