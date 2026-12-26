// covers: ["ADP-015", "ADP-066"]
/**
 * Runtime E2E on a real OpenCode host: a capability failure (413 context
 * overflow) on a session routed to a manual set never escalates — a set has no
 * escalation rung, even while the advanced tier holds a healthy resource
 * (ADP-066 vs ADP-015).
 */
import { afterAll, describe, expect, it } from "vitest"

import { startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  configureSets,
  poll,
  receipts,
  reply,
  routeSession,
  setOf,
} from "./sets.js"
import type { FakeProviderScript } from "@coool/adaptive-testkit/fake-provider/scenarios"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const overflow413: FakeProviderScript = {
  behaviors: [
    {
      status: 413,
      body: JSON.stringify({
        error: { message: "context length exceeded", type: "invalid_request_error" },
      }),
    },
  ],
}

/** The model a captured provider call asked for, if the body names one. */
const callModel = (call: { body: string }): string | undefined => {
  try {
    const parsed = JSON.parse(call.body) as { model?: unknown }
    return typeof parsed.model === "string" ? parsed.model : undefined
  } catch {
    return undefined
  }
}

describe("runtime e2e: manual model set never escalates (ADP-015/066)", () => {
  it(
    "keeps a capability failure on the set even though the advanced tier exists",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      await configureSets(host, [setOf("opus-only", "Opus only", [MODEL_A])], {
        tiers: { standard: [MODEL_A], advanced: [MODEL_B] },
      })
      // The fresh session's title call runs first on fake-model, so it takes
      // the benign success; the prompt itself then hits the definitive 413.
      // The advanced resource would answer successfully, but must never be
      // reached from a set.
      host.provider.setModelScripts({
        "fake-model": {
          behaviors: [reply("title").behaviors[0], overflow413.behaviors[0]],
        },
        "fake-model-2": reply("escalated"),
      })

      const session = await host.client.session.create()
      await routeSession(host, session.id, { kind: "set", id: "opus-only" })
      await host.run({ text: "summarize a huge corpus", sessionID: session.id })

      const settled = await poll(
        () => receipts(host),
        (list) =>
          list.some(
            (receipt) => receipt.sessionID === session.id && receipt.outcome?.status === "failed",
          ),
        60_000,
      )
      expect(
        settled.some(
          (receipt) => receipt.sessionID === session.id && receipt.outcome?.status === "failed",
        ),
      ).toBe(true)

      // A set has no escalation rung: the capability failure never moves work
      // to the advanced tier.
      expect(settled.some((receipt) => receipt.decision.kind === "escalate")).toBe(false)
      expect(host.provider.calls.filter((call) => callModel(call) === "fake-model-2")).toEqual([])

      // The failed episode is still attributed to the set it was admitted on.
      expect(
        settled.some(
          (receipt) =>
            receipt.sessionID === session.id &&
            receipt.route?.kind === "set" &&
            receipt.route.id === "opus-only",
        ),
      ).toBe(true)
    },
  )
})
