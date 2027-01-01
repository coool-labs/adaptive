// covers: ["ADP-002", "ADP-066", "ADP-067", "ADP-069", "ADP-073", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: explicit set and model pins steer one
 * session while an unpinned session follows the default set; clearing a pin
 * restores the default; global pins outrank session pins (ADP-066/067/069/073).
 */
import { afterAll, describe, expect, it } from "vitest"

import { rpc, startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  appliedModel,
  configureSets,
  pinSession,
  poll,
  receipts,
  recovered,
  sessionPinOf,
  setOf,
} from "./sets.js"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const start = async (): Promise<StartedHost> => {
  const host = await startHost({ models: MODELS })
  hosts.push(host)
  return host
}

const applyFor = async (host: StartedHost, sessionID: string) => {
  const all = await poll(
    () => receipts(host),
    (list) =>
      list.some((receipt) => receipt.sessionID === sessionID && receipt.decision.kind === "apply"),
    60_000,
  )
  return {
    all,
    receipt: all.find(
      (receipt) => receipt.sessionID === sessionID && receipt.decision.kind === "apply",
    ),
  }
}

describe("runtime e2e: model-set and pin routing (ADP-066/067/073)", () => {
  it(
    "pins one session to a set and stamps the receipt with that route while another follows the default",
    { timeout: 180_000 },
    async () => {
      const host = await start()
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("opus-only", "Opus only", [MODEL_B])],
        { defaultSetId: "standard" },
      )
      host.provider.setModelScripts(recovered("set route applied"))

      const session = await host.client.session.create()
      await pinSession(host, session.id, { kind: "set", setId: "opus-only" })
      expect(await sessionPinOf(host, session.id)).toEqual({ kind: "set", setId: "opus-only" })
      await host.run({ text: "run on the pinned set", sessionID: session.id })

      const { all, receipt } = await applyFor(host, session.id)
      expect(receipt?.route).toEqual({ kind: "set", id: "opus-only" })
      expect(receipt?.decision).toMatchObject({
        kind: "apply",
        model: { providerID: "fake", id: "fake-model-2" },
      })
      expect(appliedModel(all, session.id)).toEqual(MODEL_B)

      // Another session with no pin keeps the default set.
      const other = await host.client.session.create()
      await host.run({ text: "run on the default", sessionID: other.id })
      const otherApply = (await applyFor(host, other.id)).receipt
      expect(otherApply?.route).toEqual({ kind: "set", id: "standard" })
      expect(otherApply?.decision).toMatchObject({
        kind: "apply",
        model: { providerID: "fake", id: "fake-model" },
      })
    },
  )

  it(
    "clears the set pin and returns the session to the default set",
    { timeout: 180_000 },
    async () => {
      const host = await start()
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("opus-only", "Opus only", [MODEL_B])],
        { defaultSetId: "standard" },
      )
      host.provider.setModelScripts(recovered("cleared"))

      const session = await host.client.session.create()
      await pinSession(host, session.id, { kind: "set", setId: "opus-only" })
      await host.run({ text: "on the set", sessionID: session.id })
      const routed = await applyFor(host, session.id)
      expect(routed.receipt?.route).toEqual({ kind: "set", id: "opus-only" })

      // Clearing with off is the sanctioned way out: the next admission
      // returns to the default set rather than staying on the pinned set.
      await pinSession(host, session.id, { kind: "off" })
      expect(await sessionPinOf(host, session.id)).toEqual({ kind: "off" })
      await host.run({ text: "back on the default", sessionID: session.id })
      const after = await poll(
        () => receipts(host),
        (list) =>
          list.some(
            (receipt) =>
              receipt.sessionID === session.id &&
              receipt.decision.kind === "apply" &&
              receipt.route?.kind === "set" &&
              receipt.route.id === "standard",
          ),
        60_000,
      )
      const restored = after.find(
        (receipt) =>
          receipt.sessionID === session.id &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "set" &&
          receipt.route.id === "standard",
      )
      expect(restored?.route).toEqual({ kind: "set", id: "standard" })
      expect(restored?.decision).toMatchObject({ kind: "apply", model: MODEL_A })
    },
  )

  it(
    "applies the global pin ahead of the session pin, and a model pin applies exact without a route",
    { timeout: 180_000 },
    async () => {
      const host = await start()
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("opus-only", "Opus only", [MODEL_B])],
        { defaultSetId: "standard", pin: { kind: "set", setId: "standard" } },
      )
      host.provider.setModelScripts(recovered("pinned"))

      const session = await host.client.session.create()
      await pinSession(host, session.id, { kind: "set", setId: "opus-only" })
      await host.run({ text: "global set pin wins", sessionID: session.id })
      const globalSetApply = (await applyFor(host, session.id)).receipt
      expect(globalSetApply?.route).toEqual({ kind: "set", id: "standard" })
      expect(globalSetApply?.decision).toMatchObject({ kind: "apply", model: MODEL_A })

      const globalModel: Pin = { kind: "model", model: MODEL_B }
      const patch = (await rpc(host).settings.set({ pin: globalModel })) as { ok: boolean }
      expect(patch.ok).toBe(true)
      const second = await host.client.session.create()
      await pinSession(host, second.id, { kind: "set", setId: "standard" })
      await host.run({ text: "global model pin wins", sessionID: second.id })
      const modelApply = await poll(
        () => receipts(host),
        (list) =>
          list.some(
            (receipt) =>
              receipt.sessionID === second.id &&
              receipt.decision.kind === "apply" &&
              receipt.decision.reason === "pin",
          ),
        60_000,
      )
      const pinned = modelApply.find(
        (receipt) =>
          receipt.sessionID === second.id &&
          receipt.decision.kind === "apply" &&
          receipt.decision.reason === "pin",
      )
      expect(pinned).toBeDefined()
      if (pinned?.decision.kind !== "apply") return
      expect(pinned.decision.model).toEqual({ providerID: "fake", id: "fake-model-2" })
      expect(pinned.decision.route).toBeUndefined()
      expect(pinned.route).toBeUndefined()
    },
  )
})
