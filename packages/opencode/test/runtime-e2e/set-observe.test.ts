// covers: ["ADP-029", "ADP-033", "ADP-066", "ADP-067", "ADP-069", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: OBSERVE records the identical manual-set
 * admission it would apply, but never switches the model — the session keeps
 * running on the host's own default (ADP-033/066).
 */
import { afterAll, describe, expect, it } from "vitest"

import { startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  appliedModel,
  configureSets,
  poll,
  receipts,
  recovered,
  pinSession,
  setOf,
} from "./sets.js"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

/** The model a captured provider call asked for, if the body names one. */
const callModel = (call: { body: string }): string | undefined => {
  try {
    const parsed = JSON.parse(call.body) as { model?: unknown }
    return typeof parsed.model === "string" ? parsed.model : undefined
  } catch {
    return undefined
  }
}

describe("runtime e2e: manual model set in observe mode (ADP-033/066)", () => {
  it(
    "records the set admission it would apply without switching the model",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("opus-only", "Opus only", [MODEL_B])],
        { mode: "observe", defaultSetId: "standard" },
      )
      host.provider.setModelScripts(recovered("observed work"))

      const session = await host.client.session.create()
      await pinSession(host, session.id, { kind: "set", setId: "opus-only" })
      await host.run({ text: "observe the manual set", sessionID: session.id })

      const all = await poll(
        () => receipts(host),
        (list) =>
          list.some(
            (receipt) =>
              receipt.sessionID === session.id && receipt.decision.kind === "observe-only",
          ),
        60_000,
      )
      const observed = all.find(
        (receipt) => receipt.sessionID === session.id && receipt.decision.kind === "observe-only",
      )
      expect(observed?.route).toEqual({ kind: "set", id: "opus-only" })
      expect(observed?.decision).toMatchObject({
        kind: "observe-only",
        would: {
          kind: "apply",
          model: { providerID: "fake", id: "fake-model-2" },
          route: { kind: "set", id: "opus-only" },
        },
      })
      expect(appliedModel(all, session.id)).toBeUndefined()
      expect(
        all.some(
          (receipt) => receipt.sessionID === session.id && receipt.decision.kind === "apply",
        ),
      ).toBe(false)

      // OBSERVE switches nothing: every provider call ran on the host default,
      // never the set's resource.
      const models = host.provider.calls
        .map(callModel)
        .filter((model): model is string => model !== undefined)
      expect(models).toContain("fake-model")
      expect(models).not.toContain("fake-model-2")
    },
  )
})
