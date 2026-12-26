// covers: ["ADP-002", "ADP-066", "ADP-067"]
/**
 * Runtime E2E on a real OpenCode host: an explicit manual set steers one
 * session onto its own ordered resources, while a session with no route
 * request keeps the capability ladder — a set is never auto-selected
 * (ADP-066/067).
 */
import { afterAll, describe, expect, it } from "vitest"

import { rpc, startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  appliedModel,
  configureSets,
  poll,
  receipts,
  recovered,
  routeSession,
  setOf,
} from "./sets.js"
import type { RouteRef } from "@coool/adaptive-core/routing/tier-policy/types"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const start = async (): Promise<StartedHost> => {
  const host = await startHost({ models: MODELS })
  hosts.push(host)
  return host
}

const routeRequestOf = async (host: StartedHost, sessionID: string): Promise<RouteRef | null> => {
  const output = (await rpc(host).routeRequest.get(sessionID)) as {
    route: RouteRef | null
  }
  return output.route
}

describe("runtime e2e: manual model set routing (ADP-066/067)", () => {
  it(
    "routes a session to its manual set and stamps the receipt with that route",
    { timeout: 180_000 },
    async () => {
      const host = await start()
      await configureSets(host, [setOf("opus-only", "Opus only", [MODEL_B])], {
        tiers: { standard: [MODEL_A], advanced: [MODEL_B] },
      })
      host.provider.setModelScripts(recovered("set route applied"))

      const session = await host.client.session.create()
      await routeSession(host, session.id, { kind: "set", id: "opus-only" })
      expect(await routeRequestOf(host, session.id)).toEqual({ kind: "set", id: "opus-only" })
      await host.run({ text: "run on the manual set", sessionID: session.id })

      const all = await poll(
        () => receipts(host),
        (list) =>
          list.some(
            (receipt) =>
              receipt.sessionID === session.id &&
              receipt.decision.kind === "apply" &&
              receipt.route?.kind === "set",
          ),
        60_000,
      )
      const routed = all.find(
        (receipt) =>
          receipt.sessionID === session.id &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "set",
      )
      expect(routed?.route).toEqual({ kind: "set", id: "opus-only" })
      expect(routed?.decision).toMatchObject({
        kind: "apply",
        model: { providerID: "fake", id: "fake-model-2" },
      })
      expect(appliedModel(all, session.id)).toEqual(MODEL_B)
    },
  )

  it(
    "clears the set route and returns the session to the capability ladder",
    { timeout: 180_000 },
    async () => {
      const host = await start()
      await configureSets(host, [setOf("opus-only", "Opus only", [MODEL_B])], {
        tiers: { standard: [MODEL_A], advanced: [MODEL_B] },
      })
      host.provider.setModelScripts(recovered("cleared"))

      const session = await host.client.session.create()
      await routeSession(host, session.id, { kind: "set", id: "opus-only" })
      await host.run({ text: "on the set", sessionID: session.id })
      const routed = await poll(
        () => receipts(host),
        (list) =>
          list.some(
            (receipt) => receipt.sessionID === session.id && receipt.decision.kind === "apply",
          ),
        60_000,
      )
      expect(
        routed.find(
          (receipt) => receipt.sessionID === session.id && receipt.decision.kind === "apply",
        )?.route,
      ).toEqual({ kind: "set", id: "opus-only" })

      // Clearing with null is the sanctioned way out: the next admission
      // returns to the ordinary ladder rather than staying on the set.
      await routeSession(host, session.id, null)
      expect(await routeRequestOf(host, session.id)).toBeNull()
      await host.run({ text: "back on the ladder", sessionID: session.id })
      const after = await poll(
        () => receipts(host),
        (list) =>
          list.some(
            (receipt) =>
              receipt.sessionID === session.id &&
              receipt.decision.kind === "apply" &&
              receipt.route?.kind === "tier",
          ),
        60_000,
      )
      const ladder = after.find(
        (receipt) =>
          receipt.sessionID === session.id &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "tier",
      )
      expect(ladder?.route).toEqual({ kind: "tier", tier: "standard" })
      expect(ladder?.decision).toMatchObject({ kind: "apply", model: MODEL_A })
    },
  )

  it(
    "keeps the capability ladder for a session with no route request",
    { timeout: 180_000 },
    async () => {
      const host = await start()
      await configureSets(host, [setOf("opus-only", "Opus only", [MODEL_B])], {
        tiers: { standard: [MODEL_A], advanced: [MODEL_B] },
      })
      host.provider.setModelScripts(recovered("ladder applied"))

      const session = await host.client.session.create()
      expect(await routeRequestOf(host, session.id)).toBeNull()
      await host.run({ text: "stay on the ladder", sessionID: session.id })

      const all = await poll(
        () => receipts(host),
        (list) =>
          list.some(
            (receipt) => receipt.sessionID === session.id && receipt.decision.kind === "apply",
          ),
        60_000,
      )
      const ordinary = all.find(
        (receipt) => receipt.sessionID === session.id && receipt.decision.kind === "apply",
      )
      expect(ordinary?.route).toEqual({ kind: "tier", tier: "standard" })
      expect(ordinary?.decision).toMatchObject({
        kind: "apply",
        model: { providerID: "fake", id: "fake-model" },
      })
      expect(appliedModel(all, session.id)).toEqual(MODEL_A)
    },
  )
})
